import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { bookRequestSchema, bookRequestsQuerySchema, listBookRequests, saveBookRequest } from '../services/book-requests.js';

export const bookRequestsRouter = Router();
bookRequestsRouter.get('/', requireAuth, validate(bookRequestsQuerySchema), async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await listBookRequests(req.auth.userId, req.validated.query));
});
bookRequestsRouter.post('/', requireAuth, validate(bookRequestSchema), async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ data: await saveBookRequest(req.auth.userId, req.validated.body) });
});
