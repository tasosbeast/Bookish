import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPlan, assertLocalDatabaseUrl, assertProductionDatabaseUrl, assertRecentBackup, readOnlySessionUrl, assertManifestKey, buildManifest, canonicalJson, createReceipt, databaseIdentity, planEnrichment, readCatalog, rollbackPlan, validateManifest, verifyRollbackAuthority,
} from '../scripts/catalog/apply-enrichment.js';

const same = (a, b) => (a instanceof Date || b instanceof Date ? a?.getTime?.() === b?.getTime?.() : a === b);

function fakeDb(rows) {
  const state = rows.map(row => ({ ...row }));
  const api = data => ({
    book: {
      findMany: async () => data.map(row => ({ ...row })),
      updateMany: async ({ where, data: patch }) => {
        const matches = data.filter(row => Object.entries(where).every(([key, value]) => same(row[key], value)));
        for (const row of matches) Object.assign(row, patch);
        return { count: matches.length };
      },
    },
  });
  return {
    rows: state,
    identity: { name: 'bookish_enrich_copy', oid: '16384', system_identifier: '7000000000000000001' },
    $queryRaw: async function query(strings) { return /pg_control_system/.test(strings.join('')) ? [{ system_identifier: this.identity.system_identifier }] : [{ name: this.identity.name, oid: this.identity.oid }]; },
    ...api(state),
    $transaction: async work => {
      const draft = state.map(row => ({ ...row }));
      const result = await work(api(draft));
      state.splice(0, state.length, ...draft);
      return result;
    },
  };
}

const isbnFor = n => { const body = `97800000000${n}`; const sum = [...body].reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0); return `${body}${(10 - (sum % 10)) % 10}`; };
const book = (n, extra = {}) => ({ id: `id-${n}`, isbn: isbnFor(n), title: `Book ${n}`, openLibraryWorkKey: null, publicationDate: null, publicationYear: null, ...extra });
const record = (n, extra = {}) => ({
  bookId: `id-${n}`, isbn: isbnFor(n), status: 'confirmed', conflicts: [], reasons: [],
  proposals: { workKey: { value: `/works/OL${n}W` }, publicationDate: { value: '2003-10-06' }, publicationYear: { value: 2003 } }, ...extra,
});

test('only confirmed, non-excluded, conflict-free records become actions', () => {
  const plan = planEnrichment({
    books: [book(1), book(2), book(3), book(4)],
    records: [record(1), record(2, { status: 'uncertain' }), record(3), record(4, { conflicts: [{ field: 'publicationYear' }] })],
    excludeIsbns: [isbnFor(3)],
  });
  assert.deepEqual(plan.actions.map(action => action.isbn), [isbnFor(1)]);
  assert.deepEqual(plan.skipped.map(item => item.reason), ['not_confirmed:uncertain', 'excluded', 'not_confirmed:confirmed']);
  assert.deepEqual(plan.actions[0].set, { openLibraryWorkKey: '/works/OL1W', publicationDate: '2003-10-06', publicationYear: 2003 });
  assert.deepEqual(plan.actions[0].before, { openLibraryWorkKey: null, publicationDate: null, publicationYear: null });
});

test('existing values are never overwritten and are reported', () => {
  const plan = planEnrichment({
    books: [book(1, { openLibraryWorkKey: '/works/OL999W', publicationDate: new Date('2001-01-01T00:00:00Z'), publicationYear: 2001 })],
    records: [record(1)],
  });
  assert.deepEqual(plan.actions, []);
  assert.match(plan.skipped[0].reason, /work_key_differs:\/works\/OL999W/);
  assert.match(plan.skipped[0].reason, /date_differs:2001-01-01/);
});

test('a work key owned by another book in the whole catalog blocks the whole book', () => {
  const plan = planEnrichment({ books: [book(1), book(2, { openLibraryWorkKey: '/works/OL1W' })], records: [record(1)] });
  assert.equal(plan.actions.length, 0);
  assert.match(plan.skipped[0].reason, /work_key_owned_by_other_book:id-2/);
});

test('the same work key proposed for two confirmed books is applied to neither', () => {
  const second = record(2);
  second.proposals.workKey.value = '/works/OL1W';
  const plan = planEnrichment({ books: [book(1), book(2)], records: [record(1), second] });
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.skipped.filter(item => item.reason === 'work_key_proposed_twice').length, 2);
});

test('a year that disagrees with the proposed date is not written', () => {
  const plan = planEnrichment({ books: [book(1, { publicationYear: 1999 })], records: [record(1)] });
  assert.deepEqual(plan.actions, []);
  assert.match(plan.skipped[0].reason, /year_differs_from_date:1999/);
});

test('an id whose ISBN does not match is skipped', () => {
  const plan = planEnrichment({ books: [book(1, { isbn: '9789999999999' })], records: [record(1)] });
  assert.equal(plan.skipped[0].reason, 'isbn_mismatch_for_id');
});

test('applyPlan writes only the planned fields, in one transaction', async () => {
  const db = fakeDb([book(1), book(2)]);
  const plan = planEnrichment({ books: await readCatalog(db), records: [record(1)] });
  assert.deepEqual(await applyPlan(db, plan), { applied: 1 });
  assert.equal(db.rows[0].openLibraryWorkKey, '/works/OL1W');
  assert.equal(db.rows[0].publicationDate.toISOString().slice(0, 10), '2003-10-06');
  assert.equal(db.rows[0].publicationYear, 2003);
  assert.deepEqual(db.rows[1], book(2));
});

test('applyPlan aborts everything when a book changed after planning', async () => {
  const db = fakeDb([book(1), book(2)]);
  const plan = planEnrichment({ books: db.rows, records: [record(1), record(2)] });
  db.rows[1].openLibraryWorkKey = '/works/OL777W';
  await assert.rejects(applyPlan(db, plan), /changed since the plan was made/);
  assert.equal(db.rows[0].openLibraryWorkKey, null, 'the first update was rolled back with the transaction');
});

const KEY = 'k'.repeat(40);
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function completedApplication(rows, records) {
  const db = fakeDb(rows);
  const plan = planEnrichment({ books: db.rows, records });
  plan.workKeyOwnershipVerified = true;
  const manifest = buildManifest({ plan, database: await databaseIdentity(db) });
  const result = await applyPlan(db, plan);
  return { db, plan, manifest, receipt: createReceipt({ manifest, key: KEY, applied: result.applied }) };
}
const uuidBook = (n, extra = {}) => ({ ...book(n), id: uuid(n), ...extra });
const uuidRecord = (n, extra = {}) => ({ ...record(n), bookId: uuid(n), ...extra });
const clone = value => JSON.parse(JSON.stringify(value));

test('rollback restores nulls only where the value written is still present', async () => {
  const { db, manifest, receipt } = await completedApplication([uuidBook(1), uuidBook(2)], [uuidRecord(1), uuidRecord(2)]);
  db.rows[1].openLibraryWorkKey = '/works/OL2W-edited';
  const result = await rollbackPlan(db, { manifest, receipt, key: KEY });
  assert.deepEqual(result, { reverted: 1, untouched: 1 });
  assert.deepEqual(db.rows[0], uuidBook(1));
  assert.equal(db.rows[1].openLibraryWorkKey, '/works/OL2W-edited', 'later edits are never reverted');
});

test('validateManifest accepts a real manifest and rejects structural tampering', async () => {
  const { manifest } = await completedApplication([uuidBook(1)], [uuidRecord(1)]);
  assert.ok(validateManifest(clone(manifest)));
  const bad = mutate => { const copy = clone(manifest); mutate(copy); return () => validateManifest(copy); };
  assert.throws(bad(m => { m.extra = 1; }), /top-level/);
  assert.throws(bad(m => { m.version = 2; }), /version/);
  assert.throws(bad(m => { m.applicationId = 'nope'; }), /UUID/);
  assert.throws(bad(m => { m.actions[0].extra = 1; }), /unexpected/);
  assert.throws(bad(m => { m.actions[0].set.description = 'x'; }), /may only contain/);
  assert.throws(bad(m => { m.actions[0].set = {}; }), /may only contain/);
  assert.throws(bad(m => { m.actions[0].set.openLibraryWorkKey = '/works/not-a-key'; }), /work key/);
  assert.throws(bad(m => { m.actions[0].set.publicationDate = '2003-02-30'; }), /publicationDate/);
  assert.throws(bad(m => { m.actions[0].set.publicationYear = 1999; }), /disagrees/);
  assert.throws(bad(m => { m.actions[0].isbn = '9780000000000'; }), /ISBN/);
  assert.throws(bad(m => { m.actions[0].before.openLibraryWorkKey = '/works/OL1W'; }), /before values/);
  assert.throws(bad(m => { m.actions.push(clone(m.actions[0])); }), /unique UUID/);
  assert.throws(bad(m => { m.database.name = 'bad name;'; }), /database identity/);
});

test('rollback refuses a manifest with an extra action even when the extra field value exists in the database', async () => {
  const { db, manifest, receipt } = await completedApplication([uuidBook(1), uuidBook(2, { openLibraryWorkKey: '/works/OL2W' })], [uuidRecord(1)]);
  const forged = clone(manifest);
  forged.actions.push({ bookId: uuid(2), isbn: isbnFor(2), title: 'Book 2', set: { openLibraryWorkKey: '/works/OL2W' }, before: { openLibraryWorkKey: null }, notes: [] });
  await assert.rejects(rollbackPlan(db, { manifest: forged, receipt, key: KEY }), /does not match the receipt/);
  assert.equal(db.rows[1].openLibraryWorkKey, '/works/OL2W', 'a field this application never wrote is untouched');
});

test('rollback refuses missing, forged, re-signed-with-wrong-key and mismatched receipts', async () => {
  const { db, manifest, receipt } = await completedApplication([uuidBook(1)], [uuidRecord(1)]);
  const before = canonicalJson(db.rows);
  const refuse = (args, pattern) => assert.rejects(rollbackPlan(db, { manifest, key: KEY, ...args }), pattern);
  await refuse({ receipt: undefined }, /receipt is missing/);
  await refuse({ receipt: { ...receipt, mac: '0'.repeat(64) } }, /signature is invalid/);
  await refuse({ receipt: { ...receipt, applied: 5 } }, /signature is invalid/);
  await refuse({ receipt: createReceipt({ manifest, key: 'z'.repeat(40), applied: 1 }) }, /signature is invalid/);
  await refuse({ receipt, key: 'short' }, /at least 32/);
  await refuse({ receipt, key: undefined }, /at least 32/);
  const other = clone(manifest); other.applicationId = uuid(99);
  await assert.rejects(rollbackPlan(db, { manifest: other, receipt, key: KEY }), /different application/);
  const edited = clone(manifest); edited.actions[0].title = 'Edited title';
  await assert.rejects(rollbackPlan(db, { manifest: edited, receipt, key: KEY }), /does not match the receipt/);
  assert.equal(canonicalJson(db.rows), before, 'no refusal touched the database');
});

test('a manifest made for a different database is refused even with a valid receipt', async () => {
  const { db, manifest, receipt } = await completedApplication([uuidBook(1)], [uuidRecord(1)]);
  db.identity = { ...db.identity, oid: '99999' };
  await assert.rejects(rollbackPlan(db, { manifest, receipt, key: KEY }), /different database/);
  db.identity = { name: 'other_copy', oid: '16384', system_identifier: db.identity.system_identifier };
  await assert.rejects(rollbackPlan(db, { manifest, receipt, key: KEY }), /different database/);
  assert.equal(db.rows[0].openLibraryWorkKey, '/works/OL1W');
});

test('a manifest without a completed application has no receipt and cannot roll back', async () => {
  const db = fakeDb([uuidBook(1)]);
  const plan = planEnrichment({ books: db.rows, records: [uuidRecord(1)] });
  const manifest = buildManifest({ plan, database: await databaseIdentity(db) });
  assert.throws(() => verifyRollbackAuthority({ manifest, receipt: undefined, key: KEY, database: manifest.database }), /receipt is missing/);
  assert.throws(() => assertManifestKey(undefined), /32/);
});

test('assertLocalDatabaseUrl accepts loopback databases only', () => {
  assert.equal(assertLocalDatabaseUrl('postgresql://u:p@127.0.0.1:5432/bookish_audit_copy'), 'bookish_audit_copy');
  assert.equal(assertLocalDatabaseUrl('postgresql://u:p@localhost/bookish_test'), 'bookish_test');
  assert.throws(() => assertLocalDatabaseUrl('postgresql://u:p@dpg-abc.render.com/bookish'), /non-local/);
  assert.throws(() => assertLocalDatabaseUrl('mysql://u:p@localhost/x'), /PostgreSQL/);
});

test('production targets need the exact host, TLS and are never loopback', () => {
  const url = 'postgresql://u:p@dpg-abc.oregon-postgres.render.com/bookish?sslmode=require';
  assert.equal(assertProductionDatabaseUrl(url, 'dpg-abc.oregon-postgres.render.com'), 'bookish');
  assert.throws(() => assertProductionDatabaseUrl(url, 'other.example.com'), /confirm-host/);
  assert.throws(() => assertProductionDatabaseUrl(url, undefined), /confirm-host/);
  assert.throws(() => assertProductionDatabaseUrl('postgresql://u:p@dpg-abc.render.com/bookish', 'dpg-abc.render.com'), /sslmode/);
  assert.throws(() => assertProductionDatabaseUrl('postgresql://u:p@localhost/bookish?sslmode=require', 'localhost'), /loopback/);
  assert.throws(() => assertLocalDatabaseUrl(url), /non-local/, 'local mode still refuses remote hosts');
});

test('a backup must be a recent, non-empty file', () => {
  const file = (size, ageHours) => ({ isFile: () => true, size, mtimeMs: Date.now() - ageHours * 3600_000 });
  assert.ok(assertRecentBackup(file(10, 1)));
  assert.throws(() => assertRecentBackup(file(0, 1)), /non-empty/);
  assert.throws(() => assertRecentBackup(file(10, 30)), /older than 24/);
  assert.throws(() => assertRecentBackup(file(10, -2)), /future/);
  assert.throws(() => assertRecentBackup({ isFile: () => false, size: 10, mtimeMs: Date.now() }), /existing/);
});

test('dry-run connections request a read-only session', () => {
  const url = new URL(readOnlySessionUrl('postgresql://u:p@db.example.com/bookish?sslmode=require'));
  assert.equal(url.searchParams.get('options'), '-c default_transaction_read_only=on');
  assert.equal(url.searchParams.get('sslmode'), 'require');
});
