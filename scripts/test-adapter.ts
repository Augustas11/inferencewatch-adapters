// CLI harness for validating and live-testing inference.watch adapters.
//
// Usage:
//   npm run test:adapter -- --offline               # Validate all 74 adapters & 55 protocols offline (CI)
//   npm run test:adapter -- --list                  # Print all registered adapter IDs and protocols
//   npm run test:adapter -- venice                  # Run all adapters matching "venice" live
//   npm run test:adapter -- --only=subnet:taostats  # Run one exact adapter ID live

import { ADAPTERS } from '../lib/adapters/registry.ts';
import { bucketPeriod, type Adapter, type NormalizedResult } from '../lib/adapters/types.ts';
import { PROTOCOLS, computeTier } from '../lib/roster.ts';
import { computeRosette } from '../lib/rosette.ts';
import { getTokenAccrual } from '../lib/token-accrual.ts';

const VALID_DATA_CLASSES = new Set(['observed', 'derived', 'claimed']);
const VALID_UNITS = new Set([
  'usd',
  'micro_usd',
  'tokens',
  'count',
  'pct',
  'ms',
  'tokens_per_sec',
  'usd_per_1m',
  'text',
  'boolean',
]);

function validateOffline(): void {
  const seenSlugs = new Set<string>();
  const seenAdapters = new Set<string>();
  const errors: string[] = [];

  for (const p of PROTOCOLS) {
    if (!/^[a-z0-9-]+$/.test(p.slug)) errors.push(`invalid slug: ${p.slug}`);
    if (seenSlugs.has(p.slug)) errors.push(`duplicate protocol slug: ${p.slug}`);
    seenSlugs.add(p.slug);
    const tier = computeTier(p);
    const rosette = computeRosette(p);
    if (!tier) errors.push(`missing tier for ${p.slug}`);
    if (rosette.slices.length !== 5) errors.push(`rosette for ${p.slug} must have 5 slices`);
    getTokenAccrual(p.slug, p.token?.symbol);
  }

  for (const a of ADAPTERS) {
    if (seenAdapters.has(a.id)) errors.push(`duplicate adapter id: ${a.id}`);
    seenAdapters.add(a.id);
    if (a.protocol !== '*' && !seenSlugs.has(a.protocol)) {
      errors.push(`adapter ${a.id} references unknown protocol "${a.protocol}"`);
    }
    if (!Number.isFinite(a.cadenceMinutes) || a.cadenceMinutes <= 0) {
      errors.push(`adapter ${a.id} has invalid cadenceMinutes`);
    }
  }

  if (errors.length > 0) {
    console.error('Offline schema validation FAILED:');
    for (const e of errors) console.error('  -', e);
    process.exit(1);
  }

  console.log(
    `test:adapter --offline PASS (${ADAPTERS.length} adapters, ${PROTOCOLS.length} protocols, 5-axis rosette & accrual profiles valid)`,
  );
}

function validateNormalized(adapter: Adapter, norm: NormalizedResult): string[] {
  const errors: string[] = [];
  if (!Array.isArray(norm.groups)) {
    errors.push(`${adapter.id}: normalize() must return { groups: [...] }`);
    return errors;
  }
  const knownSlugs = new Set(PROTOCOLS.map((p) => p.slug));
  for (const g of norm.groups) {
    if (!knownSlugs.has(g.protocol)) {
      errors.push(`${adapter.id}: unknown protocol slug "${g.protocol}" in group`);
    }
    for (const row of g.network ?? []) {
      if (!VALID_DATA_CLASSES.has(row.dataClass)) errors.push(`${adapter.id}: bad dataClass ${row.dataClass}`);
      if (!VALID_UNITS.has(row.unit)) errors.push(`${adapter.id}: bad unit ${row.unit}`);
      if (row.value !== undefined && row.value !== null && !Number.isFinite(row.value)) {
        errors.push(`${adapter.id}: non-finite network metric ${row.metric}`);
      }
    }
    for (const row of g.models ?? []) {
      if (!row.modelId) errors.push(`${adapter.id}: empty modelId`);
      if (!VALID_DATA_CLASSES.has(row.dataClass)) errors.push(`${adapter.id}: bad model dataClass ${row.dataClass}`);
      if (!VALID_UNITS.has(row.unit)) errors.push(`${adapter.id}: bad model unit ${row.unit}`);
    }
  }
  return errors;
}

async function runLive(selected: readonly Adapter[]): Promise<void> {
  if (selected.length === 0) {
    console.error('No matching adapters found. Run with --list to see available IDs.');
    process.exit(1);
  }
  let failed = 0;
  for (const adapter of selected) {
    const now = new Date();
    const ctx = { now, periodEnd: bucketPeriod(now, adapter.cadenceMinutes) };
    const started = Date.now();
    try {
      const { res, data } = await adapter.fetch(ctx);
      if (!res.ok) {
        console.error(`FAIL ${adapter.id} (${res.status ?? 'ERR'}, ${res.durationMs}ms): ${res.error}`);
        failed += 1;
        continue;
      }
      const norm = await adapter.normalize(data, ctx);
      const schemaErrors = validateNormalized(adapter, norm);
      if (schemaErrors.length > 0) {
        console.error(`FAIL ${adapter.id} schema:`, schemaErrors.join('; '));
        failed += 1;
        continue;
      }
      let netCount = 0;
      let modelCount = 0;
      let tokCount = 0;
      for (const g of norm.groups) {
        netCount += g.network?.length ?? 0;
        modelCount += g.models?.length ?? 0;
        tokCount += g.tokens?.length ?? 0;
      }
      console.log(
        `OK   ${adapter.id.padEnd(32)} ${String(res.status ?? 200).padEnd(4)} ${String(Date.now() - started).padStart(5)}ms  groups=${norm.groups.length} net=${netCount} models=${modelCount} tokens=${tokCount}`,
      );
    } catch (err) {
      console.error(`FAIL ${adapter.id}: ${err instanceof Error ? err.message : String(err)}`);
      failed += 1;
    }
  }
  if (failed > 0) process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--offline') || args.length === 0) {
    validateOffline();
    return;
  }
  if (args.includes('--list')) {
    for (const a of ADAPTERS) {
      console.log(`${a.id.padEnd(34)} ${a.adapterClass.padEnd(11)} ${a.protocol.padEnd(20)} ${a.endpoint}`);
    }
    console.log(`\nTotal: ${ADAPTERS.length} adapters covering ${PROTOCOLS.length} protocols.`);
    return;
  }
  const onlyArg = args.find((a) => a.startsWith('--only='))?.slice('--only='.length);
  if (onlyArg) {
    await runLive(ADAPTERS.filter((a) => a.id === onlyArg));
    return;
  }
  const needle = args[0]!.toLowerCase();
  const matched = ADAPTERS.filter(
    (a) => a.id.toLowerCase().includes(needle) || a.protocol.toLowerCase().includes(needle),
  );
  await runLive(matched);
}

await main();
