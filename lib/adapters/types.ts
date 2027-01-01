// The adapter contract (plan §7, §9).
//
// Design notes that matter:
//   - One adapter can cover MANY protocols (token, catalog, subnet). That is the whole
//     point of splitting by data CLASS rather than by protocol: three shared adapters
//     cover 18 of 24 protocols, and only tier A/B needs bespoke work.
//   - `fetch` and `normalize` are separate so raw bytes can be stored verbatim and
//     re-normalised later. A normalisation bug must never require re-fetching history.

import type { AdapterClass, DataClass } from '../roster.ts';
import type { FetchResult } from '../http.ts';

export type Unit =
  | 'usd'
  | 'micro_usd'
  | 'tokens'
  | 'count'
  | 'pct'
  | 'ms'
  | 'tokens_per_sec'
  | 'usd_per_1m'
  | 'text'
  | 'boolean';

export type NetworkRow = {
  metric: string;
  value?: number | null;
  valueText?: string | null;
  dataClass: DataClass;
  unit: Unit;
  formula?: string;
  sourceTs?: string;
  /** Optional explicit ISO period_end override (e.g. historical daily backfill). Defaults to run periodEnd. */
  periodEnd?: string;
};

export type ModelRow = {
  modelId: string;
  metric: string;
  value?: number | null;
  valueText?: string | null;
  dataClass: DataClass;
  unit: Unit;
  canonicalId?: string;
  /** Optional explicit ISO period_end override (e.g. historical daily backfill). Defaults to run periodEnd. */
  periodEnd?: string;
};

export type TokenRow = {
  tokenId: string;
  metric: string;
  value: number | null;
  dataClass: DataClass;
  unit: Unit;
  sourceTs?: string;
};

export type Violation = {
  rule: string;
  detail: string;
  severity: 'info' | 'warn' | 'block';
};

/** Rows for one protocol, produced by a (possibly shared) adapter. */
export type ProtocolPayload = {
  protocol: string;
  network?: NetworkRow[];
  models?: ModelRow[];
  tokens?: TokenRow[];
  violations?: Violation[];
};

export type NormalizedResult = {
  groups: ProtocolPayload[];
  /**
   * Timestamp published BY the protocol inside its own payload, if any.
   * Stored as `source_ts`, never used as the idempotency key: the key is the cadence
   * bucket, so a re-run inside the same bucket updates rows instead of appending them.
   */
  sourceTs?: string;
};

export type AdapterContext = {
  now: Date;
  /** Period bucket for idempotency: a re-run inside the same bucket must not duplicate. */
  periodEnd: string;
};

export type Adapter = {
  id: string;
  /** Protocol slug, or '*' for shared adapters that cover many protocols. */
  protocol: string;
  adapterClass: AdapterClass;
  version: string;
  endpoint: string;
  cadenceMinutes: number;
  /** Known limitations, surfaced on /coverage instead of being discovered by users. */
  limitations?: string[];
  fetch: (ctx: AdapterContext) => Promise<{ res: FetchResult; data: unknown }>;
  normalize: (data: unknown, ctx: AdapterContext) => NormalizedResult | Promise<NormalizedResult>;
};

/** Floor `now` to the cadence bucket so repeated runs are idempotent. */
export function bucketPeriod(now: Date, cadenceMinutes: number): string {
  const ms = cadenceMinutes * 60_000;
  return new Date(Math.floor(now.getTime() / ms) * ms).toISOString();
}
