import { Prisma, prisma } from '../lib/prisma.js';
import { AppError } from '../lib/errors.js';

export const pageInfo = (page, limit, total) => ({ page, limit, total, totalPages: Math.ceil(total / limit) });
export const genres = { bookGenres: { select: { genre: { select: { id: true, name: true, slug: true } } } } };

export function serializePublicationDate(date) {
  if (!date) return null;
  if (date instanceof Date) {
    return date.toISOString().slice(0, 10);
  }
  return String(date).slice(0, 10);
}

export function checkPublicationYearConsistency(publicationDate, publicationYear) {
  if (!publicationDate || publicationYear === null || publicationYear === undefined) {
    return true;
  }
  const dateStr = serializePublicationDate(publicationDate);
  if (!dateStr) return true;
  const year = parseInt(dateStr.slice(0, 4), 10);
  return year === publicationYear;
}

export function serializeBook(book) {
  // Catalog import stores openLibraryWorkKey. API responses still omit it.
  const { bookGenres, openLibraryWorkKey, ...fields } = book;
  return {
    ...fields,
    publicationDate: serializePublicationDate(book.publicationDate),
    averageRating: book.averageRating === null ? null : Number(book.averageRating),
    genres: bookGenres ? bookGenres.map(row => row.genre) : (fields.genres ?? []),
  };
}
export function bookFilter({ q, genre, author }) {
  // Prisma parameterizes contains + insensitive as PostgreSQL ILIKE.
  // Escape LIKE metacharacters so the user's query is a literal substring.
  const search = q?.replace(/[\\%_]/g, '\\$&');
  const authorSearch = author?.replace(/[\\%_]/g, '\\$&');
  return {
    ...(genre && { bookGenres: { some: { genre: { slug: genre } } } }),
    ...(authorSearch && { author: { contains: authorSearch, mode: 'insensitive' } }),
    ...(search && { OR: ['title', 'author'].map(field => ({ [field]: { contains: search, mode: 'insensitive' } })) }),
  };
}
// Comparable form of a title, an author or a query: lower case, without accents or
// apostrophes, initials joined ("J. R. R." -> "jrr"), other punctuation as spaces.
const searchable = text => Prisma.sql`btrim(regexp_replace(regexp_replace(regexp_replace(
  normalize(lower(${text}), NFD), '[\\u0300-\\u036f''\\u2018\\u2019\\u0060\\u00b4]', '', 'g'),
  '\\.\\s*(?=[^\\s.]\\.)', '', 'g'),
  '[[:space:][:punct:]\\u2010-\\u2015\\u201c-\\u201e\\u2026]+', ' ', 'g'))`;

// Books whose title and author together contain every word of the query.
// This scans the catalog; the trigram indexes cannot serve the normalized text.
async function idsMatchingWords(tx, q) {
  const rows = await tx.$queryRaw`
    WITH query AS (SELECT string_to_array(${searchable(Prisma.sql`${q}::text`)}, ' ') AS words),
    catalog AS MATERIALIZED (
      SELECT id, ${searchable(Prisma.sql`title`)} || ' ' || ${searchable(Prisma.sql`author`)} AS haystack FROM books
    )
    SELECT catalog.id FROM catalog, query
    WHERE cardinality(query.words) > 0
      AND NOT EXISTS (SELECT 1 FROM unnest(query.words) AS word WHERE strpos(catalog.haystack, word) = 0)
  `;
  return rows.map(row => row.id);
}

export async function listBooks(query) {
  const { page, limit, sort, order } = query;
  return prisma.$transaction(async tx => {
    const where = bookFilter(query);
    if (query.q) where.OR.push({ id: { in: await idsMatchingWords(tx, query.q) } });
    const books = await tx.book.findMany({ where, include: genres, skip: (page - 1) * limit, take: limit,
      orderBy: [{ [sort === 'rating' ? 'averageRating' : 'publicationYear']: { sort: order, nulls: 'last' } }, { id: 'asc' }] });
    const total = await tx.book.count({ where });
    return { data: books.map(serializeBook), pagination: pageInfo(page, limit, total) };
  }, { isolationLevel: 'RepeatableRead' });
}
export async function bookDetails(id, { page, limit, reviewId }, userId) {
  return prisma.$transaction(async tx => {
    const book = await tx.book.findUnique({ where: { id }, include: genres });
    if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found');
    const where = { bookId: id };

    let effectivePage = page;
    if (reviewId) {
      const targetReview = await tx.review.findFirst({
        where: { id: reviewId, bookId: id },
        select: { id: true, createdAt: true },
      });
      if (targetReview) {
        const countBefore = await tx.review.count({
          where: {
            bookId: id,
            OR: [
              { createdAt: { gt: targetReview.createdAt } },
              { createdAt: targetReview.createdAt, id: { lt: targetReview.id } },
            ],
          },
        });
        effectivePage = Math.floor(countBefore / limit) + 1;
      }
    }

    const reviews = await tx.review.findMany({ where, skip: (effectivePage - 1) * limit, take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      include: { user: { select: { id: true, username: true, profilePicture: true } } } });
    const total = await tx.review.count({ where });
    // One bounded query for the whole review page, within the same read snapshot.
    const likes = userId && reviews.length ? await tx.reviewLike.findMany({
      where: { userId, reviewId: { in: reviews.map(review => review.id) } },
      select: { reviewId: true },
    }) : [];
    const likedIds = new Set(likes.map(like => like.reviewId));
    return { data: { ...serializeBook(book), reviews: {
      data: reviews.map(review => ({ ...review, likedByMe: likedIds.has(review.id) })),
      pagination: pageInfo(effectivePage, limit, total),
    } } };
  }, { isolationLevel: 'RepeatableRead' });
}
