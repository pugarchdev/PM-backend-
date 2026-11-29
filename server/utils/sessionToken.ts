import jwt from 'jsonwebtoken';

export const SESSION_COOKIE_NAME = 'ff_session';
export const LEGACY_SESSION_COOKIE_NAME = 'ff_user_id';
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

const DEV_FALLBACK_SECRET = 'pugarch-local-dev-session-secret-do-not-use-in-prod-32chars';
let hasWarnedDevFallback = false;

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim() || '';
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    if (!secret || secret.length < 32) {
      throw new Error(
        'FATAL: JWT_SECRET environment variable must be set and at least 32 characters long in production.'
      );
    }
    return secret;
  }

  if (!secret || secret.length < 32) {
    if (!hasWarnedDevFallback) {
      console.warn(
        '[Auth] WARNING: JWT_SECRET is missing or <32 chars; using deterministic non-production dev fallback.'
      );
      hasWarnedDevFallback = true;
    }
    return DEV_FALLBACK_SECRET;
  }

  return secret;
}

export interface SessionTokenPayload extends jwt.JwtPayload {
  sub: string;
  type: 'session';
}

/**
 * Signs a short-lived (7d) HS256 session JWT for an authenticated user.
 */
export function signSessionToken(userId: string): string {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Cannot sign session token without a valid userId');
  }
  return jwt.sign(
    { sub: userId, type: 'session' },
    getJwtSecret(),
    {
      algorithm: 'HS256',
      expiresIn: '7d',
    }
  );
}

/**
 * Verifies an HS256 session JWT and returns `{ userId }`, or `null` on any failure.
 */
export function verifySessionToken(token: string | undefined | null): { userId: string } | null {
  if (!token || typeof token !== 'string') {
    return null;
  }

  try {
    const decoded = jwt.verify(token.trim(), getJwtSecret(), {
      algorithms: ['HS256'],
    }) as SessionTokenPayload;

    if (
      !decoded ||
      typeof decoded !== 'object' ||
      decoded.type !== 'session' ||
      typeof decoded.sub !== 'string' ||
      !decoded.sub
    ) {
      return null;
    }

    return { userId: decoded.sub };
  } catch {
    return null;
  }
}

/**
 * Parses a raw Cookie header string and extracts the signed session token
 * from `ff_session` (or legacy `ff_user_id` if it holds a signed token).
 */
export function extractSessionTokenFromCookies(cookieHeader: string | undefined): string | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return null;
  }

  let legacyToken: string | null = null;
  const cookies = cookieHeader.split(';');
  for (const cookie of cookies) {
    const eqIndex = cookie.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = cookie.slice(0, eqIndex).trim();
    const rawVal = cookie.slice(eqIndex + 1).trim();
    if (!rawVal) continue;

    if (name === SESSION_COOKIE_NAME) {
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
    if (name === LEGACY_SESSION_COOKIE_NAME && !legacyToken) {
      try {
        legacyToken = decodeURIComponent(rawVal);
      } catch {
        legacyToken = rawVal;
      }
    }
  }

  return legacyToken;
}
