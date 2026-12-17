import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { normalizeIsbn13 } from './normalize.js';
import { serializable } from '../../src/lib/transaction.js';

// Applies reviewed enrichment proposals to EXISTING books. Fill-only: a value is written only into
// a field that is currently null. Covers and descriptions are never touched.

const WORK_KEY = /^\/works\/OL\d+W$/;
const dateText = value => (value instanceof Date ? value.toISOString().slice(0, 10) : value ?? null);

export function assertLocalDatabaseUrl(value) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must be a PostgreSQL URL');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error(`Refusing non-local database host ${url.hostname}`);
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('Database name is invalid');
  return name;
}

// Production target: never implied. The exact host must be confirmed, TLS must be requested in the URL,
// and a loopback host is rejected (local copies use assertLocalDatabaseUrl).
export function assertProductionDatabaseUrl(value, confirmHost) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must be a PostgreSQL URL');
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('A loopback host is not a production target; omit --production');
  if (!confirmHost || url.hostname.toLowerCase() !== confirmHost.toLowerCase()) throw new Error('--confirm-host must equal the exact database host');
  if (!['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode') ?? '')) throw new Error('Production URLs must include sslmode=require (or verify-ca/verify-full)');
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('Database name is invalid');
  return name;
}

// Dry runs and verification connect with a read-only session, so a bug cannot write.
export function readOnlySessionUrl(value) {
  const url = new URL(value);
  url.searchParams.set('options', '-c default_transaction_read_only=on');
  return url.toString();
}

// A backup must exist, be non-empty and recent. Its content cannot be verified here.
export function assertRecentBackup(stat, { maxAgeHours = 24, now = Date.now() } = {}) {
  if (!stat?.isFile?.() || stat.size <= 0) throw new Error('--backup-file must be an existing, non-empty file');
  if (now - stat.mtimeMs > maxAgeHours * 3600_000) throw new Error(`--backup-file is older than ${maxAgeHours} hours; take a fresh backup`);
  if (stat.mtimeMs - now > 5 * 60_000) throw new Error('--backup-file has a modification time in the future');
  return true;
}

// Pure planner. `books` is the whole catalog as read from the target database (or a snapshot).
export function planEnrichment({ records, books, excludeIsbns = [] }) {
  const excluded = new Set(excludeIsbns);
  const byId = new Map(books.map(book => [book.id, book]));
  const keyOwners = new Map();
  for (const book of books) {
    if (book.openLibraryWorkKey) keyOwners.set(book.openLibraryWorkKey, [...(keyOwners.get(book.openLibraryWorkKey) ?? []), book.id]);
  }
  const eligible = records.filter(record => record.status === 'confirmed' && !record.conflicts?.length && !excluded.has(record.isbn));
  const proposedKeyCount = new Map();
  for (const record of eligible) {
    const key = record.proposals.workKey?.value;
    if (key) proposedKeyCount.set(key, (proposedKeyCount.get(key) ?? 0) + 1);
  }

  const actions = [];
  const skipped = [];
  for (const record of records) {
    const skip = reason => skipped.push({ bookId: record.bookId, isbn: record.isbn, reason });
    if (excluded.has(record.isbn)) { skip('excluded'); continue; }
    if (record.status !== 'confirmed' || record.conflicts?.length) { skip(`not_confirmed:${record.status}`); continue; }
    const book = byId.get(record.bookId);
    if (!book) { skip('book_not_in_catalog'); continue; }
    if (book.isbn !== record.isbn) { skip('isbn_mismatch_for_id'); continue; }

    const set = {};
    const notes = [];
    const key = record.proposals.workKey?.value;
    if (key) {
      const owners = (keyOwners.get(key) ?? []).filter(id => id !== book.id);
      if (!WORK_KEY.test(key)) notes.push('invalid_work_key');
      else if (book.openLibraryWorkKey === key) notes.push('work_key_already_applied');
      else if (book.openLibraryWorkKey) notes.push(`work_key_differs:${book.openLibraryWorkKey}`);
      else if (owners.length) notes.push(`work_key_owned_by_other_book:${owners.join(',')}`);
      else if (proposedKeyCount.get(key) > 1) notes.push('work_key_proposed_twice');
      else set.openLibraryWorkKey = key;
    }
    const date = record.proposals.publicationDate?.value;
    const year = record.proposals.publicationYear?.value;
    const existingDate = dateText(book.publicationDate);
    if (date) {
      if (existingDate === date) notes.push('date_already_applied');
      else if (existingDate) notes.push(`date_differs:${existingDate}`);
      else if (book.publicationYear !== null && book.publicationYear !== Number(date.slice(0, 4))) notes.push(`year_differs_from_date:${book.publicationYear}`);
      else set.publicationDate = date;
    }
    if (year && !date) {
      if (book.publicationYear === year) notes.push('year_already_applied');
      else if (book.publicationYear !== null) notes.push(`year_differs:${book.publicationYear}`);
      else if (existingDate && Number(existingDate.slice(0, 4)) !== year) notes.push('year_differs_from_existing_date');
      else set.publicationYear = year;
    }
    if (date && set.publicationDate && book.publicationYear === null) set.publicationYear = Number(date.slice(0, 4));

    // Any conflict on a book blocks the whole book: a conflicting key or date means the match needs a human look.
    if (notes.some(note => !note.endsWith('_already_applied'))) { skip(notes.filter(note => !note.endsWith('_already_applied')).join(';')); continue; }
    if (Object.keys(set).length) {
      actions.push({
        bookId: book.id, isbn: book.isbn, title: book.title, set,
        before: { openLibraryWorkKey: book.openLibraryWorkKey ?? null, publicationDate: existingDate, publicationYear: book.publicationYear ?? null },
        notes,
      });
    } else skip(notes.length ? notes.join(';') : 'nothing_to_apply');
  }
  return { actions, skipped, summary: { records: records.length, actions: actions.length, skipped: skipped.length, excluded: [...excluded] } };
}

const toData = set => ({
  ...(set.openLibraryWorkKey !== undefined && { openLibraryWorkKey: set.openLibraryWorkKey }),
  ...(set.publicationDate !== undefined && { publicationDate: new Date(`${set.publicationDate}T00:00:00.000Z`) }),
  ...(set.publicationYear !== undefined && { publicationYear: set.publicationYear }),
});
const nullGuard = set => ({
  ...(set.openLibraryWorkKey !== undefined && { openLibraryWorkKey: null }),
  ...(set.publicationDate !== undefined && { publicationDate: null }),
  ...(set.publicationYear !== undefined && { publicationYear: null }),
});

export async function readCatalog(db) {
  return db.book.findMany({ select: { id: true, isbn: true, title: true, openLibraryWorkKey: true, publicationDate: true, publicationYear: true }, orderBy: { id: 'asc' } });
}

// One transaction: every update is conditional on the field still being null, and a miss aborts everything.
export async function applyPlan(db, plan) {
  return serializable(db, async tx => {
    for (const action of plan.actions) {
      const result = await tx.book.updateMany({ where: { id: action.bookId, isbn: action.isbn, ...nullGuard(action.set) }, data: toData(action.set) });
      if (result.count !== 1) throw new Error(`Book ${action.isbn} changed since the plan was made; nothing was applied`);
    }
    return { applied: plan.actions.length };
  });
}

// ---- Rollback authenticity -------------------------------------------------------------------
// A manifest alone proves nothing: anyone who can edit the file can edit a checksum stored beside it.
// A completed application therefore leaves a RECEIPT whose HMAC key (ENRICH_MANIFEST_KEY) lives in the
// operator's environment, never in either file. Rollback needs: a structurally valid manifest, a receipt
// with a valid MAC, a manifest whose hash is the one the receipt signed, and the same database.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANIFEST_KEYS = ['actions', 'applicationId', 'createdAt', 'database', 'skipped', 'summary', 'version', 'workKeyOwnershipVerified'];
const ACTION_KEYS = ['before', 'bookId', 'isbn', 'notes', 'set', 'title'];
const FIELDS = ['openLibraryWorkKey', 'publicationDate', 'publicationYear'];
const RECEIPT_KEYS = ['applicationId', 'applied', 'completedAt', 'database', 'mac', 'manifestSha256', 'version'];
export const MAX_MANIFEST_ACTIONS = 10000;

const sameKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
const isDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const manifestSha256 = manifest => createHash('sha256').update(canonicalJson(manifest)).digest('hex');

export function validateManifest(manifest) {
  const fail = message => { throw new Error(`Invalid manifest: ${message}`); };
  if (!sameKeys(manifest, MANIFEST_KEYS)) fail('unexpected or missing top-level fields');
  if (manifest.version !== 1) fail('unsupported version');
  if (typeof manifest.applicationId !== 'string' || !UUID.test(manifest.applicationId)) fail('applicationId must be a UUID');
  if (!Array.isArray(manifest.actions) || manifest.actions.length > MAX_MANIFEST_ACTIONS) fail('actions must be a bounded array');
  assertDatabaseIdentity(manifest.database, fail);
  const seen = new Set();
  const keyOwners = new Set();
  for (const action of manifest.actions) {
    if (!sameKeys(action, ACTION_KEYS)) fail('an action has unexpected or missing fields');
    if (typeof action.bookId !== 'string' || !UUID.test(action.bookId) || seen.has(action.bookId)) fail('bookId must be a unique UUID');
    seen.add(action.bookId);
    try { normalizeIsbn13(action.isbn); } catch { fail(`invalid ISBN-13 for ${action.bookId}`); }
    if (!action.set || typeof action.set !== 'object' || Array.isArray(action.set)) fail('set must be an object');
    const fields = Object.keys(action.set);
    if (!fields.length || fields.some(field => !FIELDS.includes(field))) fail('set may only contain openLibraryWorkKey, publicationDate and publicationYear');
    const { openLibraryWorkKey: key, publicationDate: date, publicationYear: year } = action.set;
    if (key !== undefined && (typeof key !== 'string' || !WORK_KEY.test(key) || keyOwners.has(key))) fail('invalid or repeated work key');
    if (key !== undefined) keyOwners.add(key);
    if (date !== undefined && !isDay(date)) fail('invalid publicationDate');
    if (year !== undefined && (!Number.isInteger(year) || year < 1 || year > 9999)) fail('invalid publicationYear');
    if (date !== undefined && year !== undefined && Number(date.slice(0, 4)) !== year) fail('publicationYear disagrees with publicationDate');
    // Applications are fill-only, so every written field must have been null beforehand.
    if (!action.before || typeof action.before !== 'object' || fields.some(field => action.before[field] !== null)) fail('before values must be null for every written field');
    if (!Array.isArray(action.notes)) fail('notes must be an array');
  }
  return manifest;
}

function assertDatabaseIdentity(database, fail = message => { throw new Error(message); }) {
  const ok = sameKeys(database, ['name', 'oid', 'systemIdentifier']) && typeof database.name === 'string' && /^[a-zA-Z0-9_]+$/.test(database.name)
    && typeof database.oid === 'string' && /^\d+$/.test(database.oid) && (database.systemIdentifier === null || /^\d+$/.test(database.systemIdentifier));
  if (!ok) fail('database identity is malformed');
  return database;
}

// Cluster + database identity, so a manifest cannot be replayed against a different database.
export async function databaseIdentity(db) {
  const [row] = await db.$queryRaw`SELECT current_database() AS name, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid`;
  let systemIdentifier = null;
  try { [{ system_identifier: systemIdentifier }] = await db.$queryRaw`SELECT system_identifier::text AS system_identifier FROM pg_control_system()`; } catch { /* not readable for this role */ }
  return { name: row.name, oid: String(row.oid), systemIdentifier: systemIdentifier === null ? null : String(systemIdentifier) };
}

export function assertManifestKey(key) {
  if (typeof key !== 'string' || key.length < 32) throw new Error('ENRICH_MANIFEST_KEY must be set to a secret of at least 32 characters');
  return key;
}
const mac = (key, receipt) => createHmac('sha256', assertManifestKey(key)).update(canonicalJson({ ...receipt, mac: undefined })).digest('hex');

export function buildManifest({ plan, database, now = () => new Date() }) {
  return validateManifest({
    version: 1, applicationId: randomUUID(), createdAt: now().toISOString(), database: assertDatabaseIdentity(database),
    actions: plan.actions, skipped: plan.skipped, summary: plan.summary, workKeyOwnershipVerified: plan.workKeyOwnershipVerified === true,
  });
}

// Written only after applyPlan has committed.
export function createReceipt({ manifest, key, applied, now = () => new Date() }) {
  const receipt = { version: 1, applicationId: manifest.applicationId, applied, completedAt: now().toISOString(), database: manifest.database, manifestSha256: manifestSha256(manifest) };
  return { ...receipt, mac: mac(key, receipt) };
}

export function verifyRollbackAuthority({ manifest, receipt, key, database }) {
  validateManifest(manifest);
  const fail = message => { throw new Error(`Rollback refused: ${message}`); };
  if (!sameKeys(receipt, RECEIPT_KEYS)) fail('the receipt is missing or malformed');
  assertManifestKey(key);
  const expected = Buffer.from(mac(key, receipt), 'hex');
  const given = Buffer.from(typeof receipt.mac === 'string' && /^[0-9a-f]{64}$/.test(receipt.mac) ? receipt.mac : '', 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) fail('the receipt signature is invalid');
  if (receipt.version !== 1 || receipt.applicationId !== manifest.applicationId) fail('the receipt belongs to a different application');
  if (receipt.manifestSha256 !== manifestSha256(manifest)) fail('the manifest does not match the receipt (altered or different run)');
  if (receipt.applied !== manifest.actions.length) fail('the receipt does not match the number of actions');
  if (canonicalJson(receipt.database) !== canonicalJson(manifest.database) || canonicalJson(database) !== canonicalJson(manifest.database)) fail('the manifest was made for a different database');
  return true;
}

// Reverts only what a verified, completed application wrote, and only where the value is still the one written.
export async function rollbackPlan(db, { manifest, receipt, key }) {
  verifyRollbackAuthority({ manifest, receipt, key, database: await databaseIdentity(db) });
  return serializable(db, async tx => {
    let reverted = 0;
    let untouched = 0;
    for (const action of manifest.actions) {
      const written = {
        ...(action.set.openLibraryWorkKey !== undefined && { openLibraryWorkKey: action.set.openLibraryWorkKey }),
        ...(action.set.publicationDate !== undefined && { publicationDate: new Date(`${action.set.publicationDate}T00:00:00.000Z`) }),
        ...(action.set.publicationYear !== undefined && { publicationYear: action.set.publicationYear }),
      };
      const result = await tx.book.updateMany({ where: { id: action.bookId, isbn: action.isbn, ...written }, data: nullGuard(action.set) });
      if (result.count === 1) reverted++; else untouched++;
    }
    return { reverted, untouched };
  });
}
