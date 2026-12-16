import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('Account page: browser push notifications UI states and interactions', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173/account' });
  dom.window.scrollTo = () => {};
  const original = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    BroadcastChannel: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, work) => work() } });
  const nativeFetch = globalThis.fetch;

  let server, root, session;
  const apiCalls = [];

  t.after(async () => {
    if (root) {
      const { act } = await import('react');
      await act(async () => root.unmount());
    }
    session?.destroy();
    await server?.close();
    dom.window.close();
    globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) {
      descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
    }
  });

  const testPublicKey = 'BGouzo1xJ7_lwbhCB1DsNprRI7yu1PeBoyThiRRlIrwG_S9ZrJW7hkNOnH2_vAZH1U6zB-wTBFkbm5xStaPLKWk';
  const testEndpoint = 'https://push.example.com/sub/account-test';

  let ownedByCurrentUser = false;

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    apiCalls.push({ method, path: url.pathname, body });

    if (url.pathname === '/api/auth/login') {
      const payload = btoa(JSON.stringify({ sub: 'user-push-1', exp: Date.now() / 1000 + 900 }));
      return Response.json({
        user: { id: 'user-push-1', username: 'pushreader', email: 'push@example.com' },
        accessToken: `header.${payload}.signature`,
        expiresIn: 900,
      });
    }
    if (url.pathname === '/api/push/public-key') {
      return Response.json({ data: { publicKey: testPublicKey } });
    }
    if (url.pathname === '/api/push/subscriptions/status' && method === 'POST') {
      return Response.json({ data: { subscribed: ownedByCurrentUser } });
    }
    if (url.pathname === '/api/push/subscriptions' && method === 'POST') {
      ownedByCurrentUser = true;
      return Response.json({ data: { status: 'subscribed' } }, { status: 201 });
    }
    if (url.pathname === '/api/push/subscriptions' && method === 'DELETE') {
      ownedByCurrentUser = false;
      return Response.json({ data: { status: 'unsubscribed' } });
    }
    return Response.json({ data: [] });
  };

  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] },
  });

  const { default: Account } = await server.ssrLoadModule('/src/pages/Account.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createElement: h, act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  await session.authenticate('login', {});
  root = createRoot(document.getElementById('root'));
  const enabled = () => document.body.textContent.includes('Browser notifications are enabled on this device.');
  const waitForUi = async predicate => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    assert.ok(predicate(), 'Account did not reach the expected state');
  };

  // ==========================================
  // 1. Unsupported browser state
  // ==========================================
  // Neither Notification nor PushManager nor serviceWorker are configured on window yet.
  await act(async () => root.render(h(Account, { key: 'step1' })));
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });

  assert.ok(
    document.body.textContent.includes("Browser notifications aren't supported on this device."),
    'Renders unsupported message when browser lacks push APIs'
  );

  // ==========================================
  // Setup Push API mocks on window/navigator
  // ==========================================
  let requestPermissionCalled = false;
  let mockSubscription = null;
  let unsubscribeCalled = false;

  const mockPushManager = {
    getSubscription: async () => mockSubscription,
    subscribe: async options => {
      mockSubscription = {
        endpoint: testEndpoint,
        options,
        toJSON: () => ({
          endpoint: testEndpoint,
          keys: {
            p256dh: 'mock-p256dh',
            auth: 'mock-auth',
          },
        }),
        unsubscribe: async () => {
          unsubscribeCalled = true;
          mockSubscription = null;
          return true;
        },
      };
      return mockSubscription;
    },
  };

  const mockRegistration = {
    pushManager: mockPushManager,
  };

  dom.window.PushManager = function () {};
  globalThis.PushManager = dom.window.PushManager;

  dom.window.Notification = {
    permission: 'default',
    requestPermission: async () => {
      requestPermissionCalled = true;
      dom.window.Notification.permission = 'granted';
      return 'granted';
    },
  };
  globalThis.Notification = dom.window.Notification;

  dom.window.navigator.serviceWorker = {
    getRegistration: async () => mockRegistration,
    register: async () => mockRegistration,
    ready: Promise.resolve(mockRegistration),
  };
  globalThis.navigator = dom.window.navigator;

  // ==========================================
  // 2. Permission denied state
  // ==========================================
  dom.window.Notification.permission = 'denied';
  await act(async () => root.render(h(Account, { key: 'step2' })));
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });

  assert.ok(
    document.body.textContent.includes('Notifications are blocked in your browser settings.'),
    'Renders blocked message when Notification.permission is denied'
  );
  assert.equal(requestPermissionCalled, false, 'Did not call requestPermission on mount');

  // ==========================================
  // 3. Permission is NOT requested automatically on mount (default state)
  // ==========================================
  dom.window.Notification.permission = 'default';
  requestPermissionCalled = false;
  mockSubscription = null;
  ownedByCurrentUser = false;

  await act(async () => root.render(h(Account, { key: 'step3' })));
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });

  assert.equal(requestPermissionCalled, false, 'Permission is NOT requested automatically on page load');
  assert.ok(
    document.body.textContent.includes('Get notified when someone sends you a friend request.'),
    'Renders prompt text in default disabled state'
  );

  const enableBtn = Array.from(document.querySelectorAll('button')).find(
    b => b.textContent.trim() === 'Enable notifications'
  );
  assert.ok(enableBtn, 'Offers explicit Enable notifications button');

  // ==========================================
  // 3b. Browser has an existing PushSubscription, but backend says current user does NOT own it
  // ==========================================
  // Simulates User A's browser subscription lingering after User B logged in
  mockSubscription = {
    endpoint: testEndpoint,
    toJSON: () => ({
      endpoint: testEndpoint,
      keys: { p256dh: 'mock-p256dh', auth: 'mock-auth' },
    }),
    unsubscribe: async () => {
      unsubscribeCalled = true;
      mockSubscription = null;
      return true;
    },
  };
  ownedByCurrentUser = false;
  requestPermissionCalled = false;
  let subscribeMethodCalled = false;
  const legacyReplacementEndpoint = `${testEndpoint}/legacy-replacement`;
  unsubscribeCalled = false;
  mockPushManager.subscribe = async () => {
    subscribeMethodCalled = true;
    return (mockSubscription = {
      endpoint: legacyReplacementEndpoint,
      toJSON: () => ({ keys: { p256dh: 'mock-p256dh', auth: 'mock-auth' } }),
    });
  };

  await act(async () => root.render(h(Account, { key: 'step3b' })));
  await act(async () => { await new Promise(r => setTimeout(r, 15)); });

  assert.equal(requestPermissionCalled, false, 'Permission is NOT requested automatically on mount');
  assert.ok(
    !document.body.textContent.includes('Browser notifications are enabled on this device.'),
    'Must NOT show enabled when backend ownership is false'
  );
  assert.ok(
    document.body.textContent.includes('Get notified when someone sends you a friend request.'),
    'Must offer Enable notifications prompt when unowned'
  );

  const enableBtnUnowned = Array.from(document.querySelectorAll('button')).find(
    b => b.textContent.trim() === 'Enable notifications'
  );
  assert.ok(enableBtnUnowned, 'Offers Enable notifications button for unowned subscription');

  // Clicking Enable retires the unowned endpoint, never reassigns it.
  await act(async () => { enableBtnUnowned.click(); });
  await waitForUi(enabled);

  assert.equal(requestPermissionCalled, true, 'Clicking Enable requests permission');
  assert.equal(unsubscribeCalled, true, 'Retired the legacy subscription');
  assert.equal(subscribeMethodCalled, true, 'Requested a new subscription');
  assert.deepEqual(apiCalls.filter(c => c.path === '/api/push/subscriptions' && c.method === 'POST')
    .map(c => c.body.endpoint), [legacyReplacementEndpoint]);
  assert.ok(
    document.body.textContent.includes('Browser notifications are enabled on this device.'),
    'UI becomes enabled after the replacement is registered'
  );

  // ==========================================
  // 4, 5, 6. Enable button requests permission, subscribes, posts to backend, shows enabled state (clean subscribe)
  // ==========================================
  mockSubscription = null;
  ownedByCurrentUser = false;
  requestPermissionCalled = false;
  subscribeMethodCalled = false;
  let newEndpoint = `${testEndpoint}/fresh`;
  mockPushManager.subscribe = async options => {
    subscribeMethodCalled = true;
    const endpoint = newEndpoint;
    mockSubscription = {
      endpoint,
      options,
      toJSON: () => ({
        endpoint,
        keys: {
          p256dh: 'mock-p256dh',
          auth: 'mock-auth',
        },
      }),
      unsubscribe: async () => {
        unsubscribeCalled = true;
        mockSubscription = null;
        return true;
      },
    };
    return mockSubscription;
  };

  await act(async () => root.render(h(Account, { key: 'step4' })));
  await act(async () => { await new Promise(r => setTimeout(r, 15)); });

  const freshEnableBtn = Array.from(document.querySelectorAll('button')).find(
    b => b.textContent.trim() === 'Enable notifications'
  );
  assert.ok(freshEnableBtn);

  await act(async () => { freshEnableBtn.click(); });
  await waitForUi(enabled);

  assert.equal(requestPermissionCalled, true, 'Clicking Enable notifications requested permission');
  assert.equal(subscribeMethodCalled, true, 'Called pushManager.subscribe when no existing subscription was present');
  assert.ok(
    apiCalls.some(c => c.path === '/api/push/public-key'),
    'Fetched VAPID public key from backend'
  );
  const subCall = apiCalls.find(c => c.path === '/api/push/subscriptions' && c.method === 'POST' && c.body.endpoint === newEndpoint);
  assert.ok(subCall, 'Posted subscription to backend');
  assert.equal(subCall.body.endpoint, newEndpoint);
  assert.equal(subCall.body.keys.p256dh, 'mock-p256dh');
  assert.equal(subCall.body.keys.auth, 'mock-auth');

  assert.ok(
    document.body.textContent.includes('Browser notifications are enabled on this device.'),
    'Enabled state is displayed after subscribing'
  );

  const disableBtn = Array.from(document.querySelectorAll('button')).find(
    b => b.textContent.trim() === 'Disable notifications'
  );
  assert.ok(disableBtn, 'Offers Disable notifications button when subscribed');

  // ==========================================
  // 7. Disable unsubscribes locally and removes backend subscription
  // ==========================================
  unsubscribeCalled = false;
  await act(async () => { disableBtn.click(); });
  await waitForUi(() => document.body.textContent.includes('Get notified when someone sends you a friend request.'));

  assert.equal(unsubscribeCalled, true, 'Unsubscribed from PushManager locally');
  const unsubCall = apiCalls.find(c => c.path === '/api/push/subscriptions' && c.method === 'DELETE');
  assert.ok(unsubCall, 'Sent DELETE /api/push/subscriptions to backend');
  assert.equal(unsubCall.body.endpoint, newEndpoint);

  assert.ok(
    document.body.textContent.includes('Get notified when someone sends you a friend request.'),
    'Reverts to prompt state after disabling'
  );
  assert.ok(
    Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Enable notifications'),
    'Offers Enable notifications button again'
  );

  // A timed-out late unsubscribe warns without blocking setup. If repair fails,
  // the user can retry directly, without disabling a non-existent subscription.
  const { unsubscribeFromPush } = await server.ssrLoadModule('/src/lib/push.js');
  let releasePendingUnsubscribe;
  const pendingEndpoint = `${testEndpoint}/pending`;
  mockSubscription = {
    endpoint: pendingEndpoint,
    toJSON: () => ({ endpoint: pendingEndpoint, keys: { p256dh: 'mock-p256dh', auth: 'mock-auth' } }),
    unsubscribe: () => new Promise(resolve => {
      releasePendingUnsubscribe = () => { mockSubscription = null; resolve(true); };
    }),
  };
  const pendingUnsubscribe = unsubscribeFromPush();
  for (let attempt = 0; attempt < 50 && !releasePendingUnsubscribe; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(typeof releasePendingUnsubscribe, 'function');
  const retryEnableButton = Array.from(document.querySelectorAll('button')).find(
    button => button.textContent.trim() === 'Enable notifications',
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await act(async () => {
      retryEnableButton.click();
      t.mock.timers.tick(5000);
    });
  } finally {
    t.mock.timers.reset();
  }
  await waitForUi(() => Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'Disable notifications' && !button.disabled));
  assert.ok(
    document.body.textContent.includes('A previous notification cleanup is still running. Notifications may be interrupted until it finishes.'),
    'Explains the timeout and that setup continues',
  );
  assert.ok(!document.body.textContent.includes('Browser notifications are enabled on this device.'), 'The UI does not claim delivery is confirmed');
  assert.equal(apiCalls.some(c => c.method === 'POST' && c.path === '/api/push/subscriptions' && c.body.endpoint === pendingEndpoint), false);
  const disableWhileRecovering = Array.from(document.querySelectorAll('button')).find(
    button => button.textContent.trim() === 'Disable notifications',
  );
  assert.equal(disableWhileRecovering?.disabled, false, 'The timeout does not leave the Account toggle blocked');
  const normalSubscribe = mockPushManager.subscribe;
  mockPushManager.subscribe = async () => { throw new Error('push service unavailable'); };
  await act(async () => {
    releasePendingUnsubscribe();
    await pendingUnsubscribe;
  });
  assert.equal(mockSubscription, null);
  assert.ok(document.body.textContent.includes('Notifications could not be restored. Choose Enable notifications to try again.'));
  assert.ok(!document.body.textContent.includes('Browser notifications are enabled on this device.'));
  mockPushManager.subscribe = normalSubscribe;
  newEndpoint = `${testEndpoint}/replacement`;
  const retryAfterSettledButton = Array.from(document.querySelectorAll('button')).find(
    button => button.textContent.trim() === 'Enable notifications',
  );
  await act(async () => {
    retryAfterSettledButton.click();
  });
  await waitForUi(enabled);
  assert.equal(mockSubscription?.endpoint, newEndpoint, 'Retry creates a fresh browser subscription');
  assert.ok(!document.body.textContent.includes('Notifications could not be restored.'));
  assert.ok(
    document.body.textContent.includes('Browser notifications are enabled on this device.'),
    'Reader can retry and enable notifications after the previous unsubscribe settles',
  );
});
