import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAuthorName, normalizeIsbn10ToIsbn13, normalizeIsbn13, normalizeTitle } from './normalize.js';
import { requestProvider, requireObject, responseJson } from './providers/errors.js';

// Read-only enrichment proposals for books that already exist in the catalog.
// Nothing here writes to a database; every function returns data.

export const OPEN_LIBRARY_ORIGIN = 'https://openlibrary.org';
export const COVERS_HOST = 'covers.openlibrary.org';
const USER_AGENT = 'BookishCatalogResolver/2.0 (curated catalog resolution; contact: local-project)';
const WORK_KEY = /^\/works\/OL\d+W$/;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;

export function assertApiBase(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('API base must use HTTPS');
  if (url.search || url.hash || url.username || url.password) throw new Error('API base must not contain credentials, a query or a fragment');
  return url.toString().replace(/\/+$/, '');
}

// Public GET-only snapshot of /books. No credentials are ever sent.
export async function fetchPublicCatalog({ apiBase, fetchImpl = fetch, sleep = delay, pageDelayMs = 500, timeout = 60_000, limit = 100, now = () => new Date() } = {}) {
  const base = assertApiBase(apiBase);
  const books = [];
  let total = null;
  let totalPages = null;
  for (let page = 1; totalPages === null || page <= totalPages; page++) {
    const { response, attempts } = await requestProvider({
      provider: 'bookish_api', stage: 'books', url: `${base}/books?page=${page}&limit=${limit}`, fetchImpl, sleep, timeout,
      headers: { Accept: 'application/json' },
    });
    const body = requireObject({ provider: 'bookish_api', stage: 'books', value: await responseJson({ provider: 'bookish_api', stage: 'books', response, attempts }), attempts });
    if (!Array.isArray(body.data) || !Number.isInteger(body.pagination?.total) || !Number.isInteger(body.pagination?.totalPages)) {
      throw new Error(`Unexpected /books response on page ${page}`);
    }
    if (total !== null && body.pagination.total !== total) throw new Error(`Catalog changed during fetch: total ${total} became ${body.pagination.total}`);
    total = body.pagination.total;
    totalPages = body.pagination.totalPages;
    books.push(...body.data);
    if (page < totalPages) await sleep(pageDelayMs);
  }
  const ids = new Set(books.map(book => book.id));
  const complete = books.length === total && ids.size === total;
  return { fetchedAt: now().toISOString(), apiBase: base, total, received: books.length, uniqueIds: ids.size, complete, books };
}

const hasText = value => typeof value === 'string' && value.trim() !== '';

// Deterministic: books missing the most fields first, then most-rated, round-robin across primary genres.
export function selectPilotBooks(books, count = 50) {
  const eligible = books.filter(book => /^\d{13}$/.test(book.isbn ?? ''));
  const missing = book => (hasText(book.description) ? 0 : 1) + (book.publicationDate ? 0 : 1) + (hasText(book.coverImageUrl) ? 0 : 1);
  const rank = (a, b) => missing(b) - missing(a) || (b.ratingsCount ?? 0) - (a.ratingsCount ?? 0) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
  const groups = new Map();
  for (const book of [...eligible].sort(rank)) {
    const slug = [...(book.genres ?? [])].sort((a, b) => a.name.localeCompare(b.name))[0]?.slug ?? 'none';
    if (!groups.has(slug)) groups.set(slug, []);
    groups.get(slug).push(book);
  }
  const queues = [...groups.values()];
  const picked = [];
  while (picked.length < count && queues.some(queue => queue.length)) {
    for (const queue of queues) {
      if (queue.length && picked.length < count) picked.push(queue.shift());
    }
  }
  return picked;
}

export function parseEditionDate(raw) {
  const value = text(raw);
  if (!value) return { precision: null, iso: null, year: null };
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return dayResult(Number(match[1]), Number(match[2]), Number(match[3]));
  match = value.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (match) {
    const month = MONTHS.findIndex(name => name.startsWith(match[1].toLowerCase()) && match[1].length >= 3) + 1;
    if (month) return dayResult(Number(match[3]), month, Number(match[2]));
  }
  match = value.match(/^(?:[A-Za-z]+\.?\s+)?(\d{4})$/);
  if (match) return { precision: 'year', iso: null, year: Number(match[1]) };
  return { precision: null, iso: null, year: null };
}

function dayResult(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const valid = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return valid ? { precision: 'day', iso: date.toISOString().slice(0, 10), year } : { precision: null, iso: null, year: null };
}

const tokens = name => new Set(normalizeAuthorName(name).split(/[ ,]+/).filter(token => token.length > 1));

export function authorsMatch(bookAuthor, names) {
  const wanted = tokens(bookAuthor);
  if (!wanted.size) return false;
  return names.some(name => {
    const other = tokens(name);
    return other.size && ([...wanted].every(token => other.has(token)) || [...other].every(token => wanted.has(token)));
  });
}

export function titlesMatch(bookTitle, ...candidates) {
  const wanted = normalizeTitle(bookTitle);
  if (!wanted) return false;
  return candidates.filter(Boolean).map(normalizeTitle).some(title => title && (title === wanted || title.startsWith(`${wanted} `) || wanted.startsWith(`${title} `)));
}

function openJson({ fetchImpl, sleep, timeout }) {
  return async url => {
    const { response, attempts } = await requestProvider({
      provider: 'open_library', stage: 'isbn', url, fetchImpl, sleep, timeout, redirect: 'follow', acceptedStatuses: [404],
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });
    if (response.status === 404) return null;
    return requireObject({ provider: 'open_library', stage: 'isbn', value: await responseJson({ provider: 'open_library', stage: 'isbn', response, attempts }), attempts });
  };
}

// Edition ISBN-13s: valid ISBN-13s plus ISBN-10s converted with a checksum check. Invalid values are ignored.
export function editionIsbn13s(edition) {
  const found = new Set();
  const list = value => (Array.isArray(value) ? value : []).map(String);
  for (const value of list(edition?.isbn_13)) { try { found.add(normalizeIsbn13(value)); } catch { /* ignore invalid */ } }
  for (const value of list(edition?.isbn_10)) { try { found.add(normalizeIsbn10ToIsbn13(value)); } catch { /* ignore invalid */ } }
  return [...found];
}

export async function checkCoverUrl(url, { fetchImpl = fetch, sleep = delay, timeout = 10_000 } = {}) {
  let target;
  try { target = new URL(url); } catch { return { url, checked: false, ok: false, reason: 'invalid_url' }; }
  if (target.protocol !== 'https:' || target.hostname !== COVERS_HOST) return { url, checked: false, ok: null, reason: 'non_open_library_host' };
  try {
    const { response } = await requestProvider({
      provider: 'open_library', stage: 'cover', url: target.toString(), fetchImpl: (u, o) => fetchImpl(u, { ...o, method: 'HEAD' }), sleep, timeout,
      redirect: 'follow', acceptedStatuses: [404], headers: { 'User-Agent': USER_AGENT },
    });
    const type = response.headers?.get?.('content-type') ?? null;
    const ok = response.status === 200 && /^image\//i.test(type ?? '');
    return { url, checked: true, ok, status: response.status, contentType: type, reason: ok ? null : response.status === 404 ? 'not_found' : 'not_an_image' };
  } catch (error) {
    return { url, checked: true, ok: false, status: error.status ?? null, reason: error.code ?? 'request_failed' };
  }
}

const coverUrl = id => `https://covers.openlibrary.org/b/id/${id}-L.jpg?default=false`;

export async function proposeForBook(book, { fetchImpl = fetch, sleep = delay, paceMs = 1100, timeout = 10_000, works, authors, now = () => new Date() } = {}) {
  const checkedAt = now().toISOString();
  const get = openJson({ fetchImpl, sleep, timeout });
  const before = {
    title: book.title, author: book.author, publicationYear: book.publicationYear ?? null, publicationDate: book.publicationDate ?? null,
    coverImageUrl: book.coverImageUrl ?? null, hasDescription: hasText(book.description), openLibraryWorkKey: 'unknown (not exposed by the public API)',
  };
  const record = {
    bookId: book.id, isbn: book.isbn, status: 'error', reasons: [], conflicts: [], checkedAt, before,
    proposals: {
      workKey: null, edition: null, publicationDate: null, publicationYear: null, cover: null,
      description: { action: 'skip', reason: 'no_documented_rights', openLibraryHasDescription: null },
    },
  };
  let isbn;
  try { isbn = normalizeIsbn13(book.isbn); } catch { record.reasons.push('invalid_isbn'); return record; }

  let edition;
  try { edition = await get(`${OPEN_LIBRARY_ORIGIN}/isbn/${isbn}.json`); }
  catch (error) { record.reasons.push(`isbn_lookup_failed:${error.code ?? 'error'}`); return record; }
  await sleep(paceMs);
  const editionSource = `${OPEN_LIBRARY_ORIGIN}/isbn/${isbn}.json`;
  if (!edition) { record.status = 'not_found'; record.reasons.push('isbn_not_in_open_library'); return record; }

  const workKeys = (Array.isArray(edition.works) ? edition.works : []).map(item => item?.key).filter(key => WORK_KEY.test(key ?? ''));
  const editionKey = typeof edition.key === 'string' && /^\/books\/OL\d+M$/.test(edition.key) ? edition.key : null;
  const editionIsbns = editionIsbn13s(edition);
  const reasons = [];
  if (!workKeys.length) reasons.push('edition_has_no_work');
  if (workKeys.length > 1) reasons.push('edition_has_multiple_works');
  const listedRaw = [edition.isbn_13, edition.isbn_10].flat().filter(value => value !== undefined && value !== null).length;
  if (listedRaw && !editionIsbns.includes(isbn)) reasons.push('isbn_not_listed_on_edition');

  const workKey = workKeys.length === 1 ? workKeys[0] : null;
  const work = workKey ? works?.get(workKey) ?? null : null;
  if (workKey && works && !work) reasons.push('work_missing_from_local_index');
  const editionAuthorKeys = (Array.isArray(edition.authors) ? edition.authors : []).map(item => item?.key);
  const authorNames = [...new Set([...editionAuthorKeys, ...(work?.authorKeys ?? [])].map(key => authors?.name(key)).filter(Boolean))];
  if (!authorNames.length) reasons.push('author_names_unresolved');
  else if (!authorsMatch(book.author, authorNames)) reasons.push('author_mismatch');
  if (!titlesMatch(book.title, edition.title, [edition.title, edition.subtitle].filter(Boolean).join(' '), work?.title)) reasons.push('title_mismatch');

  record.proposals.edition = { key: editionKey, title: text(edition.title), publishDateRaw: text(edition.publish_date), publishers: edition.publishers ?? [], source: editionSource };
  record.proposals.description.openLibraryHasDescription = Boolean(edition.description) || Boolean(work?.hasDescription);
  if (workKey) {
    record.proposals.workKey = {
      value: workKey, action: 'set_if_null', source: editionSource, indexSource: work ? `local works index ${work.snapshotId ?? ''}`.trim() : null,
      workTitle: work?.title ?? null, workFirstPublishDate: work?.firstPublishDate ?? null,
    };
  }

  const date = parseEditionDate(edition.publish_date);
  if (date.year) {
    record.proposals.publicationYear = { value: date.year, action: before.publicationYear === null ? 'set_if_null' : 'none', source: editionSource };
    if (before.publicationYear !== null && before.publicationYear !== date.year) record.conflicts.push({ field: 'publicationYear', existing: before.publicationYear, proposed: date.year });
  }
  if (date.iso) {
    record.proposals.publicationDate = { value: date.iso, action: before.publicationDate === null ? 'set_if_null' : 'none', source: editionSource };
    if (before.publicationDate !== null && before.publicationDate !== date.iso) record.conflicts.push({ field: 'publicationDate', existing: before.publicationDate, proposed: date.iso });
    if (before.publicationYear !== null && before.publicationYear !== date.year) record.conflicts.push({ field: 'publicationYearVsDate', existing: before.publicationYear, proposed: date.year });
  } else if (date.year) record.reasons.push('edition_date_not_full');

  const proposedCoverId = (Array.isArray(edition.covers) ? edition.covers : []).find(id => Number.isSafeInteger(id) && id > 0)
    ?? (work?.coverIds ?? []).find(id => Number.isSafeInteger(id) && id > 0) ?? null;
  const existing = before.coverImageUrl ? await checkCoverUrl(before.coverImageUrl, { fetchImpl, sleep, timeout }) : null;
  let proposed = null;
  if (existing?.checked) await sleep(paceMs);
  if (proposedCoverId && !existing?.checked) {
    proposed = await checkCoverUrl(coverUrl(proposedCoverId), { fetchImpl, sleep, timeout });
    await sleep(paceMs);
  }
  record.proposals.cover = { existing, proposed, proposedCoverId, action: 'none', note: 'cover URLs are validated only; none is proposed for replacement' };

  record.reasons.push(...reasons);
  record.status = !workKey || reasons.some(reason => ['edition_has_no_work', 'edition_has_multiple_works', 'work_missing_from_local_index', 'author_names_unresolved', 'author_mismatch', 'title_mismatch', 'isbn_not_listed_on_edition'].includes(reason)) ? 'uncertain' : 'confirmed';
  if (record.conflicts.length) record.status = record.status === 'confirmed' ? 'conflict' : record.status;
  return record;
}

// A work key must not be proposed for two books of the same batch (the column is unique).
export function flagDuplicateWorkKeys(records) {
  const byKey = new Map();
  for (const record of records) {
    const key = record.proposals.workKey?.value;
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), record]);
  }
  for (const [key, group] of byKey) {
    if (group.length < 2) continue;
    for (const record of group) {
      record.conflicts.push({ field: 'openLibraryWorkKey', proposed: key, reason: 'duplicate_work_key_in_batch', bookIds: group.map(item => item.bookId) });
      if (record.status === 'confirmed') record.status = 'conflict';
    }
  }
  return records;
}

export function summarize(records, { snapshot = null } = {}) {
  const count = predicate => records.filter(predicate).length;
  const byStatus = {};
  for (const record of records) byStatus[record.status] = (byStatus[record.status] ?? 0) + 1;
  return {
    books: records.length, byStatus,
    workKeysProposed: count(record => record.proposals.workKey),
    workKeysConfirmed: count(record => record.proposals.workKey && record.status === 'confirmed'),
    publicationDatesProposed: count(record => record.proposals.publicationDate?.action === 'set_if_null'),
    publicationYearsProposed: count(record => record.proposals.publicationYear?.action === 'set_if_null'),
    coversChecked: count(record => record.proposals.cover?.existing?.checked || record.proposals.cover?.proposed?.checked),
    coversValid: count(record => record.proposals.cover?.existing?.ok === true || record.proposals.cover?.proposed?.ok === true),
    coversInvalid: count(record => record.proposals.cover?.existing?.ok === false || record.proposals.cover?.proposed?.ok === false),
    coversSkippedNonOpenLibrary: count(record => record.proposals.cover?.existing?.reason === 'non_open_library_host'),
    descriptionsProposed: 0,
    descriptionsSkippedNoDocumentedRights: records.length,
    conflicts: count(record => record.conflicts.length),
    snapshot,
  };
}

export function renderTable(records) {
  const cell = value => String(value ?? '').replace(/\|/g, '/');
  const cover = record => {
    const check = record.proposals.cover?.existing?.checked ? ['existing', record.proposals.cover.existing] : record.proposals.cover?.proposed?.checked ? ['proposed', record.proposals.cover.proposed] : null;
    return check ? `${check[0]} ${check[1].ok ? 'ok' : `invalid (${check[1].reason})`}` : record.proposals.cover?.existing?.reason === 'non_open_library_host' ? 'not checked (other host)' : '-';
  };
  const rows = records.map(record => [
    record.title ?? record.before.title, record.status, record.proposals.workKey?.value ?? '-',
    `${record.before.publicationDate ?? record.before.publicationYear ?? '-'} -> ${record.proposals.publicationDate?.value ?? record.proposals.publicationYear?.value ?? '-'}`,
    cover(record), [...record.reasons, ...record.conflicts.map(item => `conflict:${item.field}`)].join(', ') || '-',
  ].map(cell).join(' | '));
  return ['| Title | Status | Proposed work key | Date before -> proposed | Cover | Notes |', '|---|---|---|---|---|---|', ...rows.map(row => `| ${row} |`)].join('\n');
}
