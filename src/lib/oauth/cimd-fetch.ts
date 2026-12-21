/**
 * Fetching Client ID Metadata Documents without opening a server-side request forgery hole
 * (draft-ietf-oauth-client-id-metadata-document §10.7, MCP 2026-07-28 authorization security
 * considerations):
 * - https only, GET with `Accept: application/json`, no cookies or credentials;
 * - the host is resolved first and every address must be public (no loopback, private, link-local,
 *   CGNAT, multicast, documentation or other special-use ranges); the connection then goes to one
 *   of exactly those addresses, so a second DNS answer (rebinding) cannot redirect it;
 * - redirects are never followed (the caller sees the 3xx);
 * - one deadline for DNS + connect + response, and at most `maxBytes` of body are read.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export type MetadataHttpResponse = {
  status: number;
  /** Lower-case header names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  /** Only read for a 200 response; empty otherwise. */
  body: string;
};

export type MetadataFetchLimits = { maxBytes: number; timeoutMs: number };

/** How the OAuth server fetches a document. Injected in tests, so they make no network calls. */
export type MetadataFetch = (url: URL, limits: MetadataFetchLimits) => Promise<MetadataHttpResponse>;

export type MetadataFetchErrorKind = 'network' | 'timeout' | 'too_large' | 'blocked_address';

export class MetadataFetchError extends Error {
  constructor(
    readonly kind: MetadataFetchErrorKind,
    message: string
  ) {
    super(message);
    this.name = 'MetadataFetchError';
  }
}

// ---------------------------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------------------------

function parseIPv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return bytes.every((byte) => byte >= 0 && byte <= 255) ? bytes : null;
}

function parseIPv6(address: string): number[] | null {
  let text = address.replace(/^\[|\]$/g, '');
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (isIP(text) !== 6) return null;

  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    tail = v4;
    text = text.slice(0, lastColon + 1) + '0:0';
  }

  const [head, rest] = text.split('::') as [string, string | undefined];
  const groups = (part: string) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const left = groups(head);
  const right = rest === undefined ? [] : groups(rest);
  const fill = rest === undefined ? 0 : 8 - left.length - right.length;
  const words = [...left, ...Array(fill).fill(0), ...right];
  if (words.length !== 8 || words.some((word) => !(word >= 0 && word <= 0xffff))) return null;

  const bytes = words.flatMap((word) => [word >> 8, word & 0xff]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

function inPrefix(bytes: number[], prefix: number[], bits: number) {
  for (let bit = 0; bit < bits; bit++) {
    const index = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if ((bytes[index] & mask) !== ((prefix[index] ?? 0) & mask)) return false;
  }
  return true;
}

/** Special-use IPv4 ranges (RFC 6890 and the IANA special-purpose registry). */
const BLOCKED_IPV4: Array<[number[], number]> = [
  [[0, 0, 0, 0], 8], // "this network"
  [[10, 0, 0, 0], 8], // private
  [[100, 64, 0, 0], 10], // shared address space (CGNAT)
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link-local, incl. cloud metadata services
  [[172, 16, 0, 0], 12], // private
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // documentation
  [[192, 31, 196, 0], 24], // AS112
  [[192, 52, 193, 0], 24], // AMT
  [[192, 88, 99, 0], 24], // 6to4 relay anycast
  [[192, 168, 0, 0], 16], // private
  [[192, 175, 48, 0], 24], // AS112 direct delegation
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // documentation
  [[203, 0, 113, 0], 24], // documentation
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4], // reserved, incl. broadcast
];

/** Inside global unicast (2000::/3), the ranges that are still special-use. */
const BLOCKED_IPV6: Array<[number[], number]> = [
  [[0x20, 0x01, 0x00, 0x00], 23], // IETF protocol assignments (Teredo, benchmarking, ORCHID…)
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x20, 0x02], 16], // 6to4: tunnels to an arbitrary IPv4 address
  [[0x3f, 0xff], 20], // documentation (RFC 9637)
];

function isPublicIPv4(bytes: number[]) {
  return !BLOCKED_IPV4.some(([prefix, bits]) => inPrefix(bytes, prefix, bits));
}

/** True only for globally reachable unicast addresses; anything unparseable counts as not public. */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return isPublicIPv4(v4);

  const v6 = parseIPv6(address);
  if (!v6) return false;
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) addresses reach the embedded IPv4.
  const embedsV4 =
    inPrefix(v6, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96) || inPrefix(v6, [0x00, 0x64, 0xff, 0x9b], 96);
  if (embedsV4) return isPublicIPv4(v6.slice(12));
  if (!inPrefix(v6, [0x20], 3)) return false; // loopback, ULA, link-local, multicast, unspecified…
  return !BLOCKED_IPV6.some(([prefix, bits]) => inPrefix(v6, prefix, bits));
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type HostResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Every address the host resolves to must be public: if one is not, the name is refused outright
 * rather than filtered, since a mixed answer is how DNS rebinding is usually set up.
 */
export async function resolvePublicAddresses(
  hostname: string,
  resolve: HostResolver = systemResolver
): Promise<ResolvedAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(host);
  const answers = literal
    ? [{ address: host, family: literal }]
    : await resolve(host).catch((error: unknown) => {
        throw new MetadataFetchError('network', `Could not resolve ${host}: ${error instanceof Error ? error.message : error}`);
      });
  if (answers.length === 0) throw new MetadataFetchError('network', `${host} has no addresses.`);
  for (const answer of answers) {
    if (!isPublicAddress(answer.address)) {
      throw new MetadataFetchError('blocked_address', `${host} resolves to a non-public address.`);
    }
  }
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
}

/** A `lookup` for https.request that answers with the already-checked addresses only. */
function pinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const family = typeof options === 'object' && options ? options.family : undefined;
    const usable = family === 4 || family === 6 ? addresses.filter((a) => a.family === family) : addresses;
    if (usable.length === 0) {
      callback(Object.assign(new Error('No usable address.'), { code: 'ENOTFOUND' }), '', 0);
      return;
    }
    if (typeof options === 'object' && options?.all) {
      (callback as unknown as (err: null, addresses: ResolvedAddress[]) => void)(null, usable);
    } else {
      callback(null, usable[0].address, usable[0].family);
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The real fetcher
// ---------------------------------------------------------------------------------------------

function flattenHeaders(raw: Record<string, string | string[] | undefined>) {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

/** Builds the production fetcher; `resolve` is replaceable so the address checks can be tested offline. */
export function createMetadataFetch(options: { resolve?: HostResolver; userAgent?: string } = {}): MetadataFetch {
  const userAgent = options.userAgent ?? 'BloomieVacation-OAuth/1.0';

  return async (url, { maxBytes, timeoutMs }) => {
    if (url.protocol !== 'https:') throw new MetadataFetchError('blocked_address', 'Only https URLs are fetched.');
    if (url.username || url.password) throw new MetadataFetchError('blocked_address', 'URLs with credentials are not fetched.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const timeoutError = () => new MetadataFetchError('timeout', `No complete answer within ${timeoutMs} ms.`);

    try {
      const addresses = await Promise.race([
        resolvePublicAddresses(url.hostname, options.resolve),
        new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(timeoutError()))),
      ]);
      const host = url.hostname.replace(/^\[|\]$/g, '');

      return await new Promise<MetadataHttpResponse>((resolve, reject) => {
        const req = httpsRequest(
          {
            hostname: host,
            port: url.port || 443,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'User-Agent': userAgent },
            agent: false,
            lookup: pinnedLookup(addresses),
            ...(isIP(host) ? {} : { servername: host }),
            signal: controller.signal,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const headers = flattenHeaders(res.headers);
            if (status !== 200) {
              res.resume();
              resolve({ status, headers, body: '' });
              return;
            }
            const declared = Number(headers['content-length']);
            if (Number.isFinite(declared) && declared > maxBytes) {
              res.destroy();
              reject(new MetadataFetchError('too_large', `The document is larger than ${maxBytes} bytes.`));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > maxBytes) {
                res.destroy();
                reject(new MetadataFetchError('too_large', `The document is larger than ${maxBytes} bytes.`));
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }));
            res.on('error', (error) =>
              reject(controller.signal.aborted ? timeoutError() : new MetadataFetchError('network', error.message))
            );
          }
        );
        req.on('error', (error) => {
          reject(controller.signal.aborted ? timeoutError() : new MetadataFetchError('network', error.message));
        });
        req.end();
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

export const fetchMetadataDocument: MetadataFetch = createMetadataFetch();
