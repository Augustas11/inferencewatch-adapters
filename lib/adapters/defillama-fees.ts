// DeFiLlama protocol fees adapter factory (`https://api.llama.fi/summary/fees/{slug}`).
//
// Computes `fees_7d_usd` directly by summing the trailing 7 tuples of `totalDataChart`
// rather than trusting upstream `total7d`, which exhibited a live upstream bug on Aethir (`9`).

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

type DefiLlamaFeesPayload = {
  total24h?: number | null;
  total30d?: number | null;
  totalAllTime?: number | null;
  totalDataChart?: Array<[number, number]>;
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export function makeDefiLlamaFeesAdapter(protocol: string, llamaSlug: string): Adapter {
  const endpoint = `https://api.llama.fi/summary/fees/${llamaSlug}`;
  return {
    id: `market:defillama-fees-${protocol}`,
    protocol,
    adapterClass: 'market',
    version: '1.0.0',
    endpoint,
    cadenceMinutes: 120,
    limitations: [
      `Reads protocol fees from DeFiLlama (${llamaSlug}); stored as fees_usd / fees_24h_usd rather than inference settlement volume.`,
      'fees_7d_usd is summed from the last 7 daily tuples of totalDataChart to guard against upstream summary-field anomalies.',
    ],

    async fetch() {
      const { data, res } = await fetchJson<DefiLlamaFeesPayload>(endpoint, { timeoutMs: 30_000, retries: 2 });
      return { res, data };
    },

    normalize(data): NormalizedResult {
      const p = data as DefiLlamaFeesPayload | null;
      if (!p || typeof p !== 'object') throw new Error(`defillama-fees/${protocol}: invalid payload`);

      const chart = Array.isArray(p.totalDataChart) ? p.totalDataChart : [];
      const lastPoint = chart.at(-1);
      const sourceTs =
        lastPoint && typeof lastPoint[0] === 'number' && Number.isFinite(lastPoint[0])
          ? new Date(lastPoint[0] * 1000).toISOString()
          : undefined;

      const network: NetworkRow[] = [];
      const f24 = num(p.total24h);
      if (f24 !== undefined && f24 >= 0) {
        network.push({ metric: 'fees_24h_usd', value: f24, unit: 'usd', dataClass: 'observed', sourceTs });
      }
      if (chart.length >= 7) {
        const trailing7 = chart.slice(-7);
        const sum7 = trailing7.reduce((acc, tuple) => acc + (num(tuple?.[1]) ?? 0), 0);
        if (Number.isFinite(sum7) && sum7 >= 0) {
          network.push({
            metric: 'fees_7d_usd',
            value: sum7,
            unit: 'usd',
            dataClass: 'derived',
            formula: 'sum(last 7 totalDataChart daily fee tuples)',
            sourceTs,
          });
        }
      }
      const f30 = num(p.total30d);
      if (f30 !== undefined && f30 >= 0) {
        network.push({ metric: 'fees_30d_usd', value: f30, unit: 'usd', dataClass: 'observed', sourceTs });
      }
      const fAll = num(p.totalAllTime);
      if (fAll !== undefined && fAll >= 0) {
        network.push({ metric: 'fees_usd', value: fAll, unit: 'usd', dataClass: 'observed', sourceTs });
      }

      return { groups: [{ protocol, network }], sourceTs };
    },
  };
}

export const defillamaFeesAdapters: Adapter[] = [
  makeDefiLlamaFeesAdapter('venice', 'venice'),
  makeDefiLlamaFeesAdapter('livepeer', 'livepeer'),
  makeDefiLlamaFeesAdapter('aethir', 'aethir'),
];
