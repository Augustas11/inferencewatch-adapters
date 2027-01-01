# inference.watch Adapters

Open-source, zero-dependency **keyless telemetry adapters**, **55-network verifiability roster**, **open telemetry schema**, and **standalone MCP server** powering [**inference.watch**](https://inference.watch) — the neutral market-intelligence observatory for decentralized AI inference.

[![inference.watch live telemetry for AntSeed](https://inference.watch/badge/antseed.svg?style=card)](https://inference.watch/?p=antseed)
[![inference.watch live telemetry for Venice](https://inference.watch/badge/venice.svg?style=card)](https://inference.watch/?p=venice)

> **Core invariant: Unknown is never zero.** Every number carries its data class (`observed`, `derived`, or `claimed`), channel scope (native vs. OpenRouter slice), prompt-cache separation, and exact source endpoint.

---

## What Lives in This Repository (Open-Core)

| Path | Contents |
| :--- | :--- |
| [`lib/adapters/`](./lib/adapters/) | **74 keyless adapters** (`22` modules) covering 55 decentralized AI networks — including direct on-chain readers (Bittensor Finney L1 SCALE RPC, Base AntSeed & BlockRun x402, Solana Nosana, Akash Cosmos, Arbitrum Livepeer, NEAR AI, Venice, Surplus, Phala, 0G, Tinfoil, Chutes, Targon, Engy, SayGM, Lium, Aethir, and more) |
| [`lib/roster.ts`](./lib/roster.ts) | Canonical 55-network registry with endpoint evidence, tiering (`A–D`), and honest coverage debt |
| [`lib/rosette.ts`](./lib/rosette.ts) | Deterministic **5-Axis Verifiability Rosette** (`Settlement`, `Pricing`, `Hardware/TEE`, `Integrity`, `Open API`) and **Stage 0 / Stage 1 / Stage 2** scoring rules |
| [`lib/token-accrual.ts`](./lib/token-accrual.ts) | **4-Layer Economic Reality** token value-capture taxonomy (direct fee accrual vs. L1 gas vs. dTAO subnet emissions vs. zero-fee / reverse subsidy) |
| [`lib/http.ts`](./lib/http.ts) | Zero-dependency HTTP layer with retry bounds, response-size ceilings, credential sanitization, and built-in **SSRF private-network guard** |
| [`specs/telemetry-v1.schema.json`](./specs/telemetry-v1.schema.json) | Open JSON Schema for networks publishing keyless 24h usage, settled USD, and TEE attestation endpoints |
| [`mcp/`](./mcp/) | Standalone zero-dependency **Model Context Protocol (MCP)** stdio server (`node mcp/server.ts`) + hosted endpoint docs (`https://inference.watch/api/mcp`) |

---

## 4-Layer Economic Reality & Verifiability Stages

Most dashboards conflate prompt-cache prefill, token emissions, and unverified self-reports into headline "trillions of tokens". `inference.watch` separates every network into four auditable layers:

1. **Consumption (24h):** Raw tokens vs. **uncached tokens** (stripping observed prompt-cache prefill, e.g., 77–84% on cache-heavy venues) and native vs. OpenRouter-only channel scope.
2. **Buyer Spend (24h):** Native settled USD actually paid by inference buyers and realized `$/1M` economic density.
3. **Protocol Fees & Revenue:** Observed protocol take-rate and annualized fee revenue (`P/Fees`), kept distinct from token emissions.
4. **Token Claim:** Auditable mapping of whether inference usage actually accrues to token holders (`direct-accrual`, `l1-gas`, `subnet-emissions`, `no-direct-claim`, or `reverse-subsidy`).

| Stage | Label | Requirements |
| :--- | :--- | :--- |
| **Stage 0** | Catalogue / Unverified | Model listings or self-reported claims only; no verified keyless usage/settlement feed |
| **Stage 1** | Metered Telemetry | Verified keyless 24h usage or protocol fee feed, with at least one verifiability gap (e.g. OpenRouter-only slice, missing buyer USD, or missing UTC timestamp) |
| **Stage 2** | Verifiable Market | Keyless native settlement / usage + per-1M pricing + explicit UTC timestamps + zero integrity contradictions |

---

## Quick Start

Requires **Node.js `>= 22.18`** (native TypeScript type stripping — zero runtime dependencies).

```bash
git clone https://github.com/theYahia/inferencewatch-adapters.git
cd inferencewatch-adapters

# List all 74 registered adapters
npm run test:adapter -- --list

# Run live keyless adapters locally
npm run test:adapter -- venice
npm run test:adapter -- antseed
npm run test:adapter -- --only=subnet:taostats

# Run full offline validation + static security/SSRF gate (requires devDependencies)
npm install
npm run check
```

---

## Local & Remote MCP Server (For AI Agents, Claude Code, Cursor)

Run the standalone zero-dependency MCP server locally (`node mcp/server.ts`) or connect to our free read-only hosted endpoint (`https://inference.watch/api/mcp`). See [`mcp/README.md`](./mcp/README.md) for setup configs and tool schemas.

---

## Upgrade Your Protocol to Stage 2 (PRs Welcome)

Building or operating a decentralized AI inference network?
- Check your current card & gaps live at `https://inference.watch/?p=<your-slug>`
- Follow [`CONTRIBUTING.md`](./CONTRIBUTING.md) to submit a keyless adapter PR, or open a [Telemetry Upgrade Issue](https://github.com/theYahia/inferencewatch-adapters/issues/new?template=telemetry-upgrade.yml)
- Embed your live auto-updating SVG telemetry badge in your README:
  ```markdown
  [![inference.watch live telemetry](https://inference.watch/badge/<your-slug>.svg?style=card)](https://inference.watch/?p=<your-slug>)
  ```

---

## Disclaimer

All telemetry, classifications, and calculations are observational, read-only, and provided for informational purposes only. Nothing in this repository or on `inference.watch` constitutes financial advice, investment recommendation, or a formal security audit. Inclusion of a network does not imply endorsement or partnership.

## License

[MIT](./LICENSE) © 2027 inference.watch
