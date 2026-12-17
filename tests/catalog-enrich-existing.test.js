import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertApiBase, authorsMatch, checkCoverUrl, editionIsbn13s, fetchPublicCatalog, flagDuplicateWorkKeys, parseEditionDate, proposeForBook, selectPilotBooks, summarize,
} from '../scripts/catalog/enrich-existing.js';

const noSleep = async () => {};
const reply = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300, headers: { get: name => headers[name.toLowerCase()] ?? null }, json: async () => body,
});
const book = (n, extra = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, isbn: `97801414395${String(10 + n).padStart(2, '0')}`.slice(0, 13), title: `Book ${n}`, author: 'Jane Austen',
  description: null, coverImageUrl: null, publicationYear: null, publicationDate: null, ratingsCount: 0, genres: [{ slug: 'classics', name: 'Classics' }], ...extra,
});
const works = items => ({ get: key => items[key] ?? null });
const authors = names => ({ name: key => names[key] ?? null });
const edition = (extra = {}) => ({
  key: '/books/OL1M', title: 'Pride and Prejudice', isbn_13: ['9780141439518'], authors: [{ key: '/authors/OL1A' }], works: [{ key: '/works/OL66554W' }],
  publish_date: 'October 6, 2003', covers: [123], description: 'Publisher text that must never be copied', ...extra,
});
const austenBook = (extra = {}) => ({ ...book(1, { isbn: '9780141439518', title: 'Pride and Prejudice' }), ...extra });
const indexes = {
  works: works({ '/works/OL66554W': { key: '/works/OL66554W', title: 'Pride and prejudice', authorKeys: ['/authors/OL1A'], coverIds: [9], firstPublishDate: '1813', hasDescription: true, snapshotId: 'snap' } }),
  authors: authors({ '/authors/OL1A': 'Jane Austen' }),
};

function openLibraryFetch({ editionBody = edition(), coverStatus = 200, coverType = 'image/jpeg', calls = [] } = {}) {
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', headers: options.headers });
    if (url.startsWith('https://openlibrary.org/isbn/')) return editionBody === null ? reply(404, null) : reply(200, editionBody);
    if (url.startsWith('https://covers.openlibrary.org/')) return reply(coverStatus, null, { 'content-type': coverType });
    throw new Error(`unexpected request ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test('parseEditionDate keeps full dates only as day precision and rejects impossible dates', () => {
  assert.deepEqual(parseEditionDate('October 6, 2003'), { precision: 'day', iso: '2003-10-06', year: 2003 });
  assert.deepEqual(parseEditionDate('2003-10-06'), { precision: 'day', iso: '2003-10-06', year: 2003 });
  assert.deepEqual(parseEditionDate('Oct 2003'), { precision: 'year', iso: null, year: 2003 });
  assert.deepEqual(parseEditionDate('2003'), { precision: 'year', iso: null, year: 2003 });
  assert.deepEqual(parseEditionDate('February 30, 2003'), { precision: null, iso: null, year: null });
  assert.deepEqual(parseEditionDate('c. 1990?'), { precision: null, iso: null, year: null });
  assert.deepEqual(parseEditionDate(null), { precision: null, iso: null, year: null });
});

test('authorsMatch tolerates initials and ordering but not different people', () => {
  assert.equal(authorsMatch('J.R.R. Tolkien', ['J. R. R. Tolkien']), true);
  assert.equal(authorsMatch('Tolkien, John Ronald Reuel', ['J.R.R. Tolkien']), true);
  assert.equal(authorsMatch('Jane Austen', ['Charlotte Bronte']), false);
});

test('selectPilotBooks is deterministic, spreads genres and prefers books with more gaps', () => {
  const sci = { slug: 'science-fiction', name: 'Science Fiction' };
  const books = [
    ...Array.from({ length: 6 }, (_, i) => book(i + 1)),
    ...Array.from({ length: 3 }, (_, i) => book(i + 20, { genres: [sci] })),
    book(40, { genres: [sci], description: 'x', publicationDate: '2000-01-01', coverImageUrl: 'https://example.test/c.jpg', ratingsCount: 99 }),
    book(41, { isbn: null }),
  ];
  const first = selectPilotBooks(books, 6);
  assert.deepEqual(first.map(item => item.id), selectPilotBooks([...books].reverse(), 6).map(item => item.id));
  assert.equal(first.length, 6);
  assert.equal(first.filter(item => item.genres[0].slug === 'science-fiction').length, 3);
  assert.ok(!first.some(item => item.isbn === null));
  assert.ok(!first.some(item => item.id.endsWith('040')), 'a complete, popular book loses to books with gaps');
});

test('assertApiBase requires HTTPS except localhost and rejects credentials', () => {
  assert.equal(assertApiBase('https://api.example.test/api/'), 'https://api.example.test/api');
  assert.equal(assertApiBase('http://localhost:3000/api'), 'http://localhost:3000/api');
  assert.throws(() => assertApiBase('http://api.example.test/api'), /HTTPS/);
  assert.throws(() => assertApiBase('https://user:pass@api.example.test/api'), /credentials/);
});

test('fetchPublicCatalog pages with GET only, sends no credentials and verifies completeness', async () => {
  const calls = [];
  const pages = { 1: [book(1), book(2)], 2: [book(3)] };
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const page = Number(new URL(url).searchParams.get('page'));
    return reply(200, { data: pages[page], pagination: { page, limit: 2, total: 3, totalPages: 2 } });
  };
  const snapshot = await fetchPublicCatalog({ apiBase: 'https://api.example.test/api', fetchImpl, sleep: noSleep, limit: 2 });
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.uniqueIds, 3);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.options.method, undefined);
    assert.deepEqual(Object.keys(call.options.headers), ['Accept']);
    assert.equal(call.options.credentials, undefined);
  }
});

test('fetchPublicCatalog flags duplicate ids and a catalog that changes mid-fetch', async () => {
  const dup = await fetchPublicCatalog({
    apiBase: 'https://api.example.test/api', sleep: noSleep, limit: 2,
    fetchImpl: async url => { const page = Number(new URL(url).searchParams.get('page')); return reply(200, { data: page === 1 ? [book(1), book(2)] : [book(2)], pagination: { page, limit: 2, total: 3, totalPages: 2 } }); },
  });
  assert.equal(dup.complete, false);
  await assert.rejects(fetchPublicCatalog({
    apiBase: 'https://api.example.test/api', sleep: noSleep, limit: 2,
    fetchImpl: async url => { const page = Number(new URL(url).searchParams.get('page')); return reply(200, { data: [book(page)], pagination: { page, limit: 2, total: page === 1 ? 3 : 4, totalPages: 2 } }); },
  }), /changed during fetch/);
});

test('a confirmed match proposes a work key, full edition date and a valid cover, and never a description', async () => {
  const fetchImpl = openLibraryFetch();
  const record = await proposeForBook(austenBook(), { fetchImpl, sleep: noSleep, ...indexes, now: () => new Date('2026-12-17T00:00:00Z') });
  assert.equal(record.status, 'confirmed');
  assert.equal(record.proposals.workKey.value, '/works/OL66554W');
  assert.equal(record.proposals.workKey.action, 'set_if_null');
  assert.equal(record.proposals.workKey.source, 'https://openlibrary.org/isbn/9780141439518.json');
  assert.equal(record.proposals.publicationDate.value, '2003-10-06');
  assert.equal(record.proposals.publicationYear.value, 2003);
  assert.equal(record.proposals.description.action, 'skip');
  assert.equal(record.proposals.description.reason, 'no_documented_rights');
  assert.equal(record.proposals.description.openLibraryHasDescription, true);
  assert.ok(!JSON.stringify(record).includes('Publisher text'), 'description text never leaves the provider response');
  assert.equal(record.proposals.cover.proposed.ok, true);
  assert.equal(record.proposals.cover.proposed.url, 'https://covers.openlibrary.org/b/id/123-L.jpg?default=false');
  assert.deepEqual(fetchImpl.calls.map(call => call.method), ['GET', 'HEAD']);
  assert.equal(record.before.openLibraryWorkKey, 'unknown (not exposed by the public API)');
});

test('an existing Open Library cover is validated instead of the proposed one, and a broken one is reported', async () => {
  const fetchImpl = openLibraryFetch({ coverStatus: 404 });
  const record = await proposeForBook(austenBook({ coverImageUrl: 'https://covers.openlibrary.org/b/id/55-L.jpg?default=false' }), { fetchImpl, sleep: noSleep, ...indexes });
  assert.equal(record.proposals.cover.existing.ok, false);
  assert.equal(record.proposals.cover.existing.reason, 'not_found');
  assert.equal(record.proposals.cover.proposed, null);
  assert.equal(fetchImpl.calls.filter(call => call.method === 'HEAD').length, 1);
});

test('covers on other hosts are never requested', async () => {
  const calls = [];
  const result = await checkCoverUrl('https://images4.penguinrandomhouse.com/cover/1', { fetchImpl: async url => { calls.push(url); return reply(200, null); }, sleep: noSleep });
  assert.equal(result.checked, false);
  assert.equal(result.reason, 'non_open_library_host');
  assert.deepEqual(calls, []);
  assert.equal((await checkCoverUrl('http://covers.openlibrary.org/b/id/1-L.jpg', { fetchImpl: async () => reply(200, null), sleep: noSleep })).checked, false);
});

test('an HTML response for a cover is not a valid image', async () => {
  const result = await checkCoverUrl('https://covers.openlibrary.org/b/id/1-L.jpg?default=false', { fetchImpl: async () => reply(200, null, { 'content-type': 'text/html' }), sleep: noSleep });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_an_image');
});

test('an ISBN missing from Open Library is not_found and an author mismatch is uncertain but keeps the proposal', async () => {
  const missing = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: null }), sleep: noSleep, ...indexes });
  assert.equal(missing.status, 'not_found');
  assert.equal(missing.proposals.workKey, null);
  const wrong = await proposeForBook(austenBook({ author: 'Charlotte Bronte' }), { fetchImpl: openLibraryFetch(), sleep: noSleep, ...indexes });
  assert.equal(wrong.status, 'uncertain');
  assert.ok(wrong.reasons.includes('author_mismatch'));
  assert.equal(wrong.proposals.workKey.value, '/works/OL66554W');
});

test('multiple works, an unknown local work, or unresolved authors are uncertain, never confirmed', async () => {
  const multi = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: edition({ works: [{ key: '/works/OL1W' }, { key: '/works/OL2W' }] }) }), sleep: noSleep, ...indexes });
  assert.equal(multi.status, 'uncertain');
  assert.equal(multi.proposals.workKey, null);
  const absent = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch(), sleep: noSleep, works: works({}), authors: indexes.authors });
  assert.ok(absent.reasons.includes('work_missing_from_local_index'));
  assert.equal(absent.status, 'uncertain');
  const nameless = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch(), sleep: noSleep, works: indexes.works, authors: authors({}) });
  assert.equal(nameless.status, 'uncertain');
});

test('date conflicts with existing values are reported and year-only editions propose no full date', async () => {
  const conflict = await proposeForBook(austenBook({ publicationYear: 2010 }), { fetchImpl: openLibraryFetch(), sleep: noSleep, ...indexes });
  assert.equal(conflict.status, 'conflict');
  assert.ok(conflict.conflicts.some(item => item.field === 'publicationYear'));
  const yearOnly = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: edition({ publish_date: '2003' }) }), sleep: noSleep, ...indexes });
  assert.equal(yearOnly.proposals.publicationDate, null);
  assert.equal(yearOnly.proposals.publicationYear.value, 2003);
  assert.ok(yearOnly.reasons.includes('edition_date_not_full'));
});

test('the same work key proposed for two books is flagged as a conflict', async () => {
  const records = [];
  for (const id of [1, 2]) records.push(await proposeForBook(austenBook({ id: `id-${id}` }), { fetchImpl: openLibraryFetch(), sleep: noSleep, ...indexes }));
  flagDuplicateWorkKeys(records);
  assert.deepEqual(records.map(record => record.status), ['conflict', 'conflict']);
  assert.equal(records[0].conflicts[0].reason, 'duplicate_work_key_in_batch');
  const summary = summarize(records);
  assert.equal(summary.descriptionsProposed, 0);
  assert.equal(summary.descriptionsSkippedNoDocumentedRights, 2);
  assert.equal(summary.conflicts, 2);
});

test('provider requests identify the client and only target Open Library hosts', async () => {
  const fetchImpl = openLibraryFetch();
  await proposeForBook(austenBook(), { fetchImpl, sleep: noSleep, ...indexes });
  for (const call of fetchImpl.calls) {
    assert.match(new URL(call.url).hostname, /^(openlibrary\.org|covers\.openlibrary\.org)$/);
    assert.match(call.headers['User-Agent'], /^BookishCatalogResolver\//);
  }
});

test('editionIsbn13s converts ISBN-10 with checksum validation and ignores invalid identifiers', () => {
  assert.deepEqual(editionIsbn13s({ isbn_10: ['0141439513'] }), ['9780141439518']);
  assert.deepEqual(editionIsbn13s({ isbn_10: ['0-14-143951-3'], isbn_13: ['978-0-14-143951-8'] }), ['9780141439518']);
  assert.deepEqual(editionIsbn13s({ isbn_10: ['0141439514'], isbn_13: ['9780141439519'] }), [], 'bad checksums are dropped');
  assert.deepEqual(editionIsbn13s({ isbn_10: [141439513, null], isbn_13: 'x' }), []);
  assert.deepEqual(editionIsbn13s({}), []);
});

test('an edition listing only the ISBN-10 of the requested ISBN-13 is no longer an ISBN mismatch', async () => {
  const body = edition({ isbn_13: undefined, isbn_10: ['0141439513'] });
  const record = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: body }), sleep: noSleep, ...indexes });
  assert.equal(record.status, 'confirmed');
  assert.ok(!record.reasons.includes('isbn_not_listed_on_edition'));
});

test('an edition whose ISBNs differ, or whose ISBN-10 has a bad checksum, stays uncertain', async () => {
  const other = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: edition({ isbn_13: ['9780141439556'] }) }), sleep: noSleep, ...indexes });
  assert.equal(other.status, 'uncertain');
  assert.ok(other.reasons.includes('isbn_not_listed_on_edition'));
  const bad = await proposeForBook(austenBook(), { fetchImpl: openLibraryFetch({ editionBody: edition({ isbn_13: undefined, isbn_10: ['0141439514'] }) }), sleep: noSleep, ...indexes });
  assert.equal(bad.status, 'uncertain');
});

test('the ISBN fix does not relax author or title checks', async () => {
  const body = edition({ isbn_13: undefined, isbn_10: ['0141439513'] });
  const author = await proposeForBook(austenBook({ author: 'Charlotte Bronte' }), { fetchImpl: openLibraryFetch({ editionBody: body }), sleep: noSleep, ...indexes });
  assert.ok(author.reasons.includes('author_mismatch'));
  assert.equal(author.status, 'uncertain');
  const title = await proposeForBook(austenBook({ title: 'Emma' }), { fetchImpl: openLibraryFetch({ editionBody: { ...body, title: 'Persuasion' } }), sleep: noSleep, ...indexes });
  assert.ok(title.reasons.includes('title_mismatch'));
  assert.equal(title.status, 'uncertain');
});
