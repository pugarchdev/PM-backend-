export class HrmsClientError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HrmsClientError';
    this.statusCode = statusCode;
  }
}

/**
 * Shared HRMS POST client. Reads base URL and security token at request time
 * (after dotenv initialization) with backward-compatible ATTENDANCE_* fallbacks.
 */
export async function postHrmsApi<T = any>(
  endpointPath: string,
  payload: Record<string, unknown>
): Promise<T> {
  const rawBaseUrl = process.env.HRMS_API_BASE_URL || process.env.ATTENDANCE_API_URL || '';
  const rawToken = process.env.HRMS_SECURITY_TOKEN || process.env.ATTENDANCE_SECURITY_TOKEN || '';

  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, '');
  const securityToken = rawToken.trim();

  if (!baseUrl || !securityToken) {
    throw new HrmsClientError(
      503,
      'HRMS API base URL or security token is not configured on the server.'
    );
  }

  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const targetUrl = baseUrl.endsWith(normalizedPath) ? baseUrl : `${baseUrl}${normalizedPath}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  let upstreamRes: globalThis.Response;
  try {
    upstreamRes = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        security_token: securityToken,
      }),
      signal: controller.signal,
    });
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    console.error('[HRMS Client] Request failed:', err?.message || err);
    throw new HrmsClientError(
      isTimeout ? 504 : 502,
      isTimeout
        ? 'HRMS service timed out. Please try again.'
        : 'Unable to reach HRMS service.'
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const data: any = await upstreamRes.json().catch(() => null);
  if (!upstreamRes.ok || !data || data.success !== true) {
    const upstreamMsg =
      (typeof data?.message === 'string' && data.message) ||
      (typeof data?.error === 'string' && data.error) ||
      'Failed to fetch data from HRMS service.';
    throw new HrmsClientError(upstreamRes.ok ? 502 : upstreamRes.status, upstreamMsg);
  }

  return data as T;
}
