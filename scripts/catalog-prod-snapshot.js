// Read-only helper for scripts/catalog-prod-import.ps1.
// node scripts/catalog-prod-snapshot.mjs before|after <resolved-artifact.json> <expectedBefore> <expectedNew> <snapshot-file>
// Needs DATABASE_URL. Never writes to the database.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [mode, artifactPath, expectedBeforeArg, expectedNewArg, snapshotArg] = process.argv.slice(2);
const expectedBefore = Number(expectedBeforeArg);
const expectedNew = Number(expectedNewArg);
if (!['before', 'after'].includes(mode) || !artifactPath || !snapshotArg
  || !Number.isInteger(expectedBefore) || !Number.isInteger(expectedNew)) {
  console.error('usage: before|after <artifact> <expectedBefore> <expectedNew> <snapshot-file>');
  process.exit(64);
}
const { prisma } = await import('../src/lib/prisma.js');
const normalize = value => String(value ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const stable = book => JSON.stringify([book.id, book.title, book.author, book.description, book.coverImageUrl, book.isbn,
  book.openLibraryWorkKey, book.publicationYear, book.publicationDate, book.bookGenres.map(link => link.genreId).sort()]);
try {
  const books = await prisma.book.findMany({ include: { bookGenres: true }, orderBy: { id: 'asc' } });
  const incoming = JSON.parse(readFileSync(resolve(artifactPath), 'utf8')).entries
    .filter(entry => entry.status === 'resolved').map(entry => entry.metadata);
  const snapshotFile = resolve(snapshotArg);
  if (mode === 'before') {
    writeFileSync(snapshotFile, JSON.stringify(books.map(stable)));
    const isbns = new Set(books.map(book => book.isbn));
    const titleAuthor = new Set(books.map(book => `${normalize(book.title)}|${normalize(book.author)}`));
    const isbnConflicts = incoming.filter(item => isbns.has(item.isbn)).length;
    const titleAuthorConflicts = incoming.filter(item => titleAuthor.has(`${normalize(item.title)}|${normalize(item.author)}`)).length;
    console.log(JSON.stringify({ booksBefore: books.length, expectedBefore, incoming: incoming.length, isbnConflicts, titleAuthorConflicts }));
    process.exitCode = books.length === expectedBefore && incoming.length === expectedNew && !isbnConflicts && !titleAuthorConflicts ? 0 : 2;
  } else {
    const before = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const current = new Set(books.map(stable));
    const originalChanged = before.filter(row => !current.has(row)).length;
    const incomingIsbns = new Set(incoming.map(item => item.isbn));
    const newPresent = books.filter(book => incomingIsbns.has(book.isbn)).length;
    console.log(JSON.stringify({ booksAfter: books.length, originalCount: before.length, originalChanged, newPresent }));
    process.exitCode = books.length === expectedBefore + expectedNew && !originalChanged && newPresent === expectedNew ? 0 : 2;
  }
} finally {
  await prisma.$disconnect();
}
