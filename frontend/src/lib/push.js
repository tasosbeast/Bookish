// api.js injects the API client and a session guard to avoid a circular import.
const UNSUBSCRIBE_WAIT_MS = 5000;
const REMOVED_ENDPOINT_PREFIX = 'bookish:push:removed-endpoint:';
const BOUND_ENDPOINT_PREFIX = 'bookish:push:bound-endpoint:';
const endpointUnavailable = () => new Error('A previous operation is removing this browser subscription. Please try enabling notifications again later.');
class BrowserSubscriptionChanged extends Error {}
let pushApi = null;
let captureAccount = () => () => true;
let captureGuest = () => () => false;
let withPushLock = () => Promise.reject(new Error('Browser push coordination is unavailable.'));
let warnedUnconfigured = false;
let pushGeneration = 0;
let currentEnable = null;
const pendingCleanup = new Set();
const nativeRemovals = new Map();

export function configurePushClient(client, accountGuard, coordination = {}) {
  pushApi = typeof client === 'function' ? client : null;
  if (accountGuard) captureAccount = accountGuard;
  if (coordination.captureGuest) captureGuest = coordination.captureGuest;
  if (coordination.withLock) withPushLock = coordination.withLock;
  if (pushApi) warnedUnconfigured = false;
}

function requirePushApi() {
  if (pushApi) return pushApi;
  if (!warnedUnconfigured) {
    warnedUnconfigured = true;
    console.warn('[push] Push client is not configured.');
  }
  return null;
}

function trackCleanup(generation, work) {
  const operation = { generation, changed: false };
  pendingCleanup.add(operation);
  const result = Promise.resolve().then(() => work(() => { operation.changed = true; }));
  operation.settled = result.then(() => {}, () => {}).then(() => { pendingCleanup.delete(operation); });
  return result.finally(async () => {
    await operation.settled;
    // Repairs are not part of cleanup's wait set: a newer enable must never await itself.
    if (operation.changed && generation !== pushGeneration) await repairLatestEnable();
  });
}

async function waitForPendingCleanup() {
  if (!pendingCleanup.size) return false;
  let timer;
  const first = await Promise.race([
    Promise.all([...pendingCleanup].map(operation => operation.settled)).then(() => false),
    new Promise(resolve => { timer = setTimeout(() => resolve(true), UNSUBSCRIBE_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return first;
}

export function isPushSupported() {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator &&
    'PushManager' in window && 'Notification' in window;
}

export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function statusIsCurrent(generation) {
  return generation === pushGeneration && !hasRelevantCleanup() && !currentEnable?.repair;
}

function hasRelevantCleanup() {
  return [...pendingCleanup].some(operation => operation.changed || operation.generation === pushGeneration);
}

async function fingerprint(endpoint) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const removalKey = hash => REMOVED_ENDPOINT_PREFIX + hash;
const bindingKey = hash => BOUND_ENDPOINT_PREFIX + hash;
const removalState = hash => window.localStorage.getItem(removalKey(hash));
const isRemoved = hash => removalState(hash) !== null;
const boundScope = hash => window.localStorage.getItem(bindingKey(hash));
export async function getExistingSubscription() {
  const generation = pushGeneration;
  if (!isPushSupported() || !statusIsCurrent(generation)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) return null;
  const hash = await fingerprint(subscription.endpoint);
  const scope = boundScope(hash);
  if (isRemoved(hash) || (scope !== null && scope !== captureAccount().scope)) return null;
  return statusIsCurrent(generation) ? subscription : null;
}

export async function checkSubscriptionStatus(endpoint) {
  const generation = pushGeneration;
  if (!endpoint || !isPushSupported() || !statusIsCurrent(generation)) return false;
  const client = requirePushApi();
  if (!client) return false;
  try {
    const hash = await fingerprint(endpoint);
    const accountUnchanged = captureAccount();
    const current = () => !isRemoved(hash) && statusIsCurrent(generation) && accountUnchanged() &&
      (boundScope(hash) === null || boundScope(hash) === accountUnchanged.scope);
    if (!current()) return false;
    const result = await client('/push/subscriptions/status', {
      method: 'POST', auth: 'required', body: { endpoint },
    });
    return Boolean(result?.data?.subscribed) && current();
  } catch {
    return false;
  }
}

function isLatest(intent) {
  return currentEnable === intent && intent.accountUnchanged();
}

function requireCurrent(stillCurrent) {
  if (!stillCurrent()) throw new DOMException('Push request was superseded.', 'AbortError');
}

async function removeInBrowser(subscription, { stillCurrent, changed = () => {}, withLock = withPushLock, mayDefer = () => false, keepScope }) {
  const { endpoint } = subscription;
  const hash = await fingerprint(endpoint);
  const key = removalKey(hash);
  let removal;
  await withLock(() => {
    const state = removalState(hash);
    if (!stillCurrent() || (state !== null && state !== 'retry')) return;
    if (state !== 'retry' && keepScope && boundScope(hash) === keepScope) return;
    const storage = window.localStorage;
    // Per endpoint: a later unsubscribe must not erase the fence for an earlier
    // operation or a stale browser result. Store neither endpoint nor keys.
    storage.setItem(key, '1');
    let result;
    try { result = subscription.unsubscribe(); }
    catch (error) { result = Promise.reject(error); }
    const operation = { mayDefer };
    nativeRemovals.set(endpoint, operation);
    changed();
    removal = Promise.resolve(result).catch(async error => {
      // Permit another native removal after a rejection, never another POST:
      // the first attempt may already have reached the push service.
      await withLock(() => storage.setItem(key, 'retry'));
      throw error;
    }).finally(() => {
      if (nativeRemovals.get(endpoint) === operation) nativeRemovals.delete(endpoint);
    });
    // Native rejection can arrive before the lock request itself settles.
    void removal.catch(() => {});
  });
  return removal ?? false;
}

async function retireSubscription(subscription, intent) {
  let timedOut = false;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { timedOut = true; reject(endpointUnavailable()); }, UNSUBSCRIBE_WAIT_MS);
  });
  try {
    await Promise.race([timeout, removeInBrowser(subscription, {
      stillCurrent: () => !timedOut && isLatest(intent),
      keepScope: intent.accountUnchanged.scope,
    })]);
  } finally { clearTimeout(timer); }
}

async function removeStaleRegistration(intent, client, endpoint) {
  if (currentEnable || !intent.accountUnchanged()) return;
  const generation = pushGeneration;
  try {
    await trackCleanup(generation, changed => client('/push/subscriptions', {
      method: 'DELETE', auth: 'required', body: { endpoint },
      beforeSend: () => {
        requireCurrent(() => generation === pushGeneration && intent.accountUnchanged());
        changed();
      },
    }));
  } catch (error) {
    if (error.name !== 'AbortError') console.warn('[push] Could not remove stale registration:', error);
  }
}

// Both initial enable and late repair use the same guarded browser and API writes.
async function writeSubscription(intent, client, { repair = false } = {}) {
  const checkIntent = () => requireCurrent(() => isLatest(intent));
  const scope = intent.accountUnchanged.scope;
  if (!scope) throw new Error('Please sign in again to enable notifications.');
  const registration = await navigator.serviceWorker.register('/sw.js');
  if (navigator.serviceWorker.ready) await navigator.serviceWorker.ready;
  checkIntent();
  intent.observed = true;
  const manager = registration.pushManager;
  const keyResponse = await client('/push/public-key', { auth: 'none' });
  checkIntent();
  const publicKey = keyResponse?.data?.publicKey;
  if (!publicKey) throw new Error('Push notifications are currently unavailable.');

  // A native read can change during credentials/refresh. Retry with the new
  // browser state, not the old body, and bound the retry if it keeps changing.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let subscription = await manager.getSubscription();
    checkIntent();
    let hash = subscription && await fingerprint(subscription.endpoint);
    checkIntent();
    const removal = subscription && removalState(hash);
    if (removal && removal !== 'retry') {
      // Preserve the five-second pending state for a known same-tab disable.
      if (!repair && nativeRemovals.get(subscription.endpoint)?.mayDefer()) return subscription;
      throw endpointUnavailable();
    }
    if (subscription && (removal === 'retry' || boundScope(hash) !== scope)) {
      const oldEndpoint = subscription.endpoint;
      // Never claim a legacy or foreign endpoint: an already sent POST could
      // commit after this enable. Retire it and verify native state instead.
      if ((await manager.getSubscription())?.endpoint !== oldEndpoint) continue;
      await retireSubscription(subscription, intent);
      subscription = await manager.getSubscription();
      checkIntent();
      if (subscription?.endpoint === oldEndpoint && (isRemoved(hash) || boundScope(hash) !== scope)) throw endpointUnavailable();
      hash = subscription && await fingerprint(subscription.endpoint);
    }
    let created = false;
    let postStarted = false;
    try {
      if (!subscription) {
        checkIntent();
        subscription = await manager.subscribe({
          userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        created = true;
        checkIntent();
        hash = await fingerprint(subscription.endpoint);
      }
      const { endpoint } = subscription;
      const checkEndpoint = () => {
        checkIntent();
        if (isRemoved(hash)) throw endpointUnavailable();
        const owner = boundScope(hash);
        if (owner !== scope && !(created && owner === null)) throw new BrowserSubscriptionChanged();
      };
      const prepareSend = async () => {
        const active = await manager.getSubscription();
        checkIntent();
        if (active?.endpoint !== endpoint && (!isRemoved(hash) || (!postStarted && active))) {
          throw new BrowserSubscriptionChanged();
        }
        checkEndpoint();
      };
      if (repair && !created) {
        await prepareSend();
        const status = await client('/push/subscriptions/status', {
          method: 'POST', auth: 'required', body: { endpoint }, prepareSend, beforeSend: checkEndpoint,
        });
        await prepareSend();
        if (status?.data?.subscribed) return subscription;
      }
      const keys = subscription.toJSON?.().keys;
      await client('/push/subscriptions', {
        method: 'POST', auth: 'required', body: { endpoint, keys: { p256dh: keys?.p256dh, auth: keys?.auth } },
        prepareSend, orderPushWrite: true,
        beforeSend: () => {
          checkEndpoint();
          // Keep the binding even on timeout, rejection, or tab close. The API
          // may still commit the POST and must never see a different scope use it.
          if (boundScope(hash) === null) window.localStorage.setItem(bindingKey(hash), scope);
          postStarted = true;
        },
      });
      await prepareSend();
      return subscription;
    } catch (error) {
      if (!(error instanceof BrowserSubscriptionChanged)) throw error;
    } finally {
      if (!isLatest(intent)) {
        if (postStarted) {
          if (!currentEnable) await removeStaleRegistration(intent, client, subscription.endpoint);
          else if (intent.accountUnchanged()) void repairLatestEnable();
        }
        if (created) await removeStaleBrowserSubscription(intent, subscription);
      }
    }
  }
  throw endpointUnavailable();
}

async function removeStaleBrowserSubscription(intent, subscription) {
  // Don't remove a non-cancellable subscribe that the current enable or a new
  // account may already be using. Validate again inside the dispatch lock.
  const guestUnchanged = captureGuest();
  const stillCurrent = () => (!currentEnable || !isLatest(currentEnable)) && (intent.accountUnchanged() || guestUnchanged());
  if (!stillCurrent()) return;
  try {
    await trackCleanup(pushGeneration, changed => removeInBrowser(subscription, { stillCurrent, changed }));
  } catch (error) {
    console.warn('[push] Could not remove stale browser subscription:', error);
  }
}

function repairLatestEnable() {
  const intent = currentEnable;
  if (!intent?.observed || !isLatest(intent)) return;
  intent.repairNeeded = true;
  intent.repair ??= intent.enable.then(async confirmed => {
    // Do not turn a failed or superseded foreground click into a background enable.
    if (!confirmed || !isLatest(intent)) { intent.repairNeeded = false; return; }
    while (intent.repairNeeded && isLatest(intent)) {
      intent.repairNeeded = false;
      if (Notification.permission !== 'granted') throw new Error('Notification permission was denied.');
      await writeSubscription(intent, intent.client, { repair: true });
    }
    if (isLatest(intent) && !hasRelevantCleanup()) intent.onRecovered?.();
  }, () => {}).catch(error => {
    if (!isLatest(intent)) return;
    currentEnable = null;
    intent.onRecoveryError?.(error);
    console.warn('[push] Could not restore notifications after late cleanup:', error);
  }).finally(() => {
    intent.repair = null;
    if (intent.repairNeeded && isLatest(intent)) return repairLatestEnable();
  });
  return intent.repair;
}

export async function subscribeToPush(options = {}) {
  if (!isPushSupported()) throw new Error('Browser notifications are not supported on this device.');
  if (currentEnable?.running && isLatest(currentEnable)) return currentEnable.enable;
  const client = requirePushApi();
  // Keep the bounded-wait behavior for a hung lookup or removal.
  pushGeneration += 1;
  const intent = { ...options, client, accountUnchanged: captureAccount(), running: true };
  currentEnable = intent;
  intent.enable = (async () => {
    try {
      const timedOut = await waitForPendingCleanup();
      if (!isLatest(intent)) return null;
      if (!client) throw new Error('Push notifications are currently unavailable.');
      if (timedOut) intent.onPendingUnsubscribeTimeout?.();
      const permission = await Notification.requestPermission();
      if (!isLatest(intent)) return null;
      if (permission !== 'granted') throw new Error('Notification permission was denied.');
      const subscription = await writeSubscription(intent, client);
      if (!isLatest(intent)) return null;
      if (subscription && timedOut && !hasRelevantCleanup() && !intent.repair) intent.onRecovered?.();
      return subscription;
    } catch (error) {
      if (!isLatest(intent)) return null;
      currentEnable = null;
      throw error;
    } finally {
      intent.running = false;
    }
  })();
  return intent.enable;
}

function disablePush({ signal, browserOnly = false, canRemove, withLock } = {}) {
  if (signal?.aborted || !isPushSupported() || (canRemove && !canRemove())) return Promise.resolve(false);
  const generation = ++pushGeneration;
  currentEnable = null;
  const accountUnchanged = captureAccount();
  const isSameScope = canRemove ?? accountUnchanged;
  const stillCurrent = () => generation === pushGeneration && !signal?.aborted && isSameScope();
  return trackCleanup(generation, async changed => {
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!stillCurrent()) return false;
      const subscription = await registration?.pushManager?.getSubscription();
      if (!stillCurrent() || !subscription) return false;
      const client = !browserOnly && requirePushApi();
      if (client) {
        try {
          await client('/push/subscriptions', {
            method: 'DELETE', auth: 'required', body: { endpoint: subscription.endpoint }, signal,
            beforeSend: () => { requireCurrent(() => stillCurrent() && accountUnchanged()); changed(); },
          });
        } catch (error) {
          if (error.name !== 'AbortError' && !signal?.aborted) {
            console.warn('[push] Failed to remove subscription from backend:', error);
          }
        }
      }
      // Recheck the initiating logout after the API call as well as after lookup:
      // a replacement account may already own the shared browser subscription.
      if (!stillCurrent()) return false;
      return await removeInBrowser(subscription, {
        stillCurrent, changed, withLock, mayDefer: canRemove ? undefined : accountUnchanged,
      });
    } catch (error) {
      if (!stillCurrent() || error.name === 'AbortError') return false;
      if (!browserOnly && !signal) throw error;
      console.warn('[push] Failed to unsubscribe:', error);
      return false;
    }
  });
}

// Browser-only: the session is already unauthenticated.
export function dropBrowserPushSubscription({ stillCurrent, withLock } = {}) {
  return disablePush({ browserOnly: true, canRemove: stillCurrent, withLock });
}

export function unsubscribeFromPush(options) {
  return disablePush(options);
}
