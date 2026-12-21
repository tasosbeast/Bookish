import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { isAdmin, requireAdmin } from '../middleware/admin.js';
import { validate } from '../middleware/validate.js';
import { bookRequestsQuerySchema, listAdminBookRequests } from '../services/book-requests.js';

export const adminRouter = Router();
adminRouter.get('/access', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ admin: isAdmin(req.auth.userId) });
});
adminRouter.get('/book-requests', requireAuth, requireAdmin, validate(bookRequestsQuerySchema), async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await listAdminBookRequests(req.validated.query));
});
