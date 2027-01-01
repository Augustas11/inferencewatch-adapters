// BlockRun x402 settlement statistics adapter (`https://blockrun.ai/api/stats`).
//
// Publishes cumulative lifetime x402 USDC settlement volume (`volumeUsd`), lifetime
// transaction count (`totalTx`), and trailing 24h tx count (`tx24h`) with Unix `updatedAt`.

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

const ENDPOINT = 'https://blockrun.ai/api/stats';

type BlockRunStatsPayload = {
  totalTx?: number;
  tx24h?: number;
  tx24hExact?: boolean;
  volumeUsd?: number;
  updatedAt?: number;
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export const blockrunStatsAdapter: Adapter = {
  id: 'market:blockrun-stats',
  protocol: 'blockrun',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'volumeUsd and totalTx are cumulative lifetime totals, not 24h figures.',
    'Single-operator x402 relay gateway; does not represent an open multi-seller orderbook.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<BlockRunStatsPayload>(ENDPOINT, { timeoutMs: 30_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const p = data as BlockRunStatsPayload | null;
    if (!p || typeof p !== 'object') throw new Error('blockrun/stats: invalid payload');
    const vol = num(p.volumeUsd);
    const totalTx = num(p.totalTx);
    if (vol === undefined && totalTx === undefined) {
      throw new Error('blockrun/stats: missing volumeUsd and totalTx — contract changed');
    }

    const updated = num(p.updatedAt);
    const sourceTs =
      updated !== undefined
        ? new Date(updated > 1e12 ? updated : updated * 1000).toISOString()
        : undefined;

    const network: NetworkRow[] = [];
    if (vol !== undefined && vol >= 0) {
      network.push({ metric: 'volume_usd', value: vol, unit: 'usd', dataClass: 'observed', sourceTs });
    }
    if (totalTx !== undefined && totalTx >= 0) {
      network.push({ metric: 'requests_count', value: totalTx, unit: 'count', dataClass: 'observed', sourceTs });
    }
    const tx24h = num(p.tx24h);
    if (tx24h !== undefined && tx24h >= 0) {
      network.push({ metric: 'requests_24h', value: tx24h, unit: 'count', dataClass: 'observed', sourceTs });
    }

    return { groups: [{ protocol: 'blockrun', network }], sourceTs };
  },
};
