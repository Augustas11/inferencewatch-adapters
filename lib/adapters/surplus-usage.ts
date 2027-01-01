// First-party Surplus Intelligence usage, cache split, realized savings, and discount
// distribution adapter (`https://api.surplusintelligence.ai/api/analytics/usage`).
//
// Stores all metrics under distinct first-party keys so existing `market:surplus`
// (`/api/markets`) and third-party `market:surplus-analytics` (`surplusanalytics.com`) rows
// are never overwritten. Historical UTC days are persisted via `periodEnd` overrides so
// 7D / 28D / 90D charts and realized-discount analytics have verifiable first-party history.

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

const BASE_ENDPOINT = 'https://api.surplusintelligence.ai/api/analytics/usage';
const MICRO = 1e6;
const HISTORY_DAYS = 90;

type SurplusDailyRow = {
  date?: string;
  input_tokens?: number;
  output_tokens?: number;
  requests?: number;
  cache_tokens?: number;
  uncached_input_tokens?: number;
  saved_micro?: number;
  buyer_micro?: number;
  direct_micro?: number;
};

type SurplusHistogramRow = {
  bucket?: string;
  count?: number;
};

type SurplusUsagePayload = {
  range?: {
    from?: string;
    to?: string;
    earliest_day?: string;
  };
  daily?: SurplusDailyRow[];
  discount_histogram_7d?: SurplusHistogramRow[];
  discount_7d?: {
    from?: string;
    to?: string;
    eligible_requests?: number;
    mean_discount_pct?: number;
  };
  summary?: {
    total_requests?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_cache_tokens?: number;
    total_uncached_input_tokens?: number;
    total_saved_micro?: number;
    volume_24h?: number;
    saved_24h?: number;
  };
  today_projection?: {
    date?: string;
    as_of?: string;
    method?: string;
    requests?: number;
    input_tokens?: number;
    output_tokens?: number;
    saved_micro?: number;
  };
};

export type DiscountHistogramBand = {
  readonly bucket: string;
  readonly count: number;
  readonly sharePct: number;
  readonly negative: boolean;
};

export type DiscountHistogramSummary = {
  readonly from: string | null;
  readonly to: string | null;
  readonly meanPct: number | null;
  readonly medianBucket: string | null;
  readonly peakBucket: string | null;
  readonly eligibleRequests: number;
  readonly negativeSharePct: number;
  readonly bands: readonly DiscountHistogramBand[];
};

export type DailyCompositionPoint = {
  readonly day: string;
  readonly uncachedIn: number;
  readonly cached: number;
  readonly output: number;
  readonly requests: number;
  readonly buyerUsd: number;
  readonly directUsd: number;
  readonly savedUsd: number;
  readonly realizedDiscountPct: number | null;
};

export type TodayProjectionPoint = {
  readonly day: string;
  readonly asOf: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly requests: number;
  readonly savedUsd: number;
};

export type DailyCompositionSeries = {
  readonly earliestDay: string | null;
  readonly days: readonly DailyCompositionPoint[];
  readonly todayProjection: TodayProjectionPoint | null;
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

function utcDayOffset(now: Date, deltaDays: number): string {
  const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function buildDiscountHistogram(
  rows: readonly SurplusHistogramRow[] | undefined,
  meta: SurplusUsagePayload['discount_7d'],
): DiscountHistogramSummary | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const cleaned = rows
    .map((r) => ({
      bucket: typeof r.bucket === 'string' ? r.bucket.trim() : '',
      count: Math.max(0, Math.round(num(r.count) ?? 0)),
    }))
    .filter((r) => r.bucket.length > 0);
  if (cleaned.length === 0) return null;

  const totalCount = cleaned.reduce((sum, r) => sum + r.count, 0);
  const eligible = Math.max(totalCount, Math.round(num(meta?.eligible_requests) ?? 0));
  if (totalCount <= 0) return null;

  let cumulative = 0;
  let medianBucket: string | null = null;
  let peakBucket: string | null = null;
  let peakCount = -1;
  let negativeCount = 0;

  const bands: DiscountHistogramBand[] = cleaned.map((r) => {
    const sharePct = (r.count / totalCount) * 100;
    const negative = r.bucket.startsWith('<0') || r.bucket.startsWith('-');
    if (negative) negativeCount += r.count;
    cumulative += r.count;
    if (medianBucket === null && cumulative >= totalCount / 2) {
      medianBucket = r.bucket;
    }
    if (r.count > peakCount) {
      peakCount = r.count;
      peakBucket = r.bucket;
    }
    return {
      bucket: r.bucket,
      count: r.count,
      sharePct: Math.round(sharePct * 100) / 100,
      negative,
    };
  });

  const meanRaw = num(meta?.mean_discount_pct);
  return {
    from: typeof meta?.from === 'string' && DAY_RE.test(meta.from) ? meta.from : null,
    to: typeof meta?.to === 'string' && DAY_RE.test(meta.to) ? meta.to : null,
    meanPct: meanRaw !== undefined ? Math.round(meanRaw * 100) / 100 : null,
    medianBucket,
    peakBucket,
    eligibleRequests: eligible,
    negativeSharePct: Math.round((negativeCount / totalCount) * 10_000) / 100,
    bands,
  };
}

export function parseDiscountHistogramJson(raw: string | null | undefined): DiscountHistogramSummary | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DiscountHistogramSummary>;
    if (!parsed || !Array.isArray(parsed.bands) || parsed.bands.length === 0) return null;
    if (typeof parsed.eligibleRequests !== 'number' || !Number.isFinite(parsed.eligibleRequests)) return null;
    return {
      from: typeof parsed.from === 'string' ? parsed.from : null,
      to: typeof parsed.to === 'string' ? parsed.to : null,
      meanPct: typeof parsed.meanPct === 'number' && Number.isFinite(parsed.meanPct) ? parsed.meanPct : null,
      medianBucket: typeof parsed.medianBucket === 'string' ? parsed.medianBucket : null,
      peakBucket: typeof parsed.peakBucket === 'string' ? parsed.peakBucket : null,
      eligibleRequests: parsed.eligibleRequests,
      negativeSharePct:
        typeof parsed.negativeSharePct === 'number' && Number.isFinite(parsed.negativeSharePct)
          ? parsed.negativeSharePct
          : 0,
      bands: parsed.bands.filter(
        (b): b is DiscountHistogramBand =>
          Boolean(b) &&
          typeof b.bucket === 'string' &&
          typeof b.count === 'number' &&
          typeof b.sharePct === 'number' &&
          typeof b.negative === 'boolean',
      ),
    };
  } catch {
    return null;
  }
}

export function parseDailyCompositionJson(raw: string | null | undefined): DailyCompositionSeries | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DailyCompositionSeries>;
    if (!parsed || !Array.isArray(parsed.days) || parsed.days.length < 2) return null;
    const days = parsed.days.filter(
      (d): d is DailyCompositionPoint =>
        Boolean(d) &&
        typeof d.day === 'string' &&
        DAY_RE.test(d.day) &&
        typeof d.uncachedIn === 'number' &&
        typeof d.cached === 'number' &&
        typeof d.output === 'number',
    );
    if (days.length < 2) return null;
    const tp = parsed.todayProjection;
    const todayProjection =
      tp &&
      typeof tp.day === 'string' &&
      DAY_RE.test(tp.day) &&
      typeof tp.inputTokens === 'number' &&
      typeof tp.outputTokens === 'number'
        ? {
            day: tp.day,
            asOf: typeof tp.asOf === 'string' ? tp.asOf : null,
            inputTokens: tp.inputTokens,
            outputTokens: tp.outputTokens,
            requests: typeof tp.requests === 'number' ? tp.requests : 0,
            savedUsd: typeof tp.savedUsd === 'number' ? tp.savedUsd : 0,
          }
        : null;
    return {
      earliestDay: typeof parsed.earliestDay === 'string' ? parsed.earliestDay : null,
      days,
      todayProjection,
    };
  } catch {
    return null;
  }
}

export const surplusUsageAdapter: Adapter = {
  id: 'market:surplus-usage',
  protocol: 'surplus',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: BASE_ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'First-party Surplus Intelligence /api/analytics/usage series (input_tokens is gross and includes cache read+write).',
    'Current UTC calendar day is partial; today_projection is an explicit pace estimate, stored separately from observed totals.',
    'Realized discount = 1 - buyer_micro / direct_micro across paid non-fallback rows.',
  ],

  async fetch(ctx) {
    const to = utcDayOffset(ctx.now, 0);
    const from = utcDayOffset(ctx.now, -(HISTORY_DAYS - 1));
    const url = `${BASE_ENDPOINT}?from=${from}&to=${to}`;
    const { data, res } = await fetchJson<SurplusUsagePayload>(url, { timeoutMs: 30_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const payload = data as SurplusUsagePayload | null;
    if (!payload || !Array.isArray(payload.daily) || payload.daily.length === 0) {
      throw new Error('surplus-usage: missing daily[] array — contract changed');
    }

    const projRaw = payload.today_projection;
    const projDate = typeof projRaw?.date === 'string' && DAY_RE.test(projRaw.date) ? projRaw.date : null;
    const sourceTs =
      typeof projRaw?.as_of === 'string' && Number.isFinite(Date.parse(projRaw.as_of))
        ? new Date(Date.parse(projRaw.as_of)).toISOString()
        : undefined;

    const points: DailyCompositionPoint[] = [];
    for (const row of payload.daily) {
      if (typeof row.date !== 'string' || !DAY_RE.test(row.date)) continue;
      const inp = Math.max(0, num(row.input_tokens) ?? 0);
      const out = Math.max(0, num(row.output_tokens) ?? 0);
      const cache = Math.max(0, num(row.cache_tokens) ?? 0);
      const uncIn = Math.max(0, num(row.uncached_input_tokens) ?? Math.max(0, inp - cache));
      const reqs = Math.max(0, num(row.requests) ?? 0);
      const buyMicro = Math.max(0, num(row.buyer_micro) ?? 0);
      const dirMicro = Math.max(0, num(row.direct_micro) ?? 0);
      const savMicro = Math.max(0, num(row.saved_micro) ?? 0);
      const realizedDiscountPct =
        dirMicro > 0 ? Math.round((1 - buyMicro / dirMicro) * 10_000) / 100 : null;
      points.push({
        day: row.date,
        uncachedIn: Math.round(uncIn),
        cached: Math.round(cache),
        output: Math.round(out),
        requests: Math.round(reqs),
        buyerUsd: Math.round((buyMicro / MICRO) * 100) / 100,
        directUsd: Math.round((dirMicro / MICRO) * 100) / 100,
        savedUsd: Math.round((savMicro / MICRO) * 100) / 100,
        realizedDiscountPct,
      });
    }

    points.sort((a, b) => a.day.localeCompare(b.day));
    if (points.length === 0) {
      throw new Error('surplus-usage: no valid daily points parsed');
    }

    const network: NetworkRow[] = [];

    // Persist completed historical UTC days under explicit daily period_end buckets.
    const completedDays = points.filter((p) => p.day !== projDate);
    for (const p of completedDays) {
      const dayPeriodEnd = `${p.day}T23:59:59.000Z`;
      network.push(
        { metric: 'usage_input_tokens_daily', value: p.uncachedIn + p.cached, unit: 'tokens', dataClass: 'observed', periodEnd: dayPeriodEnd },
        { metric: 'usage_cache_tokens_daily', value: p.cached, unit: 'tokens', dataClass: 'observed', periodEnd: dayPeriodEnd },
        { metric: 'usage_uncached_input_daily', value: p.uncachedIn, unit: 'tokens', dataClass: 'observed', periodEnd: dayPeriodEnd },
        { metric: 'usage_output_tokens_daily', value: p.output, unit: 'tokens', dataClass: 'observed', periodEnd: dayPeriodEnd },
        { metric: 'usage_requests_daily', value: p.requests, unit: 'count', dataClass: 'observed', periodEnd: dayPeriodEnd },
        {
          metric: 'usage_buyer_usd_daily',
          value: p.buyerUsd,
          unit: 'usd',
          dataClass: 'derived',
          formula: 'daily.buyer_micro / 1e6',
          periodEnd: dayPeriodEnd,
        },
        {
          metric: 'usage_direct_usd_daily',
          value: p.directUsd,
          unit: 'usd',
          dataClass: 'derived',
          formula: 'daily.direct_micro / 1e6',
          periodEnd: dayPeriodEnd,
        },
        {
          metric: 'usage_saved_usd_daily',
          value: p.savedUsd,
          unit: 'usd',
          dataClass: 'derived',
          formula: 'daily.saved_micro / 1e6',
          periodEnd: dayPeriodEnd,
        },
      );
      if (p.realizedDiscountPct !== null) {
        network.push({
          metric: 'usage_realized_discount_pct_daily',
          value: p.realizedDiscountPct,
          unit: 'pct',
          dataClass: 'derived',
          formula: '(1 - buyer_micro / direct_micro) * 100',
          periodEnd: dayPeriodEnd,
        });
      }
    }

    // Current-period summary & realized discount metrics (last 28 days window for comparability).
    const recent28 = points.slice(-28);
    const sumBuyer28 = recent28.reduce((s, p) => s + p.buyerUsd, 0);
    const sumDirect28 = recent28.reduce((s, p) => s + p.directUsd, 0);
    const sumSaved28 = recent28.reduce((s, p) => s + p.savedUsd, 0);
    const sumCache28 = recent28.reduce((s, p) => s + p.cached, 0);
    const sumTotalTok28 = recent28.reduce((s, p) => s + p.uncachedIn + p.cached + p.output, 0);

    if (sumDirect28 > 0) {
      network.push({
        metric: 'realized_discount_28d_pct',
        value: Math.round((1 - sumBuyer28 / sumDirect28) * 10_000) / 100,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'spend-weighted (1 - sum(buyer_micro_28d) / sum(direct_micro_28d)) * 100',
        sourceTs,
      });
    }
    if (sumSaved28 > 0) {
      network.push({
        metric: 'buyer_savings_28d_usd',
        value: Math.round(sumSaved28 * 100) / 100,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'sum(daily.saved_micro over last 28 UTC days) / 1e6',
        sourceTs,
      });
    }
    if (sumBuyer28 > 0) {
      network.push({
        metric: 'usage_buyer_28d_usd',
        value: Math.round(sumBuyer28 * 100) / 100,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'sum(daily.buyer_micro over last 28 UTC days) / 1e6',
        sourceTs,
      });
    }
    if (sumDirect28 > 0) {
      network.push({
        metric: 'usage_direct_28d_usd',
        value: Math.round(sumDirect28 * 100) / 100,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'sum(daily.direct_micro over last 28 UTC days) / 1e6',
        sourceTs,
      });
    }
    if (sumTotalTok28 > 0) {
      network.push({
        metric: 'usage_cached_share_28d_pct',
        value: Math.round((sumCache28 / sumTotalTok28) * 10_000) / 100,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'sum(cache_tokens_28d) / sum(input_tokens_28d + output_tokens_28d) * 100',
        sourceTs,
      });
    }

    const saved24hMicro = num(payload.summary?.saved_24h);
    if (saved24hMicro !== undefined && saved24hMicro >= 0) {
      network.push({
        metric: 'buyer_savings_24h_usd',
        value: Math.round((saved24hMicro / MICRO) * 100) / 100,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'summary.saved_24h / 1e6',
        sourceTs,
      });
    }

    const meanDisc7d = num(payload.discount_7d?.mean_discount_pct);
    if (meanDisc7d !== undefined) {
      network.push({
        metric: 'realized_discount_7d_pct',
        value: meanDisc7d,
        unit: 'pct',
        dataClass: 'observed',
        sourceTs,
      });
    }
    const eligible7d = num(payload.discount_7d?.eligible_requests);
    if (eligible7d !== undefined && eligible7d >= 0) {
      network.push({
        metric: 'realized_discount_eligible_7d',
        value: Math.round(eligible7d),
        unit: 'count',
        dataClass: 'observed',
        sourceTs,
      });
    }

    const histogram = buildDiscountHistogram(payload.discount_histogram_7d, payload.discount_7d);
    if (histogram) {
      network.push({
        metric: 'discount_histogram_7d_json',
        value: null,
        valueText: JSON.stringify(histogram),
        unit: 'text',
        dataClass: 'observed',
        sourceTs,
      });
    }

    const todayProjection: TodayProjectionPoint | null =
      projDate && projRaw
        ? {
            day: projDate,
            asOf: sourceTs ?? null,
            inputTokens: Math.max(0, Math.round(num(projRaw.input_tokens) ?? 0)),
            outputTokens: Math.max(0, Math.round(num(projRaw.output_tokens) ?? 0)),
            requests: Math.max(0, Math.round(num(projRaw.requests) ?? 0)),
            savedUsd: Math.round((Math.max(0, num(projRaw.saved_micro) ?? 0) / MICRO) * 100) / 100,
          }
        : null;

    if (todayProjection) {
      network.push(
        {
          metric: 'today_projected_tokens',
          value: todayProjection.inputTokens + todayProjection.outputTokens,
          unit: 'tokens',
          dataClass: 'derived',
          formula: 'today_projection.input_tokens + today_projection.output_tokens (first-party full-day pace)',
          sourceTs,
        },
        {
          metric: 'today_projected_requests',
          value: todayProjection.requests,
          unit: 'count',
          dataClass: 'claimed',
          sourceTs,
        },
        {
          metric: 'today_projected_saved_usd',
          value: todayProjection.savedUsd,
          unit: 'usd',
          dataClass: 'derived',
          formula: 'today_projection.saved_micro / 1e6',
          sourceTs,
        },
      );
    }

    const compositionSeries: DailyCompositionSeries = {
      earliestDay:
        typeof payload.range?.earliest_day === 'string' && DAY_RE.test(payload.range.earliest_day)
          ? payload.range.earliest_day
          : null,
      days: points.slice(-HISTORY_DAYS),
      todayProjection,
    };
    network.push({
      metric: 'usage_daily_composition_json',
      value: null,
      valueText: JSON.stringify(compositionSeries),
      unit: 'text',
      dataClass: 'observed',
      sourceTs,
    });

    return { groups: [{ protocol: 'surplus', network }], sourceTs };
  },
};
