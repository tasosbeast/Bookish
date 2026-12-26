import assert from 'node:assert/strict';
import test from 'node:test';
import { googleBooksCover, googleBooksEdition, openLibraryFallbackCover } from '../src/lib/bookCovers.js';

const quicksilver = { id: 'b1', isbn: '978-1538775790', coverImageUrl: null };

test('Quicksilver falls back to the verified Open Library cover', () => {
  assert.equal(openLibraryFallbackCover(quicksilver), 'https://covers.openlibrary.org/b/id/15161081-L.jpg?default=false');
  assert.equal(googleBooksCover(quicksilver), null);
});

test('catalog covers and unrelated books are untouched', () => {
  assert.equal(openLibraryFallbackCover({ ...quicksilver, coverImageUrl: 'https://example.test/c.jpg' }), null);
  assert.equal(openLibraryFallbackCover({ id: 'b2', isbn: '9780000000002', coverImageUrl: null }), null);
});

test('catalog covers served by Google Books link to that edition, and no other cover does', () => {
  const cover = 'https://books.google.com/books/content?id=e8YN0AEACAAJ&printsec=frontcover&img=1&zoom=1';
  assert.equal(googleBooksEdition({ id: 'b3', coverImageUrl: cover }), 'https://books.google.com/books?id=e8YN0AEACAAJ');
  assert.equal(googleBooksEdition({ id: 'b3', coverImageUrl: 'https://books.google.com/books/content?printsec=frontcover&id=e8YN0AEACAAJ' }), 'https://books.google.com/books?id=e8YN0AEACAAJ');
  assert.equal(googleBooksEdition({ id: 'b4', coverImageUrl: `https://example.test/?u=${cover}` }), null);
  assert.equal(googleBooksEdition({ id: 'b5', coverImageUrl: null }), null);
});
