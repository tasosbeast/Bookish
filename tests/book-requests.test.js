import './setup.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';

after(() => prisma.$disconnect());
test('book requests require authentication', async () => {
  await request(app).get('/api/book-requests').expect(401);
  await request(app).post('/api/book-requests').send({ title: 'Book', author: 'Writer' }).expect(401);
});
test('request validation and normalized identity', async () => {
  const { bookRequestSchema, bookRequestKey } = await import('../src/services/book-requests.js');
  const parse = body => bookRequestSchema.parse({ body }).body;
  assert.deepEqual(parse({ title: '  A Book ', author: ' A  Writer ', isbn: '978-0-14-032872-1' }),
    { title: 'A Book', author: 'A Writer', isbn: '9780140328721' });
  assert.equal(bookRequestKey(parse({ title: 'A BOOK', author: 'A Writer' })), bookRequestKey(parse({ title: 'a book', author: 'a  writer', isbn: '9780140328721' })));
  assert.throws(() => parse({ title: ' ', author: 'Writer' }));
  assert.throws(() => parse({ title: 'Book', author: 'Writer', isbn: '9780140328722' }));
  assert.throws(() => parse({ title: 'Book', author: 'Writer', isbn: '4006381333931' }));
  assert.throws(() => parse({ title: 'Book', author: 'Writer', userId: 'other' }));
});
