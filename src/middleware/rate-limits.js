import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { verifyToken } from '../services/tokens.js';

// Visitors who come through the website's /api rewrite share a few proxy
// addresses, so an address alone is not one person. Signed-in readers are
// counted by account, and address limits are sized for many visitors at once.

const MINUTE = 60 * 1000;
const address = req => `address:${ipKeyGenerator(req.ip ?? '')}`;
// Only a token this server signed names an account; anything else counts by address.
const accountOf = (token, type) => {
  try { return `account:${verifyToken(token, type).sub}`; } catch { return null; }
};
const bearerAccount = req => accountOf(/^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1], 'access');
const sessionAccount = req => bearerAccount(req) ?? accountOf(req.cookies?.bookish_refresh, 'refresh');

const limiter = (options, message = 'Too many attempts; try again later') => rateLimit({
  standardHeaders: 'draft-8', legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message } }, ...options,
});
const perAccount = (accountFor, accountLimit, addressLimit) => ({
  windowMs: MINUTE,
  limit: req => accountFor(req) ? accountLimit : addressLimit,
  keyGenerator: req => accountFor(req) ?? address(req),
});

export const apiLimit = limiter(perAccount(bearerAccount, 120, 600), 'Too many requests; try again later');
export const sessionLimit = limiter(perAccount(sessionAccount, 30, 600));
export const signupLimit = limiter({ windowMs: 15 * MINUTE, limit: 20, keyGenerator: address });
export const loginLimit = limiter({ windowMs: 15 * MINUTE, limit: 100, keyGenerator: address });
// Password guessing against one account. Runs after validation, which normalizes
// the email. The address keeps one source from locking the account everywhere.
export const loginFailureLimit = limiter({
  windowMs: 15 * MINUTE, limit: 10, skipSuccessfulRequests: true,
  keyGenerator: req => `login:${req.validated.body.email}:${address(req)}`,
});
