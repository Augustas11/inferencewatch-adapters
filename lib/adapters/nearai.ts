// NEAR AI native telemetry adapter (`https://near.ai/stats`).
//
// Parses the Next.js RSC embedded payload containing `weekly`, `daily` (225+ UTC days split into
// TEE vs standard tokens), and per-model daily `series` — zero headless browser, zero API key.

import { fetchRaw } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult } from './types.ts';

const ENDPOINT = 'https://near.ai/stats';
const USER_AGENT = 'Mozilla/5.0 (compatible; inference.watch/0.1; +https://inference.watch)';
const MAX_DAYS = 35;

export type NearStatsPayload = {
  weekly: { cum_tokens: number; weeks: string[]; tokens: number[] };
  daily: { start: string; end: string; total: number[]; tee: number[]; std: number[] };
  models: { models: string[]; tee: boolean[]; series: number[][] };
};

function sliceBalancedObject(text: string, openIndex: number): string | null {
  if (text[openIndex] !== '{') return null;
  const limit = Math.min(text.length, openIndex + 2_000_000);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < limit; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  return null;
}

function addUtcDays(isoDay: string, offset: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00.000Z`);
  return new Date(ms + offset * 86_400_000).toISOString().slice(0, 10);
}

export function extractNearStatsPayload(html: string): NearStatsPayload {
  const unescaped = html.replace(/\\"/g, '"');
  const marker = '{"weekly":{"cum_tokens":';
  const idx = unescaped.indexOf(marker);
  if (idx === -1) {
    throw new Error('nearai/stats: embedded weekly/daily RSC payload not found — contract changed');
  }
  const slice = sliceBalancedObject(unescaped, idx);
  if (!slice) {
    throw new Error('nearai/stats: unbalanced JSON object around weekly payload');
  }
  const parsed = JSON.parse(slice) as Partial<NearStatsPayload>;
  if (
    !parsed.weekly ||
    !parsed.daily ||
    !parsed.models ||
    !Array.isArray(parsed.daily.total) ||
    !Array.isArray(parsed.models.models) ||
    !Array.isArray(parsed.models.series)
  ) {
    throw new Error('nearai/stats: parsed payload missing required weekly/daily/models arrays');
  }
  if (parsed.models.series.length > 0 && parsed.models.series[0]?.length !== parsed.daily.total.length) {
    throw new Error(
      `nearai/stats: daily length (${parsed.daily.total.length}) != model series length (${parsed.models.series[0]?.length})`,
    );
  }
  return parsed as NearStatsPayload;
}

export const nearaiStatsAdapter: Adapter = {
  id: 'market:nearai-stats',
  protocol: 'nearai',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 120,
  limitations: [
    'Reads first-party native daily/cumulative token telemetry and TEE split from near.ai/stats RSC payload.',
    'Skips synthetic "Other" bucket from model_metrics while preserving it in daily network totals.',
  ],

  async fetch() {
    const res = await fetchRaw(ENDPOINT, {
      timeoutMs: 45_000,
      retries: 2,
      accept: 'text/html',
      headers: { 'user-agent': USER_AGENT },
    });
    return { res, data: res.ok ? res.body : null };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    const payload = typeof data === 'string' ? extractNearStatsPayload(data) : (data as NearStatsPayload);
    const todayUtc = ctx.now.toISOString().slice(0, 10);
    const { start, total, tee, std } = payload.daily;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      throw new Error(`nearai/stats: invalid daily.start ${start}`);
    }

    const validIndices: number[] = [];
    for (let i = 0; i < total.length; i += 1) {
      const day = addUtcDays(start, i);
      if (day < todayUtc) validIndices.push(i);
    }
    const selectedIndices = (validIndices.length > 0 ? validIndices : total.map((_, i) => i)).slice(-MAX_DAYS);

    const network: NetworkRow[] = [];
    const models: ModelRow[] = [];
    let latestPeriodEnd: string | undefined;

    for (const idx of selectedIndices) {
      const day = addUtcDays(start, idx);
      const periodEnd = `${day}T00:00:00.000Z`;
      const dayTotal = total[idx];
      const dayTee = tee[idx];
      const dayStd = std[idx];

      if (typeof dayTotal === 'number' && Number.isFinite(dayTotal) && dayTotal > 0) {
        network.push({
          metric: 'tokens_24h',
          value: dayTotal,
          unit: 'tokens',
          dataClass: 'observed',
          sourceTs: periodEnd,
          periodEnd,
        });
        latestPeriodEnd = periodEnd;
      }
      if (typeof dayTee === 'number' && Number.isFinite(dayTee) && dayTee >= 0) {
        network.push({
          metric: 'tokens_tee_24h',
          value: dayTee,
          unit: 'tokens',
          dataClass: 'observed',
          sourceTs: periodEnd,
          periodEnd,
        });
        if (typeof dayTotal === 'number' && dayTotal > 0) {
          network.push({
            metric: 'tee_share_pct',
            value: (dayTee / dayTotal) * 100,
            unit: 'pct',
            dataClass: 'derived',
            formula: 'daily.tee / daily.total * 100',
            sourceTs: periodEnd,
            periodEnd,
          });
        }
      }
      if (typeof dayStd === 'number' && Number.isFinite(dayStd) && dayStd >= 0) {
        network.push({
          metric: 'tokens_std_24h',
          value: dayStd,
          unit: 'tokens',
          dataClass: 'observed',
          sourceTs: periodEnd,
          periodEnd,
        });
      }

      for (let mIdx = 0; mIdx < payload.models.models.length; mIdx += 1) {
        const modelId = (payload.models.models[mIdx] ?? '').trim();
        if (!modelId || /^others?$/i.test(modelId)) continue;
        const val = payload.models.series[mIdx]?.[idx];
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
          models.push({
            modelId,
            metric: 'tokens_24h',
            value: val,
            dataClass: 'observed',
            unit: 'tokens',
            periodEnd,
          });
        }
      }
    }

    // Emit TEE claims once on the latest period per named model.
    for (let mIdx = 0; mIdx < payload.models.models.length; mIdx += 1) {
      const modelId = (payload.models.models[mIdx] ?? '').trim();
      if (!modelId || /^others?$/i.test(modelId)) continue;
      const isTee = payload.models.tee[mIdx];
      if (typeof isTee === 'boolean') {
        models.push({
          modelId,
          metric: 'is_tee',
          value: isTee ? 1 : 0,
          dataClass: 'claimed',
          unit: 'boolean',
          ...(latestPeriodEnd ? { periodEnd: latestPeriodEnd } : {}),
        });
      }
    }

    if (typeof payload.weekly.cum_tokens === 'number' && Number.isFinite(payload.weekly.cum_tokens) && payload.weekly.cum_tokens > 0) {
      network.push({
        metric: 'tokens_total',
        value: payload.weekly.cum_tokens,
        unit: 'tokens',
        dataClass: 'observed',
        ...(latestPeriodEnd ? { sourceTs: latestPeriodEnd } : {}),
      });
    }

    return {
      groups: [{ protocol: 'nearai', network, models }],
      ...(latestPeriodEnd ? { sourceTs: latestPeriodEnd } : {}),
    };
  },
};
