import '../setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';

test('GET /api/books search ignores punctuation and accents and combines title with author', { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 }, async t => {
  const tag = `search-${randomUUID().slice(0, 8)}`;
  const genre = await prisma.genre.create({ data: { name: tag, slug: tag } });
  const catalog = {
    glass: ['Throne of Glass', 'Sarah J. Maas'],
    friends: ["Let's Be Just Friends", 'Camilla Isley'],
    curly: ['Don’t Look Back', 'Jennifer L. Armentrout'],
    ends: ['It Ends with Us', 'Colleen Hoover'],
    starts: ['It Starts with Us', 'Colleen Hoover'],
    spaced: ['The Casual Vacancy', 'J. K. Rowling'],
    joined: ['The Hobbit', 'J.R.R. Tolkien'],
    heights: ['Wuthering Heights', 'Emily Brontë'],
    dash: ['Catch-22', 'Joseph Heller'],
    greek: ['Οδύσσεια', 'Όμηρος'],
    symbols: ['100%_\\ Sure?!', 'Nobody'],
  };
  const ids = {};
  t.after(async () => {
    await prisma.book.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma.genre.delete({ where: { id: genre.id } });
    await prisma.$disconnect();
  });
  for (const [key, [title, author]] of Object.entries(catalog)) {
    ids[key] = (await prisma.book.create({ data: { title, author, bookGenres: { create: { genreId: genre.id } } } })).id;
  }
  const names = Object.fromEntries(Object.entries(ids).map(([key, id]) => [id, key]));

  for (const [q, expected] of [
    ['sarah j maas', ['glass']],
    ['Sarah J. Maas', ['glass']],
    ['lets be just friends', ['friends']],
    ['let’s be just friends', ['friends']],
    ['dont look back', ['curly']],
    ["don't look back", ['curly']],
    ['it ends with us hoover', ['ends']],
    ['hoover it ends with us', ['ends']],
    ['colleen hoover', ['ends', 'starts']],
    ['jk rowling', ['spaced']],
    ['j.k. rowling', ['spaced']],
    ['j k rowling', ['spaced']],
    ['jrr tolkien', ['joined']],
    ['j. r. r. tolkien', ['joined']],
    ['emily bronte', ['heights']],
    ['EMILY BRONTË', ['heights']],
    ['catch 22', ['dash']],
    ['ομηρος', ['greek']],
    ['οδυσσεια ομηρος', ['greek']],
    ['thro', ['glass']],
    // Every word has to match, and LIKE metacharacters stay literal.
    ['it ends with us maas', []],
    ['%_\\', ['symbols']],
    ['?!', ['symbols']],
    ['%%%', []],
    ["' OR 1=1 --", []],
  ]) {
    const { body } = await request(app).get('/api/books').query({ genre: tag, q }).expect(200);
    assert.deepEqual(body.data.map(book => names[book.id]).sort(), expected, `q=${q}`);
    assert.equal(body.pagination.total, expected.length, `total for q=${q}`);
  }

  const second = await request(app).get('/api/books').query({ genre: tag, q: 'colleen hoover', limit: 1, page: 2 }).expect(200);
  assert.equal(second.body.data.length, 1);
  assert.deepEqual(second.body.pagination, { page: 2, limit: 1, total: 2, totalPages: 2 });
  const filtered = await request(app).get('/api/books').query({ genre: tag, author: 'Sarah J. Maas', q: 'hoover' }).expect(200);
  assert.equal(filtered.body.pagination.total, 0);
});
