// Dolphin AI (dphn.ai / $POD) telemetry adapter.
//
// Open JSON endpoint: https://api.dphn.ai/metrics/network/stats (~160 KB, own `generated_at`).
// Replaces the earlier unverified Cloudflare SPA shell finding and gives Dolphin live GPU,
// model, request, and token-unit telemetry.
//
// Evidence discipline:
//   - Dolphin publishes token/compute `units`, NOT USD settlement volume. `volume_usd` stays absent.
//   - Historical totals include large batch/datagen prefill spikes (e.g. Nov 2026 input:output ratios
//     exceeding 250:1). A daily input:output skew check flags anomalous ratios as a visible violation
//     instead of presenting batch prefill as organic chat demand.
//   - Live supply is tracked honestly as `gpu_allocatable` and `workers_count` (predominantly
//     datacenter GPUs across a small set of daily contributor wallets).

import { fetchJson } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

type DolphinLiveModel = {
  worker_type?: string;
  model?: string;
  workers?: number;
};

type DolphinDailyRow = {
  day?: string;
  requests?: number;
  pod?: string | number;
  contributors?: number;
};

type DolphinUsageDailyRow = {
  day?: string;
  worker_type?: string;
  model?: string;
  requests?: number;
  input_units?: number;
  output_units?: number;
};

type DolphinUsersDailyRow = {
  day?: string;
  users?: number;
};

type DolphinStatsPayload = {
  generated_at?: string;
  live?: {
    workers?: number;
    gpus?: number;
    slots?: number;
    in_use_slots?: number;
    models?: DolphinLiveModel[];
  };
  throughput?: {
    tokens_per_second_5m?: number;
    tokens_per_second_60m?: number;
  };
  totals?: {
    units?: number;
    input_units?: number;
    output_units?: number;
    requests?: number;
    pod?: string | number;
    contributors?: number;
  };
  daily?: DolphinDailyRow[];
  users_daily?: DolphinUsersDailyRow[];
  usage_daily?: DolphinUsageDailyRow[];
};

const ENDPOINT = 'https://api.dphn.ai/metrics/network/stats';

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export const dolphinStatsAdapter: Adapter = {
  id: 'market:dolphin-stats',
  protocol: 'dolphin',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 30,
  limitations: [
    'Publishes token/compute units, requests, and live GPUs/workers — no USD settlement volume or per-token USD list price.',
    'Cumulative token units include historical datagen/batch prefill spikes (input:output ratios > 250:1 in Nov 2026); high daily skew is recorded as a violation.',
    'Daily contributor wallet counts are small and concentrated; workers_count is published separately from verified independent sellers.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<DolphinStatsPayload>(ENDPOINT, { timeoutMs: 45_000, retries: 2 });
    return { res, data };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    const p = data as DolphinStatsPayload | null;
    if (!p || (!p.live && !p.totals)) {
      throw new Error('dolphin/stats: payload has neither live nor totals — contract changed');
    }

    const network: NetworkRow[] = [];
    const models: ModelRow[] = [];
    const violations: Violation[] = [];

    const push = (
      metric: string,
      value: number | undefined,
      unit: NetworkRow['unit'],
      dataClass: NetworkRow['dataClass'] = 'observed',
      formula?: string,
    ) => {
      if (value === undefined) return;
      network.push({ metric, value, unit, dataClass, formula });
    };

    const live = p.live ?? {};
    push('gpu_allocatable', num(live.gpus), 'count');
    push('workers_count', num(live.workers), 'count');
    push('slots_total', num(live.slots), 'count');
    push('slots_in_use', num(live.in_use_slots), 'count');

    const liveModels = Array.isArray(live.models) ? live.models : [];
    const modelWorkers = new Map<string, number>();
    for (const m of liveModels) {
      const id = typeof m.model === 'string' ? m.model.trim() : '';
      if (!id) continue;
      modelWorkers.set(id, (modelWorkers.get(id) ?? 0) + (num(m.workers) ?? 0));
    }
    if (liveModels.length > 0) {
      push('models_count', modelWorkers.size, 'count');
      for (const [modelId, workers] of modelWorkers) {
        models.push({ modelId, metric: 'listed', value: 1, dataClass: 'observed', unit: 'boolean' });
        if (workers > 0) {
          models.push({ modelId, metric: 'providers_count', value: workers, dataClass: 'observed', unit: 'count' });
        }
      }
    }

    push('tokens_per_sec_60m', num(p.throughput?.tokens_per_second_60m), 'tokens_per_sec');

    const totals = p.totals ?? {};
    const totalIn = num(totals.input_units);
    const totalOut = num(totals.output_units);
    const declaredUnits = num(totals.units);
    if (totalIn !== undefined && totalOut !== undefined) {
      const sum = totalIn + totalOut;
      push('tokens_total', sum, 'tokens', 'derived', 'totals.input_units + totals.output_units (lifetime)');
      if (declaredUnits !== undefined && declaredUnits > 0 && Math.abs(declaredUnits - sum) / declaredUnits > 0.01) {
        violations.push({
          rule: 'dolphin:units-sum-mismatch',
          detail: `totals.units (${declaredUnits}) differs from input_units + output_units (${sum}) by >1%.`,
          severity: 'warn',
        });
      }
    } else if (declaredUnits !== undefined) {
      push('tokens_total', declaredUnits, 'tokens', 'observed');
    }

    push('requests_count', num(totals.requests), 'count');
    push('emissions_pod', num(totals.pod), 'count');
    push('contributors_lifetime', num(totals.contributors), 'count');

    // Latest complete UTC day metrics (avoids partial-day distortion).
    const today = utcDay(ctx.now);
    const dailyRows = (p.daily ?? [])
      .filter((r) => typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day))
      .sort((a, b) => (a.day ?? '').localeCompare(b.day ?? ''));
    const latestCompleteDaily = dailyRows.filter((r) => (r.day ?? '') < today).at(-1) ?? dailyRows.at(-1);
    if (latestCompleteDaily) {
      push('requests_24h', num(latestCompleteDaily.requests), 'count');
      push('contributors_daily', num(latestCompleteDaily.contributors), 'count');
    }

    const usageRows = (p.usage_daily ?? []).filter((r) => typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day));
    const usageDays = [...new Set(usageRows.map((r) => r.day!))].sort();
    const completedUsageDays = usageDays.filter((d) => d < today);
    const targetUsageDays = (completedUsageDays.length > 0 ? completedUsageDays : usageDays.slice(-1)).slice(-35);
    const latestUsageDay = targetUsageDays.at(-1);

    for (const day of targetUsageDays) {
      const periodEnd = `${day}T00:00:00.000Z`;
      let dayIn = 0;
      let dayOut = 0;
      const modelDay = new Map<string, { tokens: number; requests: number }>();
      for (const r of usageRows) {
        if (r.day !== day) continue;
        const inp = num(r.input_units) ?? 0;
        const out = num(r.output_units) ?? 0;
        const reqs = num(r.requests) ?? 0;
        dayIn += inp;
        dayOut += out;
        const modelId = typeof r.model === 'string' ? r.model.trim() : '';
        if (modelId && (inp + out > 0 || reqs > 0)) {
          const prev = modelDay.get(modelId) ?? { tokens: 0, requests: 0 };
          prev.tokens += inp + out;
          prev.requests += reqs;
          modelDay.set(modelId, prev);
        }
      }
      for (const [modelId, agg] of modelDay) {
        if (agg.tokens > 0) models.push({ modelId, metric: 'tokens_24h', value: agg.tokens, dataClass: 'derived', unit: 'tokens', periodEnd });
        if (agg.requests > 0) models.push({ modelId, metric: 'requests_24h', value: agg.requests, dataClass: 'observed', unit: 'count', periodEnd });
      }
      if (dayIn + dayOut > 0) {
        network.push(
          {
            metric: 'tokens_24h',
            value: dayIn + dayOut,
            unit: 'tokens',
            dataClass: 'derived',
            formula: `sum(input_units + output_units) on UTC day ${day}`,
            sourceTs: periodEnd,
            periodEnd,
          },
          {
            metric: 'tokens_in_24h',
            value: dayIn,
            unit: 'tokens',
            dataClass: 'derived',
            formula: `sum(input_units) on UTC day ${day}`,
            sourceTs: periodEnd,
            periodEnd,
          },
          {
            metric: 'tokens_out_24h',
            value: dayOut,
            unit: 'tokens',
            dataClass: 'derived',
            formula: `sum(output_units) on UTC day ${day}`,
            sourceTs: periodEnd,
            periodEnd,
          },
        );
        if (day === latestUsageDay && dayOut > 0 && dayIn / dayOut > 25) {
          violations.push({
            rule: 'dolphin:input-output-skew',
            detail: `UTC day ${day} input:output ratio is ${(dayIn / dayOut).toFixed(1)}:1 (${dayIn} in / ${dayOut} out), indicating batch/prefill-heavy traffic rather than symmetric chat.`,
            severity: 'warn',
          });
        }
      }
    }

    const usersRows = (p.users_daily ?? [])
      .filter((r) => typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day))
      .sort((a, b) => (a.day ?? '').localeCompare(b.day ?? ''));
    const latestUsers = usersRows.at(-1);
    if (latestUsers) push('registered_users', num(latestUsers.users), 'count');

    return {
      groups: [{ protocol: 'dolphin', network, models, violations }],
      sourceTs: typeof p.generated_at === 'string' ? p.generated_at : undefined,
    };
  },
};
