import '../setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { signTokens } from '../../src/services/tokens.js';

const tokensFor = () => signTokens(randomUUID(), randomUUID(), new Date(Date.now() + 60000));
const policy = response => response.headers['ratelimit-policy'];
const repeat = async (times, send) => {
  const statuses = [];
  for (let i = 0; i < times; i++) statuses.push((await send()).status);
  return statuses;
};

test('signed-in readers are limited by account, not by shared address', async () => {
  const first = tokensFor().accessToken, second = tokensFor().accessToken;
  const get = token => request(app).get('/api/missing').set('Authorization', `Bearer ${token}`);
  assert.ok((await repeat(120, () => get(first))).every(status => status === 404));
  const blocked = await get(first).expect(429);
  assert.equal(blocked.body.error.code, 'RATE_LIMITED');
  await get(second).expect(404);
  await request(app).get('/api/missing').expect(404);
});

test('a missing or forged token counts by address', async () => {
  const [header, , signature] = tokensFor().accessToken.split('.');
  const payload = Buffer.from(JSON.stringify({ type: 'access', sub: randomUUID(), sid: randomUUID(), jti: 'x', exp: 9999999999 })).toString('base64url');
  const guest = await request(app).get('/api/missing');
  const forged = await request(app).get('/api/missing').set('Authorization', `Bearer ${header}.${payload}.${signature}`);
  const refreshAsAccess = await request(app).get('/api/missing').set('Authorization', `Bearer ${tokensFor().refreshToken}`);
  assert.match(policy(guest), /q=600/);
  assert.equal(policy(forged), policy(guest));
  assert.equal(policy(refreshAsAccess), policy(guest));
});

test('refresh is limited by the session in the cookie, and guests do not share its small limit', async () => {
  // Without the CSRF header the request stops right after the limiter.
  const refresh = cookie => {
    const call = request(app).post('/api/auth/refresh');
    return cookie ? call.set('Cookie', `bookish_refresh=${cookie}`) : call;
  };
  const userId = randomUUID();
  const sessionOf = () => signTokens(userId, randomUUID(), new Date(Date.now() + 60000)).refreshToken;
  const cookie = sessionOf();
  assert.ok((await repeat(30, () => refresh(cookie))).every(status => status === 403));
  await refresh(cookie).expect(429);
  await refresh(sessionOf()).expect(403); // The same reader on another device.
  assert.ok((await repeat(40, () => refresh())).every(status => status === 403));
});

test('failed logins block one email from any address without blocking other readers', { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 }, async t => {
  const tag = randomUUID().slice(0, 8);
  const password = 'correct horse battery staple';
  // Each request arrives from a new address, as it can through the website's proxy.
  const hops = app.get('trust proxy');
  app.set('trust proxy', 1);
  let host = 0;
  const post = (path, body) => request(app).post(`/api/auth/${path}`).set('X-Bookish-CSRF', '1').set('X-Forwarded-For', `203.0.113.${++host}`).send(body);
  const emails = [`${tag}_a@example.com`, `${tag}_b@example.com`];
  t.after(async () => { app.set('trust proxy', hops); await prisma.user.deleteMany({ where: { email: { in: emails } } }); await prisma.$disconnect(); });
  for (const [i, email] of emails.entries()) await post('signup', { username: `limit_${tag}_${i}`, email, password }).expect(201);

  assert.deepEqual(await repeat(3, () => post('login', { email: emails[0], password })), [200, 200, 200]);
  assert.ok((await repeat(20, () => post('login', { email: emails[0], password: 'wrong password value' }))).every(status => status === 401));
  await post('login', { email: emails[0].toUpperCase(), password }).expect(429);
  await post('login', { email: emails[1], password }).expect(200);
});
