import '../setup.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from 'pg';
import {
  CATALOG_ARTIFACT_VERSION,
  CATALOG_RESOLVER_VERSION,
  sourceFingerprint,
} from '../../scripts/catalog/contracts.js';

const EXPECTED_DATABASE = 'bookish_import_qa_test';
const EXPECTED_ROLE = 'bookish_import_qa';
const SYNTHETIC_ISBNS = ['9789999000185', '9789999000192'];
const SYNTHETIC_TITLE = 'Synthetic Import CLI Edition';
const SYNTHETIC_AUTHOR = 'Synthetic Import QA Author';

function artifactEntry(key, isbn) {
  const source = { key, title: SYNTHETIC_TITLE, author: SYNTHETIC_AUTHOR, preferredIsbn13: isbn };
  return {
    key,
    sourceFingerprint: sourceFingerprint(source),
    resolverVersion: CATALOG_RESOLVER_VERSION,
    status: 'resolved',
    diagnostic: null,
    metadata: {
      title: SYNTHETIC_TITLE,
      author: SYNTHETIC_AUTHOR,
      isbn,
      publicationYear: 1978,
      description: null,
      coverImageUrl: null,
      genres: [],
    },
    providerIds: { openLibraryWork: null, openLibraryEdition: null, googleBooksVolume: null },
    provenance: {
      title: 'synthetic', author: 'synthetic', publicationYear: 'year-only synthetic precision',
      description: null, coverImageUrl: null, genres: null,
    },
    selection: { score: 100, reasons: ['synthetic QA fixture'] },
  };
}

function assertJobDatabaseOnly() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_WORKFLOW !== 'Release catalog QA' ||
      process.env.BOOKISH_CATALOG_IMPORT_CLI_QA !== '1' || process.env.NODE_ENV !== 'test') {
    throw new Error('Catalog import CLI QA is restricted to its dedicated GitHub Actions test job');
  }
  if (!process.env.DATABASE_URL || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) {
    throw new Error('Catalog import CLI QA requires matching database URLs');
  }

  let url;
  try {
    url = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error('Catalog import CLI QA requires a valid disposable database URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
      url.port !== '5432' || url.pathname !== `/${EXPECTED_DATABASE}` ||
      decodeURIComponent(url.username) !== EXPECTED_ROLE || decodeURIComponent(url.password) !== 'ci-only-not-secret') {
    throw new Error('Catalog import CLI QA refused an unexpected disposable database identity');
  }
}

function runImport(artifactPath, mode, expectedPrefix) {
  const result = spawnSync('npm', ['run', 'catalog:import', '--', '--artifact', artifactPath, mode], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (result.error) throw new Error('Could not start the catalog importer CLI');
  assert.equal(result.status, 0, `catalog:import ${mode} exited unsuccessfully`);
  const line = result.stdout.split(/\r?\n/).find(value => value.startsWith(expectedPrefix));
  assert.ok(line, `catalog:import ${mode} did not report its summary`);
  return JSON.parse(line.slice(expectedPrefix.length));
}

test('catalog:import --artifact stays job-local, dry-runs cleanly, applies idempotently, and tears down', {
  timeout: 60_000,
}, async () => {
  assertJobDatabaseOnly();

  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5_000 });
  await client.connect();
  let tempDir;
  let baselineBookCount;
  let syntheticRowsWereAbsent = false;

  try {
    const identity = await client.query('SELECT current_database() AS database, current_user AS role');
    assert.deepEqual(identity.rows[0], { database: EXPECTED_DATABASE, role: EXPECTED_ROLE }, 'Connected database identity must match the disposable job database');

    const existing = await client.query('SELECT isbn FROM books WHERE isbn = ANY($1::varchar[])', [SYNTHETIC_ISBNS]);
    assert.equal(existing.rowCount, 0, 'Synthetic ISBNs must be unused before this run');

    const countBefore = await client.query('SELECT COUNT(*)::int AS count FROM books');
    baselineBookCount = countBefore.rows[0].count;
    syntheticRowsWereAbsent = true;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookish-catalog-import-cli-'));
    const artifactPath = path.join(tempDir, 'synthetic-resolved-catalog.json');
    fs.writeFileSync(artifactPath, JSON.stringify({
      artifactVersion: CATALOG_ARTIFACT_VERSION,
      resolverVersion: CATALOG_RESOLVER_VERSION,
      entries: SYNTHETIC_ISBNS.map((isbn, index) => artifactEntry(`synthetic-import-cli-${index + 1}`, isbn)),
    }));

    const dryRun = runImport(artifactPath, '--dry-run', 'Dry run (would change): ');
    assert.deepEqual(dryRun, { created: 2, updated: 0, unchanged: 0, skipped: 0, failed: 0, resolved: 2 });
    const countAfterDryRun = await client.query('SELECT COUNT(*)::int AS count FROM books');
    assert.equal(countAfterDryRun.rows[0].count, baselineBookCount, 'Dry-run must not mutate the database');
    const afterDryRunRows = await client.query('SELECT isbn FROM books WHERE isbn = ANY($1::varchar[])', [SYNTHETIC_ISBNS]);
    assert.equal(afterDryRunRows.rowCount, 0, 'Dry-run must leave both synthetic ISBNs absent');

    const applied = runImport(artifactPath, '--apply', 'Applied: ');
    assert.deepEqual(applied, { created: 2, updated: 0, unchanged: 0, skipped: 0, failed: 0, resolved: 2 });

    const importedRows = await client.query(
      'SELECT isbn, title, author, publication_year, publication_date FROM books WHERE isbn = ANY($1::varchar[]) ORDER BY isbn',
      [SYNTHETIC_ISBNS],
    );
    assert.equal(importedRows.rowCount, 2, 'Different ISBNs with the same title/author are imported as separate books');
    assert.deepEqual(importedRows.rows.map(row => row.isbn), [...SYNTHETIC_ISBNS].sort());
    for (const row of importedRows.rows) {
      assert.equal(row.title, SYNTHETIC_TITLE);
      assert.equal(row.author, SYNTHETIC_AUTHOR);
      assert.equal(row.publication_year, 1978, 'The fixture preserves supported year-only older-edition precision');
      assert.equal(row.publication_date, null, 'The resolved artifact has no publication-day field');
    }

    const repeated = runImport(artifactPath, '--apply', 'Applied: ');
    assert.deepEqual(repeated, { created: 0, updated: 0, unchanged: 2, skipped: 0, failed: 0, resolved: 2 });
    const countAfterRepeat = await client.query('SELECT COUNT(*)::int AS count FROM books');
    assert.equal(countAfterRepeat.rows[0].count, baselineBookCount + 2, 'Repeating the same ISBNs must not add rows');
  } finally {
    try {
      if (syntheticRowsWereAbsent) {
        await client.query('DELETE FROM books WHERE isbn = ANY($1::varchar[])', [SYNTHETIC_ISBNS]);
        const leftover = await client.query('SELECT isbn FROM books WHERE isbn = ANY($1::varchar[])', [SYNTHETIC_ISBNS]);
        assert.equal(leftover.rowCount, 0, 'Synthetic catalog rows must be removed after the test');
        const finalCount = await client.query('SELECT COUNT(*)::int AS count FROM books');
        assert.equal(finalCount.rows[0].count, baselineBookCount, 'Database book count must return to its pre-test value');
      }
    } finally {
      try {
        if (tempDir) {
          fs.rmSync(tempDir, { recursive: true, force: true });
          assert.equal(fs.existsSync(tempDir), false, 'Temporary artifact directory must be removed after the test');
        }
      } finally {
        await client.end();
      }
    }
  }
});
