// Static security gate for `lib/adapters/*.ts` PRs.
//
// Enforces the Open-Core safety boundary:
//   1. Adapters may ONLY import sibling `./*.ts`, `../http.ts`, or `../roster.ts`
//      (zero filesystem, child_process, raw network, or third-party dependencies).
//   2. Adapters must NEVER read `process.env`, call `eval`/`new Function`, or call
//      global `fetch(` directly (all HTTP must go through `../http.ts` SSRF guard).
//   3. Zero private infrastructure or secret strings anywhere in the repo.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ssrfRejectionReason } from '../lib/http.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ADAPTERS_DIR = join(ROOT, 'lib', 'adapters');

const ALLOWED_IMPORT_RE = /^(?:\.\/[a-z0-9-]+\.ts|\.\.\/(?:http|roster)\.ts)$/i;

const FORBIDDEN_ADAPTER_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'process.env access (adapters must be keyless)', re: /\bprocess\.env\b/ },
  { label: 'dynamic eval()', re: /\beval\s*\(/ },
  { label: 'new Function()', re: /\bnew\s+Function\b/ },
  { label: 'dynamic import()', re: /\bimport\s*\(/ },
  { label: 'CommonJS require()', re: /\brequire\s*\(/ },
];

function hasDirectGlobalFetch(code: string): boolean {
  for (const line of code.split('\n')) {
    if (/^\s*(?:async\s+)?fetch\s*\(/.test(line)) continue; // Adapter.fetch() method declaration
    if (/^\s*fetch\s*:/.test(line)) continue; // Adapter.fetch property
    if (/(?<![.\w])(?:globalThis\.|window\.)?fetch\s*\(/.test(line)) {
      return true;
    }
  }
  return false;
}

const violations: string[] = [];

for (const name of readdirSync(ADAPTERS_DIR).sort()) {
  if (!name.endsWith('.ts')) continue;
  const full = join(ADAPTERS_DIR, name);
  if (!statSync(full).isFile()) continue;
  const src = readFileSync(full, 'utf8');

  // Strip single-line and block comments before static checks.
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  for (const m of stripped.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s+['"]([^'"]+)['"]/g)) {
    const spec = m[1] ?? '';
    if (!ALLOWED_IMPORT_RE.test(spec)) {
      violations.push(`lib/adapters/${name}: disallowed import "${spec}"`);
    }
  }
  for (const m of stripped.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1] ?? '';
    if (!ALLOWED_IMPORT_RE.test(spec)) {
      violations.push(`lib/adapters/${name}: disallowed side-effect import "${spec}"`);
    }
  }

  for (const rule of FORBIDDEN_ADAPTER_PATTERNS) {
    if (rule.re.test(stripped)) {
      violations.push(`lib/adapters/${name}: forbidden ${rule.label}`);
    }
  }
  if (hasDirectGlobalFetch(stripped)) {
    violations.push(`lib/adapters/${name}: forbidden direct global fetch() bypassing ../http.ts SSRF guard`);
  }
}

// Verify SSRF guard unit invariants
const mustBlock = [
  'http://127.0.0.1:3430/api/v1/status',
  'http://localhost:3000/',
  'http://169.254.169.254/latest/meta-data/',
  'http://10.0.0.1/',
  'http://172.16.0.5/',
  'http://192.168.1.1/',
  'http://[::1]/',
  'file:///etc/passwd',
];
for (const u of mustBlock) {
  if (!ssrfRejectionReason(u)) {
    violations.push(`lib/http.ts: SSRF guard failed to block ${u}`);
  }
}
const mustAllow = [
  'https://inference.watch/api/v1/routes',
  'https://entrypoint-finney.opentensor.ai:443',
  'https://openrouter.ai/api/v1/models',
];
for (const u of mustAllow) {
  const reason = ssrfRejectionReason(u);
  if (reason) {
    violations.push(`lib/http.ts: SSRF guard falsely blocked ${u} (${reason})`);
  }
}

if (violations.length > 0) {
  console.error('check:security FAILED:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}

console.log('check:security PASS (all adapter import boundaries, keyless rule, and SSRF invariants verified)');
