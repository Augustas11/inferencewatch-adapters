// Market adapter: Surplus Intelligence (plan §7, Фаза 3 step 15).
//
// The single richest JSON we found: 385 markets x 43 fields, no auth, no pagination.
// Money is MICRO-USD, proven in scripts/crosscheck.ts by reproducing official list prices
// (direct_input_per_1m / 1e6 == published price) on models with known pricing.
//
// Two things this adapter deliberately does NOT do:
//   1. It does not sum providers[].length into "offers": Surplus truncates that array
//      (277 of 385 markets declare more sellers than records), so the sum understates
//      supply ~4.7x. The truncation is written into /coverage instead.
//   2. It does not invent a timestamp. The payload has none; we use fetched_at.

import { fetchJson } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

type SurplusMarket = {
  model?: string;
  num_sellers?: number;
  seller_count?: number;
  healthy_seller_count?: number;
  volume_24h?: number;
  volume_7d?: number;
  requests_24h?: number;
  requests_7d?: number;
  input_tokens_24h?: number;
  output_tokens_24h?: number;
  best_input_per_1m?: number;
  best_output_per_1m?: number;
  best_cache_read_per_1m?: number;
  cache_hit_rate_pct?: number;
  direct_input_per_1m?: number;
  direct_output_per_1m?: number;
  best_discount_pct?: number;
  median_live_discount_pct?: number;
  uptime_pct?: number;
  ttft_p50_ms?: number;
  tps_p50?: number;
  discounted_liquidity_usd?: number;
  providers?: unknown[];
};

const ENDPOINT = 'https://api.surplusintelligence.ai/api/markets';
const MICRO = 1e6;

export const surplusMarketAdapter: Adapter = {
  id: 'market:surplus',
  protocol: 'surplus',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 5,
  limitations: [
    'providers[] is truncated: per-seller aggregates and offer counts are unverified.',
    'No timestamp in payload: fetched_at is the only honest time anchor.',
    'Money fields are micro-USD; the unit is proven, not assumed (see crosscheck).',
  ],

  async fetch() {
    const { data, res } = await fetchJson<{ markets?: SurplusMarket[] }>(ENDPOINT, {
      timeoutMs: 90_000,
      retries: 2,
    });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const markets = (data as { markets?: SurplusMarket[] } | null)?.markets;
    if (!Array.isArray(markets)) throw new Error('surplus: payload has no markets[] — contract changed');

    const sum = (pick: (m: SurplusMarket) => number | undefined) =>
      markets.reduce((acc, m) => acc + (Number(pick(m)) || 0), 0);

    const volumeMicro = sum((m) => m.volume_24h);
    const requests = sum((m) => m.requests_24h);
    const tokensIn = sum((m) => m.input_tokens_24h);
    const tokensOut = sum((m) => m.output_tokens_24h);

    // Request-weighted uptime: a market with 1 request must not weigh like one with 16k.
    let weightedUptime = 0;
    let weightSum = 0;
    for (const m of markets) {
      const w = Number(m.requests_24h) || 0;
      const u = Number(m.uptime_pct);
      if (!Number.isFinite(u) || w <= 0) continue;
      weightedUptime += u * w;
      weightSum += w;
    }

    const medians = markets
      .map((m) => Number(m.median_live_discount_pct))
      .filter((x) => Number.isFinite(x))
      .sort((a, b) => a - b);
    const medianDiscount = medians.length
      ? medians.length % 2
        ? medians[(medians.length - 1) / 2]!
        : (medians[medians.length / 2 - 1]! + medians[medians.length / 2]!) / 2
      : null;

    const network: NetworkRow[] = [
      { metric: 'volume_usd', value: volumeMicro / MICRO, unit: 'usd', dataClass: 'derived', formula: 'sum(volume_24h) / 1e6, micro-USD proven by crosscheck' },
      { metric: 'volume_24h_usd', value: volumeMicro / MICRO, unit: 'usd', dataClass: 'derived', formula: 'sum(volume_24h) / 1e6' },
      { metric: 'requests_count', value: requests, unit: 'count', dataClass: 'observed' },
      { metric: 'models_count', value: markets.length, unit: 'count', dataClass: 'observed' },
      {
        metric: 'tokens_total',
        value: tokensIn + tokensOut,
        unit: 'tokens',
        dataClass: 'derived',
        formula: 'sum(input_tokens_24h + output_tokens_24h)',
      },
      { metric: 'tokens_in_24h', value: tokensIn, unit: 'tokens', dataClass: 'derived', formula: 'sum(input_tokens_24h)' },
      { metric: 'tokens_out_24h', value: tokensOut, unit: 'tokens', dataClass: 'derived', formula: 'sum(output_tokens_24h)' },
      { metric: 'health_pct', value: weightSum > 0 ? weightedUptime / weightSum : null, unit: 'pct', dataClass: 'derived', formula: 'sum(uptime_pct * requests_24h) / sum(requests_24h)' },
      { metric: 'savings_pct_median', value: medianDiscount, unit: 'pct', dataClass: 'observed' },
    ];

    // Model rows: the cross-protocol comparison needs per-model prices, not just totals.
    const models: ModelRow[] = [];
    const outlierTpsModels: string[] = [];
    for (const m of markets) {
      const id = m.model;
      if (!id) continue;
      // Exclude non-positive prices (<= 0 micro-USD) from per-1M token rows so non-token/image
      // markets and zero placeholders never pollute paid price minima.
      const priceInUsd = m.best_input_per_1m !== undefined && m.best_input_per_1m > 0 ? m.best_input_per_1m / MICRO : undefined;
      const priceOutUsd = m.best_output_per_1m !== undefined && m.best_output_per_1m > 0 ? m.best_output_per_1m / MICRO : undefined;
      const priceCacheReadUsd =
        m.best_cache_read_per_1m !== undefined && m.best_cache_read_per_1m > 0 ? m.best_cache_read_per_1m / MICRO : undefined;
      const listInUsd = m.direct_input_per_1m !== undefined && m.direct_input_per_1m > 0 ? m.direct_input_per_1m / MICRO : undefined;
      const listOutUsd = m.direct_output_per_1m !== undefined && m.direct_output_per_1m > 0 ? m.direct_output_per_1m / MICRO : undefined;
      if (m.tps_p50 !== undefined && Number.isFinite(m.tps_p50) && m.tps_p50 > 2000) {
        outlierTpsModels.push(`${id}=${Math.round(m.tps_p50)}`);
      }
      const rows: Array<[string, number | undefined, NetworkRow['unit']]> = [
        ['price_in_per_1m', priceInUsd, 'usd_per_1m'],
        ['price_out_per_1m', priceOutUsd, 'usd_per_1m'],
        ['price_cache_read_per_1m', priceCacheReadUsd, 'usd_per_1m'],
        ['cache_hit_rate_pct', m.cache_hit_rate_pct, 'pct'],
        ['list_price_in_per_1m', listInUsd, 'usd_per_1m'],
        ['list_price_out_per_1m', listOutUsd, 'usd_per_1m'],
        ['savings_pct', priceInUsd !== undefined ? m.median_live_discount_pct : undefined, 'pct'],
        ['sellers_count', m.num_sellers, 'count'],
        ['requests_24h', m.requests_24h, 'count'],
        ['volume_24h_usd', m.volume_24h === undefined ? undefined : m.volume_24h / MICRO, 'usd'],
        ['tokens_in_24h', m.input_tokens_24h, 'tokens'],
        ['tokens_out_24h', m.output_tokens_24h, 'tokens'],
        [
          'tokens_24h',
          m.input_tokens_24h !== undefined || m.output_tokens_24h !== undefined
            ? (Number(m.input_tokens_24h) || 0) + (Number(m.output_tokens_24h) || 0)
            : undefined,
          'tokens',
        ],
        ['uptime_pct', m.uptime_pct, 'pct'],
        ['ttft_p50_ms', m.ttft_p50_ms, 'ms'],
        ['tps_p50', m.tps_p50 !== undefined && m.tps_p50 <= 2000 ? m.tps_p50 : undefined, 'tokens_per_sec'],
      ];
      for (const [metric, value, unit] of rows) {
        if (value === undefined || !Number.isFinite(value)) continue;
        models.push({ modelId: id, metric, value, dataClass: 'observed', unit });
      }
    }

    const violations: Violation[] = [];
    if (outlierTpsModels.length > 0) {
      violations.push({
        rule: 'market:tps-outlier',
        detail: `${outlierTpsModels.length} Surplus markets reported tps_p50 > 2000 tok/s (${outlierTpsModels.slice(0, 5).join(', ')}). Outliers excluded from tps_p50.`,
        severity: 'warn',
      });
    }
    const truncated = markets.filter((m) => (m.num_sellers ?? 0) > (m.providers?.length ?? 0));
    if (truncated.length > 0) {
      const declared = markets.reduce((a, m) => a + (m.num_sellers ?? 0), 0);
      const records = markets.reduce((a, m) => a + (m.providers?.length ?? 0), 0);
      violations.push({
        rule: 'market:providers-truncated',
        detail: `${truncated.length}/${markets.length} markets declare more sellers than provider records (${declared} vs ${records}). Per-seller aggregates are excluded from this snapshot.`,
        severity: 'warn',
      });
    }

    return { groups: [{ protocol: 'surplus', network, models, violations }] };
  },
};
