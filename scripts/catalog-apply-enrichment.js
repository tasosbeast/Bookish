import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { applyPlan, assertLocalDatabaseUrl, assertProductionDatabaseUrl, assertRecentBackup, readOnlySessionUrl, assertManifestKey, buildManifest, createReceipt, databaseIdentity, planEnrichment, readCatalog, rollbackPlan, verifyRollbackAuthority } from './catalog/apply-enrichment.js';

const USAGE = `Usage (all modes are dry runs unless --apply is given):
  plan      --proposals <proposals.jsonl> --snapshot <snapshot.json> --output-dir <dir> [--exclude-isbns a,b]
            Offline: no database. Work-key ownership cannot be verified from a snapshot (the public API hides it).
  apply     --proposals <proposals.jsonl> --output-dir <dir> --confirm-local <database name> [--exclude-isbns a,b] [--apply]
            Reads DATABASE_URL from the environment (a .env file is NOT loaded). Local databases only unless --production
            --confirm-host <exact host> is given (URL must carry sslmode=require). Production dry runs use a read-only session.
            Production --apply additionally needs --backup-file <recent non-empty file> and --production-write-approved.
  rollback  --manifest <manifest.json> [--receipt <receipt.json>] --confirm-local <database name> [--apply]
            Needs the manifest AND the receipt written by the completed apply, and ENRICH_MANIFEST_KEY
            (a secret of 32+ characters kept in the environment, never in a file) for both apply --apply and rollback.`;

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command, apply: false };
  const names = { '--proposals': 'proposals', '--snapshot': 'snapshot', '--output-dir': 'outputDir', '--exclude-isbns': 'exclude', '--confirm-local': 'confirmLocal', '--manifest': 'manifest', '--receipt': 'receipt', '--confirm-host': 'confirmHost', '--backup-file': 'backupFile' };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--apply') options.apply = true;
    else if (rest[i] === '--production') options.production = true;
    else if (rest[i] === '--production-write-approved') options.productionWriteApproved = true;
    else if (names[rest[i]]) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error(`${rest[i - 1]} requires a value`);
      options[names[rest[i - 1]]] = value;
    } else throw new Error(`Unknown argument ${rest[i]}\n${USAGE}`);
  }
  options.excludeIsbns = options.exclude ? options.exclude.split(',').map(value => value.trim()).filter(Boolean) : [];
  return options;
}

const readJsonl = async path => (await readFile(resolve(path), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const save = async (dir, name, value) => { await mkdir(dir, { recursive: true }); await writeFile(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8'); };

async function connectLocal(options) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set in the environment');
  let url = process.env.DATABASE_URL;
  let name;
  if (options.production) {
    name = assertProductionDatabaseUrl(url, options.confirmHost);
    if (options.apply) {
      if (!options.productionWriteApproved) throw new Error('Production writes need --production-write-approved');
      if (!options.backupFile) throw new Error('Production writes need --backup-file');
      assertRecentBackup(await stat(resolve(options.backupFile)));
    }
  } else name = assertLocalDatabaseUrl(url);
  if (options.confirmLocal !== name) throw new Error(`--confirm-local must equal the database name (${name})`);
  if (!options.apply) url = readOnlySessionUrl(url);
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const generated = (await import('../src/generated/prisma/index.js')).default;
  return new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.command === 'plan') {
    if (!options.proposals || !options.snapshot || !options.outputDir) throw new Error(USAGE);
    const snapshot = JSON.parse(await readFile(resolve(options.snapshot), 'utf8'));
    if (!snapshot.complete) throw new Error('Refusing to plan from an incomplete snapshot');
    const books = snapshot.books.map(book => ({ ...book, openLibraryWorkKey: null }));
    const plan = planEnrichment({ records: await readJsonl(options.proposals), books, excludeIsbns: options.excludeIsbns });
    plan.workKeyOwnershipVerified = false;
    await save(resolve(options.outputDir), 'apply-plan.offline.json', plan);
    console.log(JSON.stringify(plan.summary, null, 2));
    return;
  }
  if (options.command === 'apply') {
    if (!options.proposals || !options.outputDir) throw new Error(USAGE);
    if (options.apply) assertManifestKey(process.env.ENRICH_MANIFEST_KEY);
    const db = await connectLocal(options);
    try {
      const plan = planEnrichment({ records: await readJsonl(options.proposals), books: await readCatalog(db), excludeIsbns: options.excludeIsbns });
      plan.workKeyOwnershipVerified = true;
      const dir = resolve(options.outputDir);
      console.log(JSON.stringify(plan.summary, null, 2));
      if (!options.apply) {
        await save(dir, 'apply-plan.json', plan);
        console.log('Dry run: nothing was written. Re-run with --apply to write.');
        return;
      }
      for (const name of ['manifest.json', 'receipt.json']) {
        if (await access(join(dir, name)).then(() => true, () => false)) throw new Error(`${name} already exists in the output directory; use a new directory so rollback evidence is never overwritten`);
      }
      const manifest = buildManifest({ plan, database: await databaseIdentity(db) });
      await save(dir, 'manifest.json', manifest); // written BEFORE any update
      const result = await applyPlan(db, plan);
      await save(dir, 'receipt.json', createReceipt({ manifest, key: process.env.ENRICH_MANIFEST_KEY, applied: result.applied })); // only after commit
      console.log(JSON.stringify(result));
    } finally { await db.$disconnect(); }
    return;
  }
  if (options.command === 'rollback') {
    if (!options.manifest) throw new Error(USAGE);
    const manifestPath = resolve(options.manifest);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const receipt = JSON.parse(await readFile(options.receipt ? resolve(options.receipt) : join(dirname(manifestPath), 'receipt.json'), 'utf8'));
    const key = process.env.ENRICH_MANIFEST_KEY;
    const db = await connectLocal(options);
    try {
      if (options.apply) console.log(JSON.stringify(await rollbackPlan(db, { manifest, receipt, key })));
      else {
        verifyRollbackAuthority({ manifest, receipt, key, database: await databaseIdentity(db) });
        console.log(`Dry run: manifest and receipt verified; would attempt to revert ${manifest.actions.length} book(s). Re-run with --apply.`);
      }
    } finally { await db.$disconnect(); }
    return;
  }
  throw new Error(USAGE);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
