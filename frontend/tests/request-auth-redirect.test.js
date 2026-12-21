import test from 'node:test';
import assert from 'node:assert/strict';

test('safe sign-in destinations include book request pages and reject external destinations', async () => {
  const { safeNext } = await import('../src/lib/authNext.js');
  assert.equal(safeNext('/book-requests?title=Quicksilver'), '/book-requests?title=Quicksilver');
  assert.equal(safeNext('/admin/book-requests'), '/admin/book-requests');
  assert.equal(safeNext('//evil.example/book-requests'), '/my-books');
  assert.equal(safeNext('/book-requests/../../evil'), '/my-books');
  assert.equal(safeNext('/my-books?status=read'), '/my-books?status=read');
});
