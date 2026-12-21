import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { AppError } from './lib/errors.js';
import { prisma } from './lib/prisma.js';
import { errorHandler } from './middleware/error-handler.js';
import { authRouter } from './routes/auth.js';
import { booksRouter } from './routes/books.js';
import { bookRequestsRouter } from './routes/book-requests.js';
import { adminRouter } from './routes/admin.js';
import { genresRouter } from './routes/genres.js';
import { userBooksRouter } from './routes/user-books.js';
import { reviewsRouter } from './routes/reviews.js';
import { notificationsRouter } from './routes/notifications.js';
import { recommendationsRouter } from './routes/recommendations.js';
import { friendsRouter } from './routes/friends.js';
import { pushRouter } from './routes/push.js';
import { feedRouter } from './routes/feed.js';
import { challengesRouter } from './routes/challenges.js';
import { releasesRouter } from './routes/releases.js';
import { calendarRouter } from './routes/calendar.js';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', env.TRUST_PROXY_HOPS);
app.use((req, res, next) => { req.id = randomUUID(); res.set('X-Request-ID', req.id); next(); });
app.use(helmet());
app.use(cors({ origin: env.CLIENT_ORIGIN, credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type', 'Authorization', 'X-Bookish-CSRF'] }));
app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests; try again later' } } }));
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.get('/health', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
app.get('/ready', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});
app.use('/api/auth', authRouter);
app.use('/api/books', booksRouter);
app.use('/api/book-requests', bookRequestsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/genres', genresRouter);
app.use('/api/user-books', userBooksRouter);
app.use('/api/reviews', reviewsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/recommendations', recommendationsRouter);
app.use('/api/friends', friendsRouter);
app.use('/api/push', pushRouter);
app.use('/api/feed', feedRouter);
app.use('/api/challenges', challengesRouter);
app.use('/api/releases', releasesRouter);
app.use('/api/calendar', calendarRouter);
app.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found')));

app.use(errorHandler);
