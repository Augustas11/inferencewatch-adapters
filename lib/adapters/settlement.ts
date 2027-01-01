// Settlement adapter: AntSeed (plan §7, Фаза 3 step 14 — the density reference).
//
// AntSeed is the only protocol in the roster that publishes a full settlement picture:
// gross settled USD, fees, settle count, distinct buyers and sellers, token throughput
// and request count, plus rolling windows. It is class A and our calibration point.
//
// Discovery note: antseedstats.com content-negotiates. `Accept: application/json` on `/`
// returns {data:{lifetime,windows},meta:{}}. The rendered dashboard and the JSON agree to
// the cent, which is why we trust this source — see scripts/crosscheck.ts.

import { fetchJson } from '../http.ts';
import type { Adapter, AdapterContext, NetworkRow, NormalizedResult, Violation } from './types.ts';

type Window = {
  settled_micro?: number;
  settled_usd?: string;
  fees_micro?: number;
  fees_usd?: string;
  settles?: number;
  buyers?: number;
  sellers?: number;
  tokens_in?: number;
  tokens_out?: number;
  requests?: number;
};

type AntseedRoot = {
  data?: {
    lifetime?: Window;
    windows?: Record<string, Window>;
    run_rate?: {
      fees_7d_usd?: string | number;
      week_over_week_pct?: number;
    };
    ants?: {
      burned_usd?: number;
    };
  };
  meta?: { generated_at?: string; updated_at?: string };
};

const ENDPOINT = 'https://antseedstats.com/';

export const antseedSettlementAdapter: Adapter = {
  id: 'settlement:antseed',
  protocol: 'antseed',
  adapterClass: 'settlement',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 5,
  limitations: [
    'No timestamp inside the payload: we stamp fetched_at and never present a figure without it.',
    'No per-offer or per-seller surface confirmed: per-seller pages stay out of scope until one is.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<AntseedRoot>(ENDPOINT, {
      timeoutMs: 45_000,
      retries: 2,
      // Content negotiation is the whole trick: same URL, machine-readable body.
      headers: { accept: 'application/json' },
    });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const root = data as AntseedRoot | null;
    const lifetime = root?.data?.lifetime;
    if (!lifetime) throw new Error('antseed: payload has no data.lifetime — contract changed');

    const network: NetworkRow[] = [];
    const violations: Violation[] = [];
    const settledUsd = Number(lifetime.settled_usd);
    const feesUsd = Number(lifetime.fees_usd);

    const push = (metric: string, value: number | null | undefined, unit: NetworkRow['unit'], dataClass: NetworkRow['dataClass'] = 'observed', formula?: string) => {
      if (value === null || value === undefined || Number.isNaN(value)) return;
      network.push({ metric, value, unit, dataClass, formula });
    };

    push('volume_usd', settledUsd, 'usd');
    push('fees_usd', feesUsd, 'usd');
    push('settles_count', lifetime.settles, 'count');
    push('active_buyers', lifetime.buyers, 'count');
    push('active_sellers', lifetime.sellers, 'count');
    push('requests_count', lifetime.requests, 'count');
    // `tokens_total` is a core L1 column, so it must exist even when the protocol also
    // distinguishes paid from free. Emitting only `tokens_paid` left that column empty.
    const hasTokenFields = lifetime.tokens_in !== undefined || lifetime.tokens_out !== undefined;
    const tokensTotal = hasTokenFields ? (lifetime.tokens_in ?? 0) + (lifetime.tokens_out ?? 0) : undefined;
    push('tokens_total', tokensTotal, 'tokens', 'derived', 'tokens_in + tokens_out');
    push('tokens_paid', tokensTotal, 'tokens', 'derived', 'tokens_in + tokens_out (every settled token on this network is paid)');
    push('protocol_take_pct', settledUsd ? (feesUsd / settledUsd) * 100 : null, 'pct', 'derived', 'fees_usd / volume_usd * 100');

    // Rolling windows are separate metrics, never mixed into lifetime totals.
    for (const [label, w] of Object.entries(root?.data?.windows ?? {})) {
      const suffix = label.replace(/[^a-z0-9]/gi, '');
      const v = Number(w.settled_usd);
      if (!Number.isNaN(v) && v > 0) push(`volume_${suffix}_usd`, v, 'usd');
      if (w.requests !== undefined) push(`requests_${suffix}`, w.requests, 'count');
      if (w.buyers !== undefined) push(`active_buyers_${suffix}`, w.buyers, 'count');
      if (w.sellers !== undefined) push(`active_sellers_${suffix}`, w.sellers, 'count');
    }

    const fees7d = Number(root?.data?.run_rate?.fees_7d_usd);
    if (!Number.isNaN(fees7d) && fees7d >= 0) push('fees_7d_usd', fees7d, 'usd');
    const wowPct = root?.data?.run_rate?.week_over_week_pct;
    if (typeof wowPct === 'number' && Number.isFinite(wowPct)) push('spend_7d_wow_pct', wowPct, 'pct');
    const burnedUsd = root?.data?.ants?.burned_usd;
    if (typeof burnedUsd === 'number' && Number.isFinite(burnedUsd) && burnedUsd >= 0) {
      push('burned_usd', burnedUsd, 'usd');
    }

    // Internal consistency: the USD string must be the micro integer, not a separately
    // rounded figure. If these ever diverge, the dashboard is lossy and we say so.
    if (lifetime.settled_micro !== undefined) {
      const fromMicro = lifetime.settled_micro / 1e6;
      if (Math.abs(fromMicro - settledUsd) > 0.01) {
        violations.push({
          rule: 'settlement:usd-vs-micro',
          detail: `settled_usd=${settledUsd} but settled_micro/1e6=${fromMicro.toFixed(2)}`,
          severity: 'block',
        });
      }
    }

    const rawTs = root?.meta?.generated_at ?? root?.meta?.updated_at;
    let sourceTs: string | undefined;
    if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
      sourceTs = new Date(rawTs > 1e12 ? rawTs : rawTs * 1000).toISOString();
    } else if (typeof rawTs === 'string') {
      const asNum = Number(rawTs);
      if (Number.isFinite(asNum) && /^\d+(?:\.\d+)?$/.test(rawTs.trim())) {
        sourceTs = new Date(asNum > 1e12 ? asNum : asNum * 1000).toISOString();
      } else if (Number.isFinite(Date.parse(rawTs))) {
        sourceTs = new Date(Date.parse(rawTs)).toISOString();
      }
    }

    return {
      groups: [
        {
          protocol: 'antseed',
          network: network.map((n) => ({ ...n, sourceTs })),
          violations,
        },
      ],
      sourceTs,
    };
  },
};
