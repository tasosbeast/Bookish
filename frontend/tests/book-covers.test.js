import assert from 'node:assert/strict';
import test from 'node:test';
import { googleBooksCover, openLibraryFallbackCover } from '../src/lib/bookCovers.js';

const quicksilver = { id: 'b1', isbn: '978-1538775790', coverImageUrl: null };

test('Quicksilver falls back to the verified Open Library cover', () => {
  assert.equal(openLibraryFallbackCover(quicksilver), 'https://covers.openlibrary.org/b/id/15161081-L.jpg?default=false');
  assert.equal(googleBooksCover(quicksilver), null);
});

test('catalog covers and unrelated books are untouched', () => {
  assert.equal(openLibraryFallbackCover({ ...quicksilver, coverImageUrl: 'https://example.test/c.jpg' }), null);
  assert.equal(openLibraryFallbackCover({ id: 'b2', isbn: '9780000000002', coverImageUrl: null }), null);
});
