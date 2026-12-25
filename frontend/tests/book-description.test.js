import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('Book Details shortens a long description until the reader expands it', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173/books/book-id' });
  const original = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, work) => work() } });
  const nativeFetch = globalThis.fetch;
  let server, root, session;
  const response = body => Response.json(body);
  t.after(async () => {
    if (root) { const { act } = await import('react'); await act(async () => root.unmount()); }
    session?.destroy(); await server?.close(); dom.window.close(); globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
  });
  const long = `${'A sentence of the story. '.repeat(40)}The very end.`;
  let description = long;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname === '/api/auth/login') return response({ user: { id: 'reader', username: 'reader' }, accessToken: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 900 }))}.signature`, expiresIn: 900 });
    if (url.pathname === '/api/user-books/book-id') return response({ data: { bookId: 'book-id', shelf: null, review: null } });
    return response({ data: { id: 'book-id', title: 'A book', author: 'Jane Austen', description, coverImageUrl: null, averageRating: null, ratingsCount: 0, genres: [], reviews: { data: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 0 } } } });
  };
  server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
  const { default: BookDetails } = await server.ssrLoadModule('/src/pages/BookDetails.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createElement: h, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, Routes, Route } = await import('react-router-dom');
  await session.authenticate('login', {});
  const render = async () => {
    root = createRoot(document.getElementById('root'));
    await act(async () => root.render(h(MemoryRouter, { initialEntries: ['/books/book-id'] }, h(Routes, null, h(Route, { path: '/books/:id', element: h(BookDetails) })))));
  };
  const text = () => document.querySelector('.book-description').textContent;
  const toggle = () => document.querySelector('.description-toggle');

  await render();
  assert.ok(text().length <= 451 && text().endsWith('…'), 'a long description starts shortened');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  await act(async () => toggle().click());
  assert.equal(text(), long, 'the reader can open the whole text');
  assert.equal(toggle().textContent, 'Show less');
  await act(async () => toggle().click());
  assert.ok(text().endsWith('…'));

  await act(async () => root.unmount());
  description = `${'x'.repeat(445)}

The ${'story goes on. '.repeat(20)}`;
  await render();
  assert.equal(text(), `${'x'.repeat(445)}…`, 'no stray first word of the next paragraph');

  for (const [value, expected] of [['A short one.', 'A short one.'], [null, 'There isn’t a description for this book yet.']]) {
    await act(async () => root.unmount());
    description = value;
    await render();
    assert.equal(text(), expected);
    assert.equal(toggle(), null, 'nothing to expand');
  }
});
