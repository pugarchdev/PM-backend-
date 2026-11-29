const LOCAL_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
];

function parseOrigin(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();

  const rawList = process.env.ALLOWED_ORIGINS || '';
  for (const item of rawList.split(',')) {
    const origin = parseOrigin(item);
    if (origin) allowed.add(origin);
  }

  for (const candidate of [process.env.FRONTEND_URL, process.env.APP_URL]) {
    const origin = parseOrigin(candidate);
    if (origin) allowed.add(origin);
  }

  if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of LOCAL_DEV_ORIGINS) {
      allowed.add(devOrigin);
    }
  }

  return allowed;
}

/**
 * Strict exact-origin allowlist check using URL.origin parsing (never substring/startsWith).
 */
export function isAllowedOrigin(origin?: string | null): boolean {
  const normalized = parseOrigin(origin);
  if (!normalized) return false;
  return getAllowedOrigins().has(normalized);
}

/**
 * Returns the default canonical frontend portal URL for email links and fallbacks.
 */
export function getDefaultPortalUrl(): string {
  const envUrl = parseOrigin(process.env.FRONTEND_URL) || parseOrigin(process.env.APP_URL);
  if (envUrl) return envUrl;

  const firstAllowed = getAllowedOrigins().values().next().value;
  if (firstAllowed) return firstAllowed;

  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    return 'https://pm-frontend-rouge.vercel.app';
  }
  return 'http://localhost:5173';
}
