type HeaderReader = { get(name: string): string | null };

const HOST_RE = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

function isLocalHost(host: string) {
  const name = host.replace(/:\d+$/, '');
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
}

/**
 * The public origin of the current request, computed the same way in route handlers and in the
 * consent page (which has no request URL), so the issuer and resource always agree. Mirrors
 * getAppUrl's request branch: the proxy's x-forwarded-host / x-forwarded-proto, else Host.
 */
export function originFromHeaders(headers: HeaderReader, fallback = 'http://localhost:3000') {
  const host = (headers.get('x-forwarded-host') ?? headers.get('host'))?.split(',')[0]?.trim();
  if (!host || !HOST_RE.test(host)) return new URL(fallback).origin;
  const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const protocol = forwardedProto === 'http' || forwardedProto === 'https' ? forwardedProto : isLocalHost(host) ? 'http' : 'https';
  return new URL(`${protocol}://${host}`).origin;
}
