// Engy (Bittensor SN53) daily token usage adapter (`https://engy.ai/usage`).
//
// Parses the server-rendered HTML table titled "Tokens per UTC day by model, last 30 days".
// Skips the in-progress "(so far)" UTC row and verifies per-model sum against the Total column.

import { fetchRaw } from '../http.ts';
import type { Adapter, AdapterContext, ModelRow, NetworkRow, NormalizedResult, Violation } from './types.ts';

const ENDPOINT = 'https://engy.ai/usage';
const USER_AGENT = 'Mozilla/5.0 (compatible; inference.watch/0.1; +https://inference.watch)';

export type EngyParsedUsage = {
  readonly updatedAt: string | null;
  readonly modelCols: readonly string[];
  readonly rows: readonly {
    readonly day: string;
    readonly total: number;
    readonly byModel: Readonly<Record<string, number>>;
  }[];
};

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}

function parseIntCell(raw: string): number {
  const digits = stripHtml(raw).replace(/[^0-9]/g, '');
  if (!digits) return 0;
  const n = Number(digits);
  return Number.isFinite(n) ? n : 0;
}

export function extractEngyUsageHtml(html: string): EngyParsedUsage {
  const updatedMatch = /Last updated\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+UTC/i.exec(html);
  const updatedAt = updatedMatch ? `${updatedMatch[1]}T${updatedMatch[2]}:00.000Z` : null;

  const tableMatch = /<table[^>]*>[\s\S]*?<caption[^>]*>[\s\S]*?Tokens per UTC day by model[\s\S]*?<\/caption>[\s\S]*?<\/table>/i.exec(
    html,
  );
  if (!tableMatch) {
    throw new Error('engy/usage: "Tokens per UTC day by model" table not found — contract changed');
  }
  const tableHtml = tableMatch[0];

  const theadMatch = /<thead[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
  if (!theadMatch) throw new Error('engy/usage: missing <thead>');
  const headers = [...theadMatch[1]!.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => stripHtml(m[1] ?? ''));
  if (headers.length < 3) throw new Error('engy/usage: expected Date + model columns + Total');

  const totalColIdx = headers.findIndex((h) => /^total$/i.test(h));
  const modelHeaders = headers.slice(1, totalColIdx >= 0 ? totalColIdx : headers.length - 1);

  const tbodyMatch = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableHtml);
  if (!tbodyMatch) throw new Error('engy/usage: missing <tbody>');

  const rows: Array<{ day: string; total: number; byModel: Record<string, number> }> = [];
  for (const trMatch of tbodyMatch[1]!.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tr = trMatch[1] ?? '';
    const thMatch = /<th[^>]*>([\s\S]*?)<\/th>/i.exec(tr);
    const dayLabel = stripHtml(thMatch?.[1] ?? '');
    if (!dayLabel || /\(so far\)/i.test(dayLabel)) continue;
    const dayMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(dayLabel);
    if (!dayMatch) continue;
    const day = dayMatch[1]!;

    const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => parseIntCell(m[1] ?? ''));
    if (tds.length < modelHeaders.length) continue;

    const byModel: Record<string, number> = {};
    let sumModels = 0;
    for (let i = 0; i < modelHeaders.length; i += 1) {
      const colName = modelHeaders[i]!;
      const val = tds[i] ?? 0;
      if (val > 0) {
        byModel[colName] = val;
        sumModels += val;
      }
    }
    const declaredTotal = totalColIdx >= 1 ? (tds[totalColIdx - 1] ?? sumModels) : (tds[tds.length - 1] ?? sumModels);
    rows.push({ day, total: declaredTotal, byModel });
  }

  return { updatedAt, modelCols: modelHeaders, rows };
}

export const engyUsageAdapter: Adapter = {
  id: 'market:engy-usage',
  protocol: 'engy',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 120,
  limitations: [
    'Reads completed UTC daily per-model token counts from engy.ai/usage SSR table.',
    'Skips the in-progress "(so far)" UTC day row and checks sum(models) against the Total column.',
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
    const parsed = typeof data === 'string' ? extractEngyUsageHtml(data) : (data as EngyParsedUsage);
    const todayUtc = ctx.now.toISOString().slice(0, 10);
    const completed = parsed.rows.filter((r) => r.day < todayUtc).sort((a, b) => a.day.localeCompare(b.day));
    if (completed.length === 0) {
      throw new Error('engy/usage: zero completed UTC day rows parsed');
    }

    const network: NetworkRow[] = [];
    const models: ModelRow[] = [];
    const violations: Violation[] = [];
    let sum30d = 0;
    let latestPeriodEnd: string | undefined;

    for (const row of completed) {
      const periodEnd = `${row.day}T00:00:00.000Z`;
      const modelSum = Object.values(row.byModel).reduce((acc, v) => acc + v, 0);
      if (row.total > 0 && Math.abs(modelSum - row.total) / row.total > 0.001) {
        violations.push({
          rule: 'engy:total-mismatch',
          detail: `UTC ${row.day}: sum(models)=${modelSum} differs from declared Total=${row.total} by >0.1%.`,
          severity: 'warn',
        });
      }
      if (row.total > 0) {
        sum30d += row.total;
        network.push({
          metric: 'tokens_24h',
          value: row.total,
          unit: 'tokens',
          dataClass: 'observed',
          sourceTs: parsed.updatedAt ?? periodEnd,
          periodEnd,
        });
        latestPeriodEnd = periodEnd;
      }
      for (const [modelId, count] of Object.entries(row.byModel)) {
        if (count <= 0 || /^total$/i.test(modelId)) continue;
        models.push({
          modelId,
          metric: 'tokens_24h',
          value: count,
          dataClass: 'observed',
          unit: 'tokens',
          periodEnd,
        });
      }
    }

    if (sum30d > 0) {
      network.push({
        metric: 'tokens_total',
        value: sum30d,
        unit: 'tokens',
        dataClass: 'derived',
        formula: `sum(tokens_24h) across ${completed.length} completed UTC days from engy.ai/usage`,
        ...(parsed.updatedAt ? { sourceTs: parsed.updatedAt } : {}),
      });
    }

    return {
      groups: [{ protocol: 'engy', network, models, violations }],
      sourceTs: parsed.updatedAt ?? latestPeriodEnd,
    };
  },
};
