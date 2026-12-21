import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';

const normalize = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const name = z.string().max(200).transform(normalize).pipe(z.string().min(1).max(200));
const isbn13 = z.string().max(32).transform(value => value.replace(/[\s-]/g, ''))
  .refine(value => /^(?:978|979)\d{10}$/.test(value) && [...value].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10 === 0, 'Enter a valid ISBN-13');
export const bookRequestSchema = z.object({ body: z.object({ title: name, author: name, isbn: isbn13.optional() }).strict() });
export const bookRequestsQuerySchema = z.object({ query: z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict() });

export function bookRequestKey({ title, author }) {
  // One request per account and normalized work title/author, regardless of optional ISBN.
  return createHash('sha256').update(JSON.stringify([normalize(title).toLowerCase(), normalize(author).toLowerCase()])).digest('hex');
}

const publicFields = { id: true, title: true, author: true, isbn: true, createdAt: true };

async function withAvailability(entry) {
  // Resolve only against a unique existing catalog book with a cover; never import a title or a user URL.
  const matches = await prisma.book.findMany({
    where: {
      ...(entry.isbn && { isbn: entry.isbn }),
      title: { equals: entry.title, mode: 'insensitive' },
      author: { equals: entry.author, mode: 'insensitive' },
      coverImageUrl: { not: null },
      NOT: { coverImageUrl: '' },
    },
    select: { id: true }, take: 2,
  });
  const bookId = matches.length === 1 ? matches[0].id : null;
  return { ...entry, bookId, status: bookId ? 'available' : 'pending' };
}

export async function saveBookRequest(userId, body) {
  const requestKey = bookRequestKey(body);
  await prisma.bookRequest.createMany({
    data: [{ userId, requestKey, title: body.title, author: body.author, isbn: body.isbn ?? null }],
    skipDuplicates: true,
  });
  const entry = await prisma.bookRequest.findUniqueOrThrow({
    where: { userId_requestKey: { userId, requestKey } },
    select: publicFields,
  });
  return withAvailability(entry);
}

export async function listBookRequests(userId, { page, limit }) {
  const where = { userId };
  const [entries, total] = await prisma.$transaction([
    prisma.bookRequest.findMany({ where, select: publicFields, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * limit, take: limit }),
    prisma.bookRequest.count({ where }),
  ]);
  return { data: await Promise.all(entries.map(withAvailability)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}
