import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../src/lib/session.js';
import { createApi } from '../src/lib/client.js';
import { dropBrowserPushSubscription } from '../src/lib/push.js';

const baseUrl = '/api';
const key = `bookish:session:${baseUrl}`;
const lockOptions = { mode: 'exclusive' };
const json = (body, status = 200) => Response.json(body, { status });

function installPush(t, storage, serviceWorker) {
  for (const [name, value] of Object.entries({
    navigator: { serviceWorker },
    window: { PushManager: {}, Notification: {}, localStorage: storage, atob },
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
}

function environment({ beforeLogoutRequest, beforeLoginResponse, beforeRefreshResponse, accessTokenFor = () => 'test-access-token' } = {}) {
  const values = new Map();
  const storage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, value),
    removeItem: name => values.delete(name),
  };
  let tail = Promise.resolve();
  let recoveryTail = null;
  const locks = { request: (name, options, work) => {
    if (name === `${key}:logout-recovery`) {
      if (options.ifAvailable && recoveryTail) return Promise.resolve().then(() => work(null));
      const task = (recoveryTail ?? Promise.resolve()).then(() => {
        options.signal?.throwIfAborted();
        return work({ name });
      });
      const settled = task.catch(() => {}).finally(() => { if (recoveryTail === settled) recoveryTail = null; });
      recoveryTail = settled;
      return task;
    }
    assert.equal(name, key);
    assert.deepEqual(options, lockOptions);
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  } };
  const activeSessions = new Set();
  let cookie = null;
  let offline = false;
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/logout')) {
      if (offline) throw new TypeError('offline');
      await beforeLogoutRequest?.(options.signal);
      options.signal?.throwIfAborted();
      activeSessions.delete(cookie);
      cookie = null;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/login')) {
      cookie = JSON.parse(options.body).user;
      activeSessions.add(cookie);
      await beforeLoginResponse?.(cookie);
    }
    if (url.endsWith('/refresh')) {
      const response = await beforeRefreshResponse?.();
      if (response) return response;
    }
    if (!activeSessions.has(cookie)) return json({ error: { code: 'SESSION_EXPIRED' } }, 401);
    return json({ accessToken: accessTokenFor(cookie), expiresIn: 900, user: { id: cookie } });
  };
  return {
    activeSessions, calls, locks, storage,
    make: extra => createSession({ baseUrl, fetcher, locks, storage, ...extra }),
    flush: async () => {
      await Promise.resolve();
      await locks.request(key, lockOptions, () => {});
      await recoveryTail;
    },
    setOffline: value => { offline = value; },
    get cookie() { return cookie; },
    get logoutCalls() { return calls.filter(call => call.url.endsWith('/logout')); },
  };
}

async function abandonLogout(env) {
  let closed = false;
  const tab = env.make({ locks: { request: (name, options, work) =>
    env.locks.request(name, options, () => { if (!closed) return work(); }) } });
  await tab.authenticate('login', { user: 'first-reader' });
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  try {
    const pending = tab.logout();
    assert.equal(tab.getSnapshot().status, 'guest');
    assert.equal(env.logoutCalls.length, 0);
    // Web Locks drops a closed document's queued callbacks; localStorage and the cookie survive.
    closed = true;
    tab.destroy();
    held.resolve();
    await pending;
    assert.equal(env.cookie, 'first-reader');
    assert.equal(env.activeSessions.has('first-reader'), true);
  } finally {
    held.resolve();
    await blocking;
  }
}

test('reopening after a tab closed during queued logout revokes the surviving session', async () => {
  const env = environment();
  await abandonLogout(env);
  const first = env.make(), second = env.make();
  await Promise.all([first.initialize(), second.initialize()]);
  await env.flush();

  assert.equal(first.getSnapshot().status, 'guest');
  assert.equal(second.getSnapshot().status, 'guest');
  assert.equal((await first.credentials()).token, null);
  assert.equal(env.calls.some(call => call.url.endsWith('/refresh')), false);
  assert.equal(env.logoutCalls.length, 1, 'reopened tabs share one successful revocation');
  const [{ options }] = env.logoutCalls;
  assert.equal(options.credentials, 'include');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['X-Bookish-CSRF'], '1');
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.body, undefined);
  assert.equal(env.cookie, null);
  assert.equal(env.activeSessions.has('first-reader'), false);
});

test('first-time visitors restore normally without sending logout', async () => {
  const env = environment();
  const tab = env.make();
  await tab.initialize();
  assert.equal(tab.getSnapshot().status, 'guest');
  assert.deepEqual(env.calls.map(call => call.url), ['/api/auth/refresh']);
});

test('queued recovery does not revoke a newer login that acquires the lock first', async () => {
  const env = environment();
  await abandonLogout(env);
  const otherTab = env.make();
  // Synchronize the idle tab to the signed-out marker before its queued login.
  otherTab.captureAccount();
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  try {
    const login = otherTab.authenticate('login', { user: 'next-reader' });
    let pushCleanups = 0;
    const reopened = env.make({ onSignedOut: () => { pushCleanups += 1; } });
    const initialized = reopened.initialize();
    assert.equal(reopened.getSnapshot().status, 'guest', 'local sign-out does not wait for the lock');
    held.resolve();
    await login;
    await initialized;
    await env.flush();
    assert.equal(env.logoutCalls.length, 0);
    assert.equal(pushCleanups, 0, 'a superseded startup must not start browser cleanup');
    assert.equal(env.cookie, 'next-reader');
    assert.equal(env.activeSessions.has('next-reader'), true);
    assert.equal((await reopened.credentials()).userId, 'next-reader');
  } finally {
    held.resolve();
    await blocking;
  }
});

test('a late startup push lookup leaves another tab’s newer subscription intact', { timeout: 2000 }, async t => {
  const env = environment();
  await abandonLogout(env);
  const lookup = Promise.withResolvers();
  const started = Promise.withResolvers();
  let subscription;
  const serviceWorker = { getRegistration: () => {
    started.resolve();
    return lookup.promise;
  } };
  installPush(t, env.storage, serviceWorker);
  let cleanup;
  const reopened = env.make({ onSignedOut: options => { cleanup = dropBrowserPushSubscription(options); return cleanup; } });
  await reopened.initialize();
  await started.promise;
  await env.flush();

  const otherTab = env.make();
  otherTab.captureAccount();
  await otherTab.authenticate('login', { user: 'next-reader' });
  const nextEndpoint = { endpoint: 'https://push.example.test/next-reader', unsubscribe: async () => { subscription = null; } };
  subscription = nextEndpoint;
  lookup.resolve({ pushManager: { getSubscription: async () => subscription } });
  await cleanup;
  assert.equal(subscription, nextEndpoint);
  assert.equal(env.cookie, 'next-reader');
});

test('storage-event cleanup is not started while a newer login owns the auth lock', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const env = environment({ beforeLoginResponse: async reader => {
    if (reader !== 'next-reader') return;
    started.resolve();
    await release.promise;
  } });
  const source = env.make(), next = env.make();
  let storageChanged, cleanups = 0;
  const observer = env.make({
    listenStorage: handler => { storageChanged = handler; return () => {}; },
    onSignedOut: () => { cleanups += 1; },
  });
  t.after(() => { release.resolve(); source.destroy(); next.destroy(); observer.destroy(); });
  await source.authenticate('login', { user: 'first-reader' });
  await observer.initialize();
  await source.logout();
  const login = next.authenticate('login', { user: 'next-reader' });
  await started.promise;
  storageChanged({ key });
  assert.equal(observer.getSnapshot().status, 'guest');
  const whileLocked = cleanups;
  release.resolve();
  await login;
  await env.flush();

  assert.equal(whileLocked, 0);
  assert.equal(cleanups, 0);
  assert.equal((await observer.credentials()).userId, 'next-reader');
  assert.equal(env.cookie, 'next-reader');
});

test('refresh discovering a sign-out under the lock cannot remove a newer tab’s endpoint', { timeout: 2000 }, async t => {
  const env = environment();
  const source = env.make();
  await source.authenticate('login', { user: 'first-reader' });
  const lookup = Promise.withResolvers();
  const started = Promise.withResolvers();
  installPush(t, env.storage, { getRegistration: () => {
    started.resolve();
    return lookup.promise;
  } });
  let cleanup;
  const observer = env.make({ onSignedOut: options => { cleanup = dropBrowserPushSubscription(options); return cleanup; } });
  await observer.initialize();
  assert.equal(observer.getSnapshot().status, 'authenticated');
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  const refresh = observer.refresh((await observer.credentials()).token);
  const logout = source.logout();
  held.resolve();
  await blocking;
  assert.equal(await refresh, null);
  assert.equal(observer.getSnapshot().status, 'guest');
  await started.promise;
  await logout;

  const next = env.make();
  next.captureAccount();
  await next.authenticate('login', { user: 'next-reader' });
  const newer = { endpoint: 'https://push.example.test/newer' };
  let current = newer;
  newer.unsubscribe = async () => { current = null; };
  lookup.resolve({ pushManager: { getSubscription: async () => current } });
  await cleanup;
  assert.equal(current, newer);
  assert.equal(env.cookie, 'next-reader');
});

test('a guest observer still removes the old endpoint after a newer sign-out supersedes its lookup', { timeout: 2000 }, async t => {
  const env = environment();
  const source = env.make(), newer = env.make();
  await source.authenticate('login', { user: 'first-reader' });
  const lookup = Promise.withResolvers();
  const started = Promise.withResolvers();
  let removals = 0;
  let current = {
    endpoint: 'https://push.example.test/consecutive-sign-outs',
    unsubscribe: async () => { removals += 1; current = null; return true; },
  };
  const registration = { pushManager: { getSubscription: async () => current } };
  installPush(t, env.storage, { getRegistration: () => { started.resolve(); return lookup.promise; } });
  let storageChanged;
  const cleanups = [];
  const observer = env.make({
    listenStorage: handler => { storageChanged = handler; return () => {}; },
    onSignedOut: options => {
      const cleanup = dropBrowserPushSubscription(options);
      cleanups.push(cleanup);
      return cleanup;
    },
  });
  t.after(() => { observer.destroy(); lookup.resolve(registration); });
  await observer.initialize();
  assert.equal(observer.getSnapshot().status, 'authenticated');
  await source.logout();
  const previous = JSON.parse(env.storage.getItem(key));
  storageChanged({ key });
  await started.promise;
  assert.equal(observer.getSnapshot().status, 'guest');

  await newer.logout(); // This tab has no push cleanup hook.
  const latest = JSON.parse(env.storage.getItem(key));
  assert.notEqual(latest.id, previous.id);
  storageChanged({ key });
  storageChanged({ key });
  await env.flush();
  lookup.resolve(registration);
  await Promise.all(cleanups);

  assert.equal(current, null, 'the remaining sign-out cleanup must remove the old browser subscription');
  assert.equal(removals, 1);
  assert.deepEqual(JSON.parse(env.storage.getItem(key)), latest);
  assert.equal(observer.getSnapshot().status, 'guest');
});

async function assertPendingRemoval(t, mode) {
  const explicit = mode === 'explicit';
  const forced = mode === 'forced';
  const manual = mode === 'manual';
  const env = environment();
  if (!explicit && !forced && !manual) await abandonLogout(env);
  const explicitPush = explicit || manual ? await import(`../src/lib/push.js?tab=${mode}-pending`) : null;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const old = { endpoint: 'https://push.example.test/old', toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }) };
  const replacement = { ...old, endpoint: 'https://push.example.test/replacement' };
  let current = old;
  old.unsubscribe = async () => {
    started.resolve();
    await finish.promise;
    if (current === old) current = null;
    return true;
  };
  t.after(() => finish.resolve());
  const registration = { pushManager: {
    getSubscription: async () => current,
    subscribe: async () => current ?? (current = replacement),
  } };
  installPush(t, env.storage, { getRegistration: async () => registration, register: async () => registration });
  let cleanup;
  const recovering = env.make({
    beforeLogout: options => (cleanup = explicitPush.unsubscribeFromPush(options)),
    onSignedOut: options => (cleanup = dropBrowserPushSubscription(options)),
  });
  if (manual) {
    await recovering.authenticate('login', { user: 'first-reader' });
    explicitPush.configurePushClient(createApi({ baseUrl, session: recovering, fetcher: async () => new Response(null, { status: 204 }) }), recovering.captureAccount,
      { withLock: work => env.locks.request(key, lockOptions, work) });
    cleanup = explicitPush.unsubscribeFromPush();
    await started.promise;
  } else if (explicit) {
    explicitPush.configurePushClient(createApi({ baseUrl, session: recovering, fetcher: async () => new Response(null, { status: 204 }) }), recovering.captureAccount);
    await recovering.authenticate('login', { user: 'first-reader' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const logout = recovering.logout();
      await started.promise;
      t.mock.timers.tick(3000);
      await logout;
      assert.equal(recovering.getSnapshot().status, 'guest', 'native cleanup does not extend logout’s wait bound');
    } finally { t.mock.timers.reset(); }
  } else if (forced) {
    await recovering.authenticate('login', { user: 'first-reader' });
    const creds = await recovering.credentials();
    recovering.invalidate(creds.token);
    await started.promise;
  } else {
    await recovering.initialize();
    await started.promise;
  }
  await env.flush();
  recovering.destroy();

  const next = env.make();
  next.captureAccount();
  await next.authenticate('login', { user: 'next-reader' });
  const otherPush = await import(`../src/lib/push.js?tab=newer-${mode}`);
  const registered = new Map();
  otherPush.configurePushClient(createApi({ baseUrl, session: next, fetcher: async (url, { method, body }) => {
    if (url.endsWith('/public-key')) return json({ data: { publicKey: 'AQ' } });
    if (url.endsWith('/status')) return json({ data: { subscribed: true } });
    if (method === 'POST') registered.set(JSON.parse(body).endpoint, next.getSnapshot().user?.id);
    return new Response(null, { status: 204 });
  } }), next.captureAccount);

  try {
    const attempt = await otherPush.subscribeToPush().catch(error => error);
    assert.ok(attempt instanceof Error, 'enable must give a retryable failure, not reuse the endpoint being removed');
    assert.equal(registered.has(old.endpoint), false);
    assert.equal(await otherPush.getExistingSubscription(), null);
    assert.equal(await otherPush.checkSubscriptionStatus(old.endpoint), false);
  } finally {
    finish.resolve();
    await cleanup;
  }
  // A read already in flight may still return the just-deactivated endpoint.
  registration.pushManager.getSubscription = async () => old;
  assert.equal(await otherPush.getExistingSubscription(), null);
  registration.pushManager.getSubscription = async () => current;
  assert.equal(await otherPush.subscribeToPush(), replacement);
  assert.equal(current, replacement);
  assert.deepEqual([...registered], [[replacement.endpoint, 'next-reader']]);
}

for (const mode of ['recovered', 'explicit', 'forced', 'manual']) {
  test(`another tab cannot register an endpoint with ${mode} removal still pending`, { timeout: 2000 }, t => assertPendingRemoval(t, mode));
}

test('a stale native subscribe cannot compensate against an endpoint a newer account now owns', { timeout: 2000 }, async t => {
  const env = environment();
  const firstPush = await import('../src/lib/push.js?tab=stale-native-subscribe');
  const nextPush = await import('../src/lib/push.js?tab=after-stale-subscribe');
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let current = null, removals = 0;
  const registrations = new Map();
  const subscription = {
    endpoint: 'https://push.example.test/shared-native-subscribe',
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
    async unsubscribe() { removals += 1; current = null; return true; },
  };
  let attempts = 0;
  const registration = { pushManager: {
    getSubscription: async () => current,
    async subscribe() {
      if (++attempts === 1) { started.resolve(); await finish.promise; }
      return current ?? (current = subscription);
    },
  } };
  installPush(t, env.storage, { register: async () => registration });
  const make = push => {
    const tab = env.make();
    push.configurePushClient(createApi({ baseUrl, session: tab, fetcher: async (url, { method, body }) => {
      if (url.endsWith('/public-key')) return json({ data: { publicKey: 'AQ' } });
      if (method === 'POST') registrations.set(JSON.parse(body).endpoint, tab.getSnapshot().user.id);
      return new Response(null, { status: 204 });
    } }), tab.captureAccount, { withLock: work => env.locks.request(key, lockOptions, work) });
    t.after(() => tab.destroy());
    return tab;
  };
  const first = make(firstPush), next = make(nextPush);
  t.after(() => finish.resolve());
  await first.authenticate('login', { user: 'first-reader' });
  const enabling = firstPush.subscribeToPush();
  await started.promise;
  await next.authenticate('login', { user: 'next-reader' });
  assert.equal(await nextPush.subscribeToPush(), subscription);
  finish.resolve();

  assert.equal(await enabling, null);
  assert.equal(removals, 0);
  assert.equal(current, subscription);
  assert.deepEqual([...registrations], [[subscription.endpoint, 'next-reader']]);
  assert.equal(env.cookie, 'next-reader');
});

test('push registration waits for the ordering lock after credentials and rechecks at dispatch', { timeout: 2000 }, async t => {
  const env = environment();
  const removing = await import('../src/lib/push.js?tab=dispatch-lock-removing');
  const enabling = await import('../src/lib/push.js?tab=dispatch-lock-enabling');
  const credentials = Promise.withResolvers();
  const release = Promise.withResolvers();
  const removingQueued = Promise.withResolvers();
  const calls = [];
  const sub = {
    endpoint: 'https://push.example.test/dispatch-lock',
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
    async unsubscribe() { calls.push('native'); return true; },
  };
  const registration = { pushManager: { getSubscription: async () => sub } };
  installPush(t, env.storage, { register: async () => registration, getRegistration: async () => registration });
  const lockOwner = env.make();
  const next = env.make();
  await next.authenticate('login', { user: 'reader' });
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint))).toString('hex');
  env.storage.setItem(`bookish:push:bound-endpoint:${hash}`, next.captureAccount().scope);
  const blocker = env.locks.request(key, lockOptions, () => release.promise);
  t.after(() => { release.resolve(); next.destroy(); lockOwner.destroy(); });
  removing.configurePushClient(async () => {}, lockOwner.captureAccount, {
    withLock: work => {
      const request = env.locks.request(key, lockOptions, work);
      removingQueued.resolve();
      return request;
    },
  });
  const cleanup = removing.unsubscribeFromPush();
  // Give the old implementation a way to finish the test even though it does not queue native dispatch.
  await Promise.race([removingQueued.promise, cleanup]);
  enabling.configurePushClient(createApi({ baseUrl, session: {
    ...next,
    credentials: async options => {
      const result = await next.credentials(options);
      credentials.resolve();
      return result;
    },
  }, fetcher: async (url, { method }) => {
    if (url.endsWith('/public-key')) return json({ data: { publicKey: 'AQ' } });
    if (method === 'POST') calls.push('post');
    return new Response(null, { status: 204 });
  } }), next.captureAccount);
  const enable = enabling.subscribeToPush().catch(error => error);
  await credentials.promise;
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = [...calls];
  release.resolve();
  await Promise.all([blocker, cleanup]);

  assert.deepEqual(beforeRelease, [], 'neither native removal nor POST may dispatch outside the lock');
  assert.match((await enable)?.message ?? '', /removing this browser subscription/);
  assert.deepEqual(calls, ['native']);
});

test('a registration sent before another tab starts removal cannot report confirmed delivery afterward', { timeout: 2000 }, async t => {
  const env = environment();
  const removing = await import('../src/lib/push.js?tab=post-already-sent-remove');
  const enabling = await import('../src/lib/push.js?tab=post-already-sent-enable');
  const sent = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let current = {
    endpoint: 'https://push.example.test/post-already-sent',
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
    async unsubscribe() { current = null; return true; },
  };
  const registration = { pushManager: { getSubscription: async () => current } };
  installPush(t, env.storage, { register: async () => registration, getRegistration: async () => registration });
  const first = env.make(), next = env.make();
  t.after(() => { finish.resolve(); first.destroy(); next.destroy(); });
  await first.authenticate('login', { user: 'reader' });
  await next.initialize();
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(current.endpoint))).toString('hex');
  env.storage.setItem(`bookish:push:bound-endpoint:${hash}`, first.captureAccount().scope);
  removing.configurePushClient(createApi({ baseUrl, session: next, fetcher: async () => new Response(null, { status: 204 }) }), next.captureAccount,
    { withLock: next.withPushLock });
  enabling.configurePushClient(createApi({ baseUrl, session: first, fetcher: async url => {
    if (url.endsWith('/public-key')) return json({ data: { publicKey: 'AQ' } });
    sent.resolve();
    await finish.promise;
    return new Response(null, { status: 204 });
  } }), first.captureAccount);
  const enable = enabling.subscribeToPush().catch(error => error);
  await sent.promise;
  await removing.unsubscribeFromPush();
  finish.resolve();

  assert.match((await enable)?.message ?? '', /removing this browser subscription/);
  assert.equal(await enabling.getExistingSubscription(), null);
  assert.equal(env.cookie, 'reader');
});

for (const reason of ['timeout', 'destroy']) {
  test(`recovery ${reason} aborts the request before login can take the lock`, { timeout: 2000 }, async () => {
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const settle = Promise.withResolvers();
    const env = environment({ beforeLogoutRequest: signal => {
      signal?.addEventListener('abort', () => stopped.resolve(), { once: true });
      started.resolve(signal);
      return settle.promise;
    } });
    await abandonLogout(env);
    const reopened = env.make({ logoutRequestMs: reason === 'timeout' ? 20 : 1000 });
    try {
      await reopened.initialize();
      assert.equal(reopened.getSnapshot().status, 'guest');
      const signal = await started.promise;
      assert.ok(signal instanceof AbortSignal, 'recovery must send an abortable fetch');

      const otherTab = env.make();
      otherTab.captureAccount();
      const login = otherTab.authenticate('login', { user: 'next-reader' });
      if (reason === 'destroy') reopened.destroy();
      await stopped.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(env.cookie, 'first-reader', 'an abort notification alone must not release the lock');
      settle.resolve();
      assert.equal((await login).id, 'next-reader', 'login proceeds after the canceled fetch settles');
      assert.equal(env.cookie, 'next-reader');
      assert.equal(env.activeSessions.has('next-reader'), true);
    } finally {
      settle.resolve();
      reopened.destroy();
      await env.flush();
    }
  });
}

test('a reconnect during startup recovery retries once if the in-flight request fails', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const env = environment({ beforeLogoutRequest: async () => {
    if (env.logoutCalls.length !== 1) return;
    started.resolve();
    await finish.promise;
    throw new TypeError('the pre-reconnect request failed');
  } });
  await abandonLogout(env);
  let online;
  const tab = env.make({ listenOnline: handler => { online = handler; return () => {}; } });
  t.after(() => { finish.resolve(); tab.destroy(); });
  await tab.initialize();
  await started.promise;
  for (let i = 0; i < 3; i += 1) online();
  assert.equal(env.logoutCalls.length, 1, 'reconnect never starts a concurrent revocation');
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await env.flush();

  assert.equal(env.logoutCalls.length, 2, 'the burst triggers one follow-up without another event');
  assert.equal(env.activeSessions.has('first-reader'), false);
  assert.equal(env.cookie, null);
  assert.equal(tab.getSnapshot().status, 'guest');
  assert.equal(JSON.parse(env.storage.getItem(key)).logoutConfirmed, true);
});

test('online events while recovery is queued or in flight do not add attempts ahead of login', { timeout: 2000 }, async () => {
  const started = Promise.withResolvers();
  const env = environment({ beforeLogoutRequest: signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started.resolve();
  }) });
  await abandonLogout(env);
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  let online;
  let otherOnline;
  const recovering = env.make({ logoutRequestMs: 20, listenOnline: handler => { online = handler; return () => {}; } });
  const otherRecovery = env.make({ logoutRequestMs: 20, listenOnline: handler => { otherOnline = handler; return () => {}; } });
  try {
    await recovering.initialize();
    await otherRecovery.initialize();
    for (let i = 0; i < 3; i += 1) { online(); otherOnline(); }
    held.resolve();
    await blocking;
    await started.promise;
    for (let i = 0; i < 3; i += 1) { online(); otherOnline(); }

    const next = env.make();
    next.captureAccount();
    assert.equal((await next.authenticate('login', { user: 'next-reader' })).id, 'next-reader');
    assert.equal(env.logoutCalls.length, 1, 'login only waits for the one timed-out recovery');
    assert.equal(env.cookie, 'next-reader');
    assert.equal(env.activeSessions.has('next-reader'), true);
  } finally {
    held.resolve();
    recovering.destroy();
    otherRecovery.destroy();
    await env.flush();
  }
});

for (const rejection of ['push DELETE', 'revoked refresh']) {
  test(`explicit logout survives a 401 from ${rejection} during push cleanup`, { timeout: 2000 }, async t => {
    const revokedRefresh = rejection === 'revoked refresh';
    const trace = [];
    let intentAtDispatch;
    const intentKey = `${key}:logout-intent:login`;
    const env = environment({
      accessTokenFor: () => revokedRefresh ? `header.${btoa(JSON.stringify({ exp: 1 }))}.signature` : 'test-access-token',
      beforeRefreshResponse: () => {
        trace.push('refresh');
        return json({ error: { code: 'SESSION_EXPIRED' } }, 401);
      },
      beforeLogoutRequest: () => {
        trace.push('logout');
        intentAtDispatch = JSON.parse(env.storage.getItem(intentKey));
        if (revokedRefresh && env.logoutCalls.length === 1) throw new TypeError('offline during logout');
      },
    });
    const push = await import(`../src/lib/push.js?cleanup-401=${rejection}`);
    let current = {
      endpoint: 'https://push.example.test/cleanup-401',
      async unsubscribe() { trace.push('unsubscribe'); current = null; return true; },
    };
    installPush(t, env.storage, { getRegistration: async () => ({ pushManager: { getSubscription: async () => current } }) });
    let forcedCleanups = 0;
    const ids = ['login', 'logout'];
    const tab = env.make({
      makeId: () => ids.shift(),
      beforeLogout: push.unsubscribeFromPush,
      onSignedOut: options => { forcedCleanups += 1; return push.dropBrowserPushSubscription(options); },
    });
    t.after(() => tab.destroy());
    t.mock.method(console, 'warn', () => {});
    const api = createApi({ baseUrl, session: tab, fetcher: async (url, { method }) => {
      trace.push(`${method} ${url}`);
      return json({ error: { code: 'INVALID_TOKEN' } }, 401);
    } });
    push.configurePushClient(api, tab.captureAccount, { withLock: tab.withPushLock, captureGuest: tab.captureGuest });

    await tab.authenticate('login', { user: 'first-reader' });
    const error = await tab.logout().catch(failure => failure);
    assert.deepEqual(trace, [revokedRefresh ? 'refresh' : 'DELETE /api/push/subscriptions', 'unsubscribe', 'logout']);
    assert.equal(current, null, 'the browser endpoint is removed even without a successful DELETE');
    assert.equal(forcedCleanups, 0, 'the explicit cleanup owns native removal');
    assert.equal(tab.getSnapshot().status, 'guest');
    assert.equal((await tab.credentials()).token, null);
    assert.deepEqual(intentAtDispatch, { id: 'logout', signedOut: true });

    if (revokedRefresh) {
      assert.equal(error?.code, 'LOGOUT_UNCONFIRMED');
      assert.equal(error.cause.message, 'offline during logout');
      assert.deepEqual(JSON.parse(env.storage.getItem(key)), { id: 'login', signedOut: false });
      assert.equal(env.cookie, 'first-reader', 'an unconfirmed logout still needs cookie revocation');
      tab.destroy();
      const reopened = env.make();
      t.after(() => reopened.destroy());
      await reopened.initialize();
      assert.equal(reopened.getSnapshot().status, 'guest');
      await env.flush();
    } else assert.equal(error, undefined);

    assert.equal(env.logoutCalls.length, revokedRefresh ? 2 : 1);
    assert.equal(env.cookie, null);
    assert.equal(env.activeSessions.has('first-reader'), false);
    assert.deepEqual(JSON.parse(env.storage.getItem(key)), { id: 'logout', signedOut: true, logoutConfirmed: true, accountMarker: 'login' });
  });
}

test('a late explicit logout lookup cannot revoke another tab’s new login or remove its endpoint', { timeout: 2000 }, async t => {
  const env = environment();
  const firstPush = await import('../src/lib/push.js?tab=slow-logout');
  const secondPush = await import('../src/lib/push.js?tab=next-login');
  const lookup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const registered = new Map();
  const removed = [];
  const subscription = name => ({
    endpoint: `https://push.example.test/${name}`,
    toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
    unsubscribe: async function () {
      removed.push(this.endpoint);
      if (current === this) current = null;
      return true;
    },
  });
  const old = subscription('first-logout');
  const replacement = subscription('next-login');
  let current = old;
  registered.set(old.endpoint, 'first-reader');
  const registration = { pushManager: {
    getSubscription: async () => current,
    subscribe: async () => (current = replacement),
  } };
  let firstLookup = true;
  installPush(t, env.storage, {
    getRegistration: async () => {
      if (!firstLookup) return registration;
      firstLookup = false;
      started.resolve();
      return lookup.promise;
    },
    register: async () => registration,
  });
  const makeTab = push => {
    const tab = env.make({ beforeLogout: push.unsubscribeFromPush });
    push.configurePushClient(async (path, { method, body, beforeSend } = {}) => {
      beforeSend?.();
      if (path === '/push/public-key') return { data: { publicKey: 'AQ' } };
      if (method === 'POST') registered.set(body.endpoint, tab.getSnapshot().user?.id);
      if (method === 'DELETE') registered.delete(body.endpoint);
    }, tab.captureAccount);
    t.after(() => tab.destroy());
    return tab;
  };
  const first = makeTab(firstPush), second = makeTab(secondPush);
  await first.authenticate('login', { user: 'first-reader' });
  await second.initialize();
  const slowLogout = first.logout();
  try {
    await started.promise;
    await second.logout();
    assert.equal((await second.authenticate('login', { user: 'next-reader' })).id, 'next-reader');
    assert.equal(await secondPush.subscribeToPush(), replacement);
    const latestMarker = env.storage.getItem(key);
    lookup.resolve(registration);
    await slowLogout;

    assert.deepEqual({
      marker: env.storage.getItem(key), cookie: env.cookie, logoutCalls: env.logoutCalls.length,
      browserEndpoint: current?.endpoint, removed, registered: [...registered],
    }, {
      marker: latestMarker, cookie: 'next-reader', logoutCalls: 1,
      browserEndpoint: replacement.endpoint, removed: [old.endpoint], registered: [[replacement.endpoint, 'next-reader']],
    });
    assert.equal((await second.credentials()).userId, 'next-reader');
  } finally {
    lookup.resolve(registration);
    await slowLogout;
  }
});

test('a queued explicit logout skips revocation after a newer login, even for the same reader', async () => {
  const env = environment();
  const first = env.make(), second = env.make();
  await first.authenticate('login', { user: 'first-reader' });
  const oldScope = first.captureAccount().scope;
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  try {
    const login = second.authenticate('login', { user: 'first-reader' });
    const logout = first.logout();
    held.resolve();
    assert.equal((await login).id, 'first-reader');
    assert.notEqual(second.captureAccount().scope, oldScope);
    await logout;
    assert.equal(env.logoutCalls.length, 0);
    assert.equal(env.cookie, 'first-reader');
    assert.equal(env.activeSessions.has('first-reader'), true);
  } finally {
    held.resolve();
    await blocking;
    first.destroy();
    second.destroy();
  }
});

test('a queued logout revokes the newest pending sign-out when its originating tab closes', async () => {
  const env = environment();
  const firstIds = ['first-login', 'first-logout'];
  const first = env.make({ makeId: () => firstIds.shift() });
  let closed = false;
  const second = env.make({ makeId: () => 'second-logout', locks: { request: (name, options, work) =>
    env.locks.request(name, options, () => { if (!closed) return work(); }) } });
  await first.authenticate('login', { user: 'first-reader' });
  const held = Promise.withResolvers();
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  try {
    const firstLogout = first.logout();
    assert.equal((await first.credentials()).marker, 'first-logout');
    const secondLogout = second.logout();
    assert.equal((await first.credentials()).marker, 'second-logout', 'other tabs observe the newest durable sign-out intent');
    assert.equal(first.getSnapshot().status, 'guest');
    assert.equal(second.getSnapshot().status, 'guest');
    assert.deepEqual(JSON.parse(env.storage.getItem(key)), { id: 'first-login', signedOut: false });
    closed = true;
    second.destroy();
    held.resolve();
    await Promise.all([firstLogout, secondLogout]);

    assert.equal(env.logoutCalls.length, 1, 'the remaining tab must actually revoke before reporting success');
    assert.equal(env.activeSessions.has('first-reader'), false);
    assert.equal(env.cookie, null);
    assert.deepEqual(JSON.parse(env.storage.getItem(key)), { id: 'second-logout', signedOut: true, logoutConfirmed: true, accountMarker: 'first-login' });
  } finally {
    held.resolve();
    await blocking;
  }
});

test('a successful request confirms only the sign-out it dispatched, not a newer intent', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const env = environment({ beforeLogoutRequest: async () => {
    if (env.logoutCalls.length !== 1) return;
    started.resolve();
    await finish.promise;
  } });
  const first = env.make();
  let closed = false;
  const second = env.make({ makeId: () => 'newer-intent', locks: { request: (name, options, work) =>
    env.locks.request(name, options, lock => { if (!closed) return work(lock); }) } });
  t.after(() => { finish.resolve(); first.destroy(); second.destroy(); });
  await first.authenticate('login', { user: 'first-reader' });
  const account = env.storage.getItem(key);
  const earlier = first.logout();
  await started.promise;
  assert.equal(first.getSnapshot().status, 'guest');
  assert.equal(env.storage.getItem(key), account, 'a pending local intent is not a server-confirmed marker');
  const unconfirmed = assert.rejects(earlier, { code: 'LOGOUT_UNCONFIRMED' });
  const latest = second.logout();
  closed = true;
  second.destroy();
  finish.resolve();
  await Promise.all([unconfirmed, latest]);

  assert.equal(first.getSnapshot().logoutError, null, 'the older 204 does not warn for the newer intent');
  assert.equal(env.logoutCalls.length, 1);
  assert.equal(env.cookie, null);
  const reopened = env.make();
  t.after(() => reopened.destroy());
  await reopened.initialize();
  await env.flush();
  assert.equal(env.logoutCalls.length, 2, 'the newer intent remains retryable after the earlier 204');
  const marker = JSON.parse(env.storage.getItem(key));
  assert.equal(marker.id, 'newer-intent');
  assert.equal(marker.logoutConfirmed, true);
  assert.equal(reopened.getSnapshot().status, 'guest');
});

for (const outcome of ['success', 'failure']) {
  test(`a late logout ${outcome} only reports an actual unconfirmed revocation`, { timeout: 2000 }, async t => {
    const request = Promise.withResolvers();
    const env = environment({ beforeLogoutRequest: () => request.promise });
    const tab = env.make({ logoutLockWaitMs: 0 });
    t.after(() => { request.resolve(); tab.destroy(); });
    await tab.authenticate('login', { user: 'first-reader' });
    await tab.logout();
    assert.equal(tab.getSnapshot().status, 'guest');
    assert.equal(tab.getSnapshot().logoutError ?? null, null);
    assert.equal(env.logoutCalls.length, 1);
    assert.equal(env.cookie, 'first-reader');

    if (outcome === 'failure') request.reject(new TypeError('offline'));
    else request.resolve();
    await env.flush();
    assert.equal(tab.getSnapshot().logoutError?.code ?? null, outcome === 'failure' ? 'LOGOUT_UNCONFIRMED' : null);
    assert.equal(env.cookie, outcome === 'failure' ? 'first-reader' : null);
    if (outcome === 'failure') {
      await tab.authenticate('login', { user: 'first-reader' });
      assert.equal(tab.getSnapshot().status, 'authenticated');
      assert.equal(tab.getSnapshot().logoutError, null, 'even a new login by the same reader clears the old warning');
    }
  });
}

test('a stale late failure cannot warn for a newer logout intent in the same login scope', { timeout: 2000 }, async t => {
  const request = Promise.withResolvers();
  const env = environment({ beforeLogoutRequest: () => request.promise });
  const first = env.make({ logoutLockWaitMs: 0 }), next = env.make({ logoutLockWaitMs: 0 });
  t.after(() => { request.resolve(); first.destroy(); next.destroy(); });
  await first.authenticate('login', { user: 'first-reader' });
  await first.logout();
  await next.logout();
  // The first tab is still guest and has received no storage events.
  request.reject(new TypeError('offline'));
  await env.flush();
  assert.equal(env.logoutCalls.length, 2);
  assert.equal(first.getSnapshot().status, 'guest');
  assert.equal(first.getSnapshot().logoutError ?? null, null);
  assert.equal(next.getSnapshot().logoutError?.code, 'LOGOUT_UNCONFIRMED');
});

test('an adopted logout intent warns only in its owner tab until cross-tab recovery confirms it', { timeout: 2000 }, async t => {
  const cleanup = Promise.withResolvers(), started = Promise.withResolvers();
  const env = environment();
  let storageChanged;
  const owner = env.make({ logoutLockWaitMs: 0, listenStorage: handler => { storageChanged = handler; return () => {}; } });
  const other = env.make({ logoutLockWaitMs: 0, beforeLogout: () => { started.resolve(); return cleanup.promise; } });
  const held = Promise.withResolvers();
  t.after(() => { held.resolve(); cleanup.resolve(); owner.destroy(); other.destroy(); });
  await owner.authenticate('login', { user: 'first-reader' });
  await other.initialize();
  const adopting = other.logout();
  await started.promise;
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  await owner.logout();
  cleanup.resolve();
  await adopting;
  env.setOffline(true);
  held.resolve();
  await blocking;
  await env.flush();
  assert.equal(env.logoutCalls.length, 2);
  assert.equal(owner.getSnapshot().logoutError?.code, 'LOGOUT_UNCONFIRMED');
  assert.equal(other.getSnapshot().logoutError ?? null, null);

  let reconnect;
  const recovery = env.make({ listenOnline: handler => { reconnect = handler; return () => {}; } });
  t.after(() => recovery.destroy());
  const notice = owner.getSnapshot().logoutError;
  await recovery.initialize();
  await env.flush();
  assert.equal(env.logoutCalls.length, 3);
  assert.equal(recovery.getSnapshot().logoutError ?? null, null);
  assert.equal(owner.getSnapshot().logoutError, notice, 'a failed recovery does not repeat the notice');
  env.setOffline(false);
  reconnect();
  await env.flush();
  storageChanged({ key });
  assert.equal(env.logoutCalls.length, 4);
  assert.equal(env.cookie, null);
  assert.equal(owner.getSnapshot().status, 'guest');
  assert.equal(owner.getSnapshot().logoutError ?? null, null);
});

test('an offline reopen stays guest and a reconnect retries revocation', async () => {
  const env = environment();
  await abandonLogout(env);
  env.setOffline(true);
  let online;
  const tab = env.make({ listenOnline: handler => { online = handler; return () => { online = null; }; } });
  await tab.initialize();
  await env.flush();
  assert.equal(tab.getSnapshot().status, 'guest');
  assert.equal(tab.getSnapshot().error, null);
  assert.equal(env.logoutCalls.length, 1);
  assert.equal(env.activeSessions.has('first-reader'), true);

  env.setOffline(false);
  online();
  await env.flush();
  assert.equal(env.logoutCalls.length, 2);
  assert.equal(env.activeSessions.has('first-reader'), false);
  assert.equal((await tab.credentials()).token, null);
  online();
  await env.flush();
  assert.equal(env.logoutCalls.length, 2, 'a confirmed logout is not retried on later reconnects');
  tab.destroy();
  assert.equal(online, null);
});

test('an older logout stays local while another tab holds the auth lock for login', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const env = environment({ beforeLoginResponse: async reader => {
    if (reader !== 'next-reader') return;
    started.resolve();
    await finish.promise;
  } });
  const first = env.make(), next = env.make();
  t.after(() => { finish.resolve(); first.destroy(); next.destroy(); });
  await first.authenticate('login', { user: 'first-reader' });
  await next.initialize();
  const previous = env.storage.getItem(key);
  const login = next.authenticate('login', { user: 'next-reader' });
  await started.promise;
  const logout = first.logout();
  try {
    assert.equal(first.getSnapshot().status, 'guest', 'local sign-out is immediate');
    assert.equal(env.storage.getItem(key), previous, 'an older logout cannot publish while login is in flight');
  } finally {
    finish.resolve();
    await Promise.allSettled([login, logout]);
  }
  assert.equal((await login)?.id, 'next-reader');
  assert.equal((await next.credentials()).userId, 'next-reader');
  assert.equal(JSON.parse(env.storage.getItem(key)).signedOut, false);
  assert.equal(env.cookie, 'next-reader');
  assert.equal(env.logoutCalls.length, 0);
});

for (const failure of ['network', 'server']) {
  test(`a late refresh ${failure} failure cannot overwrite an observed sign-out or block cleanup`, { timeout: 2000 }, async t => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let deferRefresh = false;
    const env = environment({ beforeRefreshResponse: async () => {
      if (!deferRefresh) return;
      started.resolve();
      await finish.promise;
      if (failure === 'network') throw new TypeError('offline');
      return json({ error: { code: 'SERVER_ERROR' } }, 503);
    } });
    const source = env.make();
    await source.authenticate('login', { user: 'first-reader' });
    let storageChanged;
    let cleanup;
    let removed = 0;
    let current = {
      endpoint: `https://push.example.test/late-refresh-${failure}`,
      async unsubscribe() { removed += 1; current = null; return true; },
    };
    installPush(t, env.storage, { getRegistration: async () => ({ pushManager: { getSubscription: async () => current } }) });
    const observer = env.make({
      listenStorage: handler => { storageChanged = handler; return () => {}; },
      onSignedOut: options => (cleanup = dropBrowserPushSubscription(options)),
    });
    t.after(() => { finish.resolve(); observer.destroy(); source.destroy(); });
    await observer.initialize();
    const statuses = [];
    observer.subscribe(() => statuses.push(observer.getSnapshot().status));
    deferRefresh = true;
    const refresh = observer.refresh((await observer.credentials()).token).catch(error => error);
    await started.promise;
    const published = [];
    const { setItem } = env.storage;
    env.storage.setItem = (name, value) => { setItem(name, value); published.push(name); };
    const logout = source.logout();
    for (const name of published) storageChanged({ key: name });
    assert.equal(observer.getSnapshot().status, 'guest');
    finish.resolve();
    const result = await refresh;
    await logout;
    await cleanup;
    assert.deepEqual({ result, statuses: [...new Set(statuses)], removed, current }, {
      result: null, statuses: ['guest'], removed: 1, current: null,
    });
    assert.equal(observer.getSnapshot().error, null);
  });
}

for (const outcome of ['success', 'network', 'server']) {
  test(`refresh ${outcome} cannot undo a same-tab invalidation with an unchanged stored marker`, { timeout: 2000 }, async t => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const env = environment({ beforeRefreshResponse: async () => {
      started.resolve();
      await finish.promise;
      if (outcome === 'network') throw new TypeError('offline');
      if (outcome === 'server') return json({ error: { code: 'SERVER_ERROR' } }, 503);
    } });
    let cleanups = 0;
    const tab = env.make({ onSignedOut: () => { cleanups += 1; } });
    t.after(() => { finish.resolve(); tab.destroy(); });
    await tab.authenticate('login', { user: 'first-reader' });
    const previous = env.storage.getItem(key);
    const refresh = tab.refresh('test-access-token').catch(error => error);
    await started.promise;
    tab.invalidate('test-access-token');
    assert.equal(tab.getSnapshot().status, 'guest');
    finish.resolve();

    assert.equal(await refresh, null);
    assert.equal(tab.getSnapshot().status, 'guest');
    assert.equal((await tab.credentials()).token, null);
    assert.equal(cleanups, 1);
    assert.equal(env.storage.getItem(key), previous);
    assert.equal(env.calls.some(call => call.url.endsWith('/me')), false);
  });
}

for (const timing of ['before', 'after']) test(`storage read failure ${timing} push cleanup drops local credentials`, async () => {
  const env = environment();
  const read = env.storage.getItem;
  const blockReads = () => { env.storage.getItem = () => { throw new Error('Storage unavailable'); }; };
  const tab = env.make({ beforeLogout: timing === 'after' ? blockReads : undefined });
  await tab.authenticate('login', { user: 'first-reader' });
  if (timing === 'before') blockReads();
  await assert.rejects(tab.logout(), { code: 'LOGOUT_UNCONFIRMED' });
  env.storage.getItem = read;

  assert.equal(tab.getSnapshot().status, 'guest');
  assert.equal((await tab.credentials()).token, null);
  assert.equal(env.logoutCalls.length, 0);
});

test('a reconnect seen only by a contender tab triggers one follow-up to the owner’s failed attempt', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const env = environment({ beforeLogoutRequest: async () => {
    if (env.logoutCalls.length !== 1) return;
    started.resolve();
    await finish.promise;
    throw new TypeError('the pre-reconnect request failed');
  } });
  await abandonLogout(env);
  const owner = env.make();
  let online;
  const contender = env.make({ listenOnline: handler => { online = handler; return () => {}; } });
  t.after(() => { finish.resolve(); owner.destroy(); contender.destroy(); });
  await owner.initialize();
  await started.promise;
  await contender.initialize();
  for (let i = 0; i < 3; i += 1) online();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.logoutCalls.length, 1, 'the contender must not start a parallel request');
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await env.flush();
  assert.equal(env.logoutCalls.length, 2);
  assert.equal(env.activeSessions.has('first-reader'), false);
  assert.equal(JSON.parse(env.storage.getItem(key)).logoutConfirmed, true);
});

for (const trigger of ['refresh', 'api']) {
  test(`late forced sign-out cleanup after ${trigger} 401 cannot remove a newer account’s endpoint`, { timeout: 2000 }, async t => {
    const env = environment({ beforeRefreshResponse: () => json({ error: { code: 'SESSION_EXPIRED' } }, 401) });
    const firstPush = await import(`../src/lib/push.js?tab=forced-${trigger}`);
    const secondPush = await import(`../src/lib/push.js?tab=after-forced-${trigger}`);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let cleanup, current;
    let removed = 0;
    const registration = { pushManager: {
      getSubscription: async () => current,
      subscribe: async () => (current = {
        endpoint: `https://push.example.test/forced-${trigger}-replacement`,
        toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
        async unsubscribe() { removed += 1; current = null; return true; },
      }),
    } };
    installPush(t, env.storage, {
      getRegistration: () => { started.resolve(); return finish.promise; },
      register: async () => registration,
    });
    const first = env.make({ onSignedOut: options => (cleanup = firstPush.dropBrowserPushSubscription(options)) });
    const next = env.make();
    t.after(() => { finish.resolve(registration); first.destroy(); next.destroy(); });
    await first.authenticate('login', { user: 'first-reader' });
    const { token } = await first.credentials();
    if (trigger === 'api') {
      const api = createApi({ baseUrl, session: first, fetcher: async () => json({ error: { code: 'SESSION_EXPIRED' } }, 401) });
      await assert.rejects(api('/books'), { status: 401 });
    } else assert.equal(await first.refresh(token), null);
    await started.promise;
    next.captureAccount();
    await next.authenticate('login', { user: 'next-reader' });
    const registered = [];
    secondPush.configurePushClient(async (path, { beforeSend, body }) => {
      await beforeSend?.();
      if (path === '/push/public-key') return { data: { publicKey: 'AQ' } };
      registered.push([body.endpoint, next.getSnapshot().user?.id]);
    }, next.captureAccount);
    const replacement = await secondPush.subscribeToPush();
    finish.resolve(registration);
    await cleanup;
    assert.equal(removed, 0);
    assert.equal(current, replacement);
    assert.deepEqual(registered, [[replacement.endpoint, 'next-reader']]);
    assert.equal(env.cookie, 'next-reader');
  });
}

for (const mode of ['in-flight POST', 'legacy in-flight POST', 'browser retains retired endpoint', 'browser reissues retired endpoint', 'legacy retirement timeout', 'replacement during credentials']) {
  test(`push endpoint isolation: ${mode}`, { timeout: 3000 }, async t => {
    const env = environment({ accessTokenFor: actor => `test-token-${actor}` });
    const [pushA, pushB] = await Promise.all(['a', 'b'].map(tab => import(`../src/lib/push.js?isolation=${mode}-${tab}`)));
    const first = env.make(), next = env.make();
    const sentA = Promise.withResolvers(), releaseA = Promise.withResolvers();
    const inFlight = mode.endsWith('in-flight POST');
    const credentialsStarted = Promise.withResolvers(), releaseCredentials = Promise.withResolvers();
    const retirementStarted = Promise.withResolvers(), releaseRetirement = Promise.withResolvers();
    t.after(() => { releaseA.resolve(); releaseCredentials.resolve(); releaseRetirement.resolve(); first.destroy(); next.destroy(); });
    const sent = [], records = new Map(), removed = [];
    let current, seq = 0;
    function subscription() {
      const sub = {
        endpoint: `https://push.example.test/isolation-${++seq}`,
        toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
        async unsubscribe() {
          removed.push(sub.endpoint);
          if (mode === 'legacy retirement timeout') { retirementStarted.resolve(); await releaseRetirement.promise; }
          if (current === sub && mode !== 'browser retains retired endpoint') current = null;
          return true;
        },
      };
      return sub;
    }
    const registration = { pushManager: {
      getSubscription: async () => current ?? null,
      subscribe: async () => current ?? (current = mode === 'browser reissues retired endpoint' ? retired : subscription()),
    } };
    let retired;
    installPush(t, env.storage, { register: async () => registration, getRegistration: async () => registration });
    let pauseCredentials = false;
    const makeClient = (session, actor) => createApi({
      baseUrl,
      session: { ...session, credentials: async options => {
        const credentials = await session.credentials(options);
        if (pauseCredentials) { credentialsStarted.resolve(); await releaseCredentials.promise; }
        return credentials;
      } },
      fetcher: async (url, { method, body, headers }) => {
        if (url.endsWith('/public-key')) return json({ data: { publicKey: 'AQ' } });
        assert.equal(method, 'POST');
        assert.equal(headers.Authorization, `Bearer test-token-${actor}`);
        const { endpoint } = JSON.parse(body);
        sent.push([endpoint, actor]);
        if (actor === 'a' && inFlight) { sentA.resolve(); await releaseA.promise; }
        records.set(endpoint, actor); // Same endpoint-keyed upsert as the real API.
        return new Response(null, { status: 204 });
      },
    });
    const clientA = makeClient(first, 'a');
    pushA.configurePushClient(clientA, first.captureAccount, { withLock: first.withPushLock });
    pushB.configurePushClient(makeClient(next, 'b'), next.captureAccount, { withLock: next.withPushLock });
    let enablingA;
    if (inFlight) {
      await first.authenticate('login', { user: 'a' });
      if (mode === 'legacy in-flight POST') {
        current = subscription();
        enablingA = clientA('/push/subscriptions', { auth: 'required', method: 'POST', body: { endpoint: current.endpoint } });
      } else enablingA = pushA.subscribeToPush();
      void enablingA.catch(() => {});
      await sentA.promise;
      const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(current.endpoint))).toString('hex');
      assert.equal(env.storage.getItem(`bookish:push:bound-endpoint:${hash}`), mode === 'legacy in-flight POST' ? null : first.captureAccount().scope);
    } else if (mode !== 'replacement during credentials') current = subscription();
    await next.authenticate('login', { user: 'b' });
    if (mode === 'replacement during credentials') {
      pauseCredentials = true;
      const enabling = pushB.subscribeToPush();
      void enabling.catch(() => {});
      await credentialsStarted.promise;
      const old = current;
      await old.unsubscribe();
      pauseCredentials = false;
      releaseCredentials.resolve();
      const replacement = await enabling;
      assert.notEqual(replacement.endpoint, old.endpoint);
      assert.deepEqual(sent, [[replacement.endpoint, 'b']]);
      assert.equal(current, replacement);
      return;
    }
    const old = current;
    retired = old;
    if (mode === 'legacy retirement timeout') {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const attempt = pushB.subscribeToPush().catch(error => error);
      await retirementStarted.promise;
      t.mock.timers.tick(5000);
      assert.match((await attempt)?.message ?? '', /try enabling notifications again/);
      assert.deepEqual(sent, []);
      releaseRetirement.resolve();
      await env.flush();
      assert.equal(current, null);
      const replacement = await pushB.subscribeToPush();
      assert.notEqual(replacement.endpoint, old.endpoint);
      assert.deepEqual(sent, [[replacement.endpoint, 'b']]);
      return;
    }
    if (mode === 'browser retains retired endpoint' || mode === 'browser reissues retired endpoint') {
      await assert.rejects(pushB.subscribeToPush());
      assert.equal(current, old);
      assert.deepEqual(removed, [old.endpoint]);
      assert.deepEqual(sent, []);
      return;
    }
    const replacement = await pushB.subscribeToPush();
    assert.notEqual(replacement.endpoint, old.endpoint);
    assert.deepEqual(removed, [old.endpoint]);
    assert.equal(records.get(replacement.endpoint), 'b');
    releaseA.resolve();
    if (enablingA) {
      if (mode === 'legacy in-flight POST') await assert.rejects(enablingA, { code: 'SESSION_CHANGED' });
      else assert.equal(await enablingA, null);
      assert.equal(records.get(old.endpoint), 'a', 'the old request can still commit, but only to the retired endpoint');
    }
    assert.equal(records.get(current.endpoint), 'b');
    assert.deepEqual(sent.filter(([, actor]) => actor === 'b'), [[replacement.endpoint, 'b']]);
  });
}

test('slow explicit logout adopts another tab’s pending intent in the same login scope', { timeout: 2000 }, async t => {
  const cleanup = Promise.withResolvers(), started = Promise.withResolvers();
  const env = environment();
  const older = env.make({ beforeLogout: () => { started.resolve(); return cleanup.promise; } });
  let closed = false;
  const other = env.make({ locks: { request: (name, options, work) =>
    env.locks.request(name, options, lock => { if (!closed) return work(lock); }) } });
  const held = Promise.withResolvers();
  t.after(() => { cleanup.resolve(); held.resolve(); older.destroy(); other.destroy(); });
  await older.authenticate('login', { user: 'first-reader' });
  await other.initialize();
  const olderLogout = older.logout();
  await started.promise;
  const blocking = env.locks.request(key, lockOptions, () => held.promise);
  const otherLogout = other.logout();
  closed = true;
  other.destroy();
  cleanup.resolve();
  held.resolve();
  await Promise.all([blocking, olderLogout, otherLogout]);
  assert.equal(older.getSnapshot().status, 'guest');
  assert.equal(env.logoutCalls.length, 1);
  assert.equal(env.cookie, null);
  assert.equal(JSON.parse(env.storage.getItem(key)).logoutConfirmed, true);
});

for (const outcome of ['success', '401', 'network', '503']) {
  test(`refresh automatically restores the new login generation after a stale ${outcome}`, { timeout: 2000 }, async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let pause = false;
    const env = environment({ beforeRefreshResponse: async () => {
      if (!pause) return;
      pause = false;
      const stale = json({ accessToken: 'stale-token', expiresIn: 900, user: { id: 'first-reader' } });
      started.resolve();
      await release.promise;
      if (outcome === 'network') throw new TypeError('offline');
      return outcome === 'success' ? stale : json({ error: { code: 'STALE' } }, Number(outcome));
    } });
    const first = env.make();
    let changed;
    const observer = env.make({ listenStorage: handler => { changed = handler; return () => {}; } });
    t.after(() => { release.resolve(); first.destroy(); observer.destroy(); });
    await first.authenticate('login', { user: 'first-reader' });
    await observer.initialize();
    pause = true;
    const old = observer.refresh((await observer.credentials()).token);
    void old.catch(() => {});
    await started.promise;
    // Observe an already published login while a refresh completion is still
    // running in this observer. No later API call or second event may fix it.
    env.storage.setItem(key, JSON.stringify({ id: 'new-login-same-user', signedOut: false }));
    changed({ key });
    release.resolve();
    assert.equal(await old, null);
    await env.flush();
    assert.equal(observer.getSnapshot().status, 'authenticated');
    assert.equal(observer.getSnapshot().user.id, 'first-reader');
    assert.equal(observer.getSnapshot().error, null);
    assert.equal(env.calls.filter(call => call.url.endsWith('/refresh')).length, 3);
  });
}

test('a reconnect waiter survives a closed recovery owner that never runs finally', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers(), released = Promise.withResolvers();
  const recoveryLock = `${key}:logout-recovery`;
  const env = environment({ beforeLogoutRequest: async () => {
    if (env.logoutCalls.length !== 1) return;
    started.resolve();
    await released.promise;
    throw new TypeError('the owner closed before the request finished');
  } });
  await abandonLogout(env);
  const owner = env.make({ locks: { request(name, options, work) {
    const result = env.locks.request(name, options, work);
    if (name !== recoveryLock) return result;
    void result.catch(() => {});
    return new Promise(() => {}); // Lock is released, closed document never resumes.
  } } });
  let online;
  const contender = env.make({ listenOnline: handler => { online = handler; return () => {}; } });
  t.after(() => { released.resolve(); owner.destroy(); contender.destroy(); });
  await owner.initialize();
  await started.promise;
  await contender.initialize();
  for (let i = 0; i < 4; i += 1) online();
  owner.destroy();
  released.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await env.flush();
  assert.equal(env.logoutCalls.length, 2);
  assert.equal(env.cookie, null);
  assert.equal(contender.getSnapshot().status, 'guest');
  assert.equal(JSON.parse(env.storage.getItem(key)).logoutConfirmed, true);
});
