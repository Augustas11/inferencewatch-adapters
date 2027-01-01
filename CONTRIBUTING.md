# Contributing to inference.watch Adapters

We welcome PRs from protocol teams, independent researchers, and community developers to add decentralized AI networks or upgrade existing protocols from **Stage 0 / Stage 1** to **Stage 2 — Verifiable Market**.

## Core Rules (Read First)

1. **Keyless & read-only:** Every adapter must query public, unauthenticated HTTPS endpoints or public L1/L2 RPCs. No API keys, no browser scraping with cookies, no `process.env`.
2. **Unknown is never zero:** If a network does not publish buyer USD spend, prompt-cache split, or direct traffic outside OpenRouter, omit the metric (`null` / `absent` / `unverified`) rather than inventing or zero-filling it.
3. **Zero external dependencies:** Adapters run directly on Node.js `>= 22.18` with strict `erasableSyntaxOnly` TypeScript. Only import `./*.ts`, `../http.ts`, or `../roster.ts`.
4. **Never conflate definitions:**
   - Raw tokens (including prompt-cache prefill) != uncached tokens
   - Token emissions / free promo credits != buyer-paid USD spend
   - OpenRouter routing slice != full direct API volume

## 5-Minute Adapter PR Guide

### 1. Run existing checks
```bash
git clone https://github.com/theYahia/inferencewatch-adapters.git
cd inferencewatch-adapters
npm install
npm run check
```

### 2. Test an existing adapter live
```bash
npm run test:adapter -- venice
npm run test:adapter -- --only=subnet:taostats
```

### 3. Add or upgrade an adapter
- Add or update your protocol entry in `lib/roster.ts` (including exact `sources` evidence and honest `coverage` entries).
- Implement or update your adapter in `lib/adapters/<name>.ts` using `fetchJson` / `fetchRaw` from `../http.ts`, and register it in `lib/adapters/registry.ts`.
- If the network has a live token, document its verified value-capture mechanics in `lib/token-accrual.ts`.
- Run:
  ```bash
  npm run check
  npm run test:adapter -- <your-slug>
  ```
- Open a PR using the PR template and paste your live `test:adapter` output.

## Recommended Stage 2 Telemetry JSON Format

If your protocol does not yet expose a public stats endpoint, implement a read-only JSON endpoint matching [`specs/telemetry-v1.schema.json`](./specs/telemetry-v1.schema.json) with an explicit UTC `generated_at` timestamp and `24h_utc_completed` window. Once live, open a PR or [Telemetry Upgrade Issue](https://github.com/theYahia/inferencewatch-adapters/issues/new?template=telemetry-upgrade.yml).

## Live Embed Badges for Your README

Every tracked protocol automatically gets live cached SVG badges:
- Pill: `https://inference.watch/badge/<slug>.svg`
- Card (`380x112`): `https://inference.watch/badge/<slug>.svg?style=card`
