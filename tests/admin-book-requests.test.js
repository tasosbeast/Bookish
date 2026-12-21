import './setup.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { parseEnv } from '../src/config/env.js';

after(() => prisma.$disconnect());
test('admin book requests and capability require authentication', async () => {
  await request(app).get('/api/admin/book-requests').expect(401);
  await request(app).get('/api/admin/access').expect(401);
});
test('admin permissions are empty by default and malformed UUIDs are rejected', () => {
  assert.deepEqual(parseEnv({ ...process.env, BOOKISH_ADMIN_USER_IDS: '' }).BOOKISH_ADMIN_USER_IDS, []);
  assert.throws(() => parseEnv({ ...process.env, BOOKISH_ADMIN_USER_IDS: 'preview_reader' }));
});
