// HTTP layer. One place for timeouts, retries, user agent, content negotiation and
// response-size limits.
//
// Proxy support is intentionally inherited from the environment rather than baked in:
// some protocols (phala analytics) are unreachable from certain egress points. Run with
//   NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:pass@host:port
// and Node's own fetch routes through the proxy. No dependency, no code path divergence
// between "production" and "laptop".

import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const USER_AGENT = 'inference.watch/0.1 (+https://inference.watch; data adapter)';

/** No legitimate payload in this project exceeds ~2.5 MB. Anything larger is a bug or an attack. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export type FetchResult = {
  requestedUrl?: string;
  attemptedAt?: string;
  attemptNumber?: number;
  retryAfterAt?: string | null;
  ok: boolean;
  status: number | null;
  url: string;
  body: string;
  contentType: string | null;
  bytes: number;
  durationMs: number;
  error: string | null;
  truncated: boolean;
};

export type FetchOptions = {
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  accept?: string;
  method?: 'GET' | 'POST';
  body?: string;
  maxBytes?: number;
};

const rawCapture = new AsyncLocalStorage<(result: FetchResult) => Promise<void>>();

export function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = ''; url.password = ''; url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/key|token|secret|auth|password|credential|signature/i.test(key)) url.searchParams.set(key, '[redacted]');
    return url.toString();
  } catch { return '[invalid URL]'; }
}

/** Reject non-HTTP(S) schemes and private/loopback/link-local hosts to prevent adapter SSRF. */
export function ssrfRejectionReason(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'invalid URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return `blocked non-HTTP scheme (${url.protocol})`;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('::ffff:127.') ||
    host.startsWith('::ffff:10.') ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:192.168.')
  ) {
    return `blocked non-public host (${host})`;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return `blocked private IPv4 (${host})`;
    }
  }
  return null;
}

export function sanitizeDiagnostic(value: string): string {
  return value.replace(/https?:\/\/[^\s"']+/g, (url) => sanitizeUrl(url))
    .replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]').slice(0, 2000);
}

export function retryAfterTimestamp(value: string | null, now = Date.now()): string | null {
  if (value === null) return null;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(value);
  return Number.isFinite(at) && at <= 8.64e15 ? new Date(Math.max(now, at)).toISOString() : null;
}

/** Capture every attempt before callers can parse it, including pagination and error bodies. */
export async function withRawCapture<T>(capture: (result: FetchResult) => Promise<void>, run: () => Promise<T>): Promise<T> {
  return await rawCapture.run(capture, run);
}

export function retryDelayMs(value: string | null, attempt: number, now: number = Date.now()): number | null {
  const backoff = 600 * (attempt + 1);
  if (value === null) return backoff;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  // Do not retry early when the server asks for more than our bounded wait budget.
  if (Number.isFinite(delay) && delay > 60_000) return null;
  return Number.isFinite(delay) ? Math.max(backoff, delay) : backoff;
}

/**
 * Read a response body with a hard byte ceiling.
 * `res.text()` without a limit lets a misconfigured proxy or an HTML error page balloon
 * the collector's heap; we stream and stop instead.
 */
async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  const reader = res.body?.getReader();
  if (!reader) return { text: await res.text(), truncated: false };

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      const remaining = maxBytes - (total - value.byteLength);
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  if (Number.isFinite(declared) && declared > maxBytes && !truncated) truncated = true;
  return { text, truncated };
}

/**
 * Fetch with bounded retries. Retries only on transport errors and 429/5xx:
 * a 404 or 410 is an answer, and hammering it wastes the other side's rate limit.
 */
export async function fetchRaw(url: string, opts: FetchOptions = {}): Promise<FetchResult> {
  const blocked = ssrfRejectionReason(url);
  if (blocked) {
    return {
      requestedUrl: sanitizeUrl(url),
      attemptedAt: new Date().toISOString(),
      attemptNumber: 1,
      retryAfterAt: null,
      ok: false,
      status: null,
      url: sanitizeUrl(url),
      body: '',
      contentType: null,
      bytes: 0,
      durationMs: 0,
      error: `SSRF guard: ${blocked}`,
      truncated: false,
    };
  }
  const {
    timeoutMs = 45_000,
    retries = 2,
    headers = {},
    accept = 'application/json',
    method = 'GET',
    body,
    maxBytes = MAX_RESPONSE_BYTES,
  } = opts;
  const retryCount = Number.isFinite(retries) ? Math.max(0, Math.min(4, Math.floor(retries))) : 2;
  let last: FetchResult | null = null;

  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    const started = Date.now();
    let retryAfter: string | null = null;
    try {
      const res = await fetch(url, {
        method,
        body,
        redirect: 'follow',
        headers: { accept, 'user-agent': USER_AGENT, ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const { text, truncated } = await readCapped(res, maxBytes);
      retryAfter = res.headers.get('retry-after');
      last = {
        ok: res.ok && !truncated,
        status: res.status,
        url: res.url || url,
        body: text,
        contentType: res.headers.get('content-type'),
        bytes: Buffer.byteLength(text),
        durationMs: Date.now() - started,
        error: truncated ? `response exceeded ${maxBytes} bytes` : res.ok ? null : `HTTP ${res.status}`,
        truncated,
      };
    } catch (err) {
      last = {
        ok: false,
        status: null,
        url,
        body: '',
        contentType: null,
        bytes: 0,
        durationMs: Date.now() - started,
        error: String(err),
        truncated: false,
      };
    }
    // Persistence failures must escape, never become a retryable transport failure.
    last = { ...last, requestedUrl: sanitizeUrl(url), url: sanitizeUrl(last.url), attemptedAt: new Date(started).toISOString(),
      attemptNumber: attempt + 1, retryAfterAt: retryAfterTimestamp(retryAfter) };
    if (last.error) last.error = sanitizeDiagnostic(last.error);
    await rawCapture.getStore()?.(last);
    if (last.ok || last.truncated || (last.status !== null && last.status !== 429 && last.status < 500)) return last;
    const delay = retryDelayMs(retryAfter, attempt);
    if (delay === null) return last;
    if (attempt < retryCount) await sleep(delay);
  }

  return (
    last ?? {
      ok: false,
      status: null,
      url,
      body: '',
      contentType: null,
      bytes: 0,
      durationMs: 0,
      error: 'no attempt made',
      truncated: false,
    }
  );
}

/** Fetch and parse JSON; returns a readable reason instead of a bare SyntaxError. */
export async function fetchJson<T>(url: string, opts: FetchOptions = {}): Promise<{ data: T | null; res: FetchResult }> {
  const res = await fetchRaw(url, opts);
  if (!res.ok) return { data: null, res };
  try {
    return { data: JSON.parse(res.body) as T, res };
  } catch {
    return { data: null, res: { ...res, ok: false, error: 'invalid JSON' } };
  }
}

/** Bounded-concurrency map: keeps a snapshot run's wall time predictable. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}
