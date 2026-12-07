import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

test('reading flow shelf management and rating/review separation', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173' });
  dom.window.confirm = () => true;
  
  let scrolledElements = [];
  dom.window.Element.prototype.scrollIntoView = function(options) {
    scrolledElements.push({ id: this.id, options });
  };

  const original = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true
  })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, run) => run() } });
  
  const nativeFetch = globalThis.fetch;
  let server, root, session;
  const { createElement: h, act } = await import('react');

  t.after(async () => {
    if (root) await act(async () => root.unmount());
    session?.destroy();
    await server?.close();
    dom.window.close();
    globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  const bookId = 'book-flow';
  const stamp = '2026-09-06T10:00:00.000Z';
  let user = { id: 'reader-flow', username: 'reader' };
  let personal = {
    bookId,
    shelf: { status: 'currently_reading', userRating: 4, updatedAt: stamp },
    review: null
  };
  let failPost = false;
  let writes = [];
  let reviewWrites = [];
  let reviewDeletions = [];

  const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
  
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/api/auth/login') {
      return response({ user, accessToken: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 900 }))}.signature`, expiresIn: 900 });
    }
    if (url.pathname.startsWith('/api/user-books/')) {
      return response({ data: personal });
    }
    if (url.pathname === '/api/user-books' && options.method === 'POST') {
      if (failPost) {
        return response({ error: { code: 'UNAVAILABLE', message: 'Failed save' } }, 500);
      }
      const body = JSON.parse(options.body);
      writes.push(body);
      personal = {
        ...personal,
        shelf: {
          ...personal.shelf,
          status: body.status !== undefined ? body.status : personal.shelf?.status,
          userRating: body.userRating !== undefined ? body.userRating : personal.shelf?.userRating,
          updatedAt: 'updated'
        }
      };
      return response({ data: personal.shelf });
    }
    if (url.pathname === '/api/reviews' && options.method === 'POST') {
      if (failPost) {
        return response({ error: { code: 'UNAVAILABLE', message: 'Failed save' } }, 500);
      }
      const body = JSON.parse(options.body);
      reviewWrites.push(body);
      personal = {
        ...personal,
        review: { id: 'rev-flow', rating: body.rating, reviewText: body.reviewText, updatedAt: 'saved' }
      };
      return response({ data: personal.review });
    }
    if (url.pathname.startsWith('/api/reviews/') && options.method === 'DELETE') {
      if (failPost) {
        return response({ error: { code: 'UNAVAILABLE', message: 'Failed delete' } }, 500);
      }
      reviewDeletions.push(url.pathname);
      personal = { ...personal, review: null };
      return response({ data: { deleted: true } });
    }
    if (url.searchParams.get('reviewId') === 'rev-p2') {
      return response({
        data: {
          id: bookId, title: 'Flow Book', author: 'Flow Author', genres: [], averageRating: 4,
          reviews: {
            data: [{ id: 'rev-p2', rating: 4, reviewText: 'Page 2 review', createdAt: stamp, likesCount: 0, likedByMe: false, user: { username: 'bob' } }],
            pagination: { page: 2, limit: 10, total: 15, totalPages: 2 }
          }
        }
      });
    }
    return response({
      data: {
        id: bookId, title: 'Flow Book', author: 'Flow Author', genres: [], averageRating: 4,
        reviews: {
          data: [{ id: 'rev-public', rating: 5, reviewText: 'Great read!', createdAt: stamp, likesCount: 0, likedByMe: false, user: { username: 'alice' } }],
          pagination: { page: 1, limit: 10, total: 1, totalPages: 1 }
        }
      }
    });
  };

  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] }
  });

  const { default: BookDetails } = await server.ssrLoadModule('/src/pages/BookDetails.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, Routes, Route, useLocation } = await import('react-router-dom');

  function LocationDisplay() {
    const loc = useLocation();
    return h('div', { id: 'location-display' }, loc.pathname + loc.search + loc.hash);
  }

  await session.authenticate('login', {});
  root = createRoot(document.getElementById('root'));

  await act(async () => root.render(
    h(MemoryRouter, { initialEntries: [`/books/${bookId}`] },
      h(Routes, null, h(Route, { path: '/books/:id', element: h(BookDetails) }))
    )
  ));

  // Public review card has stable DOM id review-rev-public
  const publicCard = document.getElementById('review-rev-public');
  assert.ok(publicCard, 'Public review card has id="review-rev-public"');
  assert.ok(publicCard.classList.contains('review-card'));

  // Review editor has id="review"
  const editorSidebar = document.getElementById('review');
  assert.ok(editorSidebar, 'Review editor sidebar has id="review"');
  assert.ok(editorSidebar.classList.contains('review-editor'));

  const click = async buttonText => act(async () => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(buttonText));
    assert.ok(button, `button ${buttonText} exists`);
    button.click();
  });

  const changeSelect = async (selectElement, value) => act(async () => {
    const prototype = dom.window.HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(selectElement, value);
    selectElement.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });

  // 1. ShelfForm renders the current personal rating and enables No rating when no review exists
  const shelfRatingSelect = document.querySelector('.reading-form select.shelf-rating');
  assert.ok(shelfRatingSelect, 'ShelfForm renders personal rating select');
  assert.equal(shelfRatingSelect.value, '4', 'ShelfForm rating initializes from personal.shelf.userRating');
  const initialNoRatingOpt = [...shelfRatingSelect.options].find(o => o.value === '');
  assert.ok(initialNoRatingOpt, 'ShelfForm includes No rating option');
  assert.equal(initialNoRatingOpt.disabled, false, 'No rating option is enabled when no review exists');
  assert.equal(document.querySelector('.reading-form .field-help'), null, 'No review-requirement guidance when no review exists');

  // 2. ReviewForm initializes rating from personal.shelf.userRating when review is null
  const reviewRatingSelect = document.querySelector('.review-form select');
  assert.equal(reviewRatingSelect.value, '4', 'ReviewForm rating should initialize from personal.shelf.userRating');

  // 3. Saving the current shelf confirms its actual destination.
  writes = [];
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'currently_reading');
  assert.ok(document.querySelector('.detail-copy .success-notice')?.textContent.includes('Added to Currently reading.'));

  // 3a. changing status currently_reading -> want_to_read: save sends status but not userRating, does NOT scroll to #review
  scrolledElements = [];
  writes = [];
  const statusSelect = document.querySelector('.reading-form select');
  await changeSelect(statusSelect, 'want_to_read');
  await click('Save changes');
  
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { bookId, status: 'want_to_read' });
  assert.equal(writes[0].userRating, undefined, 'shelf save must not send userRating when rating is unchanged');
  assert.equal(personal.shelf.userRating, 4, 'userRating preserved in personal shelf');
  assert.equal(scrolledElements.length, 0, 'want_to_read should not scroll to #review');
  // Check global page-level notice for shelf save
  assert.ok(document.querySelector('.detail-copy .success-notice')?.textContent.includes('Added to Want to read.'));

  // 3b. changing an existing rating sends userRating: Number(rating)
  writes = [];
  await changeSelect(shelfRatingSelect, '5');
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].userRating, 5, 'changing rating sends userRating: 5');
  assert.equal(personal.shelf.userRating, 5, 'shelf rating updated in personal state');

  // 3c. clearing rating sends userRating: null when no review exists
  writes = [];
  await changeSelect(shelfRatingSelect, '');
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].userRating, null, 'clearing rating sends userRating: null when no review exists');
  assert.equal(personal.shelf.userRating, null, 'shelf rating cleared in personal state');

  // 3d. an unrated book can receive a 1–5 rating
  writes = [];
  await changeSelect(shelfRatingSelect, '4');
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].userRating, 4, 'unrated book can receive a 1–5 rating');
  assert.equal(personal.shelf.userRating, 4, 'shelf rating set in personal state');

  // 4. transitioning currently_reading / want_to_read -> read with successful API save: smooth-scrolls to #review
  scrolledElements = [];
  writes = [];
  await changeSelect(statusSelect, 'read');
  await click('Save changes');

  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'read');
  assert.equal(writes[0].userRating, undefined, 'transitioning to read without changing rating does not send userRating');
  assert.equal(scrolledElements.length, 1, 'transitioning to read must scroll to #review');
  assert.equal(scrolledElements[0].id, 'review');
  assert.deepEqual(scrolledElements[0].options, { behavior: 'smooth' });
  assert.ok(document.querySelector('.detail-copy .success-notice')?.textContent.includes('Added to Read.'));

  // 4b. date-only save with unchanged rating omits userRating
  scrolledElements = [];
  writes = [];
  const dateInput = document.querySelector('.reading-form input[type="date"]');
  assert.ok(dateInput, 'Date finished input is visible for read status');
  const changeInput = async (inputElement, value) => act(async () => {
    const prototype = dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(inputElement, value);
    inputElement.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await changeInput(dateInput, '2026-09-01');
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'read');
  assert.equal(writes[0].finishedOn, '2026-09-01');
  assert.equal(writes[0].userRating, undefined, 'date-only save with unchanged rating omits userRating');

  // 5. saving read -> read again: does NOT scroll to #review
  scrolledElements = [];
  writes = [];
  await click('Save changes');

  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'read');
  assert.equal(scrolledElements.length, 0, 'read -> read should not scroll to #review');

  // 6. failed save to read does NOT scroll
  failPost = true;
  scrolledElements = [];
  writes = [];
  await changeSelect(statusSelect, 'currently_reading');
  await click('Save changes'); // will fail
  assert.equal(scrolledElements.length, 0, 'failed save must not scroll');
  assert.equal(document.querySelector('.detail-copy .success-notice'), null, 'failed shelf save must clear the previous success notice');
  assert.ok(document.querySelector('.reading-form .error-notice[role="alert"]'), 'failed shelf save must show its error state');
  failPost = false;

  // 7. Local review success notice on save
  await click('Save review');
  const localReviewNotice = document.querySelector('.review-form .success-notice');
  assert.ok(localReviewNotice && localReviewNotice.textContent.includes('Your review has been saved.'), 'ReviewForm renders local success notice');
  const globalNoticeAfterReviewSave = document.querySelector('.detail-copy .success-notice');
  assert.equal(globalNoticeAfterReviewSave, null, 'Global notice is NOT rendered for review save');

  // 7b. Clearing is unavailable when a review exists: UI restriction and save-path guard
  const shelfRatingWithReview = document.querySelector('.reading-form select.shelf-rating');
  const disabledNoRating = [...shelfRatingWithReview.options].find(o => o.value === '');
  assert.equal(disabledNoRating.disabled, true, 'No rating option must be disabled when a review exists');
  const guidance = document.querySelector('.reading-form .field-help');
  assert.ok(guidance && guidance.textContent.includes('cannot be removed while a review exists'), 'Guidance indicates rating cannot be removed while review exists');

  // Programmatic manipulation guard: even if select value is forced to '', save cannot submit userRating: null
  writes = [];
  await changeSelect(shelfRatingWithReview, '');
  await click('Save changes');
  assert.equal(writes.length, 1);
  assert.notEqual(writes[0].userRating, null, 'save-path guard ensures userRating: null cannot be submitted while review exists');
  assert.equal(writes[0].userRating, undefined, 'userRating is omitted when attempting to clear while review exists');

  // 8. Starting another action (save/delete) clears previous local success notice
  failPost = true;
  await click('Save review'); // will fail
  const localNoticeAfterFailedSave = document.querySelector('.review-form .success-notice');
  assert.equal(localNoticeAfterFailedSave, null, 'Failed save clears local success notice');
  failPost = false;

  // Save review again successfully
  await click('Save review');
  assert.ok(document.querySelector('.review-form .success-notice')?.textContent.includes('Your review has been saved.'));

  // 9. Local review success notice on delete
  await click('Delete review');
  const localDeleteNotice = document.querySelector('.review-form .success-notice');
  assert.ok(localDeleteNotice && localDeleteNotice.textContent.includes('Your review has been deleted. Your rating remains.'), 'ReviewForm renders local delete notice');
  const globalNoticeAfterDelete = document.querySelector('.detail-copy .success-notice');
  assert.equal(globalNoticeAfterDelete, null, 'Global notice is NOT rendered for review delete');

  // 9b. After review is deleted, clearing rating is available again and guidance is removed
  const shelfRatingAfterReviewDelete = document.querySelector('.reading-form select.shelf-rating');
  const reenabledNoRating = [...shelfRatingAfterReviewDelete.options].find(o => o.value === '');
  assert.equal(reenabledNoRating.disabled, false, 'No rating option is re-enabled once review is deleted');
  assert.equal(document.querySelector('.reading-form .field-help'), null, 'Guidance is removed once review is deleted');

  // 10. Deep link scrolling is one-shot and cleans URL
  scrolledElements = [];
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(
    h(MemoryRouter, { initialEntries: [`/books/${bookId}?reviewId=rev-public#review-rev-public`] },
      h(Routes, null, h(Route, { path: '/books/:id', element: h('div', null, h(BookDetails), h(LocationDisplay)) }))
    )
  ));
  assert.ok(scrolledElements.some(e => e.id === 'review-rev-public'), 'Scrolls to public review card #review-rev-public');
  assert.equal(document.getElementById('location-display').textContent, `/books/${bookId}`, 'Page 1 deep link URL is cleaned to /books/:id');

  // Remounting cleaned URL (F5 refresh) does NOT scroll again
  scrolledElements = [];
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(
    h(MemoryRouter, { initialEntries: [`/books/${bookId}`] },
      h(Routes, null, h(Route, { path: '/books/:id', element: h('div', null, h(BookDetails), h(LocationDisplay)) }))
    )
  ));
  assert.equal(scrolledElements.length, 0, 'F5 refresh on cleaned URL does not trigger auto-scroll');

  // Page 2 deep link target cleans URL to /books/:id?page=2
  scrolledElements = [];
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(
    h(MemoryRouter, { initialEntries: [`/books/${bookId}?reviewId=rev-p2#review-rev-p2`] },
      h(Routes, null, h(Route, { path: '/books/:id', element: h('div', null, h(BookDetails), h(LocationDisplay)) }))
    )
  ));
  assert.ok(scrolledElements.some(e => e.id === 'review-rev-p2'), 'Scrolls to page 2 review card #review-rev-p2');
  assert.equal(document.getElementById('location-display').textContent, `/books/${bookId}?page=2`, 'Page 2 deep link URL is cleaned to /books/:id?page=2');

  // Existing #review editor deep link scrolls to editor and cleans hash
  scrolledElements = [];
  await act(async () => root.unmount());
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(
    h(MemoryRouter, { initialEntries: [`/books/${bookId}#review`] },
      h(Routes, null, h(Route, { path: '/books/:id', element: h('div', null, h(BookDetails), h(LocationDisplay)) }))
    )
  ));
  assert.ok(scrolledElements.some(e => e.id === 'review'), 'Scrolls to review editor #review');
  assert.equal(document.getElementById('location-display').textContent, `/books/${bookId}`, 'Editor deep link URL cleans hash to /books/:id');
});

test('ShelfForm baseline reconciliation: second save before prop reload does not resend userRating', { timeout: 60000 }, async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost:5173' });
  const original = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, BroadcastChannel: undefined, IS_REACT_ACT_ENVIRONMENT: true
  })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(navigator, 'locks', { value: { request: (_key, _options, run) => run() } });

  const nativeFetch = globalThis.fetch;
  let server, root, session;
  const { createElement: h, act } = await import('react');

  t.after(async () => {
    if (root) await act(async () => root.unmount());
    session?.destroy();
    await server?.close();
    dom.window.close();
    globalThis.fetch = nativeFetch;
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] }
  });

  let postedBodies = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/api/auth/login') {
      return new Response(JSON.stringify({ user: { id: 'u1' }, accessToken: `h.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 900 }))}.s`, expiresIn: 900 }));
    }
    if (url.pathname === '/api/user-books' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      postedBodies.push(body);
      return new Response(JSON.stringify({
        data: {
          bookId: body.bookId,
          status: body.status,
          userRating: body.userRating !== undefined ? body.userRating : 3,
          finishedOn: body.finishedOn || null
        }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const { ShelfForm } = await server.ssrLoadModule('/src/components/ReadingForms.jsx');
  ({ session } = await server.ssrLoadModule('/src/lib/api.js'));
  const { createRoot } = await import('react-dom/client');
  await session.authenticate('login', {});

  root = createRoot(document.getElementById('root'));
  const stalePersonal = {
    bookId: 'b-reconcile',
    shelf: { status: 'want_to_read', userRating: 3 },
    review: null
  };

  await act(async () => root.render(h(ShelfForm, { personal: stalePersonal, onSaved: () => {} })));

  const changeSelect = async (selectElement, value) => act(async () => {
    const prototype = dom.window.HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(selectElement, value);
    selectElement.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  const click = async buttonText => act(async () => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(buttonText));
    assert.ok(button, `button ${buttonText} exists`);
    button.click();
  });

  const ratingSelect = document.querySelector('.shelf-rating');
  const statusSelect = document.querySelector('.reading-form select');

  // 1. Change rating from 3 to 5 and save
  postedBodies = [];
  await changeSelect(ratingSelect, '5');
  await click('Save changes');

  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].userRating, 5, 'first save sends userRating: 5');

  // 2. Without re-rendering ShelfForm with updated prop (simulating stale parent prop before reload reconciliation):
  // User changes status to 'currently_reading' and saves
  postedBodies = [];
  await changeSelect(statusSelect, 'currently_reading');
  await click('Save changes');

  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].status, 'currently_reading');
  assert.equal(postedBodies[0].userRating, undefined, 'second status-only save before reload reconciliation must NOT resend userRating');
});
