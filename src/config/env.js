import 'dotenv/config';
import { z } from 'zod';
import { parseAvatarHosts } from '../../frontend/src/lib/avatarUrl.js';

export function parseEnv(source) {
  const config = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.string().url(),
    JWT_ACCESS_SECRET: z.string().min(48),
    JWT_REFRESH_SECRET: z.string().min(48),
    CLIENT_ORIGIN: z.string().url().default('http://localhost:5173'),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
    AVATAR_ALLOWED_HOSTS: z.string().optional(),
    OPEN_LIBRARY_SEARCH_FILL: z.enum(['true', 'false', '']).default(''),
    OPEN_LIBRARY_DAILY_LIMIT: z.coerce.number().int().min(0).max(10000).default(500),
    BOOKISH_ADMIN_USER_IDS: z.string().optional()
      .transform(value => [...new Set((value ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean))])
      .pipe(z.array(z.string().uuid())),
  }).refine(v => v.JWT_ACCESS_SECRET !== v.JWT_REFRESH_SECRET, {
    message: 'Access and refresh secrets must differ', path: ['JWT_REFRESH_SECRET'],
  }).parse(source);
  if (new URL(config.CLIENT_ORIGIN).origin !== config.CLIENT_ORIGIN) {
    throw new Error('CLIENT_ORIGIN must be an origin without a path or trailing slash');
  }
  if (config.NODE_ENV === 'production') {
    if (!source.CLIENT_ORIGIN) throw new Error('CLIENT_ORIGIN is required in production');
    if (new URL(config.CLIENT_ORIGIN).protocol !== 'https:') throw new Error('CLIENT_ORIGIN must use HTTPS in production');
  }
  // Unset or blank keeps the exact Gravatar and lh3–lh6.googleusercontent.com hosts.
  // A comma-separated list replaces that default. Only a "*.example.com" entry
  // matches subdomains.
  return {
    ...config,
    AVATAR_ALLOWED_HOSTS: parseAvatarHosts(config.AVATAR_ALLOWED_HOSTS),
    // On in production unless set to false; off elsewhere unless set to true.
    OPEN_LIBRARY_SEARCH_FILL: config.OPEN_LIBRARY_SEARCH_FILL ? config.OPEN_LIBRARY_SEARCH_FILL === 'true' : config.NODE_ENV === 'production',
  };
}

export const env = parseEnv(process.env);

let warnedVapid = false;

// VAPID configuration is optional; missing vars disable push without crashing unrelated features.
export function parseVapid(source = process.env) {
  if (!source.VAPID_PUBLIC_KEY || !source.VAPID_PRIVATE_KEY || !source.VAPID_SUBJECT) {
    if (!warnedVapid && source.NODE_ENV !== 'test') {
      warnedVapid = true;
      console.warn('[push] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT not set — Web Push is disabled');
    }
    return null;
  }
  return {
    publicKey: source.VAPID_PUBLIC_KEY,
    privateKey: source.VAPID_PRIVATE_KEY,
    subject: source.VAPID_SUBJECT,
  };
}

export const vapid = parseVapid(process.env);
