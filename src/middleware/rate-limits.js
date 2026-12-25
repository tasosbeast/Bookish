import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { verifyToken } from '../services/tokens.js';

// Visitors who come through the website's /api rewrite share a few proxy
// addresses, so an address alone is not one person. Signed-in readers are
// counted by account, and address limits are sized for many visitors at once.

const MINUTE = 60 * 1000;
const address = req => `address:${ipKeyGenerator(req.ip ?? '')}`;
// Only a token this server signed names a reader; anything else counts by address.
const signed = (token, type) => { try { return verifyToken(token, type); } catch { return null; } };
const access = req => signed(/^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1], 'access');
const account = req => { const token = access(req); return token && `account:${token.sub}`; };
// By session, so an old token from a signed-out device cannot use up the limit
// of the reader's other devices.
const session = req => {
  const token = access(req) ?? signed(req.cookies?.bookish_refresh, 'refresh');
  return token && `session:${token.sid}`;
};

const limiter = (options, message = 'Too many attempts; try again later') => rateLimit({
  standardHeaders: 'draft-8', legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message } }, ...options,
});
const perReader = (reader, readerLimit, addressLimit) => ({
  windowMs: MINUTE,
  limit: req => reader(req) ? readerLimit : addressLimit,
  keyGenerator: req => reader(req) ?? address(req),
});

export const apiLimit = limiter(perReader(account, 120, 600), 'Too many requests; try again later');
export const sessionLimit = limiter(perReader(session, 30, 600));
export const signupLimit = limiter({ windowMs: 15 * MINUTE, limit: 20, keyGenerator: address });
export const loginLimit = limiter({ windowMs: 15 * MINUTE, limit: 100, keyGenerator: address });
// Password guessing against one account. Runs after validation, which normalizes
// the email. Counted by email alone: through the website the proxy address changes
// between requests, so including it would restart the count.
export const loginFailureLimit = limiter({
  windowMs: 15 * MINUTE, limit: 20, skipSuccessfulRequests: true,
  keyGenerator: req => `login:${req.validated.body.email}`,
});
