import '../setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';

test('book requests persist, cannot duplicate, are private, and resolve against the catalog', { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 }, async t => {
  const tag = randomUUID().replaceAll('-', '').slice(0, 10);
  const users = [], books = [];
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.book.deleteMany({ where: { id: { in: books } } });
    await prisma.$disconnect();
  });
  const tokens = [];
  for (let i = 0; i < 2; i++) {
    const res = await request(app).post('/api/auth/signup').set('X-Bookish-CSRF', '1').send({
      username: 'request_' + tag + '_' + i, email: tag + '_' + i + '@example.com', password: 'correct horse battery staple'
    }).expect(201);
    users.push(res.body.user.id); tokens.push(res.body.accessToken);
  }
  const access = (i, method) => request(app)[method]('/api/book-requests').auth(tokens[i], { type: 'bearer' });
  const body = { title: 'Missing Book ' + tag, author: 'Book Writer' };
  const duplicate = await Promise.all([access(0, 'post').send(body).expect(200),
    access(0, 'post').send({ ...body, author: 'BOOK  WRITER' }).expect(200)]);
  assert.equal(duplicate[0].body.data.id, duplicate[1].body.data.id);
  assert.equal(duplicate[0].body.data.status, 'pending');
  assert.equal((await access(1, 'get').expect(200)).body.data.length, 0);
  assert.equal((await access(0, 'get').expect(200)).body.data.length, 1);
  await access(0, 'post').send({ ...body, userId: users[1] }).expect(400);
  const book = await prisma.book.create({ data: { ...body, coverImageUrl: null } });
  books.push(book.id);
  assert.equal((await access(0, 'get').expect(200)).body.data[0].status, 'pending');
  await prisma.book.update({ where: { id: book.id }, data: { coverImageUrl: 'https://covers.openlibrary.org/b/id/1-M.jpg' } });
  const result = await access(0, 'get').expect(200);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.body.data[0].status, 'available');
  assert.equal(result.body.data[0].bookId, book.id);
});
