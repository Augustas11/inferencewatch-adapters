// OpenRouter daily provider token channel adapter.
//
// Reads public daily per-model token totals embedded in OpenRouter provider pages
// (`https://openrouter.ai/provider/<slug>`) for decentralized protocols that do not
// publish native per-model `tokens_24h` feeds. Protocols with native token telemetry
// (`chutes`, `antseed`, `surplus`, `dolphin`) are intentionally excluded so their
// first-party measurements are never overwritten.
//
// Evidence discipline:
//   - Only completed UTC calendar days (`day < todayUtc`) are ingested when available,
//     avoiding partial-day drops on the current UTC date.
//   - Per-model daily rows are written with explicit historical `periodEnd` values
//     (`YYYY-MM-DDT00:00:00.000Z`) up to the last 35 completed UTC days.
//   - Network totals are stored under `tokens_24h_openrouter` so the OpenRouter routing
//     channel scope stays explicit and never masquerades as total direct API traffic.

import { fetchRaw } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

const OPENROUTER_USER_AGENT = 'Mozilla/5.0 (compatible; inference.watch/0.1; +https://inference.watch)';
const MAX_COMPLETED_DAYS = 35;
const MAX_ARRAY_SCAN_CHARS = 2_000_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type OpenRouterChartEntry = {
  readonly day: string;
  readonly ys: Readonly<Record<string, number>>;
};

export type OpenRouterTokenProvider = {
  readonly protocol: string;
  readonly orSlug: string;
  /** When true, writes only network-level `tokens_24h_openrouter` so native per-model rows are never overwritten. */
  readonly networkOnly?: boolean;
};

/**
 * Verified protocols routed on OpenRouter. Protocols with native per-model `tokens_24h`
 * telemetry (`chutes`, `nearai`) run in `networkOnly: true` mode so their OpenRouter
 * channel share is measurable without overwriting first-party per-model rows.
 */
export const OPENROUTER_TOKEN_PROVIDERS: readonly OpenRouterTokenProvider[] = [
  { protocol: 'pearl', orSlug: 'pearl-research' },
  { protocol: 'inferencenet', orSlug: 'inference-net' },
  { protocol: 'venice', orSlug: 'venice' },
  { protocol: 'darkbloom', orSlug: 'darkbloom' },
  { protocol: 'akashml', orSlug: 'akashml' },
  { protocol: 'ionet', orSlug: 'io-net' },
  { protocol: 'parasail', orSlug: 'parasail' },
  { protocol: 'phala', orSlug: 'phala' },
  { protocol: 'hyperbolic', orSlug: 'hyperbolic' },
  { protocol: 'primeintellect', orSlug: 'primeintellect' },
  { protocol: 'ambient', orSlug: 'ambient' },
  { protocol: 'confidential-ai', orSlug: 'confidential-ai' },
  { protocol: 'tinfoil', orSlug: 'tinfoil' },
  { protocol: 'nearai', orSlug: 'near-ai', networkOnly: true },
  { protocol: 'chutes', orSlug: 'chutes', networkOnly: true },
];

/**
 * Scan forward from an opening `[` to its matching `]`, respecting JSON strings and escapes.
 * Returns null if unbalanced or larger than `MAX_ARRAY_SCAN_CHARS`.
 */
function sliceBalancedJsonArray(text: string, openIndex: number): string | null {
  if (text[openIndex] !== '[') return null;
  const limit = Math.min(text.length, openIndex + MAX_ARRAY_SCAN_CHARS);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < limit; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseChartCandidate(rawArray: unknown): {
  readonly entries: OpenRouterChartEntry[];
  readonly totalTokens: number;
  readonly integerValues: number;
  readonly fractionalValues: number;
} | null {
  if (!Array.isArray(rawArray)) return null;
  const byDay = new Map<string, Record<string, number>>();
  let totalTokens = 0;
  let integerValues = 0;
  let fractionalValues = 0;

  for (const item of rawArray) {
    if (!isPlainObject(item)) continue;
    const x = item.x;
    const ys = item.ys;
    if (typeof x !== 'string' || !isPlainObject(ys)) continue;
    const day = x.slice(0, 10);
    if (!DAY_RE.test(day)) continue;

    const bucket = byDay.get(day) ?? {};
    for (const [rawKey, rawVal] of Object.entries(ys)) {
      const modelId = rawKey.trim();
      if (!modelId || modelId.startsWith('gpu:')) continue;
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal <= 0) continue;
      if (Number.isInteger(rawVal)) {
        integerValues += 1;
        bucket[modelId] = (bucket[modelId] ?? 0) + rawVal;
        totalTokens += rawVal;
      } else {
        fractionalValues += 1;
      }
    }
    byDay.set(day, bucket);
  }

  const entries: OpenRouterChartEntry[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, ys]) => ({ day, ys }));
  return { entries, totalTokens, integerValues, fractionalValues };
}

/**
 * Extract daily per-model token totals from an OpenRouter provider HTML document.
 * Handles both unescaped JSON and Next.js RSC string-escaped `\"chartData\":[...]` chunks.
 * Throws a clear error if `"chartData":[` is absent or no valid array can be parsed.
 */
export function extractOpenRouterChartData(html: string): OpenRouterChartEntry[] {
  const unescaped = html.replace(/\\"/g, '"');
  const marker = '"chartData":[';
  let searchFrom = 0;
  let foundMarker = false;

  let best: {
    readonly entries: OpenRouterChartEntry[];
    readonly totalTokens: number;
    readonly integerValues: number;
    readonly fractionalValues: number;
  } | null = null;

  for (;;) {
    const idx = unescaped.indexOf(marker, searchFrom);
    if (idx === -1) break;
    foundMarker = true;
    const openBracket = idx + marker.length - 1;
    searchFrom = openBracket + 1;

    const slice = sliceBalancedJsonArray(unescaped, openBracket);
    if (!slice) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(slice);
    } catch {
      continue;
    }
    const candidate = parseChartCandidate(parsed);
    if (!candidate) continue;

    // Prefer arrays with valid integer token readings (ignoring float cost/latency charts if present).
    if (
      best === null ||
      (candidate.integerValues > 0 && best.integerValues === 0) ||
      (candidate.integerValues > 0 &&
        candidate.fractionalValues === 0 &&
        best.fractionalValues > 0) ||
      (candidate.integerValues > 0 && candidate.totalTokens > best.totalTokens) ||
      (best.entries.length === 0 && candidate.entries.length > 0)
    ) {
      best = candidate;
    }
  }

  if (!foundMarker) {
    throw new Error('openrouter-tokens: "chartData":[ not found in provider HTML');
  }
  if (best === null) {
    throw new Error('openrouter-tokens: "chartData":[ found but no valid JSON array could be parsed');
  }
  return best.entries;
}

export function makeOpenRouterTokensAdapter(
  protocol: string,
  orSlug: string,
  networkOnly = false,
): Adapter {
  const endpoint = `https://openrouter.ai/provider/${orSlug}`;
  const id = `market:openrouter-${protocol}`;

  return {
    id,
    protocol,
    adapterClass: 'market',
    version: '1.0.0',
    endpoint,
    cadenceMinutes: 60,
    limitations: [
      'OpenRouter routing channel only; excludes direct API traffic.',
      'Uses completed UTC calendar days from OpenRouter provider chartData.',
    ],

    async fetch() {
      const res = await fetchRaw(endpoint, {
        timeoutMs: 45_000,
        retries: 2,
        accept: 'text/html',
        headers: { 'user-agent': OPENROUTER_USER_AGENT },
      });
      return { res, data: res.ok ? res.body : null };
    },

    normalize(data, ctx: AdapterContext): NormalizedResult {
      if (typeof data !== 'string') {
        throw new Error(`${id}: expected HTML response body`);
      }
      const entries = extractOpenRouterChartData(data);
      const todayUtcDay = ctx.now.toISOString().slice(0, 10);
      const completed = entries.filter((entry) => entry.day < todayUtcDay);
      const isPartialOnly = completed.length === 0 && entries.length > 0;
      const selected = (completed.length > 0 ? completed : entries).slice(-MAX_COMPLETED_DAYS);

      const models: ModelRow[] = [];
      const network: NetworkRow[] = [];
      let latestPeriodEnd: string | undefined;

      for (const entry of selected) {
        const periodEnd = `${entry.day}T00:00:00.000Z`;
        let dayTotal = 0;

        for (const [modelId, tok] of Object.entries(entry.ys)) {
          if (!Number.isFinite(tok) || !Number.isInteger(tok) || tok <= 0) continue;
          dayTotal += tok;
          // Never write OpenRouter's synthetic "Others" aggregation bucket into model_metrics,
          // and skip per-model rows for protocols that already publish native per-model telemetry.
          if (networkOnly || /^others?$/i.test(modelId.trim())) continue;
          models.push({
            modelId,
            metric: 'tokens_24h',
            value: tok,
            dataClass: 'observed',
            unit: 'tokens',
            periodEnd,
          });
        }

        if (dayTotal > 0) {
          network.push({
            metric: 'tokens_24h_openrouter',
            value: dayTotal,
            unit: 'tokens',
            dataClass: 'observed',
            sourceTs: periodEnd,
            periodEnd,
          });
          latestPeriodEnd = periodEnd;
        }
      }

      const violations: Violation[] = [];
      if (isPartialOnly) {
        violations.push({
          rule: 'openrouter-tokens:partial-day',
          detail: `Only current UTC day (${selected[0]?.day ?? todayUtcDay}) was present in OpenRouter chartData; daily totals are partial.`,
          severity: 'warn',
        });
      }

      return {
        groups: [{ protocol, network, models, violations }],
        ...(latestPeriodEnd ? { sourceTs: latestPeriodEnd } : {}),
      };
    },
  };
}

export const openrouterTokenAdapters: Adapter[] = OPENROUTER_TOKEN_PROVIDERS.map(({ protocol, orSlug, networkOnly }) =>
  makeOpenRouterTokensAdapter(protocol, orSlug, networkOnly === true),
);
