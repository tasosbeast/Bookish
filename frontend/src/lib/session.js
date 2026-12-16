import { ApiError, readResponse } from './http.js';

// Tokens live only in this closure. Storage carries an account-change marker, never credentials.
const LOGOUT_CLEANUP_MS = 3000;
const LOGOUT_LOCK_WAIT_MS = 10000;
const LOGOUT_REQUEST_MS = 10000;
const LOGOUT_UNCONFIRMED_MESSAGE = 'You are signed out on this device, but server sign-out could not be confirmed.';

function logoutUnconfirmed(error) {
  const notice = new ApiError(0, 'LOGOUT_UNCONFIRMED', LOGOUT_UNCONFIRMED_MESSAGE);
  notice.cause = error;
  return notice;
}

export function createSession({ baseUrl, fetcher = fetch, locks, storage, channel, listenStorage = () => () => {}, listenOnline = () => () => {}, now = Date.now, makeId = () => crypto.randomUUID(), beforeLogout, onSignedOut, logoutCleanupMs = LOGOUT_CLEANUP_MS, logoutLockWaitMs = LOGOUT_LOCK_WAIT_MS, logoutRequestMs = LOGOUT_REQUEST_MS }) {
  const key = `bookish:session:${baseUrl}`;
  const intentPrefix = `${key}:logout-intent:`;
  const reconnectKey = `${key}:logout-reconnect`;
  const consumedReconnectKey = `${reconnectKey}:consumed`;
  const recoveryLock = `${key}:logout-recovery`;
  let token = null;
  let expiresAt = 0;
  let marker = null;
  let refreshPending = null;
  let refreshController = null;
  let reconnectWaiting = false;
  const lifetime = new AbortController();
  // A 401 invalidates local credentials and in-flight API work, not the
  // account that owns an explicit logout already in progress.
  let localGeneration = 0;
  let accountGeneration = 0;
  let logoutVersion = 0;
  let initialized = false;
  let state = { status: 'restoring', user: null, error: null, logoutError: null, version: 0 };
  const listeners = new Set();
  const emit = (next) => { state = { ...state, ...next, version: state.version + 1 }; listeners.forEach(fn => fn()); };
  const readPublished = () => JSON.parse(storage.getItem(key) ?? 'null');
  const sameMarker = (a, b) => a?.id === b?.id;
  const hasMarkerId = value => typeof value?.id === 'string' && value.id.length > 0;
  const pendingRevocation = value => hasMarkerId(value) && value.signedOut === true && value.logoutConfirmed !== true;
  // Keep the scope stable across confirmations. A newer intent written while
  // an older request settles must remain visible, even after that request's 204.
  const accountScope = published => published?.signedOut && Object.hasOwn(published, 'accountMarker')
    ? published.accountMarker : published?.id ?? null;
  const intentKey = published => `${intentPrefix}${accountScope(published) ?? ''}`;
  const readIntent = published => {
    const intent = JSON.parse(storage.getItem(intentKey(published)) ?? 'null');
    return pendingRevocation(intent) && !sameMarker(intent, published) ? intent : null;
  };
  const readReconnect = scope => {
    const demand = JSON.parse(storage.getItem(reconnectKey) ?? 'null');
    return demand?.scope === scope && demand.id !== storage.getItem(consumedReconnectKey) ? demand.id : null;
  };
  const readMarker = () => {
    const published = readPublished();
    return readIntent(published) ?? published;
  };
  const forgetIntent = published => {
    try { storage.removeItem(intentKey(published)); }
    catch { /* An intent can't apply to a different published marker. */ }
  };
  const logoutCleanups = new Set();
  const notifySignedOut = options => {
    try { if (typeof onSignedOut === 'function') void Promise.resolve(onSignedOut(options)).catch(() => {}); }
    catch { /* Browser push cleanup is best-effort. */ }
  };
  const clear = (status = 'guest', error = null, { signedOut, lockHeld = false, explicit = false, logoutError = null } = {}) => {
    // Authenticated invalidate/refresh 401, and a revoked session discovered while restoring.
    // Network and 5xx failures do not come through here, so they do not drop push state.
    const ended = status === 'guest' && (state.status === 'authenticated' || state.status === 'restoring');
    const observed = marker;
    if (status === 'guest') localGeneration += 1;
    token = null; expiresAt = 0; emit({ status, user: null, error, logoutError });
    // A new signed-out marker invalidates the previous lookup even if we were
    // already guest. It needs its own guarded cleanup, not just a guest transition.
    const alreadyCleaning = [...logoutCleanups].some(cleanup => sameMarker(cleanup.marker, observed));
    if (signedOut || (ended && !explicit && !alreadyCleaning)) cleanupBrowserPush(signedOut ?? observed, lockHeld);
  };
  const unsupported = () => new ApiError(0, 'BROWSER_UNSUPPORTED', 'Please use an up-to-date browser to sign in.');
  const exclusive = async work => {
    if (!locks?.request || !storage) throw unsupported();
    return locks.request(key, { mode: 'exclusive' }, work);
  };

  function cleanupBrowserPush(observed, lockHeld) {
    if (typeof onSignedOut !== 'function') return;
    const generation = localGeneration;
    const stillCurrent = () => {
      try {
        return !lifetime.signal.aborted && generation === localGeneration && state.status === 'guest' && sameMarker(observed, readMarker());
      } catch { return false; }
    };
    const notify = () => {
      if (stillCurrent()) notifySignedOut({ stillCurrent, withLock: exclusive });
    };
    if (lockHeld) notify();
    else void exclusive(notify).catch(() => {});
  }
  const authPost = async (path, body, signal) => readResponse(await fetcher(`${baseUrl}/auth/${path}`, {
    method: 'POST', credentials: 'include', signal,
    headers: { 'Content-Type': 'application/json', 'X-Bookish-CSRF': '1' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  function accept(result, user) {
    token = result.accessToken;
    // JWT exp is used only to schedule refresh; the server still verifies the token.
    try { expiresAt = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000; }
    catch { expiresAt = now() + result.expiresIn * 1000; }
    emit({ status: 'authenticated', user, error: null, logoutError: null });
  }
  function publish(next) {
    storage.setItem(key, JSON.stringify(next));
    notifyMarkerChange(next);
  }
  function notifyMarkerChange(next) {
    try { channel?.postMessage(next); } catch { /* Storage is authoritative. */ }
  }
  function clearConfirmedLogoutError(next) {
    if (state.logoutError && next?.logoutConfirmed === true && sameMarker(next, marker)) emit({ logoutError: null });
  }
  function sync(lockHeld = false) {
    if (!storage) return;
    const next = readMarker();
    if (!sameMarker(next, marker)) {
      marker = next;
      accountGeneration += 1;
      if (next?.signedOut) clear('guest', null, { signedOut: next, lockHeld });
      else { localGeneration += 1; clear('restoring'); }
    } else clearConfirmedLogoutError(next);
  }
  function refresh(rejectedToken, signal) {
    // A caller's abort signal only stops that caller waiting. Aborting the shared
    // request can drop a rotated refresh cookie; the next refresh then looks like reuse.
    // Logout aborts refreshController itself once push cleanup has had its turn.
    if (refreshPending) return observeAbort(refreshPending, signal);
    let startedAt = localGeneration;
    const controller = new AbortController();
    refreshController = controller;
    const localSignal = controller.signal;
    refreshPending = exclusive(async () => {
      if (startedAt !== localGeneration || lifetime.signal.aborted) return null;
      sync(true);
      if (state.status === 'guest' || localSignal.aborted) return null;
      if (token && token !== rejectedToken && expiresAt > now() + 5000) return token;
      const startedWith = marker;
      startedAt = localGeneration;
      const stillCurrent = () => {
        if (lifetime.signal.aborted) return false;
        sync(true);
        return startedAt === localGeneration && sameMarker(startedWith, marker);
      };
      try {
        const result = await authPost('refresh', undefined, localSignal);
        if (!stillCurrent()) return null;
        localSignal.throwIfAborted();
        const { user } = await readResponse(await fetcher(`${baseUrl}/auth/me`, {
          credentials: 'include', signal: localSignal, headers: { Authorization: `Bearer ${result.accessToken}` },
        }));
        if (!stillCurrent()) return null;
        localSignal.throwIfAborted();
        // A surviving pre-marker cookie also needs an opaque login scope.
        if (!hasMarkerId(marker)) {
          marker = { id: makeId(), signedOut: false };
          accountGeneration += 1;
          publish(marker);
        }
        accept(result, user);
        return token;
      } catch (error) {
        if (!stillCurrent()) return null;
        if (localSignal.aborted || error?.name === 'AbortError') throw error;
        if (error.status === 401) {
          clear('guest', null, { lockHeld: true });
          return null;
        }
        // A network error must not masquerade as logout or trigger an automatic refresh loop.
        emit({ status: token ? 'authenticated' : 'error', error });
        throw error;
      }
    }).catch(error => {
      if (startedAt !== localGeneration || lifetime.signal.aborted) return null;
      if (error.code === 'BROWSER_UNSUPPORTED') clear('error', error);
      throw error;
    }).finally(() => {
      refreshPending = null;
      if (refreshController === controller) refreshController = null;
      // A marker event can arrive while a different generation's refresh is
      // still coalesced. Restore the new generation without another UI/API call.
      if (!lifetime.signal.aborted && state.status === 'restoring' && startedAt !== localGeneration) void refresh().catch(() => {});
    });
    return observeAbort(refreshPending, signal);
  }
  async function revokeLogout(scope, { recovery = false, demandOnly = false } = {}) {
    const { signal } = lifetime;
    return exclusive(async () => {
      signal.throwIfAborted();
      const published = readPublished();
      if (accountScope(published) !== scope) return 'superseded';
      const current = readIntent(published) ?? published;
      if (!hasMarkerId(current) || !current.signedOut) return 'superseded';
      if (!pendingRevocation(current)) return 'confirmed';
      const demand = recovery ? readReconnect(scope) : null;
      if (demandOnly && !demand) return 'skipped';
      const controller = new AbortController();
      const requestSignal = AbortSignal.any([signal, controller.signal]);
      const timer = setTimeout(() => controller.abort(), logoutRequestMs);
      try {
        requestSignal.throwIfAborted();
        // Abort the actual fetch, not just its waiter. Keep the lock until the
        // fetch settles so a live response cannot clear a later login's cookie.
        await authPost('logout', undefined, requestSignal);
        requestSignal.throwIfAborted();
        // A 204 confirms this intent only. A later one remains recoverable.
        if (!sameMarker(current, readMarker())) throw new Error('A newer sign-out is still pending');
        const confirmed = { id: current.id, signedOut: true, logoutConfirmed: true, accountMarker: scope };
        publish(confirmed);
        clearConfirmedLogoutError(confirmed);
        return 'confirmed';
      } finally {
        clearTimeout(timer);
        // Don't erase demand published during the request or consume demand
        // when this document closes. A surviving waiter can take over.
        if (demand && !signal.aborted) storage.setItem(consumedReconnectKey, demand);
      }
    });
  }
  async function recoverLogout() {
    if (lifetime.signal.aborted || !storage || !locks?.request) return;
    try {
      const published = readPublished();
      if (!pendingRevocation(readIntent(published) ?? published)) return;
      await locks.request(recoveryLock, { ifAvailable: true }, lock => {
        if (lock) return revokeLogout(accountScope(published), { recovery: true });
      });
    } catch { /* Leave the pending marker for a later load or reconnect. */ }
  }
  async function waitForReconnect() {
    const { signal } = lifetime;
    if (reconnectWaiting || signal.aborted || !storage || !locks?.request) return;
    reconnectWaiting = true;
    try {
      while (!signal.aborted) {
        const published = readPublished();
        const scope = accountScope(published);
        if (!pendingRevocation(readIntent(published) ?? published) || !readReconnect(scope)) break;
        const progressed = await locks.request(recoveryLock, { signal }, async () => {
          // Contenders queue only at this gate, never all on the auth lock.
          const demand = readReconnect(scope);
          if (!demand) return true;
          try { await revokeLogout(scope, { recovery: true, demandOnly: true }); }
          catch {
            // Stop on unavailable storage rather than spinning on one ticket.
            return readReconnect(scope) !== demand;
          }
          return true;
        });
        if (!progressed) break;
      }
    } catch { /* A closed or unsupported document cannot wait for recovery. */ }
    finally { reconnectWaiting = false; }
  }
  function reconnect() {
    if (lifetime.signal.aborted || !storage || !initialized) return;
    try {
      const published = readPublished();
      if (!pendingRevocation(readIntent(published) ?? published)) return;
      storage.setItem(reconnectKey, JSON.stringify({ scope: accountScope(published), id: makeId() }));
      void waitForReconnect();
    } catch { /* Leave the pending marker for a later load or reconnect. */ }
  }
  async function initialize(signal) {
    if (initialized) return refreshPending && state.status !== 'guest' ? observeAbort(refreshPending, signal) : undefined;
    initialized = true;
    try {
      marker = storage ? readMarker() : null;
      if (marker?.signedOut) clear('guest', null, { signedOut: marker });
      else await refresh(undefined, signal);
      if (marker?.signedOut) void recoverLogout();
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      if (state.status === 'restoring') clear('error', error);
    }
  }
  async function authenticate(action, body) {
    const startedAt = logoutVersion;
    return exclusive(async () => {
      if (startedAt !== logoutVersion || lifetime.signal.aborted) return null;
      // Check storage availability before making a cookie-changing request.
      const published = readPublished();
      storage.setItem(key, JSON.stringify(published));
      const result = await authPost(action, body);
      // A logout in this tab cancels its own login, including a request in
      // flight. Other tabs' intents for the old marker cannot replace this login.
      if (startedAt !== logoutVersion || !sameMarker(published, readPublished())) { sync(true); return null; }
      const next = { id: makeId(), signedOut: false };
      publish(next);
      forgetIntent(published);
      marker = next;
      accountGeneration += 1;
      localGeneration += 1;
      initialized = true;
      if (lifetime.signal.aborted) return null;
      accept(result, result.user);
      return result.user;
    });
  }
  function observeAbort(pending, signal) {
    if (!signal) return pending;
    if (signal.aborted) return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, new DOMException('The operation was aborted.', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(value => finish(resolve, value), error => finish(reject, error));
    });
  }
  async function logout() {
    let published, startedWith;
    const generation = accountGeneration;
    try {
      published = readPublished();
      startedWith = state.status === 'authenticated' ? marker : (readIntent(published) ?? published);
    } catch (error) {
      throw endUnconfirmedLogout(error);
    }
    const scope = startedWith?.signedOut ? accountScope(published) : accountScope(startedWith);
    const canRemove = () => !lifetime.signal.aborted && generation === accountGeneration && sameMarker(startedWith, readMarker());
    // Bound push cleanup so a cold API or a hung PushManager cannot leave the reader signed in.
    if (typeof beforeLogout === 'function') {
      const owner = { marker: startedWith };
      logoutCleanups.add(owner);
      const controller = new AbortController();
      let timer;
      const timeout = new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(); }, logoutCleanupMs); });
      const cleanup = Promise.resolve().then(() => {
        if (canRemove()) return beforeLogout({ signal: controller.signal, canRemove, withLock: exclusive });
      }).catch(() => {});
      try { await Promise.race([cleanup, timeout]); }
      finally { clearTimeout(timer); logoutCleanups.delete(owner); }
      if (controller.signal.aborted) console.warn('[session] Push cleanup timed out; continuing sign-out');
    }
    // Another tab (or a new login here) may have replaced this account during cleanup.
    // Drop local credentials before waiting for the auth lock. Leave an
    // account-scoped intent so a closed tab's logout can still be recovered.
    const previous = marker;
    let ownedIntent;
    try {
      if (lifetime.signal.aborted) return;
      const latestPublished = readPublished();
      if (accountScope(latestPublished) !== scope) { changed(); return; }
      const latest = readIntent(latestPublished) ?? latestPublished;
      if (generation === accountGeneration && sameMarker(startedWith, latest)) {
        const intent = { id: makeId(), signedOut: true };
        storage.setItem(intentKey(latestPublished), JSON.stringify(intent));
        marker = ownedIntent = intent;
      } else if (latest?.signedOut) {
        // Same login scope, newer logout: adopt it instead of returning false
        // success or overwriting its marker. It may have lost its owner tab.
        marker = latest;
      } else throw new Error('The local session changed during sign-out');
    } catch (error) {
      throw endUnconfirmedLogout(error);
    }
    endLocalSession(sameMarker(previous, marker) ? state.logoutError : null);
    notifyMarkerChange(marker);
    const reportFailure = error => {
      const notice = logoutUnconfirmed(error);
      // Older attempts may help revoke a newer intent, but only its writer
      // can show a notice. Read storage even if this tab is already guest.
      if (ownedIntent && !lifetime.signal.aborted && generation === accountGeneration &&
          state.status === 'guest' && sameMarker(ownedIntent, marker)) {
        try {
          const currentPublished = readPublished();
          const current = readIntent(currentPublished) ?? currentPublished;
          if (accountScope(currentPublished) === scope && pendingRevocation(current) && sameMarker(ownedIntent, current)) {
            emit({ logoutError: notice });
          }
        } catch { /* Cannot verify that this intent still owns the warning. */ }
      }
      return notice;
    };
    const finished = revokeLogout(scope).then(
      status => ({ status }),
      error => ({ status: 'unconfirmed', error }),
    );
    let timer;
    const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), logoutLockWaitMs); });
    try {
      const outcome = await Promise.race([finished, timedOut]);
      if (outcome === 'timeout') {
        console.warn('[session] Sign-out is waiting on another request; this device is already signed out');
        void finished.then(result => {
          if (result.status === 'unconfirmed') reportFailure(result.error);
        });
        return;
      }
      if (outcome.status === 'unconfirmed') throw reportFailure(outcome.error);
    } finally { clearTimeout(timer); }
  }
  function endUnconfirmedLogout(error) {
    const notice = logoutUnconfirmed(error);
    endLocalSession(notice);
    return notice;
  }
  function endLocalSession(logoutError = null) {
    logoutVersion += 1;
    refreshController?.abort();
    initialized = true;
    clear('guest', null, { explicit: true, logoutError });
  }
  async function credentials(options) {
    const signal = options?.signal;
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    await initialize(signal);
    sync();
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    while (state.status === 'restoring') await refresh(undefined, signal);
    if (token && expiresAt <= now() + 5000) await refresh(token, signal);
    return { token, marker: marker?.id, userId: state.user?.id, generation: localGeneration };
  }
  function invalidate(rejectedToken) {
    sync();
    if (token && token === rejectedToken) clear();
  }
  function accountUnchanged(id, generation = localGeneration) { sync(); return marker?.id === id && generation === localGeneration; }
  function captureAccount() {
    sync();
    const id = marker?.id;
    const generation = localGeneration;
    const userId = state.user?.id;
    const unchanged = () => !lifetime.signal.aborted && accountUnchanged(id) && localGeneration === generation && state.user?.id === userId;
    unchanged.scope = state.status === 'authenticated' && hasMarkerId(marker) ? id : null;
    return unchanged;
  }
  function captureGuest() {
    const accountUnchanged = captureAccount();
    const guest = state.status === 'guest';
    return () => guest && accountUnchanged() && state.status === 'guest';
  }
  function changed() {
    try {
      sync();
      if (state.status === 'restoring') void refresh().catch(() => {});
    } catch (error) { clear('error', error); }
  }
  function updateUser(nextUser) {
    if (!nextUser || state.status !== 'authenticated' || !state.user || state.user.id !== nextUser.id) return;
    emit({ user: nextUser });
  }
  if (channel) channel.onmessage = changed;
  const unlisten = listenStorage(event => {
    if (event.key === key || event.key?.startsWith(intentPrefix)) changed();
    if (initialized && event.key === reconnectKey) void waitForReconnect();
  });
  const unlistenOnline = listenOnline(reconnect);
  return {
    initialize, refresh, authenticate, logout, credentials, invalidate, accountUnchanged, captureAccount, captureGuest, updateUser,
    withPushLock: exclusive,
    isExpired: value => {
      // Another request may already have replaced this token while its response was in flight.
      try { return JSON.parse(atob(value.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000 <= now(); }
      catch { return value === token && expiresAt <= now(); }
    },
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    destroy: () => { lifetime.abort(); unlisten(); unlistenOnline(); channel?.close(); listeners.clear(); },
  };
}
