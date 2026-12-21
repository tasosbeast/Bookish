import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('a failed search offers a request, persists it through the API, and displays the saved state', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173' });
  const original = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, work) => work() } });
  const nativeFetch = globalThis.fetch;
  let server, root, session;
  const posts = [];
  let saved = [];
  const response = data => new Response(JSON.stringify(data));
  t.after(async () => {
    if (root) { const { act } = await import('react'); await act(async () => root.unmount()); }
    session?.destroy(); await server?.close(); dom.window.close(); globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
  });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/api/auth/login') return response({ user: { id: 'reader', username: 'reader' }, accessToken: 'header.' + btoa(JSON.stringify({ exp: Date.now() / 1000 + 900 })) + '.signature', expiresIn: 900 });
    if (url.pathname === '/api/genres') return response({ data: [] });
    if (url.pathname === '/api/admin/access') return response({ admin: false });
    if (url.pathname === '/api/books') return response({ data: [], pagination: { page: 1, limit: 18, total: 0, totalPages: 0 } });
    if (url.pathname === '/api/book-requests' && options.method === 'POST') {
      posts.push(JSON.parse(options.body));
      saved = [{ ...posts.at(-1), id: 'request-1', status: 'pending', bookId: null }];
      return response({ data: saved[0] });
    }
    if (url.pathname === '/api/book-requests') return response({ data: saved, pagination: { page: 1, limit: 20, total: saved.length, totalPages: 1 } });
    throw new Error('Unexpected request: ' + url.pathname);
  };
  server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
  const { default: Discover } = await server.ssrLoadModule('/src/pages/Discover.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createElement: h, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, Routes, Route } = await import('react-router-dom');
  await session.authenticate('login', {});
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(h(MemoryRouter, { initialEntries: ['/?q=Missing+Book'] }, h(Discover))));
  const cta = [...document.querySelectorAll('a')].find(a => a.textContent === 'Request this book');
  assert.ok(cta);
  const target = cta.getAttribute('href');
  assert.ok(target.includes('Missing+Book'));
  const { default: BookRequests } = await server.ssrLoadModule('/src/pages/BookRequests.jsx');
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(h(MemoryRouter, { initialEntries: [target] }, h(Routes, {}, h(Route, { path: '/book-requests', element: h(BookRequests) })))));
  assert.equal(document.querySelector('#request-title').value, 'Missing Book');
  const author = document.querySelector('#request-author');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(author, 'A Writer');
    author.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => document.querySelector('#book-request-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
  assert.deepEqual(posts, [{ title: 'Missing Book', author: 'A Writer' }]);
  assert.match(document.body.textContent, /Pending/);
  assert.match(document.body.textContent, /A Writer/);
});
