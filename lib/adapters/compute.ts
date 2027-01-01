// Compute-market adapter: Akash GPU supply.
//
// Akash publishes the GPU park as JSON on its console API with no auth:
// {gpus:{total:{allocatable,allocated},details:{nvidia:[{model,ram,interface,allocatable,allocated}]}}}.
// This is genuine supply data, which is what makes Akash tier B rather than D.
//
// The endpoint also taught us the most important lesson about published numbers: at
// 10:20 it reported allocated=3237 against allocatable=418 (impossible), and at 10:37 the
// sign had flipped. The field is unstable, so the adapter records the contradiction as a
// violation instead of shipping the number as fact.

import { fetchJson } from '../http.ts';
import type { Adapter, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

type GpuDetail = { model?: string; ram?: string; interface?: string; allocatable?: number; allocated?: number };
type AkashPayload = {
  gpus?: {
    total?: { allocatable?: number; allocated?: number };
    details?: Record<string, GpuDetail[]>;
  };
};

const ENDPOINT = 'https://console-api.akash.network/v1/gpu';

export const akashGpuAdapter: Adapter = {
  id: 'market:akash-gpu',
  protocol: 'akashml',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 15,
  limitations: [
    'GPU capacity only: Akash tenants can deploy any model, so there is no model catalog to report.',
    'Published totals have been internally inconsistent between runs; violations are surfaced, not smoothed.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<AkashPayload>(ENDPOINT, { timeoutMs: 45_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const gpus = (data as AkashPayload | null)?.gpus;
    if (!gpus?.total) throw new Error('akash: payload has no gpus.total — contract changed');

    const details = Object.values(gpus.details ?? {}).flat();

    // Absent is absent. Coercing a missing field to 0 would publish "0 GPUs" as an
    // observed fact the moment Akash renames a key — the exact failure this project forbids.
    const allocatable = gpus.total.allocatable;
    const allocated = gpus.total.allocated;
    const violations: Violation[] = [];

    if (allocatable === undefined || allocated === undefined) {
      violations.push({
        rule: 'akash:missing-totals',
        detail: `gpus.total is missing ${allocatable === undefined ? 'allocatable' : 'allocated'}; nothing is published for this period.`,
        severity: 'block',
      });
      return { groups: [{ protocol: 'akashml', network: [], violations }] };
    }

    const network: NetworkRow[] = [
      { metric: 'gpu_allocatable', value: allocatable, unit: 'count', dataClass: 'observed' },
      { metric: 'gpu_allocated', value: allocated, unit: 'count', dataClass: 'observed' },
      { metric: 'gpu_models_count', value: details.length, unit: 'count', dataClass: 'observed' },
      {
        metric: 'gpu_utilisation_pct',
        value: allocatable > 0 ? (allocated / allocatable) * 100 : null,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'allocated / allocatable * 100',
      },
    ];

    const models: ModelRow[] = details
      .filter((d) => d.model && d.allocatable !== undefined && d.allocated !== undefined)
      .flatMap((d) => {
        const id = `gpu:${d.model}${d.ram ? `@${d.ram}` : ''}${d.interface ? `:${d.interface}` : ''}`;
        return [
          { modelId: id, metric: 'gpu_allocatable', value: d.allocatable as number, dataClass: 'observed' as const, unit: 'count' as const },
          { modelId: id, metric: 'gpu_allocated', value: d.allocated as number, dataClass: 'observed' as const, unit: 'count' as const },
        ];
      });

    if (allocated > allocatable) {
      violations.push({
        rule: 'akash:allocated-exceeds-allocatable',
        detail: `allocated=${allocated} > allocatable=${allocatable}. The published payload contradicts itself.`,
        severity: 'block',
      });
    }
    const detailAllocatable = details.reduce((a, d) => a + (d.allocatable ?? 0), 0);
    const detailRowsWithValues = details.filter((d) => d.allocatable !== undefined).length;
    if (detailRowsWithValues > 0 && Math.abs(detailAllocatable - allocatable) / Math.max(1, allocatable) > 0.01) {
      violations.push({
        rule: 'akash:total-mismatch',
        detail: `total.allocatable=${allocatable} but sum(details)=${detailAllocatable}`,
        severity: 'warn',
      });
    }

    return { groups: [{ protocol: 'akashml', network, models, violations }] };
  },
};

// ────────────────────────── Akash on-chain dashboard & providers ──────────────────────────
// `https://console-api.akash.network/v1/dashboard-data` publishes daily & lifetime USD compute
// lease spend (`dailyUUsdcSpent`, `totalUUsdSpent`), active leases, and active GPU leases;
// `/v1/network-capacity` publishes active provider count (`activeProviderCount`).

type AkashDashboardPayload = {
  now?: {
    date?: string;
    dailyUUsdcSpent?: number;
    dailyUUsdSpent?: number;
    totalUUsdSpent?: number;
    activeLeaseCount?: number;
    activeGPU?: number;
  };
  networkCapacity?: {
    activeProviderCount?: number;
  };
};

const AKASH_DASHBOARD_ENDPOINT = 'https://console-api.akash.network/v1/dashboard-data';
const AKASH_CAPACITY_ENDPOINT = 'https://console-api.akash.network/v1/network-capacity';

export const akashDashboardAdapter: Adapter = {
  id: 'market:akash-dashboard',
  protocol: 'akashml',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: AKASH_DASHBOARD_ENDPOINT,
  cadenceMinutes: 30,
  limitations: [
    'Reflects Akash Network on-chain compute lease spend (USDC/AKT) and active providers; includes all Akash workloads, not solely AkashML LLM API calls.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<AkashDashboardPayload>(AKASH_DASHBOARD_ENDPOINT, {
      timeoutMs: 45_000,
      retries: 2,
    });
    if (!res.ok || !data) return { res, data: null };
    const cap = await fetchJson<{ activeProviderCount?: number }>(AKASH_CAPACITY_ENDPOINT, {
      timeoutMs: 20_000,
      retries: 1,
    });
    return {
      res,
      data: {
        now: data.now,
        networkCapacity: cap.res.ok && cap.data ? cap.data : data.networkCapacity,
      },
    };
  },

  normalize(data): NormalizedResult {
    const p = data as AkashDashboardPayload | null;
    const cur = p?.now;
    if (!cur || typeof cur !== 'object') {
      throw new Error('akash/dashboard: payload has no now object — contract changed');
    }

    const sourceTs = typeof cur.date === 'string' ? cur.date : undefined;
    const network: NetworkRow[] = [];

    const dailyRaw = cur.dailyUUsdSpent ?? cur.dailyUUsdcSpent;
    if (typeof dailyRaw === 'number' && Number.isFinite(dailyRaw) && dailyRaw >= 0) {
      network.push({
        metric: 'volume_24h_usd',
        value: dailyRaw / 1e6,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'now.dailyUUsdcSpent / 1e6',
        sourceTs,
      });
    }
    if (typeof cur.totalUUsdSpent === 'number' && Number.isFinite(cur.totalUUsdSpent) && cur.totalUUsdSpent >= 0) {
      network.push({
        metric: 'volume_usd',
        value: cur.totalUUsdSpent / 1e6,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'now.totalUUsdSpent / 1e6 (lifetime compute lease spend)',
        sourceTs,
      });
    }
    if (typeof cur.activeLeaseCount === 'number' && Number.isFinite(cur.activeLeaseCount) && cur.activeLeaseCount >= 0) {
      network.push({
        metric: 'active_leases',
        value: cur.activeLeaseCount,
        unit: 'count',
        dataClass: 'observed',
        sourceTs,
      });
    }
    if (typeof cur.activeGPU === 'number' && Number.isFinite(cur.activeGPU) && cur.activeGPU >= 0) {
      network.push({
        metric: 'gpu_leased_count',
        value: cur.activeGPU,
        unit: 'count',
        dataClass: 'observed',
        sourceTs,
      });
    }
    const providers = p?.networkCapacity?.activeProviderCount;
    if (typeof providers === 'number' && Number.isFinite(providers) && providers >= 0) {
      network.push({
        metric: 'active_sellers',
        value: providers,
        unit: 'count',
        dataClass: 'observed',
        sourceTs,
      });
    }

    return { groups: [{ protocol: 'akashml', network }], sourceTs };
  },
};

// ────────────────────────── Nosana public network stats, markets & jobs ──────────────────────────
// `https://api.nosana.com/api/stats` publishes live staking & staker counts with its own ISO `date`
// timestamp; `/api/markets/` exposes GPU market pools and `dashboard.k8s.prd.nos.ci/api/jobs`
// reports cumulative executed GPU jobs. Token trading `dailyVolume` is never mapped to `volume_usd`.

type NosanaStatsPayload = {
  date?: string;
  usdValueStaked?: string | number;
  stakers?: number;
  marketsCount?: number;
  totalJobs?: number;
};

const NOSANA_STATS_ENDPOINT = 'https://api.nosana.com/api/stats';
const NOSANA_MARKETS_ENDPOINT = 'https://api.nosana.com/api/markets/';
const NOSANA_JOBS_ENDPOINT = 'https://dashboard.k8s.prd.nos.ci/api/jobs';

export const nosanaStatsAdapter: Adapter = {
  id: 'market:nosana-stats',
  protocol: 'nosana',
  adapterClass: 'market',
  version: '1.1.0',
  endpoint: NOSANA_STATS_ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Publishes NOS staking TVL, staker counts, GPU market pools, and total executed jobs; NOS token trading volume is not mapped to inference settlement volume.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<NosanaStatsPayload>(NOSANA_STATS_ENDPOINT, { timeoutMs: 30_000, retries: 2 });
    if (!res.ok || !data) return { res, data: null };
    const [marketsRes, jobsRes] = await Promise.all([
      fetchJson<unknown[]>(NOSANA_MARKETS_ENDPOINT, { timeoutMs: 20_000, retries: 1 }),
      fetchJson<{ totalJobs?: number }>(NOSANA_JOBS_ENDPOINT, { timeoutMs: 20_000, retries: 1 }),
    ]);
    return {
      res,
      data: {
        ...data,
        ...(marketsRes.res.ok && Array.isArray(marketsRes.data) ? { marketsCount: marketsRes.data.length } : {}),
        ...(jobsRes.res.ok && typeof jobsRes.data?.totalJobs === 'number' ? { totalJobs: jobsRes.data.totalJobs } : {}),
      },
    };
  },

  normalize(data): NormalizedResult {
    const p = data as NosanaStatsPayload | null;
    if (!p || typeof p !== 'object') throw new Error('nosana: invalid payload');
    const stakedUsd = typeof p.usdValueStaked === 'string' ? Number(p.usdValueStaked) : typeof p.usdValueStaked === 'number' ? p.usdValueStaked : NaN;
    const stakers = typeof p.stakers === 'number' ? p.stakers : NaN;
    const network: NetworkRow[] = [];
    if (Number.isFinite(stakedUsd) && stakedUsd >= 0) {
      network.push({ metric: 'staked_usd', value: stakedUsd, unit: 'usd', dataClass: 'observed', sourceTs: p.date });
    }
    if (Number.isFinite(stakers) && stakers >= 0) {
      network.push({ metric: 'stakers_count', value: stakers, unit: 'count', dataClass: 'observed', sourceTs: p.date });
    }
    if (typeof p.marketsCount === 'number' && Number.isFinite(p.marketsCount) && p.marketsCount >= 0) {
      network.push({ metric: 'gpu_markets_count', value: p.marketsCount, unit: 'count', dataClass: 'observed', sourceTs: p.date });
    }
    if (typeof p.totalJobs === 'number' && Number.isFinite(p.totalJobs) && p.totalJobs >= 0) {
      network.push({ metric: 'requests_count', value: p.totalJobs, unit: 'count', dataClass: 'observed', sourceTs: p.date });
    }
    return { groups: [{ protocol: 'nosana', network }] };
  },
};
