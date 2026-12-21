import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('admin queue displays aggregated requests and denies an ordinary reader', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173' });
  const original = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, work) => work() } });
  const nativeFetch = globalThis.fetch;
  let server, root, session, allowed = false;
  const response = data => new Response(JSON.stringify(data));
  t.after(async () => {
    if (root) { const { act } = await import('react'); await act(async () => root.unmount()); }
    session?.destroy(); await server?.close(); dom.window.close(); globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
  });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/api/auth/login') return response({ user: { id: 'reader', username: 'reader' }, accessToken: 'header.' + btoa(JSON.stringify({ exp: Date.now() / 1000 + 900 })) + '.signature', expiresIn: 900 });
    if (url.pathname === '/api/admin/book-requests' && options.method === 'GET') {
      if (!allowed) return Response.json({ error: { code: 'FORBIDDEN', message: 'Administrator access is required' } }, { status: 403 });
      return response({ data: [{ requestKey: 'work', title: 'Quicksilver', author: 'Callie Hart', isbns: ['9781538775790'], requestCount: 3, status: 'pending', bookId: null }], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } });
    }
    throw new Error('Unexpected request: ' + url.pathname);
  };
  server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), server: { middlewareMode: true, hmr: false }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
  const { default: AdminBookRequests } = await server.ssrLoadModule('/src/pages/AdminBookRequests.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createElement: h, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  await session.authenticate('login', {});
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(h(MemoryRouter, {}, h(AdminBookRequests))));
  assert.match(document.body.textContent, /Administrator access/);
  assert.equal(document.querySelector('table'), null);
  allowed = true;
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(h(MemoryRouter, {}, h(AdminBookRequests))));
  const row = document.querySelector('tbody tr');
  assert.ok(row);
  assert.match(row.textContent, /Quicksilver/);
  assert.match(row.textContent, /Callie Hart/);
  assert.match(row.textContent, /9781538775790/);
  assert.match(row.textContent, /Pending/);
  assert.match(row.textContent, /3/);
});
