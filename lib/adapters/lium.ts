// Lium (Bittensor SN51) live GPU fleet adapter (`https://lium.io/pricing.json`).

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult } from './types.ts';

const ENDPOINT = 'https://lium.io/pricing.json';

type LiumPricingPayload = {
  generated_at?: string;
  fleet?: {
    listed_gpus?: number;
    rented_gpus?: number;
    available_nodes?: number;
  };
  models?: unknown[];
};

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

export const liumFleetAdapter: Adapter = {
  id: 'market:lium-fleet',
  protocol: 'lium',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 60,
  limitations: [
    'Publishes Bittensor Subnet 51 bare-metal GPU fleet counts and available nodes; does not publish aggregate USD settlement volume.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<LiumPricingPayload>(ENDPOINT, { timeoutMs: 30_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const p = data as LiumPricingPayload | null;
    if (!p?.fleet || typeof p.fleet !== 'object') {
      throw new Error('lium/fleet: payload missing fleet object — contract changed');
    }
    const sourceTs = typeof p.generated_at === 'string' ? p.generated_at : undefined;
    const network: NetworkRow[] = [];

    const listed = num(p.fleet.listed_gpus);
    const rented = num(p.fleet.rented_gpus);
    const nodes = num(p.fleet.available_nodes);

    if (listed !== undefined && listed >= 0) {
      network.push({ metric: 'gpu_allocatable', value: listed, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (rented !== undefined && rented >= 0) {
      network.push({ metric: 'gpu_allocated', value: rented, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (listed !== undefined && listed > 0 && rented !== undefined && rented >= 0) {
      network.push({
        metric: 'gpu_utilisation_pct',
        value: (rented / listed) * 100,
        unit: 'pct',
        dataClass: 'derived',
        formula: 'fleet.rented_gpus / fleet.listed_gpus * 100',
        sourceTs,
      });
    }
    if (nodes !== undefined && nodes >= 0) {
      network.push({ metric: 'active_sellers', value: nodes, unit: 'count', dataClass: 'observed', sourceTs });
    }
    if (Array.isArray(p.models)) {
      network.push({ metric: 'gpu_models_count', value: p.models.length, unit: 'count', dataClass: 'observed', sourceTs });
    }

    return { groups: [{ protocol: 'lium', network }], sourceTs };
  },
};
