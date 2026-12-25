import { Router } from 'express';
import * as controller from '../controllers/auth.js';
import { validate } from '../middleware/validate.js';
import { requireCsrf } from '../middleware/csrf.js';
import { requireAuth } from '../middleware/auth.js';
import { loginFailureLimit, loginLimit, sessionLimit, signupLimit } from '../middleware/rate-limits.js';
import { signupSchema, loginSchema, updateProfileSchema } from '../validators/index.js';

export const authRouter = Router();
authRouter.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
authRouter.get('/me', requireAuth, controller.me);
authRouter.patch('/me', requireAuth, sessionLimit, validate(updateProfileSchema), controller.updateProfile);
authRouter.post('/signup', signupLimit, requireCsrf, validate(signupSchema), controller.signup);
authRouter.post('/login', loginLimit, requireCsrf, validate(loginSchema), loginFailureLimit, controller.login);
authRouter.post('/refresh', sessionLimit, requireCsrf, controller.refresh);
authRouter.post('/logout', sessionLimit, requireCsrf, controller.logout);
