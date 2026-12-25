import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { checkCoverUrl } from '../../scripts/catalog/enrich-existing.js';
import { disallowedVariant, matchAuthor } from '../../scripts/catalog/match.js';
import { normalizeIsbn13, normalizeTitle } from '../../scripts/catalog/normalize.js';
import { pilotDisqualificationReason } from '../../scripts/catalog/pilot-planner.js';
import { mapCategoryStringToGenres } from '../../scripts/catalog/prh-genre-map.js';
import { titleForWorkIdentity } from '../../scripts/catalog/work-identity.js';

// When a catalog search finds little, look the query up in Open Library and add
// the books that clearly match it. A reader only ever sees ordinary results.

const SEARCH_URL = 'https://openlibrary.org/search.json';
const USER_AGENT = 'BookishCatalog/1.0 (reader search)';
const FIELDS = ['key', 'title', 'subtitle', 'author_name', 'cover_i', 'first_publish_year', 'subject', 'editions',
  ...['key', 'title', 'subtitle', 'isbn', 'language', 'cover_i', 'format'].map(field => `editions.${field}`)].join(',');
const WORK_KEY = /^\/works\/OL\d+W$/;
const ENGLISH_ISBN = /^(?:978[01]|9798)/;
const NOT_ONE_BOOK = /\s\/\s|\b(?:box(?:ed)?\s*set|books?\s+set|\d+\s*books?|books?\s+\d+\s*(?:-|–|to|&)\s*\d+|collection|bundle|sampler|workbook|colou?ring\s+book|analysis\s+of|sparknotes|cliffs?notes)\b/i;
const COMPANY = /\b(?:inc|llc|ltd|corp(?:oration)?|entertainment|studios?|publish(?:ing|ers?)|press|staff|editors)\b/i;
export const MAX_ADDED_PER_SEARCH = 5;
const FEW_RESULTS = 5;
const MAX_QUEUED = 10;
const MAX_REMEMBERED = 1000;
const DAY = 24 * 60 * 60 * 1000;
const ADVISORY_LOCK = 7203115;

const fold = value => value.normalize('NFD').replace(/[\u0300-\u036f'’‘`´]/g, '').toLowerCase()
  .replace(/\.\s*(?=[^\s.]\.)/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const text = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
const coverUrl = id => `https://covers.openlibrary.org/b/id/${id}-L.jpg?default=false`;
const isCoverId = id => Number.isSafeInteger(id) && id > 0;

function genreSlugs(subjects) {
  const counts = new Map();
  for (const subject of Array.isArray(subjects) ? subjects : []) {
    if (typeof subject !== 'string' || subject.includes('=')) continue;
    for (const slug of new Set(mapCategoryStringToGenres(subject.toLowerCase()))) counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1]).map(([slug]) => slug);
  const specific = ranked.filter(slug => slug !== 'fiction');
  return (specific.length ? specific : ranked).slice(0, 4);
}

// One Open Library search result as a catalog book, or null when it is not a
// confirmed English book with a cover that contains every word of the query.
export function bookFromSearchResult(query, doc) {
  const edition = doc?.editions?.docs?.[0];
  const authors = (Array.isArray(doc?.author_name) ? doc.author_name : []).map(text).filter(Boolean);
  const title = text(edition?.title) || text(doc?.title);
  if (!WORK_KEY.test(doc?.key ?? '') || !edition || !title || title.length > 300 || !authors.length || authors[0].length > 200 || COMPANY.test(authors[0])) return null;

  const isbns = (Array.isArray(edition.isbn) ? edition.isbn : []).flatMap(value => {
    try { return [normalizeIsbn13(value)]; } catch { return []; }
  });
  const isbn = isbns.find(value => ENGLISH_ISBN.test(value)) ?? null;
  const languages = Array.isArray(edition.language) ? edition.language : [];
  if (languages.length ? !languages.includes('eng') : !isbn) return null;

  const subtitle = text(edition.subtitle);
  const candidate = { title, subtitle, format: text([edition.format].flat()[0]) };
  // Ebook-only editions are still the same book; other non-book formats are not.
  const reason = pilotDisqualificationReason(candidate);
  if (reason && reason !== 'ebook') return null;
  if (disallowedVariant(query, candidate) || NOT_ONE_BOOK.test(`${title} ${subtitle}`)) return null;

  const words = fold(query).split(' ').filter(Boolean);
  const haystack = fold(`${title} ${authors[0]}`);
  if (!words.length || !words.every(word => haystack.includes(word))) return null;

  const coverId = [edition.cover_i, doc.cover_i].find(isCoverId);
  if (!coverId) return null;
  const year = doc.first_publish_year;
  return {
    title, author: authors[0], isbn, openLibraryWorkKey: doc.key, coverImageUrl: coverUrl(coverId),
    publicationYear: Number.isInteger(year) && year >= 1000 && year <= new Date().getFullYear() + 1 ? year : null,
    genres: genreSlugs(doc.subject),
  };
}

const titleKeys = value => {
  const title = value.replace(/&/g, ' and ');
  const full = titleForWorkIdentity(title);
  const colon = title.search(/[:：]/);
  return { full, base: colon > 0 ? normalizeTitle(title.slice(0, colon)) : full };
};

// Same work: same author, and the titles agree with or without their subtitles.
export function isSameBook(left, right) {
  if (left.openLibraryWorkKey && left.openLibraryWorkKey === right.openLibraryWorkKey) return true;
  if (left.isbn && left.isbn === right.isbn) return true;
  const a = titleKeys(left.title), b = titleKeys(right.title);
  if (!a.full || !b.full || (a.full !== b.full && a.base !== b.full && a.full !== b.base)) return false;
  return matchAuthor(left.author, right.author).eligible;
}

const knownBooks = db => db.book.findMany({ select: { title: true, author: true, isbn: true, openLibraryWorkKey: true } });
const addedToday = db => db.book.count({ where: { openLibraryWorkKey: { not: null }, createdAt: { gte: new Date(Date.now() - DAY) } } });

export async function addBooks(candidates, { dailyLimit }) {
  return prisma.$transaction(async tx => {
    // One writer at a time, so the duplicate check and the daily limit hold
    // across concurrent searches and server instances.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK})`;
    const room = dailyLimit - await addedToday(tx);
    if (room <= 0) return 0;
    const known = await knownBooks(tx);
    const genres = new Map((await tx.genre.findMany({ select: { id: true, slug: true } })).map(genre => [genre.slug, genre.id]));
    let added = 0;
    for (const { genres: slugs, ...book } of candidates) {
      if (added >= Math.min(room, MAX_ADDED_PER_SEARCH)) break;
      if (known.some(existing => isSameBook(existing, book))) continue;
      await tx.book.create({ data: { ...book, bookGenres: { create: slugs.filter(slug => genres.has(slug)).map(slug => ({ genreId: genres.get(slug) })) } } });
      known.push(book);
      added += 1;
    }
    return added;
  }, { maxWait: 5000, timeout: 15000 });
}

export function createOpenLibraryFill({
  enabled, dailyLimit, fetchImpl = fetch, sleep = delay, now = Date.now,
  paceMs = 1000, waitMs = 8000, rememberMs = 6 * 60 * 60 * 1000, pauseMs = 10 * 60 * 1000,
}) {
  const remembered = new Map(); // folded query -> { until, lookup }
  let queue = Promise.resolve(), queued = 0, lastCall = -Infinity, pausedUntil = 0;

  function requireAllowed(status) {
    if (status !== 403 && status !== 429) return;
    pausedUntil = now() + pauseMs;
    throw new Error(`Open Library returned HTTP ${status}`);
  }

  async function search(query) {
    if (now() < pausedUntil || await addedToday(prisma) >= dailyLimit) return 0;
    await sleep(Math.max(0, lastCall + paceMs - now()));
    lastCall = now();
    const url = `${SEARCH_URL}?${new URLSearchParams({ q: query, fields: FIELDS, lang: 'en', limit: '10' })}`;
    const response = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    requireAllowed(response.status);
    if (!response.ok) throw new Error(`Open Library returned HTTP ${response.status}`);
    const body = await response.json();
    const matches = (Array.isArray(body?.docs) ? body.docs : []).map(doc => bookFromSearchResult(query, doc)).filter(Boolean);
    if (!matches.length) return 0;
    const known = await knownBooks(prisma);
    const candidates = [];
    for (const book of matches) {
      if (candidates.length < MAX_ADDED_PER_SEARCH && ![...known, ...candidates].some(existing => isSameBook(existing, book))) candidates.push(book);
    }
    const covers = await Promise.all(candidates.map(book => checkCoverUrl(book.coverImageUrl, { fetchImpl, sleep })));
    for (const cover of covers) requireAllowed(cover.status);
    const ready = candidates.filter((book, index) => covers[index].ok);
    return ready.length ? addBooks(ready, { dailyLimit }) : 0;
  }

  function lookUp(query) {
    const key = fold(query);
    const known = remembered.get(key);
    if (known && now() < known.until) return known.lookup;
    if (queued >= MAX_QUEUED) return Promise.resolve(0);
    queued += 1;
    const entry = { until: now() + rememberMs };
    entry.lookup = queue.then(() => search(query)).catch(error => {
      entry.until = now() + 60_000; // Try again soon after a failure.
      console.warn({ code: 'OPEN_LIBRARY_FILL_FAILED', message: error.message });
      return 0;
    }).finally(() => { queued -= 1; });
    queue = entry.lookup;
    remembered.delete(key);
    remembered.set(key, entry);
    if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
    return entry.lookup;
  }

  // Resolves true when books were added in time to be worth searching again.
  return async function fillSearch({ q, page, genre, author }, total) {
    if (!enabled || !q || page !== 1 || genre || author || total >= FEW_RESULTS) return false;
    if (fold(q).replaceAll(' ', '').length < 3) return false;
    const lookup = lookUp(q);
    if (total > 0) return false; // Show what we have; the rest arrives for the next search.
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(0), waitMs); });
    try { return await Promise.race([lookup, timeout]) > 0; } finally { clearTimeout(timer); }
  };
}

export const fillSearchFromOpenLibrary = createOpenLibraryFill({
  enabled: env.OPEN_LIBRARY_SEARCH_FILL, dailyLimit: env.OPEN_LIBRARY_DAILY_LIMIT,
});
