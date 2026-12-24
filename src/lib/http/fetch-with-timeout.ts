export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

export type FetchTimeoutOptions = {
  timeoutMs: number;
  /** Shown to the user when the service does not answer in time. */
  timeoutMessage: string;
  /** Extra attempts after 429 / 502 / 503 / 504. Only for requests that are safe to repeat. */
  retries?: number;
};

const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 5_000;

/** Wait before the next attempt: the server's Retry-After when it is given in seconds, else backoff. */
export function retryDelayMs(retryAfter: string | null, attempt: number) {
  const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
  const delay =
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(delay, RETRY_MAX_DELAY_MS);
}

/**
 * fetch with a time limit per attempt. The limit covers the body too, so a response that stalls
 * halfway also times out; the body is read here and handed back in a new Response.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  { timeoutMs, timeoutMessage, retries = 0 }: FetchTimeoutOptions
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let body: ArrayBuffer;
    try {
      response = await fetch(url, { ...init, signal });
      body = await response.arrayBuffer();
    } catch (error) {
      if (signal.aborted) throw new RequestTimeoutError(timeoutMessage);
      throw error;
    }

    if (attempt < retries && RETRY_STATUSES.has(response.status)) {
      const delay = retryDelayMs(response.headers.get('retry-after'), attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }

    return new Response(body.byteLength > 0 ? body : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}
