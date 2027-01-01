#!/usr/bin/env node
// Standalone, zero-dependency MCP (Model Context Protocol) stdio server for inference.watch.
//
// Exposes live decentralized AI financial & telemetry intelligence directly to Claude Code,
// Cursor, Windsurf, and autonomous agents with zero API keys:
//   - `list_networks`:          55-network roster, verifiability stages, and token accrual profiles
//   - `run_adapter`:            execute any of the 74 keyless on-chain/HTTP adapters directly
//   - `get_live_market_routes`: live cross-network per-1M model pricing & TEE route spreads
//   - `get_live_onchain_pulse`: live multi-chain settlement heads (Base, Solana, Akash, Bittensor...)
//
// Run locally: `node mcp/server.ts`

import { createInterface } from 'node:readline';
import { ADAPTERS } from '../lib/adapters/registry.ts';
import { bucketPeriod } from '../lib/adapters/types.ts';
import { fetchJson } from '../lib/http.ts';
import { CHAIN_META, PROTOCOLS, computeTier } from '../lib/roster.ts';
import { computeRosette } from '../lib/rosette.ts';
import { CLAIM_TYPE_META, getTokenAccrual } from '../lib/token-accrual.ts';

const SERVER_INFO = {
  name: 'inference-watch-mcp',
  version: '1.0.0',
} as const;

const PROTOCOL_VERSION = '2025-03-26';
const LIVE_API_BASE = 'https://inference.watch';

type JsonRpcReq = {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
};

const TOOLS = [
  {
    name: 'list_networks',
    description:
      'List decentralized AI inference & compute networks tracked by inference.watch with chain, tier, 5-axis Verifiability Stage (0-2), token symbol, and token value-capture claim classification.',
    inputSchema: {
      type: 'object',
      properties: {
        chain: {
          type: 'string',
          description: 'Optional chain filter (e.g. base, bittensor, solana, near, cosmos, arbitrum, 0g, phala).',
        },
        query: {
          type: 'string',
          description: 'Optional substring filter on slug, name, or ticker.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_adapter',
    description:
      'Execute a live keyless inference.watch telemetry adapter directly (e.g. subnet:taostats for Bittensor Finney L1, settlement:antseed-summary, fees:defillama-venice, market:akash-gpu, market:nosana-stats, market:surplus).',
    inputSchema: {
      type: 'object',
      properties: {
        adapterId: {
          type: 'string',
          description: 'Exact adapter ID or protocol slug substring (omit to list all 74 adapter IDs).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_live_market_routes',
    description:
      'Fetch live cross-venue decentralized AI model pricing (per 1M input/output tokens), spreads, and TEE-verified route availability from inference.watch.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Optional model substring filter (e.g. deepseek, qwen, llama, claude, opus).',
        },
        teeOnly: {
          type: 'boolean',
          description: 'When true, return only hardware TEE-flagged routes.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Max rows to return (default 20).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_live_onchain_pulse',
    description:
      'Fetch live multi-chain head blocks and recent on-chain inference settlement activity across Base (AntSeed, BlockRun x402), Solana (Nosana), Cosmos (Akash), Bittensor, Arbitrum (Livepeer), and NEAR.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function writeMessage(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function toolOk(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'list_networks') {
    const chainFilter = typeof args.chain === 'string' ? args.chain.trim().toLowerCase() : '';
    const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const rows = PROTOCOLS.filter((p) => {
      if (chainFilter && (p.chain ?? '').toLowerCase() !== chainFilter) return false;
      if (q) {
        const hay = `${p.slug} ${p.name} ${p.token?.symbol ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).map((p) => {
      const rosette = computeRosette(p);
      const accrual = getTokenAccrual(p.slug, p.token?.symbol);
      return {
        slug: p.slug,
        name: p.name,
        family: p.family,
        chain: p.chain ? CHAIN_META[p.chain].label : null,
        tier: computeTier(p),
        stage: rosette.stage,
        stageLabel: rosette.stageLabel,
        token: p.token?.symbol ?? null,
        tokenClaim: accrual ? CLAIM_TYPE_META[accrual.claimType].label : null,
        liveUrl: `${LIVE_API_BASE}/?p=${p.slug}`,
      };
    });
    return toolOk({ total: rows.length, networks: rows });
  }

  if (name === 'run_adapter') {
    const rawId = typeof args.adapterId === 'string' ? args.adapterId.trim() : '';
    if (!rawId) {
      return toolOk({
        totalAdapters: ADAPTERS.length,
        adapters: ADAPTERS.map((a) => ({
          id: a.id,
          protocol: a.protocol,
          adapterClass: a.adapterClass,
          cadenceMinutes: a.cadenceMinutes,
          endpoint: a.endpoint,
        })),
      });
    }
    const lower = rawId.toLowerCase();
    const adapter =
      ADAPTERS.find((a) => a.id.toLowerCase() === lower) ??
      ADAPTERS.find((a) => a.protocol.toLowerCase() === lower) ??
      ADAPTERS.find((a) => a.id.toLowerCase().includes(lower));
    if (!adapter) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Adapter not found: ${rawId}. Call run_adapter with no arguments to list all ${ADAPTERS.length} adapters.` }],
      };
    }
    const now = new Date();
    const ctx = { now, periodEnd: bucketPeriod(now, adapter.cadenceMinutes) };
    const { res, data } = await adapter.fetch(ctx);
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Adapter ${adapter.id} fetch failed (${res.status ?? 'ERR'}): ${res.error}` }],
      };
    }
    const normalized = await adapter.normalize(data, ctx);
    // Bound large model arrays so MCP responses stay concise for agent contexts.
    const groups = normalized.groups.map((g) => ({
      protocol: g.protocol,
      network: g.network ?? [],
      modelsCount: g.models?.length ?? 0,
      modelsSample: (g.models ?? []).slice(0, 15),
      tokens: g.tokens ?? [],
      violations: g.violations ?? [],
    }));
    return toolOk({
      adapterId: adapter.id,
      endpoint: adapter.endpoint,
      fetchedAt: now.toISOString(),
      durationMs: res.durationMs,
      sourceTs: normalized.sourceTs ?? null,
      groups,
    });
  }

  if (name === 'get_live_market_routes') {
    const modelQ = typeof args.model === 'string' ? args.model.trim().toLowerCase() : '';
    const teeOnly = args.teeOnly === true;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(50, Math.max(1, Math.floor(args.limit))) : 20;
    const { data, res } = await fetchJson<Record<string, unknown>>(`${LIVE_API_BASE}/api/v1/routes`, { timeoutMs: 15_000, retries: 1 });
    if (!res.ok || !data) {
      return { isError: true, content: [{ type: 'text', text: `Failed to fetch live routes: ${res.error}` }] };
    }
    const rawRoutes = Array.isArray(data.routes) ? (data.routes as Array<Record<string, unknown>>) : [];
    const filtered = rawRoutes
      .filter((r) => {
        if (teeOnly && !r.isTee && !r.tee) return false;
        if (modelQ) {
          const hay = `${String(r.modelId ?? '')} ${String(r.canonicalId ?? '')} ${String(r.protocol ?? '')}`.toLowerCase();
          if (!hay.includes(modelQ)) return false;
        }
        return true;
      })
      .slice(0, limit);
    return toolOk({
      dataAsOf: data.dataAsOf ?? data.generatedAt ?? null,
      matched: filtered.length,
      totalCatalogRoutes: rawRoutes.length,
      routes: filtered,
    });
  }

  if (name === 'get_live_onchain_pulse') {
    const { data, res } = await fetchJson<Record<string, unknown>>(`${LIVE_API_BASE}/api/v1/live-pulse`, { timeoutMs: 15_000, retries: 1 });
    if (!res.ok || !data) {
      return { isError: true, content: [{ type: 'text', text: `Failed to fetch live pulse: ${res.error}` }] };
    }
    return toolOk(data);
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    let req: JsonRpcReq;
    try {
      req = JSON.parse(trimmed) as JsonRpcReq;
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const id = req.id ?? null;
    const method = req.method ?? '';

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    if (method === 'initialize') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        writeMessage({ jsonrpc: '2.0', id, result });
      } catch (err) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          },
        });
      }
      return;
    }
    if (id !== null) {
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  })();
});
