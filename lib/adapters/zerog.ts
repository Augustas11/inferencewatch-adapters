// 0G / Private Computer telemetry & integrity adapter (`router-api.0g.ai`).
//
// Reads three keyless public JSON endpoints:
//   - /v1/stats/summary                  lifetime & yesterday tokens/requests/wallets + tee_proofs flag
//   - /v1/stats/activity?metric=tokens&days=30   30d daily per-model token series
//   - /v1/providers                      provider registry (audits 0x0000... Web2 proxy share)
//
// Evidence discipline:
//   - Emits explicit `warn` violation when `tee_proofs.available === false` while catalog claims TEE.
//   - Emits `web2_proxy_share_pct` and `warn` violation when >50% of registered providers use 0x0000...0.

import { fetchJson } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

const SUMMARY_URL = 'https://router-api.0g.ai/v1/stats/summary';
const ACTIVITY_URL = 'https://router-api.0g.ai/v1/stats/activity?metric=tokens&days=30';
const PROVIDERS_URL = 'https://router-api.0g.ai/v1/providers';

export type ZeroGStatsBundle = {
  summary?: {
    updated_at?: string;
    tokens?: { total?: number; yesterday?: number };
    requests?: { total?: number; yesterday?: number };
    unique_wallets?: { total?: number; yesterday?: number };
    tee_proofs?: { available?: boolean; total?: number };
  };
  activity?: {
    data?: Array<{ date?: string; values?: Record<string, number> }>;
    points?: Array<{ date?: string; values?: Record<string, number> }>;
  };
  providers?: {
    data?: Array<{ address?: string }>;
  };
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export const zerogStatsAdapter: Adapter = {
  id: 'market:zerog-stats',
  protocol: 'zerog',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: SUMMARY_URL,
  cadenceMinutes: 60,
  limitations: [
    'Reads summary, 30d token activity, and provider addresses from router-api.0g.ai.',
    'Surfaces tee_proofs.available=false and zero-address (0x0000...) Web2 proxy provider share as explicit violations.',
  ],

  async fetch() {
    const summaryRes = await fetchJson<ZeroGStatsBundle['summary']>(SUMMARY_URL, { timeoutMs: 30_000, retries: 2 });
    if (!summaryRes.res.ok || !summaryRes.data) return { res: summaryRes.res, data: null };

    const [activityRes, providersRes] = await Promise.all([
      fetchJson<ZeroGStatsBundle['activity']>(ACTIVITY_URL, { timeoutMs: 30_000, retries: 1 }),
      fetchJson<ZeroGStatsBundle['providers'] | Array<{ address?: string }>>(PROVIDERS_URL, { timeoutMs: 30_000, retries: 1 }),
    ]);

    const providerList = Array.isArray(providersRes.data)
      ? providersRes.data
      : Array.isArray(providersRes.data?.data)
        ? providersRes.data.data
        : undefined;

    return {
      res: summaryRes.res,
      data: {
        summary: summaryRes.data,
        activity: activityRes.res.ok ? (activityRes.data ?? undefined) : undefined,
        providers: providerList ? { data: providerList } : undefined,
      },
    };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    const bundle = data as ZeroGStatsBundle | null;
    const summary = bundle?.summary;
    if (!summary || typeof summary !== 'object') {
      throw new Error('zerog/stats: missing summary payload — contract changed');
    }

    const sourceTs = typeof summary.updated_at === 'string' ? summary.updated_at : undefined;
    const todayUtc = ctx.now.toISOString().slice(0, 10);
    const network: NetworkRow[] = [];
    const models: ModelRow[] = [];
    const violations: Violation[] = [];

    const tokTotal = num(summary.tokens?.total);
    if (tokTotal !== undefined && tokTotal >= 0) {
      network.push({ metric: 'tokens_total', value: tokTotal, unit: 'tokens', dataClass: 'observed', sourceTs });
    }
    const reqTotal = num(summary.requests?.total);
    if (reqTotal !== undefined && reqTotal >= 0) {
      network.push({ metric: 'requests_count', value: reqTotal, unit: 'count', dataClass: 'observed', sourceTs });
    }
    const reqYest = num(summary.requests?.yesterday);
    if (reqYest !== undefined && reqYest >= 0) {
      network.push({ metric: 'requests_24h', value: reqYest, unit: 'count', dataClass: 'observed', sourceTs });
    }
    const walletsYest = num(summary.unique_wallets?.yesterday);
    if (walletsYest !== undefined && walletsYest >= 0) {
      network.push({ metric: 'active_buyers', value: walletsYest, unit: 'count', dataClass: 'observed', sourceTs });
    }

    if (summary.tee_proofs?.available === false) {
      violations.push({
        rule: 'zerog:tee-proofs-unavailable',
        detail: 'router-api.0g.ai/v1/stats/summary reports tee_proofs.available=false (0 proofs) while catalog models declare tee_attested=true.',
        severity: 'warn',
      });
    }

    const points = bundle.activity?.data ?? bundle.activity?.points ?? [];
    for (const point of points) {
      const day = typeof point.date === 'string' ? point.date.slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= todayUtc || !point.values) continue;
      const periodEnd = `${day}T00:00:00.000Z`;
      let dayTotal = 0;
      for (const [modelId, rawVal] of Object.entries(point.values)) {
        const val = num(rawVal);
        if (val === undefined || val <= 0) continue;
        dayTotal += val;
        if (!/^others?$/i.test(modelId.trim())) {
          models.push({
            modelId: modelId.trim(),
            metric: 'tokens_24h',
            value: val,
            dataClass: 'observed',
            unit: 'tokens',
            periodEnd,
          });
        }
      }
      if (dayTotal > 0) {
        network.push({
          metric: 'tokens_24h',
          value: dayTotal,
          unit: 'tokens',
          dataClass: 'observed',
          sourceTs: periodEnd,
          periodEnd,
        });
      }
    }

    const providers = bundle.providers?.data ?? [];
    if (providers.length > 0) {
      const zeroAddrCount = providers.filter((p) => typeof p.address === 'string' && /^0x0{40}$/i.test(p.address)).length;
      const sharePct = (zeroAddrCount / providers.length) * 100;
      network.push({
        metric: 'web2_proxy_share_pct',
        value: sharePct,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'providers(address == 0x0000...0) / total_providers * 100',
        sourceTs,
      });
      if (sharePct > 50) {
        violations.push({
          rule: 'zerog:web2-proxy-dominant',
          detail: `${zeroAddrCount}/${providers.length} (${sharePct.toFixed(1)}%) registered 0G providers use zero-address 0x0000...0 Web2 proxy routing rather than on-chain nodes.`,
          severity: 'warn',
        });
      }
    }

    return { groups: [{ protocol: 'zerog', network, models, violations }], sourceTs };
  },
};
