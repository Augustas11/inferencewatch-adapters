// Token adapter — ONE adapter for every protocol with a token (plan §7).
//
// This is what makes tier C nearly free: mcap, price, 24h volume and (where an adapter
// exists) DefiLlama TVL, for a dozen protocols, from two endpoints.
//
// Classes: everything here is `observed` from a registry, not from the protocol. That is
// a weaker claim than the protocol's own books and is labelled accordingly on the site.

import { fetchJson, mapPool } from '../http.ts';
import { PROTOCOLS } from '../roster.ts';
import type { Adapter, AdapterContext, NormalizedResult, ProtocolPayload, TokenRow } from './types.ts';

type CoinGeckoMarket = {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  fully_diluted_valuation: number | null;
  total_volume: number | null;
  circulating_supply: number | null;
  total_supply: number | null;
  market_cap_rank: number | null;
  last_updated: string | null;
};

const COINGECKO_IDS = PROTOCOLS.map((p) => p.token?.coingeckoId).filter((id): id is string => Boolean(id));

const DEFILLAMA_SLUGS = PROTOCOLS.map((p) => ({ protocol: p.slug, slug: p.token?.defillamaSlug })).filter(
  (x): x is { protocol: string; slug: string } => Boolean(x.slug),
);

function coingeckoUrl(): string {
  const ids = [...new Set(COINGECKO_IDS)].join(',');
  // One batched call: the free tier rate-limits per endpoint, not per id.
  return `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids}&order=market_cap_desc&per_page=250&page=1&sparkline=false`;
}

export const tokenAdapter: Adapter = {
  id: 'token:coingecko',
  protocol: '*',
  adapterClass: 'token',
  version: '1.0.0',
  endpoint: coingeckoUrl(),
  cadenceMinutes: 60,
  limitations: [
    'Registry data, not protocol books: a token price is not a measure of usage.',
    'Free CoinGecko tier is rate limited; one batched call per hour is the budget.',
  ],

  async fetch() {
    const { data, res } = await fetchJson<CoinGeckoMarket[]>(coingeckoUrl(), { timeoutMs: 60_000, retries: 2 });
    // DefiLlama TVL is a second, independent registry. Fetched per slug because there is
    // no batch-by-slug endpoint. Bounded concurrency (not a serial loop) so one slow slug
    // cannot stretch the whole snapshot run, and a missing adapter is a normal answer.
    const results = await mapPool(DEFILLAMA_SLUGS, 4, async ({ protocol, slug }) => {
      const { data: p } = await fetchJson<{ tvl?: number | Array<{ totalLiquidityUSD?: number }> }>(
        `https://api.llama.fi/protocol/${slug}`,
        { timeoutMs: 20_000, retries: 1 },
      );
      if (typeof p?.tvl === 'number') return [protocol, p.tvl] as const;
      if (Array.isArray(p?.tvl) && p.tvl.length > 0) return [protocol, p.tvl.at(-1)?.totalLiquidityUSD ?? null] as const;
      return [protocol, null] as const;
    });
    const tvl: Record<string, number | null> = Object.fromEntries(results);
    return { res, data: { markets: data, tvl } };
  },

  normalize(data, ctx: AdapterContext): NormalizedResult {
    const payload = data as { markets: CoinGeckoMarket[] | null; tvl: Record<string, number | null> } | null;
    const markets = payload?.markets ?? [];
    if (!Array.isArray(markets)) throw new Error('coingecko: unexpected payload shape (expected an array)');

    const byId = new Map(markets.map((m) => [m.id, m]));
    const groups: ProtocolPayload[] = [];

    for (const protocol of PROTOCOLS) {
      const cgId = protocol.token?.coingeckoId;
      if (!cgId) continue;
      const m = byId.get(cgId);
      const tokens: TokenRow[] = [];
      const sourceTs = m?.last_updated ?? ctx.periodEnd;

      if (m) {
        const rows: Array<[string, number | null, string]> = [
          ['mcap', m.market_cap, 'usd'],
          ['fdv', m.fully_diluted_valuation, 'usd'],
          ['price_usd', m.current_price, 'usd'],
          ['volume_24h_usd', m.total_volume, 'usd'],
          ['circulating_supply', m.circulating_supply, 'count'],
          ['total_supply', m.total_supply, 'count'],
          ['market_cap_rank', m.market_cap_rank, 'count'],
        ];
        for (const [metric, value, unit] of rows) {
          if (value === null || value === undefined) continue;
          tokens.push({ tokenId: cgId, metric, value, dataClass: 'observed', unit: unit as TokenRow['unit'], sourceTs });
        }
      }

      const tvl = payload?.tvl?.[protocol.slug];
      if (tvl !== null && tvl !== undefined) {
        tokens.push({ tokenId: cgId, metric: 'defillama_tvl_usd', value: tvl, dataClass: 'observed', unit: 'usd', sourceTs: ctx.periodEnd });
      }

      if (tokens.length === 0) {
        groups.push({
          protocol: protocol.slug,
          tokens: [],
          violations: [
            {
              rule: 'token:registry-miss',
              detail: `No CoinGecko record matched id "${cgId}". The token metric stays unverified rather than guessed.`,
              severity: 'warn',
            },
          ],
        });
        continue;
      }
      groups.push({ protocol: protocol.slug, tokens });
    }

    return { groups };
  },
};
