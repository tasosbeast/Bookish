import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from '../src/lib/client.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

let run = 0;
async function fixture(t) {
  const push = await import(`../src/lib/push.js?test=${++run}`);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = null;
  let owner = 'reader-a';
  let next = 0;
  const records = new Map();
  const calls = [];
  const state = { publicKey: 'AQ', beforeSubscribe: async () => {}, beforePost: async () => {} };
  const values = new Map();
  const localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  function makeSubscription(beforeRemove = async () => {}) {
    const sub = {
      endpoint: `https://push.example.com/${++next}`,
      toJSON: () => ({ keys: { p256dh: 'public', auth: 'auth' } }),
      async unsubscribe() {
        await beforeRemove();
        if (current === sub) current = null;
        return true;
      },
    };
    current = sub;
    return sub;
  }
  const registration = { pushManager: {
    getSubscription: async () => current,
    async subscribe() { await state.beforeSubscribe(); return current ?? makeSubscription(); },
  } };
  for (const [key, value] of Object.entries({
    window: { PushManager: class {}, Notification: {}, atob, localStorage },
    navigator: { serviceWorker: {
      getRegistration: async () => registration,
      register: async () => registration,
      ready: Promise.resolve(registration),
    } },
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    });
  }
  push.configurePushClient(async (path, { method, body, prepareSend, beforeSend } = {}) => {
    await prepareSend?.();
    beforeSend?.();
    const actor = owner;
    if (path === '/push/public-key') return { data: { publicKey: state.publicKey } };
    if (path.endsWith('/status')) return { data: { subscribed: records.get(body.endpoint) === actor } };
    calls.push({ actor, method, endpoint: body.endpoint });
    if (method === 'POST') {
      await state.beforePost();
      records.set(body.endpoint, actor);
    } else if (records.get(body.endpoint) === actor) records.delete(body.endpoint);
  }, () => {
    const account = owner;
    return Object.assign(() => owner === account, { scope: account });
  }, { withLock: async work => work() });
  return { ...push, state, records, calls, makeSubscription, current: () => current, changeAccount: id => { owner = id; } };
}

async function startLateDrop(f, t) {
  const started = deferred();
  const gate = deferred();
  f.makeSubscription(async () => { started.resolve(); await gate.promise; });
  const cleanup = f.dropBrowserPushSubscription();
  await started.promise;
  const enable = options => {
    const attempt = f.subscribeToPush(options);
    t.mock.timers.tick(5000);
    return attempt;
  };
  return { cleanup, gate, enable };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('a failed enable does not cause a late browser cleanup to silently enable push', async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  f.state.publicKey = null;
  await assert.rejects(enable(), /currently unavailable/);
  f.state.publicKey = 'AQ';
  gate.resolve();
  await cleanup;
  await flush();
  assert.equal(f.current(), null);
  assert.equal(f.records.size, 0);
});

test('browser subscription created during repair is removed after a newer disable', async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  await enable();
  const started = deferred();
  const finish = deferred();
  f.state.beforeSubscribe = async () => { started.resolve(); await finish.promise; };
  gate.resolve();
  await started.promise;
  await f.unsubscribeFromPush();
  finish.resolve();
  await cleanup;
  await flush();
  assert.equal(f.current(), null);
});

test('server registration completing during repair is removed after a same-account disable', async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  await enable();
  const started = deferred();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  gate.resolve();
  await started.promise;
  const replacement = f.current().endpoint;
  await f.unsubscribeFromPush();
  finish.resolve();
  await cleanup;
  await flush();
  assert.equal(f.current(), null);
  assert.equal(f.records.has(replacement), false);
});

test('late completion never compensates with the next account credentials', async t => {
  const f = await fixture(t);
  const started = deferred();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  const enable = f.subscribeToPush();
  await started.promise;
  await f.dropBrowserPushSubscription();
  f.changeAccount('reader-b');
  finish.resolve();
  assert.equal(await enable, null);
  assert.ok(f.calls.every(call => call.actor === 'reader-a'));
  assert.equal(f.current(), null);
});

test('a failed recovery reports a retryable failure to the original caller', async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  const failures = [];
  await enable({ onRecoveryError: error => failures.push(error.message) });
  f.state.beforeSubscribe = async () => { throw new Error('push service unavailable'); };
  gate.resolve();
  await cleanup;
  await flush();
  assert.equal(f.current(), null);
  assert.deepEqual(failures, ['push service unavailable']);
});

test('a late registration from A cannot touch B’s replacement even in the same tab', { timeout: 2000 }, async t => {
  const f = await fixture(t);
  const started = deferred();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  const enableA = f.subscribeToPush();
  await started.promise;
  const subscription = f.current();
  f.changeAccount('reader-b');
  f.state.beforePost = async () => {};
  const replacement = await f.subscribeToPush();
  assert.notEqual(replacement.endpoint, subscription.endpoint);
  assert.equal(f.records.get(replacement.endpoint), 'reader-b');
  finish.resolve();
  assert.equal(await enableA, null);
  await flush();
  assert.equal(f.current(), replacement);
  assert.equal(f.records.get(replacement.endpoint), 'reader-b');
  assert.equal(f.records.get(subscription.endpoint), 'reader-a');
  assert.ok(f.calls.every(call => call.method === 'POST'));
});

test('a late cleanup and a second enable do not duplicate the active enable write', { timeout: 2000 }, async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  const started = Promise.withResolvers();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  t.after(() => { gate.resolve(); finish.resolve(); });
  const first = enable({ onRecoveryError: error => started.reject(new Error(`Recovery failed for ${f.current()?.endpoint}`, { cause: error })) });
  const second = f.subscribeToPush();
  assert.equal(await second, await first);
  assert.equal(f.calls.length, 0, 'No enable ever registers the doomed endpoint');
  gate.resolve();
  await started.promise;
  assert.equal(f.calls.length, 1, 'No competing POST while the replacement write is active');
  finish.resolve();
  await cleanup;
  assert.equal(f.calls.length, 1, 'Only the replacement endpoint needs a write');
  assert.equal(f.records.get(f.current().endpoint), 'reader-a');
});

test('API pre-send guard runs after credential lookup, before any network write', async () => {
  const credentials = deferred();
  let allowed = true;
  let sends = 0;
  const api = createApi({
    baseUrl: 'https://api.example.com',
    session: { credentials: () => credentials.promise, accountUnchanged: () => true },
    fetcher: async () => { sends += 1; return Response.json({}); },
  });
  const request = api('/push/subscriptions', {
    method: 'DELETE', auth: 'required', beforeSend: () => {
      if (!allowed) throw new DOMException('Superseded', 'AbortError');
    },
  });
  allowed = false;
  credentials.resolve({ token: 'test-token', marker: 'reader-b' });
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(sends, 0);
});

test('API does not send while an async pre-send guard is unresolved', async () => {
  const started = deferred();
  const release = deferred();
  const controller = new AbortController();
  let sends = 0;
  const api = createApi({
    baseUrl: '/api',
    session: { credentials: async () => ({ token: 'test-token', marker: 'reader' }), accountUnchanged: () => true },
    fetcher: async () => { sends += 1; return Response.json({}); },
  });
  const outcome = api('/push/subscriptions', {
    method: 'POST', auth: 'required', signal: controller.signal,
    beforeSend: () => { started.resolve(); return release.promise; },
  }).catch(error => error);
  await started.promise;
  controller.abort();
  release.resolve();
  assert.equal((await outcome)?.name, 'AbortError');
  assert.equal(sends, 0);
});

for (const phase of ['public key', 'credentials']) {
  test(`push enable cannot send an endpoint tombstoned while awaiting ${phase}`, { timeout: 2000 }, async t => {
    const f = await fixture(t);
    const old = f.makeSubscription();
    const started = deferred();
    const release = deferred();
    const values = new Map();
    window.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(old.endpoint))).toString('hex');
    values.set(`bookish:push:bound-endpoint:${hash}`, 'reader-a');
    const sent = [];
    let wait = true;
    const delay = async boundary => {
      if (wait && boundary === phase) { started.resolve(); await release.promise; }
    };
    const session = {
      credentials: async () => { await delay('credentials'); return { token: 'test-token', marker: 'reader' }; },
      accountUnchanged: () => true,
      withPushLock: async work => work(),
    };
    const api = createApi({ baseUrl: '/api', session, fetcher: async (url, options) => {
      if (url.endsWith('/public-key')) { await delay('public key'); return Response.json({ data: { publicKey: 'AQ' } }); }
      sent.push(JSON.parse(options.body).endpoint);
      return Response.json({});
    } });
    f.configurePushClient(api);
    const outcome = f.subscribeToPush().catch(error => error);
    await started.promise;
    values.set(`bookish:push:removed-endpoint:${hash}`, '1');
    wait = false;
    release.resolve();

    assert.match((await outcome)?.message ?? '', /removing this browser subscription/);
    assert.deepEqual(sent, []);
    await old.unsubscribe();
    const replacement = await f.subscribeToPush();
    assert.notEqual(replacement.endpoint, old.endpoint);
    assert.deepEqual(sent, [replacement.endpoint]);
  });
}
