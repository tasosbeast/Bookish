import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';

export function isAdmin(userId) {
  return typeof userId === 'string' && env.BOOKISH_ADMIN_USER_IDS.includes(userId.toLowerCase());
}

export function requireAdmin(req, res, next) {
  if (!isAdmin(req.auth?.userId)) throw new AppError(403, 'FORBIDDEN', 'Administrator access is required');
  next();
}
