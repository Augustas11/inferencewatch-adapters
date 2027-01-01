// Venice third-party on-chain staking & DIEM telemetry (`https://venicestats.com/api/metrics`).

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

const ENDPOINT = 'https://venicestats.com/api/metrics';

type VeniceStatsPayload = {
  timestamp?: string;
  lastUpdated?: string;
  priceLastUpdated?: string;
  diemStakedAsOf?: string;
  stakingRatio?: number;
  diemSupply?: number;
  diemStaked?: number;
  burnRevenueAnnualized?: number;
  burnRunRate30d?: {
    usd?: number;
    usdPerYear?: number;
    deflationPctPerYear?: number;
  };
  creditsBurns?: {
    buybackUsd24h?: number;
  };
  diemUsage?: {
    avg7d?: {
      utilizationPct?: number;
    };
  };
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export const veniceStatsAdapter: Adapter = {
  id: 'market:venice-stats',
  protocol: 'venice',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Third-party on-chain Base indexer (venicestats.com) tracking VVV staking ratio, DIEM supply, and annualized burn value.',
    'Burn revenue is annualized on-chain VVV burn value, not direct metered inference invoices.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<VeniceStatsPayload>(ENDPOINT, { timeoutMs: 30_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const p = data as VeniceStatsPayload | null;
    if (!p || typeof p !== 'object') throw new Error('venice-stats: invalid payload');
    const rawTs = p.lastUpdated ?? p.priceLastUpdated ?? p.timestamp ?? p.diemStakedAsOf;
    const sourceTs =
      typeof rawTs === 'string' && Number.isFinite(Date.parse(rawTs))
        ? new Date(Date.parse(rawTs)).toISOString()
        : undefined;

    const network: NetworkRow[] = [];
    const ratio = num(p.stakingRatio);
    if (ratio !== undefined && ratio >= 0) {
      network.push({
        metric: 'staked_pct',
        value: ratio <= 1 ? ratio * 100 : ratio,
        unit: 'pct',
        dataClass: 'observed',
        sourceTs,
      });
    }
    const diemSupply = num(p.diemSupply);
    if (diemSupply !== undefined && diemSupply >= 0) {
      network.push({ metric: 'diem_supply', value: diemSupply, unit: 'count', dataClass: 'observed', sourceTs });
    }
    const diemStaked = num(p.diemStaked);
    if (diemStaked !== undefined && diemStaked >= 0) {
      network.push({ metric: 'diem_staked', value: diemStaked, unit: 'count', dataClass: 'observed', sourceTs });
    }
    const burnAnn = num(p.burnRevenueAnnualized);
    if (burnAnn !== undefined && burnAnn >= 0) {
      network.push({
        metric: 'burn_revenue_annualized_usd',
        value: burnAnn,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'venicestats.burnRevenueAnnualized',
        sourceTs,
      });
    }
    const burn30d = num(p.burnRunRate30d?.usd);
    if (burn30d !== undefined && burn30d >= 0) {
      network.push({ metric: 'burn_30d_usd', value: burn30d, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    const burnRunRateAnn = num(p.burnRunRate30d?.usdPerYear);
    if (burnRunRateAnn !== undefined && burnRunRateAnn >= 0) {
      network.push({
        metric: 'burn_run_rate_30d_annualized_usd',
        value: burnRunRateAnn,
        unit: 'usd',
        dataClass: 'derived',
        formula: 'venicestats.burnRunRate30d.usdPerYear',
        sourceTs,
      });
    }
    const burnDeflation = num(p.burnRunRate30d?.deflationPctPerYear);
    if (burnDeflation !== undefined && burnDeflation >= 0) {
      network.push({
        metric: 'burn_deflation_pct',
        value: burnDeflation,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'venicestats.burnRunRate30d.deflationPctPerYear',
        sourceTs,
      });
    }
    const creditsBuyback24h = num(p.creditsBurns?.buybackUsd24h);
    if (creditsBuyback24h !== undefined && creditsBuyback24h >= 0) {
      network.push({ metric: 'burn_credits_24h_usd', value: creditsBuyback24h, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    const diemUtil7d = num(p.diemUsage?.avg7d?.utilizationPct);
    if (diemUtil7d !== undefined && diemUtil7d >= 0) {
      network.push({ metric: 'diem_util_7d_pct', value: diemUtil7d, unit: 'pct', dataClass: 'observed', sourceTs });
    }

    return { groups: [{ protocol: 'venice', network }], sourceTs };
  },
};
