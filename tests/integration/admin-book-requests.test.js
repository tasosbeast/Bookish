import '../setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { randomUUID } from 'node:crypto';

const adminId = randomUUID();
process.env.BOOKISH_ADMIN_USER_IDS = adminId;
const { app } = await import('../../src/app.js');
const { prisma } = await import('../../src/lib/prisma.js');
const { signTokens } = await import('../../src/services/tokens.js');

test('only configured admin reads aggregated requests without reader identity', { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 }, async t => {
  const tag = randomUUID().replaceAll('-', '').slice(0, 10);
  const users = [], books = [];
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.book.deleteMany({ where: { id: { in: books } } });
    await prisma.$disconnect();
  });
  const tokens = [];
  for (const id of [adminId, randomUUID(), randomUUID()]) {
    const user = await prisma.user.create({ data: { id, username: 'adminr_' + id.slice(0, 8), email: id + '@example.invalid', passwordHash: 'not-used-by-token-test' } });
    users.push(user.id);
    const sid = randomUUID(), expiresAt = new Date(Date.now() + 600000);
    const token = signTokens(user.id, sid, expiresAt);
    await prisma.refreshSession.create({ data: { id: sid, userId: user.id, tokenHash: randomUUID(), expiresAt } });
    tokens.push(token.accessToken);
  }
  const access = (i, path, method = 'get') => request(app)[method]('/api/' + path).auth(tokens[i], { type: 'bearer' });
  assert.equal((await access(1, 'admin/access').expect(200)).body.admin, false);
  await access(1, 'admin/book-requests').expect(403);
  assert.equal((await access(0, 'admin/access').expect(200)).body.admin, true);
  const body = { title: 'Admin test title ' + tag, author: 'Writer' };
  await access(1, 'book-requests', 'post').send(body).expect(200);
  await access(2, 'book-requests', 'post').send({ ...body, author: 'WRITER' }).expect(200);
  await access(1, 'book-requests', 'post').send(body).expect(200);
  const res = await access(0, 'admin/book-requests').expect(200);
  const first = res.body.data.find(x => x.title === body.title);
  assert.ok(first); assert.equal(first.requestCount, 2); assert.equal(first.status, 'pending');
  assert.deepEqual(Object.keys(first).sort(), ['author', 'bookId', 'isbns', 'requestCount', 'requestKey', 'status', 'title'].sort());
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.ok(!JSON.stringify(res.body).includes(users[1]));
  const book = await prisma.book.create({ data: { ...body, coverImageUrl: 'https://covers.openlibrary.org/b/id/1-M.jpg' } });
  books.push(book.id);
  const updated = (await access(0, 'admin/book-requests').expect(200)).body.data.find(x => x.title === body.title);
  assert.equal(updated.status, 'available'); assert.equal(updated.bookId, book.id);
  await access(0, 'admin/book-requests', 'post').send({}).expect(404);
});
