import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  fetchPublicCatalog, flagDuplicateWorkKeys, proposeForBook, renderTable, selectPilotBooks, summarize,
} from './catalog/enrich-existing.js';

const USAGE = `Usage:
  node --experimental-sqlite scripts/catalog-enrich-existing.js fetch-catalog --api-base <https://host/api> --output <snapshot.json>
  node --experimental-sqlite scripts/catalog-enrich-existing.js pilot --snapshot <snapshot.json> --works-index <dir> --authors-index <dir> --output-dir <dir> [--limit 50] [--select-only]

The script is a read-only dry run: it never connects to PostgreSQL and has no --apply mode.`;

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command, limit: 50, selectOnly: false };
  const names = { '--api-base': 'apiBase', '--output': 'output', '--snapshot': 'snapshot', '--works-index': 'worksIndex', '--authors-index': 'authorsIndex', '--output-dir': 'outputDir', '--limit': 'limit', '--only-isbns': 'onlyIsbns' };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--select-only') options.selectOnly = true;
    else if (arg === '--apply') throw new Error('--apply is not implemented: this script never writes to a database');
    else if (names[arg]) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      options[names[arg]] = value;
    } else throw new Error(`Unknown argument ${arg}\n${USAGE}`);
  }
  options.limit = Number(options.limit);
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50) throw new Error('--limit must be an integer from 1 to 50');
  return options;
}

const parseList = value => { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; } };

function openWorks(dir) {
  const db = new DatabaseSync(join(resolve(dir), 'works.sqlite'), { readOnly: true });
  const snapshotId = db.prepare('SELECT snapshot_id AS id FROM metadata').get()?.id ?? null;
  const statement = db.prepare('SELECT key, title, author_keys, cover_ids, first_publish_date, description IS NOT NULL AS has_description FROM works WHERE key = ?');
  return {
    snapshotId,
    get(key) {
      const row = statement.get(key);
      return row ? { key, title: row.title, authorKeys: parseList(row.author_keys), coverIds: parseList(row.cover_ids), firstPublishDate: row.first_publish_date, hasDescription: row.has_description === 1, snapshotId } : null;
    },
    close: () => db.close(),
  };
}

function openAuthors(dir) {
  const db = new DatabaseSync(join(resolve(dir), 'lookup.sqlite'), { readOnly: true });
  const statement = db.prepare('SELECT name FROM authors WHERE key = ? AND conflicted = 0');
  return { name: key => (typeof key === 'string' ? statement.get(key)?.name ?? null : null), close: () => db.close() };
}

async function writeAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.command === 'fetch-catalog') {
    if (!options.apiBase || !options.output) throw new Error(USAGE);
    const snapshot = await fetchPublicCatalog({ apiBase: options.apiBase });
    await writeAtomic(resolve(options.output), `${JSON.stringify(snapshot)}\n`);
    console.log(JSON.stringify({ total: snapshot.total, received: snapshot.received, uniqueIds: snapshot.uniqueIds, complete: snapshot.complete, output: resolve(options.output) }, null, 2));
    if (!snapshot.complete) process.exitCode = 1;
    return;
  }
  if (options.command !== 'pilot' || !options.snapshot || !options.outputDir) throw new Error(USAGE);
  const snapshot = JSON.parse(await readFile(resolve(options.snapshot), 'utf8'));
  if (!snapshot.complete) throw new Error('Refusing to use an incomplete catalog snapshot');
  const only = options.onlyIsbns ? new Set(options.onlyIsbns.split(',')) : null;
  const selected = selectPilotBooks(snapshot.books, options.limit).filter(book => !only || only.has(book.isbn));
  const out = resolve(options.outputDir);
  const selection = selected.map(book => ({ id: book.id, isbn: book.isbn, title: book.title, author: book.author, genres: (book.genres ?? []).map(genre => genre.slug) }));
  await writeAtomic(join(out, 'selection.json'), `${JSON.stringify(selection, null, 2)}\n`);
  if (options.selectOnly) { console.log(`Selected ${selected.length} books -> ${join(out, 'selection.json')}`); return; }
  if (!options.worksIndex || !options.authorsIndex) throw new Error('--works-index and --authors-index are required for the pilot');
  const works = openWorks(options.worksIndex);
  const authors = openAuthors(options.authorsIndex);
  try {
    const records = [];
    for (const book of selected) {
      const record = await proposeForBook(book, { works, authors });
      records.push(record);
      console.error(`${record.status.padEnd(9)} ${book.isbn} ${book.title}`);
    }
    flagDuplicateWorkKeys(records);
    const summary = summarize(records, { snapshot: { fetchedAt: snapshot.fetchedAt, total: snapshot.total, worksIndex: works.snapshotId } });
    await writeAtomic(join(out, 'proposals.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
    await writeAtomic(join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    await writeAtomic(join(out, 'before-after.md'), `${renderTable(records)}\n`);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    works.close();
    authors.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
