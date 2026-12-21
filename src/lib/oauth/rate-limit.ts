import { createHash } from 'node:crypto';

type HeaderReader = { get(name: string): string | null };

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEXTET_RE = /^[0-9a-f]{1,4}$/i;

/** The first 64 bits of an IPv6 address, as `a:b:c:d::/64`, or the IPv4 address it maps. Null if invalid. */
function ipv6Bucket(value: string): string | null {
  const address = value.split('%')[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return IPV4_RE.test(mapped[1]) ? mapped[1] : null;

  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  let parts: string[];
  if (halves.length === 1) {
    parts = head;
  } else {
    const tail = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    parts = [...head, ...Array<string>(missing).fill('0'), ...tail];
  }
  if (parts.length !== 8 || !parts.every((part) => HEXTET_RE.test(part))) return null;
  return `${parts
    .slice(0, 4)
    .map((part) => parseInt(part, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * Who is registering, for the per-address limit on POST /api/oauth/register.
 *
 * On Vercel, `x-real-ip` and `x-forwarded-for` are set by the platform (client values are
 * overwritten), so they cannot be spoofed. IPv6 is bucketed per /64, because one subscriber
 * usually gets a whole /64 and could otherwise rotate addresses freely. Anything unreadable
 * (e.g. local dev, where neither header exists) shares the `unknown` bucket.
 */
export function registrationRateKey(headers: HeaderReader): string {
  const raw = headers.get('x-real-ip') ?? headers.get('x-forwarded-for')?.split(',')[0];
  const ip = raw?.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!ip) return 'unknown';
  if (IPV4_RE.test(ip)) return ip;
  if (ip.includes(':')) return ipv6Bucket(ip) ?? 'unknown';
  return 'unknown';
}

/**
 * What is stored in oauth_clients.registration_ip_hash. Only compared for equality. A hash of an
 * IPv4 address can be reversed by brute force, so this keeps raw addresses out of the table rather
 * than anonymising them; the cleanup cron clears the column after a day.
 */
export function hashRegistrationRateKey(key: string) {
  return createHash('sha256').update(`oauth-registration:${key}`, 'utf8').digest('hex');
}
