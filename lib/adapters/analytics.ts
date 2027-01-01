// Analytics adapter: Phala's open analytics endpoint.
//
// The richest public TEE dataset in the roster: one 2 MB JSON containing live staking
// (stakers, vault assets, APR), circulation, vault flows, claim history and 705 days of
// daily cloud usage (users, VMs, vCPU). That daily series is why Phala can show a real
// chart while most tier-C protocols can only show a number.
//
// Egress warning: this host is unreachable from RU. Run the snapshotter with
// NODE_USE_ENV_PROXY=1 HTTPS_PROXY=... or deploy where it is reachable.

import { fetchJson } from '../http.ts';
import type { Adapter, NetworkRow, NormalizedResult, Violation } from './types.ts';

type CloudRow = {
  date?: string;
  totalUsers?: number;
  totalVms?: number;
  runningVms?: number;
  totalVcpu?: number;
  runningVcpu?: number;
  activeUsers?: number;
};

type PhalaPayload = {
  generatedAt?: string;
  live?: {
    timestamp?: string | number;
    blockNumber?: number;
    circulation?: number;
    vaultTotalAssets?: number;
    sharePrice?: number;
    apr?: number;
    stakers?: number;
    claims?: number;
  };
  cloud?: CloudRow[];
};

const ENDPOINT = 'https://analytics.phala.network/api/data';

export const phalaAnalyticsAdapter: Adapter = {
  id: 'market:phala-analytics',
  protocol: 'phala',
  adapterClass: 'market',
  version: '1.0.0',
  endpoint: ENDPOINT,
  cadenceMinutes: 30,
  limitations: [
    'Requires egress outside restricted regions; reached via proxy in development.',
    'Publishes VM and user counts, not request counts or USD revenue.',
    'Stake is PHA-denominated; USD conversion is derived at read time, never stored as if observed.',
    'The `live.apr` field has no documented scale; it is published as `staking_apr_reported` with class `claimed`.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<PhalaPayload>(ENDPOINT, { timeoutMs: 90_000, retries: 2 });
    return { res, data };
  },

  normalize(data): NormalizedResult {
    const p = data as PhalaPayload | null;
    if (!p || (!p.live && !p.cloud)) throw new Error('phala: payload has neither live nor cloud — contract changed');

    const network: NetworkRow[] = [];
    const push = (metric: string, value: number | undefined, unit: NetworkRow['unit'], dataClass: NetworkRow['dataClass'], formula?: string) => {
      if (value === undefined || !Number.isFinite(value)) return;
      network.push({ metric, value, unit, dataClass, formula });
    };

    const live = p.live ?? {};
    // NOT active_sellers: stakers hold PHA in the staking vault, which is a different
    // population from inference operators. Publishing them as sellers would make a
    // cross-protocol comparison compare stakers with sellers.
    push('stakers_count', live.stakers, 'count', 'observed');
    push('staked_pha', live.vaultTotalAssets, 'count', 'observed');
    // Deliberately NOT called staking_apr_pct: the payload's `apr` field is undocumented and
    // its scale is ambiguous (0.1229 could be 0.12% or 12.29%). We publish what is reported
    // and let /methodology say the unit is unconfirmed, instead of inventing a percentage.
    push('staking_apr_reported', live.apr, 'pct', 'claimed');
    push('share_price_pha', live.sharePrice, 'count', 'observed');
    push('circulating_pha', live.circulation, 'count', 'observed');

    if (live.vaultTotalAssets !== undefined && live.circulation && live.circulation > 0) {
      push('staked_pct', (live.vaultTotalAssets / live.circulation) * 100, 'pct', 'derived', 'vaultTotalAssets / circulation * 100');
    }

    // Latest daily cloud row = current usage. The series length is itself a coverage fact.
    const cloud = p.cloud ?? [];
    const last = cloud.at(-1);
    if (last) {
      push('cloud_total_users', last.totalUsers, 'count', 'observed');
      push('cloud_active_users', last.activeUsers, 'count', 'observed');
      push('cloud_total_vms', last.totalVms, 'count', 'observed');
      push('cloud_running_vms', last.runningVms, 'count', 'observed');
      push('cloud_total_vcpu', last.totalVcpu, 'count', 'observed');
      push('cloud_running_vcpu', last.runningVcpu, 'count', 'observed');
    }
    push('history_days', cloud.length, 'count', 'observed');

    const violations: Violation[] = [];
    if (cloud.length > 0 && last?.date) {
      const ageDays = (Date.now() - Date.parse(last.date)) / 86_400_000;
      if (ageDays > 3) {
        violations.push({
          rule: 'phala:stale-cloud-series',
          detail: `Latest cloud row is dated ${last.date} (${ageDays.toFixed(1)} days old).`,
          severity: 'warn',
        });
      }
    }

    return {
      groups: [{ protocol: 'phala', network, violations }],
      // The payload carries its own generation time: prefer it over fetched_at.
      sourceTs: p.generatedAt,
    };
  },
};
