// Chutes (Bittensor SN64) telemetry adapters — open, unauthenticated JSON endpoints
// verified against https://api.chutes.ai/openapi.json.
//
// Three lightweight endpoints replace scraping or paying for third-party proxies:
//   - /invocations/stats/llm?start_date=YYYY-MM-DD  daily per-model requests and tokens (~110 KB for 7d)
//   - /miner/scores                                 active scoring miner hotkeys and instances (~4 KB)
//   - /users/growth                                 cumulative and daily registered accounts (~48 KB)
//
// Evidence discipline:
//   - `tokens_total` and `requests_count` aggregate the latest COMPLETE UTC day (`date < todayUtc`)
//     so an in-progress UTC day never looks like a sudden traffic collapse.
//   - Registered accounts from `/users/growth` are published as `registered_users`, NEVER as
//     `active_buyers` (signups are not paying buyers).
//   - USD settlement volume is not published by these endpoints and remains `absent`.

import { fetchJson } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

type ChutesLlmRow = {
  chute_id?: string;
  name?: string;
  date?: string;
  total_requests?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_cached_tokens?: number;
  average_tps?: number;
  average_ttft?: number;
};

type ChutesMinerScores = {
  raw_values?: Record<
    string,
    {
      total_instances?: number;
      bounty_score?: number;
      instance_seconds?: number;
      instance_compute_units?: number;
    }
  >;
  final_scores?: Record<string, number>;
};

type ChutesUserGrowthRow = {
  date?: string;
  daily_count?: number;
  cumulative_count?: number;
};

const LLM_STATS_ENDPOINT = 'https://api.chutes.ai/invocations/stats/llm';
const MINER_SCORES_ENDPOINT = 'https://api.chutes.ai/miner/scores';
const USER_GROWTH_ENDPOINT = 'https://api.chutes.ai/users/growth';

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function daysAgoUtc(now: Date, days: number): string {
  return utcDay(new Date(now.getTime() - days * 86_400_000));
}

function isUncensoredTee(name: string): boolean {
  return /dealignai\/|uncensored/i.test(name);
}

// ─────────────────────────── LLM invocations & tokens (24h complete UTC day) ───────────────────────────

export const chutesLlmStatsAdapter: Adapter = {
  id: 'market:chutes-llm-stats',
  protocol: 'chutes',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: LLM_STATS_ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Publishes token and request counts per UTC day, not USD settlement volume.',
    'Aggregates the latest complete UTC day (date < today UTC) to avoid partial-day drops; `[private]` chutes are included in network totals and omitted from per-model rows.',
    'Queries the trailing 7 days via ?start_date=YYYY-MM-DD instead of downloading the multi-year 25 MB archive.',
  ],

  async fetch(ctx: AdapterContext) {
    const startDate = daysAgoUtc(ctx.now, 7);
    const url = `${LLM_STATS_ENDPOINT}?start_date=${startDate}`;
    const { data, res } = await fetchJson<ChutesLlmRow[]>(url, { timeoutMs: 60_000, retries: 2 });
    return { res, data };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    if (!Array.isArray(data)) {
      throw new Error('chutes/llm-stats: expected an array of daily model rows — contract changed');
    }

    const rows = data as ChutesLlmRow[];
    const today = utcDay(ctx.now);
    const validDates = [...new Set(rows.map((r) => r.date).filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();

    if (validDates.length === 0) {
      throw new Error('chutes/llm-stats: payload contains no valid YYYY-MM-DD rows');
    }

    const completeDates = validDates.filter((d) => d < today);
    const targetDates = completeDates.length > 0 ? completeDates : [validDates.at(-1)!];
    const selectedDate = targetDates.at(-1)!;
    const isPartialDay = selectedDate >= today;

    const network: NetworkRow[] = [];
    const models: ModelRow[] = [];

    for (const day of targetDates) {
      const periodEnd = `${day}T00:00:00.000Z`;
      const sourceTsDay = `${day}T23:59:59.000Z`;
      let requestsTotal = 0;
      let tokensIn = 0;
      let tokensOut = 0;
      let tokensCached = 0;
      let uncensoredTokens = 0;
      const byModel = new Map<
        string,
        {
          requests: number;
          tokens: number;
          tpsWeightedSum: number;
          tpsWeight: number;
          ttftWeightedSum: number;
          ttftWeight: number;
        }
      >();

      for (const r of rows) {
        if (r.date !== day) continue;
        const req = num(r.total_requests) ?? 0;
        const inp = num(r.total_input_tokens) ?? 0;
        const out = num(r.total_output_tokens) ?? 0;
        const cached = num(r.total_cached_tokens) ?? 0;
        const total = inp + out;

        requestsTotal += req;
        tokensIn += inp;
        tokensOut += out;
        tokensCached += cached;

        const name = typeof r.name === 'string' ? r.name.trim() : '';
        if (name && isUncensoredTee(name)) uncensoredTokens += total;

        if (name && name !== '[private]' && (req > 0 || total > 0)) {
          const prev = byModel.get(name) ?? {
            requests: 0,
            tokens: 0,
            tpsWeightedSum: 0,
            tpsWeight: 0,
            ttftWeightedSum: 0,
            ttftWeight: 0,
          };
          prev.requests += req;
          prev.tokens += total;
          const weight = req > 0 ? req : 1;
          const avgTps = num(r.average_tps);
          if (avgTps !== undefined && avgTps > 0) {
            prev.tpsWeightedSum += avgTps * weight;
            prev.tpsWeight += weight;
          }
          const avgTtft = num(r.average_ttft);
          if (avgTtft !== undefined && avgTtft > 0) {
            // Chutes publishes average_ttft in seconds when < 60, milliseconds if >= 60.
            const ttftMs = avgTtft < 60 ? avgTtft * 1000 : avgTtft;
            prev.ttftWeightedSum += ttftMs * weight;
            prev.ttftWeight += weight;
          }
          byModel.set(name, prev);
        }
      }

      const tokensTotal = tokensIn + tokensOut;
      network.push(
        {
          metric: 'tokens_total',
          value: tokensTotal,
          unit: 'tokens',
          dataClass: 'derived',
          formula: `sum(total_input_tokens + total_output_tokens) over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        {
          metric: 'tokens_in_24h',
          value: tokensIn,
          unit: 'tokens',
          dataClass: 'derived',
          formula: `sum(total_input_tokens) over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        {
          metric: 'tokens_out_24h',
          value: tokensOut,
          unit: 'tokens',
          dataClass: 'derived',
          formula: `sum(total_output_tokens) over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        {
          metric: 'tokens_cached_24h',
          value: tokensCached,
          unit: 'tokens',
          dataClass: 'derived',
          formula: `sum(total_cached_tokens) over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        ...(tokensTotal > 0
          ? [
              {
                metric: 'cached_share_pct',
                value: Math.min(100, Math.max(0, (tokensCached / tokensTotal) * 100)),
                unit: 'pct' as const,
                dataClass: 'derived' as const,
                formula: `tokens_cached_24h / tokens_total * 100 over UTC day ${day}`,
                sourceTs: sourceTsDay,
                periodEnd,
              },
              {
                metric: 'tokens_uncached_24h',
                value: Math.max(0, tokensTotal - tokensCached),
                unit: 'tokens' as const,
                dataClass: 'derived' as const,
                formula: `tokens_total - tokens_cached_24h over UTC day ${day}`,
                sourceTs: sourceTsDay,
                periodEnd,
              },
            ]
          : []),
        {
          metric: 'requests_count',
          value: requestsTotal,
          unit: 'count',
          dataClass: 'derived',
          formula: `sum(total_requests) over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        {
          metric: 'tokens_uncensored_tee_24h',
          value: uncensoredTokens,
          unit: 'tokens',
          dataClass: 'derived',
          formula: `sum(input + output) for dealignai/* or UNCENSORED models over UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
        {
          metric: 'active_models_24h',
          value: byModel.size,
          unit: 'count',
          dataClass: 'derived',
          formula: `distinct named models with usage on UTC day ${day}`,
          sourceTs: sourceTsDay,
          periodEnd,
        },
      );

      for (const [modelId, agg] of byModel) {
        models.push({ modelId, metric: 'requests_24h', value: agg.requests, dataClass: 'derived', unit: 'count', periodEnd });
        models.push({ modelId, metric: 'tokens_24h', value: agg.tokens, dataClass: 'derived', unit: 'tokens', periodEnd });
        if (agg.tpsWeight > 0) {
          models.push({
            modelId,
            metric: 'tps_avg',
            value: agg.tpsWeightedSum / agg.tpsWeight,
            dataClass: 'observed',
            unit: 'tokens_per_sec',
            periodEnd,
          });
        }
        if (agg.ttftWeight > 0) {
          models.push({
            modelId,
            metric: 'ttft_avg_ms',
            value: agg.ttftWeightedSum / agg.ttftWeight,
            dataClass: 'observed',
            unit: 'ms',
            periodEnd,
          });
        }
      }
    }

    const violations: Violation[] = [];
    if (isPartialDay) {
      violations.push({
        rule: 'chutes/llm-stats:partial-day',
        detail: `Only current UTC day (${selectedDate}) was present in the payload; daily totals are partial.`,
        severity: 'warn',
      });
    }

    return {
      groups: [{ protocol: 'chutes', network, models, violations }],
      sourceTs: `${selectedDate}T23:59:59.000Z`,
    };
  },
};

// ─────────────────────────── Scoring miners (independent supply-side hotkeys) ───────────────────────────

export const chutesMinersAdapter: Adapter = {
  id: 'market:chutes-miners',
  protocol: 'chutes',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: MINER_SCORES_ENDPOINT,
  cadenceMinutes: 30,
  limitations: [
    'Counts scoring Bittensor miner hotkeys with active instances; one operator may control multiple hotkeys.',
    'Instance totals cover all scored chutes (LLM and non-LLM).',
  ],

  async fetch() {
    const { data, res } = await fetchJson<ChutesMinerScores>(MINER_SCORES_ENDPOINT, { timeoutMs: 45_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const payload = data as ChutesMinerScores | null;
    if (!payload || (typeof payload.raw_values !== 'object' && typeof payload.final_scores !== 'object')) {
      throw new Error('chutes/miners: payload has neither raw_values nor final_scores — contract changed');
    }

    const rawEntries = Object.entries(payload.raw_values ?? {});
    const scoreEntries = Object.entries(payload.final_scores ?? {});

    let activeMiners = 0;
    let totalInstances = 0;

    if (rawEntries.length > 0) {
      for (const [, entry] of rawEntries) {
        const inst = num(entry?.total_instances) ?? 0;
        if (inst > 0) {
          activeMiners += 1;
          totalInstances += inst;
        }
      }
    } else {
      activeMiners = scoreEntries.filter(([, score]) => (num(score) ?? 0) > 0).length;
    }

    const network: NetworkRow[] = [
      { metric: 'active_sellers', value: activeMiners, unit: 'count', dataClass: 'observed' },
    ];
    if (rawEntries.length > 0) {
      network.push({
        metric: 'instances_count',
        value: Math.round(totalInstances),
        unit: 'count',
        dataClass: 'derived',
        formula: 'sum(raw_values[hotkey].total_instances) across scoring miners',
      });
    }

    return { groups: [{ protocol: 'chutes', network }] };
  },
};

// ─────────────────────────── Registered account growth (not paying buyers) ───────────────────────────

export const chutesUsersAdapter: Adapter = {
  id: 'market:chutes-users',
  protocol: 'chutes',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: USER_GROWTH_ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Reports cumulative registered accounts, not distinct active paying buyers.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<ChutesUserGrowthRow[]>(USER_GROWTH_ENDPOINT, { timeoutMs: 45_000, retries: 2 });
    return { res, data };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('chutes/users: expected non-empty growth array — contract changed');
    }
    const rows = (data as ChutesUserGrowthRow[])
      .filter((r) => typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
      .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));

    const latest = rows.at(-1);
    if (!latest) throw new Error('chutes/users: no dated growth rows present');

    const today = utcDay(ctx.now);
    const latestComplete = rows.filter((r) => (r.date ?? '') < today).at(-1) ?? latest;

    const network: NetworkRow[] = [];
    const cumulative = num(latest.cumulative_count);
    if (cumulative !== undefined) {
      network.push({ metric: 'registered_users', value: cumulative, unit: 'count', dataClass: 'observed' });
    }
    const dailyNew = num(latestComplete.daily_count);
    if (dailyNew !== undefined) {
      network.push({ metric: 'users_daily_new', value: dailyNew, unit: 'count', dataClass: 'observed' });
    }

    return {
      groups: [{ protocol: 'chutes', network }],
      sourceTs: `${latest.date}T00:00:00.000Z`,
    };
  },
};
