import '../setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../src/lib/prisma.js';
import { listBooks } from '../../src/services/books.js';
import { parseEnv } from '../../src/config/env.js';
import { bookFromSearchResult, createOpenLibraryFill, isSameBook } from '../../src/services/open-library-fill.js';

let nextWork = 910000000;
const doc = (title, author, overrides = {}, edition = {}) => ({
  key: `/works/OL${nextWork++}W`, title, author_name: [author], cover_i: 11, first_publish_year: 2021, subject: ['Fiction, romance, contemporary'],
  editions: { docs: [{ title, language: ['eng'], cover_i: 22, isbn: [], ...edition }] }, ...overrides,
});
const query = q => ({ q, page: 1, limit: 20, sort: 'rating', order: 'desc' });

function fakeLibrary(docs, { status = 200, coverStatus = 200, gate } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    if (options.method === 'HEAD') return new Response(null, { status: coverStatus, headers: { 'content-type': 'image/jpeg' } });
    calls.push(new URL(url).searchParams.get('q'));
    await gate;
    return new Response(JSON.stringify({ docs }), { status });
  };
  return { calls, fetchImpl };
}
const fillWith = (library, options = {}) => createOpenLibraryFill({ enabled: true, dailyLimit: 500, paceMs: 0, sleep: async () => {}, fetchImpl: library.fetchImpl, ...options });

test('the switch defaults to on only in production', () => {
  const flag = overrides => parseEnv({ ...process.env, CLIENT_ORIGIN: 'https://bookish.example', OPEN_LIBRARY_SEARCH_FILL: '', ...overrides }).OPEN_LIBRARY_SEARCH_FILL;
  assert.equal(flag({ NODE_ENV: 'production' }), true);
  assert.equal(flag({ NODE_ENV: 'production', OPEN_LIBRARY_SEARCH_FILL: 'false' }), false);
  assert.equal(flag({ NODE_ENV: 'test' }), false);
  assert.equal(flag({ NODE_ENV: 'development', OPEN_LIBRARY_SEARCH_FILL: 'true' }), true);
});

test('bookFromSearchResult keeps only confirmed English books that match the query', () => {
  assert.equal(bookFromSearchResult('zyxal days marrow', doc("Zyxal's Nights", 'Ana Marrow')), null, 'every word must match');
  const kept = bookFromSearchResult('zyxals nights marrow', doc("Zyxal's Nights", 'Ana Marrow', {}, { isbn: ['9783736321274', '9781728274898'] }));
  assert.equal(kept.isbn, '9781728274898');
  assert.equal(kept.coverImageUrl, 'https://covers.openlibrary.org/b/id/22-L.jpg?default=false');
  assert.ok(kept.genres.includes('romance'));
  assert.equal(bookFromSearchResult('zyxal', doc('Zyxal', 'Ana', {}, { isbn: ['9783736321274'] })).isbn, null, 'foreign ISBN is not stored');
  for (const rejected of [
    doc('Zyxal', 'Ana', { cover_i: undefined }, { cover_i: undefined }),
    doc('Zyxal', 'Ana', { author_name: [] }),
    doc('Zyxal', 'Ana', {}, { language: ['ger'] }),
    doc('Zyxal', 'Ana', {}, { language: undefined }),
    doc('Zyxal', 'Ana', { key: '/works/evil' }),
    doc('Zyxal', 'Ana', { editions: { docs: [] } }),
    doc('Zyxal', 'Zyxal Entertainment Inc'),
    doc('Summary of Zyxal', 'Ana'),
    doc('Zyxal / Zyxal Two / Zyxal Three', 'Ana'),
    doc('Zyxal Series 3 Books Set', 'Ana'),
    doc('Zyxal Audiobook', 'Ana'),
  ]) assert.equal(bookFromSearchResult('zyxal', rejected), null, JSON.stringify(rejected.title));
});

test('isSameBook ignores subtitles but not different titles or authors', () => {
  const book = (title, author) => ({ title, author });
  assert.ok(isSameBook(book('Zyxal: A Novel', 'Ana Marrow'), book('Zyxal', 'A. Marrow')));
  assert.ok(isSameBook(book('Zyxal (Series, #1)', 'Ana Marrow'), book('Zyxal', 'Ana Marrow')));
  assert.ok(isSameBook(book('Zyxal & the Moon', 'Ana Marrow'), book('Zyxal and the Moon', 'Ana Marrow')));
  assert.ok(!isSameBook(book('Zyxal', 'Ana Marrow'), book('Zyxal', 'Bea Stone')));
  assert.ok(!isSameBook(book('Zyxal: One', 'Ana Marrow'), book('Zyxal: Two', 'Ana Marrow')));
});

test('Open Library search fill', { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 }, async t => {
  const clear = () => prisma.book.deleteMany({ where: { OR: [{ openLibraryWorkKey: { startsWith: '/works/OL91' } }, { title: { startsWith: 'Qwyx' } }] } });
  await clear();
  const romance = await prisma.genre.upsert({ where: { slug: 'romance' }, update: {}, create: { name: 'Romance', slug: 'romance' } });
  t.after(async () => { await clear(); await prisma.$disconnect(); });
  t.afterEach(clear);

  await t.test('adds a missing book once and finds it in the catalog', async () => {
    const library = fakeLibrary([doc('Qwyx Rising', 'Ana Marrow')]);
    const fill = fillWith(library);
    assert.equal(await fill(query('qwyx rising'), 0), true);
    const result = await listBooks(query('qwyx rising'));
    assert.equal(result.pagination.total, 1);
    assert.equal(result.data[0].author, 'Ana Marrow');
    assert.ok(result.data[0].genres.some(genre => genre.id === romance.id));
    await fill(query('QWYX  Rising!'), 0);
    assert.equal(library.calls.length, 1, 'the same search is remembered');
  });

  await t.test('does not duplicate books, also under concurrent searches', async () => {
    await prisma.book.create({ data: { title: 'Qwyx Falling: A Novel', author: 'Ana Marrow' } });
    const docs = [doc('Qwyx Falling', 'Ana Marrow'), doc('Qwyx Dawn', 'Ana Marrow'), doc('Qwyx Dawn', 'Ana Marrow')];
    await Promise.all([fillWith(fakeLibrary(docs))(query('qwyx'), 0), fillWith(fakeLibrary(docs))(query('qwyx'), 0)]);
    assert.equal(await prisma.book.count({ where: { title: { startsWith: 'Qwyx' } } }), 2);
  });

  await t.test('adds at most five books per search and respects the daily limit', async () => {
    const docs = Array.from({ length: 8 }, (_, index) => doc(`Qwyx Part ${'abcdefgh'[index]}`, 'Ana Marrow'));
    const before = await prisma.book.count({ where: { openLibraryWorkKey: { not: null }, createdAt: { gte: new Date(Date.now() - 86400000) } } });
    await fillWith(fakeLibrary(docs), { dailyLimit: before + 7 })(query('qwyx part'), 0);
    assert.equal(await prisma.book.count({ where: { title: { startsWith: 'Qwyx' } } }), 5);
    await fillWith(fakeLibrary(docs), { dailyLimit: before + 7 })(query('qwyx part'), 0);
    assert.equal(await prisma.book.count({ where: { title: { startsWith: 'Qwyx' } } }), 7);
    const blocked = fakeLibrary(docs);
    assert.equal(await fillWith(blocked, { dailyLimit: before + 7 })(query('qwyx part'), 0), false);
    assert.equal(blocked.calls.length, 0, 'no lookup once the limit is reached');
  });

  await t.test('stays quiet when off, filtered, paged, short or well stocked', async () => {
    const library = fakeLibrary([doc('Qwyx', 'Ana Marrow')]);
    await fillWith(library, { enabled: false })(query('qwyx'), 0);
    const fill = fillWith(library);
    await fill({ ...query('qwyx'), page: 2 }, 0);
    await fill({ ...query('qwyx'), genre: 'romance' }, 0);
    await fill({ ...query('qwyx'), author: 'Ana' }, 0);
    await fill(query('q!'), 0);
    await fill(query('qwyx'), 5);
    await fill({ page: 1 }, 0);
    assert.equal(library.calls.length, 0);
  });

  await t.test('failures and missing covers add nothing and never throw', async () => {
    assert.equal(await fillWith(fakeLibrary([doc('Qwyx', 'Ana')], { coverStatus: 404 }))(query('qwyx'), 0), false);
    const limited = fakeLibrary([], { status: 429 });
    const fill = fillWith(limited);
    assert.equal(await fill(query('qwyx one'), 0), false);
    assert.equal(await fill(query('qwyx two'), 0), false);
    assert.equal(limited.calls.length, 1, 'a rate limit pauses further lookups');
    const limitedCovers = fakeLibrary([doc('Qwyx One', 'Ana'), doc('Qwyx Two', 'Ana')], { coverStatus: 429 });
    const fillCovers = fillWith(limitedCovers);
    await fillCovers(query('qwyx one'), 0);
    await fillCovers(query('qwyx two'), 0);
    assert.equal(limitedCovers.calls.length, 1, 'a cover rate limit pauses lookups too');
    assert.equal(await prisma.book.count({ where: { title: { startsWith: 'Qwyx' } } }), 0);
  });

  await t.test('a slow lookup does not hold the reader and still completes', async () => {
    let open; const gate = new Promise(resolve => { open = resolve; });
    const fill = fillWith(fakeLibrary([doc('Qwyx Slow', 'Ana Marrow')], { gate }), { waitMs: 20 });
    assert.equal(await fill(query('qwyx slow'), 0), false);
    assert.equal(await fill(query('qwyx slow'), 2), false);
    open();
    for (let i = 0; i < 50 && !await prisma.book.count({ where: { title: 'Qwyx Slow' } }); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await prisma.book.count({ where: { title: 'Qwyx Slow' } }), 1);
  });
});
