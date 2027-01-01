// Surplus Intelligence third-party cache & spend analytics adapter (`surplusanalytics.com`).
//
// Stores cached-token honesty metrics and 7d paid-seller counts under distinct metric names
// so first-party `market:surplus` fields are never overwritten.

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

const ENDPOINT = 'https://surplusanalytics.com/api/v1/overview';

type SurplusOverviewPayload = {
  market?: {
    ts?: string | number;
    cached_tokens_24h?: number;
    cached_share?: number;
    input_tokens_24h?: number;
    output_tokens_24h?: number;
    spend_24h_usd?: number;
    credits_sold_24h_usd?: number;
    spend_7d_usd?: number;
    spend_prior_7d_usd?: number;
    requests_7d?: number;
    requests_prior_7d?: number;
  };
  chain_24h?: {
    paid_wallets?: number;
    payouts_usd?: number;
    x402_payers?: number;
  };
  chain_7d?: {
    paid_wallets?: number;
  };
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export const surplusAnalyticsAdapter: Adapter = {
  id: 'market:surplus-analytics',
  protocol: 'surplus',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Third-party independent indexer (surplusanalytics.com); stored separately from first-party api.surplusintelligence.ai metrics.',
    'Exposes cached prefill token share (~86.8% on prompt-cache workloads) for honest uncached throughput comparisons.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<SurplusOverviewPayload>(ENDPOINT, { timeoutMs: 30_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const p = data as SurplusOverviewPayload | null;
    if (!p?.market || typeof p.market !== 'object') {
      throw new Error('surplus-analytics: missing market object — contract changed');
    }

    const tsRaw = p.market.ts;
    let sourceTs: string | undefined;
    if (typeof tsRaw === 'string' && Number.isFinite(Date.parse(tsRaw))) {
      sourceTs = new Date(Date.parse(tsRaw)).toISOString();
    } else if (typeof tsRaw === 'number' && Number.isFinite(tsRaw)) {
      sourceTs = new Date(tsRaw > 1e12 ? tsRaw : tsRaw * 1000).toISOString();
    }

    const network: NetworkRow[] = [];
    const cached = num(p.market.cached_tokens_24h);
    const inp = num(p.market.input_tokens_24h);
    const out = num(p.market.output_tokens_24h);
    const share = num(p.market.cached_share);
    const spend24h = num(p.market.spend_24h_usd);
    const creditsSold24h = num(p.market.credits_sold_24h_usd);
    const spend7d = num(p.market.spend_7d_usd);
    const spendPrior7d = num(p.market.spend_prior_7d_usd);
    const reqs7d = num(p.market.requests_7d);
    const reqsPrior7d = num(p.market.requests_prior_7d);
    const paidWallets24h = num(p.chain_24h?.paid_wallets);
    const x402Payers24h = num(p.chain_24h?.x402_payers);
    const paidWallets = num(p.chain_7d?.paid_wallets);

    if (cached !== undefined && cached >= 0) {
      network.push({ metric: 'tokens_cached_24h', value: cached, unit: 'tokens', dataClass: 'observed', sourceTs });
    }
    const totalTokens =
      inp !== undefined && out !== undefined && inp + out > 0 ? inp + out : undefined;
    if (cached !== undefined && totalTokens !== undefined) {
      // Unified denominator across all venues (same as Chutes): cached / (input + output)
      network.push({
        metric: 'cached_share_pct',
        value: Math.min(100, Math.max(0, (cached / totalTokens) * 100)),
        unit: 'pct',
        dataClass: 'derived',
        formula: 'cached_tokens_24h / (input_tokens_24h + output_tokens_24h) * 100',
        sourceTs,
      });
    } else if (share !== undefined && share >= 0) {
      network.push({
        metric: 'cached_share_pct',
        value: share <= 1 ? share * 100 : share,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'market.cached_share * 100',
        sourceTs,
      });
    }
    if (inp !== undefined && out !== undefined && cached !== undefined) {
      const uncached = Math.max(0, inp - cached) + out;
      network.push({
        metric: 'tokens_uncached_24h',
        value: uncached,
        unit: 'tokens',
        dataClass: 'derived',
        formula: '(input_tokens_24h - cached_tokens_24h) + output_tokens_24h',
        sourceTs,
      });
    }
    if (spend24h !== undefined && spend24h >= 0) {
      network.push({ metric: 'spend_24h_usd', value: spend24h, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    if (creditsSold24h !== undefined && creditsSold24h >= 0) {
      network.push({ metric: 'credits_sold_24h_usd', value: creditsSold24h, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    if (spend7d !== undefined && spend7d >= 0) {
      network.push({ metric: 'volume_7d_usd', value: spend7d, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    if (spendPrior7d !== undefined && spendPrior7d >= 0) {
      network.push({ metric: 'volume_prior_7d_usd', value: spendPrior7d, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    if (spend7d !== undefined && spendPrior7d !== undefined && spendPrior7d > 0) {
      network.push({
        metric: 'spend_7d_wow_pct',
        value: ((spend7d - spendPrior7d) / spendPrior7d) * 100,
        unit: 'pct',
        dataClass: 'derived',
        formula: '(spend_7d_usd - spend_prior_7d_usd) / spend_prior_7d_usd * 100',
        sourceTs,
      });
    }
    if (reqs7d !== undefined && reqs7d >= 0) {
      network.push({ metric: 'requests_7d', value: reqs7d, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (reqsPrior7d !== undefined && reqsPrior7d >= 0) {
      network.push({ metric: 'requests_prior_7d', value: reqsPrior7d, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (reqs7d !== undefined && reqsPrior7d !== undefined && reqsPrior7d > 0) {
      network.push({
        metric: 'requests_7d_wow_pct',
        value: ((reqs7d - reqsPrior7d) / reqsPrior7d) * 100,
        unit: 'pct',
        dataClass: 'derived',
        formula: '(requests_7d - requests_prior_7d) / requests_prior_7d * 100',
        sourceTs,
      });
    }
    if (paidWallets24h !== undefined && paidWallets24h >= 0) {
      network.push({ metric: 'active_sellers_paid_24h', value: paidWallets24h, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (x402Payers24h !== undefined && x402Payers24h >= 0) {
      network.push({ metric: 'x402_payers_24h', value: x402Payers24h, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (paidWallets !== undefined && paidWallets >= 0) {
      network.push({ metric: 'active_sellers_paid_7d', value: paidWallets, unit: 'count', dataClass: 'observed', sourceTs });
    }

    return { groups: [{ protocol: 'surplus', network }], sourceTs };
  },
};
