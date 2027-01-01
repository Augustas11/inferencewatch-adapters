// Deterministic L2BEAT-style 5-Axis Verifiability Rosette & Stage (0/1/2) rubric.
//
// Zero subjective overrides: every slice colour and stage is computed strictly from
// lib/roster.ts declarations, live model TEE counts, and active SQLite violations.
//
// Axes:
//   1. Settlement  — public USD settlement / metered usage
//   2. Pricing     — public per-1M model prices or machine-readable catalogue
//   3. Hardware    — TEE / verifiable execution claims vs. proof gaps (neutral for non-TEE)
//   4. Integrity   — active data-quality / wash / truncation / proxy violations
//   5. Open API    — keyless machine-readable JSON + own timestamps

import type { Protocol } from './roster.ts';

export type RosetteAxisId = 'settlement' | 'pricing' | 'hardware' | 'integrity' | 'openApi';
export type RosetteLevel = 'green' | 'amber' | 'red' | 'neutral';
export type VerifiabilityStage = 0 | 1 | 2;

export type RosetteSlice = {
  readonly id: RosetteAxisId;
  readonly label: string;
  readonly level: RosetteLevel;
  readonly detail: string;
};

export type ProtocolRosette = {
  readonly protocol: string;
  readonly stage: VerifiabilityStage;
  readonly stageLabel: string;
  readonly slices: readonly RosetteSlice[];
  readonly nextStageSteps: readonly string[];
};

export type RosetteContext = {
  readonly teeModelCount?: number;
  readonly violationRules?: readonly { readonly rule: string; readonly severity: string }[];
};

export const ROSETTE_COLORS: Readonly<Record<RosetteLevel, string>> = {
  green: '#22c55e',
  amber: '#f59e0b',
  red: '#ef4444',
  neutral: '#64748b',
};

const STAGE_LABELS: Readonly<Record<VerifiabilityStage, string>> = {
  0: 'Stage 0 — Opaque / Early',
  1: 'Stage 1 — Metered Telemetry',
  2: 'Stage 2 — Verifiable Market',
};

export function computeRosette(protocol: Protocol, ctx: RosetteContext = {}): ProtocolRosette {
  const has = (metric: keyof Protocol['coverage']): boolean => {
    const entry = protocol.coverage[metric];
    return (entry?.status === 'observed' || entry?.status === 'derived') && entry?.class !== 'claimed';
  };
  const violations = ctx.violationRules ?? [];
  const teeCount = ctx.teeModelCount ?? 0;

  // 1. Settlement
  let settlement: RosetteSlice;
  if (has('volume_usd') || has('settles_count')) {
    settlement = {
      id: 'settlement',
      label: 'Settlement',
      level: 'green',
      detail: 'Public USD settlement or settle-count telemetry is observed.',
    };
  } else if (has('tokens_24h') || has('tokens_total') || has('fees_usd') || has('staked_usd') || has('tokens_24h_openrouter')) {
    settlement = {
      id: 'settlement',
      label: 'Settlement',
      level: 'amber',
      detail: 'Usage tokens, fees, or staking are public, but USD inference settlement is absent.',
    };
  } else {
    settlement = {
      id: 'settlement',
      label: 'Settlement',
      level: 'red',
      detail: 'No public settlement, fee, or token-throughput telemetry.',
    };
  }

  // 2. Pricing
  let pricing: RosetteSlice;
  if (has('price_in_per_1m') && has('price_out_per_1m')) {
    pricing = {
      id: 'pricing',
      label: 'Pricing',
      level: 'green',
      detail: 'Public per-1M input and output USD model prices are observed.',
    };
  } else if (has('models_count') || has('gpu_allocatable') || has('offers_count')) {
    pricing = {
      id: 'pricing',
      label: 'Pricing',
      level: 'amber',
      detail: 'Model catalog or GPU fleet is public, but per-1M token prices are absent or key-gated.',
    };
  } else {
    pricing = {
      id: 'pricing',
      label: 'Pricing',
      level: 'red',
      detail: 'No public machine-readable model catalog or pricing API.',
    };
  }

  // 3. Hardware / TEE
  const hasTeeProofGap = violations.some((v) => v.rule.includes('tee-proofs-unavailable'));
  let hardware: RosetteSlice;
  if (hasTeeProofGap) {
    hardware = {
      id: 'hardware',
      label: 'Hardware / TEE',
      level: 'red',
      detail: 'Catalog claims TEE attestation, but live stats report cryptographic proofs unavailable.',
    };
  } else if (teeCount > 0 && !protocol.web2Benchmark) {
    hardware = {
      id: 'hardware',
      label: 'Hardware / TEE',
      level: 'green',
      detail: `${teeCount} TEE-flagged model${teeCount === 1 ? '' : 's'} with no proof contradiction.`,
    };
  } else if (protocol.family === 'tee') {
    hardware = {
      id: 'hardware',
      label: 'Hardware / TEE',
      level: 'amber',
      detail: 'Confidential/TEE architecture declared, but per-model attestation proofs are not independently verified.',
    };
  } else {
    hardware = {
      id: 'hardware',
      label: 'Hardware / TEE',
      level: 'neutral',
      detail: 'Non-TEE routing or open GPU compute; confidential enclave guarantees not claimed.',
    };
  }

  // 4. Integrity (violations, truncation, skew, channel dependence)
  const hasBlock = violations.some((v) => v.severity === 'block');
  const hasSevereWarn = violations.some((v) =>
    v.rule.includes('skew') || v.rule.includes('web2-proxy') || v.rule.includes('tee-proofs-unavailable'),
  );
  const hasWarn = violations.length > 0;
  const orOnly = has('tokens_24h_openrouter') && !has('tokens_24h') && !has('tokens_total') && !has('volume_usd');

  let integrity: RosetteSlice;
  if (protocol.web2Benchmark) {
    integrity = {
      id: 'integrity',
      label: 'Integrity',
      level: 'amber',
      detail: 'Managed Web2 cloud benchmark; excluded from decentralized network totals.',
    };
  } else if (hasBlock || hasSevereWarn) {
    integrity = {
      id: 'integrity',
      label: 'Integrity',
      level: 'red',
      detail: `Active data-integrity flag (${violations.map((v) => v.rule).slice(0, 2).join(', ')}).`,
    };
  } else if (hasWarn || orOnly) {
    integrity = {
      id: 'integrity',
      label: 'Integrity',
      level: 'amber',
      detail: hasWarn
        ? `Recorded data caution (${violations.map((v) => v.rule).slice(0, 2).join(', ')}).`
        : 'Token telemetry observed via OpenRouter channel only; direct traffic unverified.',
    };
  } else if (settlement.level === 'red' && pricing.level === 'red') {
    integrity = {
      id: 'integrity',
      label: 'Integrity',
      level: 'neutral',
      detail: 'Insufficient public telemetry to audit supply or demand integrity.',
    };
  } else {
    integrity = {
      id: 'integrity',
      label: 'Integrity',
      level: 'green',
      detail: 'Native public telemetry with zero active data-quality violations.',
    };
  }

  // 5. Open API
  const jsonSources = protocol.sources.filter((s) => s.probe === 'json');
  const timestampedJson = jsonSources.some((s) => s.ownTimestamp);
  const anyReadable = jsonSources.length > 0 || protocol.sources.some((s) => s.probe === 'html' && (has('models_count') || has('tokens_24h') || has('tokens_24h_openrouter')));

  let openApi: RosetteSlice;
  if (timestampedJson) {
    openApi = {
      id: 'openApi',
      label: 'Open API',
      level: 'green',
      detail: 'Unauthenticated JSON endpoint with source-published timestamps.',
    };
  } else if (jsonSources.length > 0 || anyReadable) {
    openApi = {
      id: 'openApi',
      label: 'Open API',
      level: 'amber',
      detail: jsonSources.length > 0
        ? 'Unauthenticated JSON endpoint available, but lacks own source timestamp.'
        : 'Readable via public HTML/OpenRouter only; no keyless first-party JSON stats API.',
    };
  } else {
    openApi = {
      id: 'openApi',
      label: 'Open API',
      level: 'red',
      detail: 'No keyless machine-readable API endpoint verified.',
    };
  }

  const slices: RosetteSlice[] = [settlement, pricing, hardware, integrity, openApi];
  const greenCount = slices.filter((s) => s.level === 'green').length;
  const redCount = slices.filter((s) => s.level === 'red').length;

  let stage: VerifiabilityStage = 0;
  if (greenCount >= 3 && redCount === 0 && settlement.level === 'green' && openApi.level !== 'red' && integrity.level !== 'red') {
    stage = 2;
  } else if ((greenCount >= 2 || (greenCount >= 1 && slices.filter((s) => s.level === 'amber').length >= 2)) && openApi.level !== 'red' && !(settlement.level === 'red' && pricing.level === 'red')) {
    stage = 1;
  }

  const nextStageSteps: string[] = [];
  if (stage < 2) {
    if (settlement.level !== 'green') {
      nextStageSteps.push('Publish unauthenticated JSON settlement volume (USD) or settle counts with explicit UTC window.');
    }
    if (pricing.level !== 'green') {
      nextStageSteps.push('Expose keyless /v1/models JSON with per-1M input and output USD pricing.');
    }
    if (openApi.level !== 'green') {
      nextStageSteps.push('Include ISO-8601 source timestamps (generated_at / updated_at) on public JSON telemetry endpoints.');
    }
    if (integrity.level === 'red' || integrity.level === 'amber') {
      nextStageSteps.push('Resolve open data-integrity flags (untruncated provider arrays, native first-party token feeds, or verifiable TEE proofs).');
    }
  }

  return {
    protocol: protocol.slug,
    stage,
    stageLabel: STAGE_LABELS[stage],
    slices,
    nextStageSteps,
  };
}
