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
  const state = { failPost: false, beforeSubscribe: async () => {}, beforePost: async () => {} };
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
    window: { PushManager: class {}, Notification: {}, atob },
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
  push.configurePushClient(async (path, { method, body, beforeSend } = {}) => {
    beforeSend?.();
    const actor = owner;
    if (path === '/push/public-key') return { data: { publicKey: 'AQ' } };
    if (path.endsWith('/status')) return { data: { subscribed: records.get(body.endpoint) === actor } };
    calls.push({ actor, method, endpoint: body.endpoint });
    if (method === 'POST') {
      await state.beforePost();
      if (state.failPost) throw new Error('registration failed');
      records.set(body.endpoint, actor);
    } else if (records.get(body.endpoint) === actor) records.delete(body.endpoint);
  }, () => {
    const account = owner;
    return () => owner === account;
  });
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
  f.state.failPost = true;
  await assert.rejects(enable(), /registration failed/);
  f.state.failPost = false;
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
  f.makeSubscription();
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

test('a late registration from A does not replace B as final owner of a shared endpoint', async t => {
  const f = await fixture(t);
  const subscription = f.makeSubscription();
  const started = deferred();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  const enableA = f.subscribeToPush();
  await started.promise;
  f.changeAccount('reader-b');
  f.state.beforePost = async () => {};
  await f.subscribeToPush();
  assert.equal(f.records.get(subscription.endpoint), 'reader-b');
  finish.resolve();
  assert.equal(await enableA, null);
  await flush();
  assert.equal(f.current(), subscription);
  assert.equal(f.records.get(subscription.endpoint), 'reader-b');
  assert.ok(f.calls.every(call => call.method === 'POST'));
});

test('a late cleanup and a second enable do not duplicate the active enable write', async t => {
  const f = await fixture(t);
  const { cleanup, gate, enable } = await startLateDrop(f, t);
  const started = deferred();
  const finish = deferred();
  f.state.beforePost = async () => { started.resolve(); await finish.promise; };
  const first = enable();
  await started.promise;
  const second = f.subscribeToPush();
  gate.resolve();
  await flush();
  assert.equal(f.calls.length, 1, 'No competing POST before the foreground write completes');
  finish.resolve();
  assert.equal(await second, await first);
  await cleanup;
  assert.equal(f.calls.length, 2, 'One foreground write and one necessary replacement write');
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
