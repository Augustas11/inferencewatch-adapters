// Auditable Token Value Accrual & Demand Funding registry for inference.watch.
//
// Addresses the 4-stage inference market funnel:
//   1. Inference consumption (tokens)
//   2. Customer spending (settled USD)
//   3. Platform revenue (protocol fees / take rate)
//   4. Token value accrual (what claim, if any, the crypto token has on platform economics)
//
// Rules enforced strictly from docs/data-contract.md:
//   - Every entry carries an explicit claimType, dataClass ('observed' | 'claimed'),
//     primary sourceUrl, and verifiedDate.
//   - Protocols without independently verified fee-to-token mechanics are marked 'unverified',
//     never guessed or inferred from token existence.
//   - Pure, CLI-safe TypeScript (erasableSyntaxOnly).

export type TokenClaimType =
  | 'direct-accrual'
  | 'staking-utility'
  | 'l1-gas'
  | 'no-direct-claim'
  | 'reverse-subsidy'
  | 'unverified';

export type DemandFundingKind =
  | 'cash-backed'
  | 'staked-credits'
  | 'token-subsidized'
  | 'mixed'
  | 'unknown';

export type TokenAccrualProfile = {
  readonly slug: string;
  readonly symbol: string;
  readonly claimType: TokenClaimType;
  readonly claimShortLabel: string;
  readonly takeRateLabel: string;
  readonly documentedFeePct: number | null;
  readonly mechanisms: readonly string[];
  readonly demandFunding: DemandFundingKind;
  readonly summary: string;
  readonly dataClass: 'observed' | 'claimed';
  readonly sourceUrl: string;
  readonly verifiedDate: string;
};

export const CLAIM_TYPE_META: Readonly<
  Record<
    TokenClaimType,
    {
      readonly label: string;
      readonly shortLabel: string;
      readonly color: string;
      readonly bg: string;
      readonly border: string;
      readonly rank: number;
    }
  >
> = {
  'direct-accrual': {
    label: 'Direct Accrual',
    shortLabel: 'Burn / Fee',
    color: '#5ee3ac',
    bg: 'rgba(69, 211, 154, 0.14)',
    border: 'rgba(69, 211, 154, 0.36)',
    rank: 5,
  },
  'staking-utility': {
    label: 'Staking / Utility',
    shortLabel: 'Stake / Util',
    color: '#67e8f9',
    bg: 'rgba(56, 189, 248, 0.13)',
    border: 'rgba(56, 189, 248, 0.34)',
    rank: 3,
  },
  'l1-gas': {
    label: 'L1 / Compute Gas',
    shortLabel: 'L1 Gas',
    color: '#cbd5e1',
    bg: 'rgba(148, 163, 184, 0.12)',
    border: 'rgba(148, 163, 184, 0.30)',
    rank: 2,
  },
  'no-direct-claim': {
    label: '0% Fee · No Claim',
    shortLabel: '0% · No Claim',
    color: '#fcd34d',
    bg: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.38)',
    rank: 1,
  },
  'reverse-subsidy': {
    label: 'Reverse Subsidy',
    shortLabel: 'Rev. Subsidy',
    color: '#fca5a5',
    bg: 'rgba(239, 68, 68, 0.14)',
    border: 'rgba(239, 68, 68, 0.38)',
    rank: 0,
  },
  unverified: {
    label: 'Unverified Claim',
    shortLabel: 'Unverified',
    color: '#94a3b8',
    bg: 'rgba(100, 116, 139, 0.10)',
    border: 'rgba(100, 116, 139, 0.26)',
    rank: 1,
  },
};

export const DEMAND_FUNDING_LABELS: Readonly<Record<DemandFundingKind, string>> = {
  'cash-backed': 'Cash-backed (USDC / fiat)',
  'staked-credits': 'Staked-token compute credits',
  'token-subsidized': 'Token trading-fee subsidized',
  mixed: 'Mixed (paid + staked / free / emissions)',
  unknown: 'Funding basis unpublished',
};

const VERIFIED_DATE = '2026-12-30';

export const TOKEN_ACCRUAL_PROFILES: Readonly<Record<string, TokenAccrualProfile>> = {
  venice: {
    slug: 'venice',
    symbol: 'VVV',
    claimType: 'direct-accrual',
    claimShortLabel: 'Subs + 5% Burn',
    takeRateLabel: 'Subs + 5% API',
    documentedFeePct: 5,
    mechanisms: ['buyback-burn', 'credit-mint', 'staking'],
    demandFunding: 'mixed',
    summary:
      'Portion of subscription revenue and 5% of API credit purchases buy and burn $VVV; staking $VVV mints $DIEM compute credits.',
    dataClass: 'observed',
    sourceUrl: 'https://venicestats.com',
    verifiedDate: VERIFIED_DATE,
  },
  antseed: {
    slug: 'antseed',
    symbol: 'ANTS',
    claimType: 'direct-accrual',
    claimShortLabel: '4% Fee · Burn+Stake',
    takeRateLabel: '4.0% fee',
    documentedFeePct: 4,
    mechanisms: ['protocol-fee', 'buyback-burn', 'staking-gate'],
    demandFunding: 'mixed',
    summary:
      'Collects a 4% protocol fee on settled inference sales (fee-funded $ANTS buybacks, distinct from lifetime dead-address burn balances) and requires staking for full inference rewards.',
    dataClass: 'observed',
    sourceUrl: 'https://antseedstats.com',
    verifiedDate: VERIFIED_DATE,
  },
  surplus: {
    slug: 'surplus',
    symbol: 'SURPLUS',
    claimType: 'no-direct-claim',
    claimShortLabel: '0% Fee · No Claim',
    takeRateLabel: '0% fee',
    documentedFeePct: 0,
    mechanisms: ['zero-fee'],
    demandFunding: 'mixed',
    summary:
      'Charges 0% platform fee on inference sales with no documented mechanism directly tying inference spending to $SURPLUS; credits sold exceed realized buyer spend (~5x).',
    dataClass: 'claimed',
    sourceUrl: 'https://www.surplusintelligence.ai',
    verifiedDate: VERIFIED_DATE,
  },
  orbio: {
    slug: 'orbio',
    symbol: 'ORBIO',
    claimType: 'reverse-subsidy',
    claimShortLabel: 'Reverse Subsidy',
    takeRateLabel: 'Reverse (DEX fees)',
    documentedFeePct: 0,
    mechanisms: ['trading-fee-subsidy'],
    demandFunding: 'token-subsidized',
    summary:
      'Relationship works in reverse: $ORBIO token trading fees subsidize inference consumption credits rather than inference revenue accruing to the token.',
    dataClass: 'claimed',
    sourceUrl: 'https://orbio.so',
    verifiedDate: VERIFIED_DATE,
  },
  bankr: {
    slug: 'bankr',
    symbol: 'BNKR',
    claimType: 'reverse-subsidy',
    claimShortLabel: 'Fee-Subsidized',
    takeRateLabel: 'Reverse (token fees)',
    documentedFeePct: 0,
    mechanisms: ['trading-fee-subsidy'],
    demandFunding: 'token-subsidized',
    summary:
      'Token trading and launch fees subsidize LLM gateway usage credits for users rather than direct inference take-rate accrual.',
    dataClass: 'claimed',
    sourceUrl: 'https://bankr.bot',
    verifiedDate: VERIFIED_DATE,
  },
  livepeer: {
    slug: 'livepeer',
    symbol: 'LPT',
    claimType: 'direct-accrual',
    claimShortLabel: 'ETH Fee Share',
    takeRateLabel: 'ETH fees → stakers',
    documentedFeePct: null,
    mechanisms: ['fee-share', 'staking-gate'],
    demandFunding: 'cash-backed',
    summary:
      'Gateway ETH fees from video and AI jobs flow directly to orchestrators and $LPT delegators proportional to bonded stake.',
    dataClass: 'observed',
    sourceUrl: 'https://explorer.livepeer.org',
    verifiedDate: VERIFIED_DATE,
  },
  aethir: {
    slug: 'aethir',
    symbol: 'ATH',
    claimType: 'direct-accrual',
    claimShortLabel: 'Compute Fee Share',
    takeRateLabel: 'Protocol fees',
    documentedFeePct: null,
    mechanisms: ['fee-share', 'staking-collateral'],
    demandFunding: 'mixed',
    summary:
      'Enterprise GPU cloud fees accrue to compute hosts, checker nodes, and $ATH stakers securing GPU containers.',
    dataClass: 'observed',
    sourceUrl: 'https://dashboard.aethir.com',
    verifiedDate: VERIFIED_DATE,
  },
  akashml: {
    slug: 'akashml',
    symbol: 'AKT',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 · Lease Take',
    takeRateLabel: '4% AKT / 20% USDC',
    documentedFeePct: 4,
    mechanisms: ['l1-gas', 'protocol-fee', 'burn-mint'],
    demandFunding: 'cash-backed',
    summary:
      'Akash takes an on-chain fee on all compute leases (4% AKT / 20% USDC), but $AKT market cap reflects the whole Cosmos L1 compute network, not LLM APIs alone.',
    dataClass: 'observed',
    sourceUrl: 'https://stats.akash.network',
    verifiedDate: VERIFIED_DATE,
  },
  nearai: {
    slug: 'nearai',
    symbol: 'NEAR',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 Gas Token',
    takeRateLabel: 'L1 ecosystem',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'staking'],
    demandFunding: 'mixed',
    summary:
      'NEAR AI TEE inference runs alongside the broader NEAR Protocol L1; $NEAR market cap reflects full L1 gas/staking rather than standalone inference fees.',
    dataClass: 'claimed',
    sourceUrl: 'https://near.ai/stats',
    verifiedDate: VERIFIED_DATE,
  },
  zerog: {
    slug: 'zerog',
    symbol: '0G',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 Gas Token',
    takeRateLabel: 'L1 ecosystem',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'settlement-gas'],
    demandFunding: 'mixed',
    summary:
      '$0G serves as gas and settlement token for the 0G modular AI L1; standalone inference revenue share is not separately published.',
    dataClass: 'claimed',
    sourceUrl: 'https://0g.ai',
    verifiedDate: VERIFIED_DATE,
  },
  oasis: {
    slug: 'oasis',
    symbol: 'ROSE',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 Gas Token',
    takeRateLabel: 'L1 ecosystem',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'staking'],
    demandFunding: 'unknown',
    summary:
      '$ROSE secures the Oasis Sapphire / ROFL confidential compute L1; inference revenue is not broken out separately.',
    dataClass: 'claimed',
    sourceUrl: 'https://oasis.net',
    verifiedDate: VERIFIED_DATE,
  },
  'bittensor-subnets': {
    slug: 'bittensor-subnets',
    symbol: 'TAO',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 · dTAO Base',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'subnet-liquidity'],
    demandFunding: 'mixed',
    summary:
      '$TAO backs dTAO subnet liquidity pools and validator staking across all Bittensor subnets, not solely inference revenue.',
    dataClass: 'claimed',
    sourceUrl: 'https://taostats.io',
    verifiedDate: VERIFIED_DATE,
  },
  chutes: {
    slug: 'chutes',
    symbol: 'SN64',
    claimType: 'staking-utility',
    claimShortLabel: 'dTAO Subnet Token',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['dtao-subnet', 'compute-access'],
    demandFunding: 'mixed',
    summary:
      'Bittensor SN64 alpha token backed by TAO emissions and miner scoring; public API reports token counts without direct USD revenue-to-burn disclosure.',
    dataClass: 'claimed',
    sourceUrl: 'https://chutes.ai',
    verifiedDate: VERIFIED_DATE,
  },
  engy: {
    slug: 'engy',
    symbol: 'SN53',
    claimType: 'staking-utility',
    claimShortLabel: 'dTAO Subnet Token',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['dtao-subnet'],
    demandFunding: 'mixed',
    summary:
      'Bittensor SN53 alpha token participating in dTAO emissions; no public inference fee buyback schedule observed.',
    dataClass: 'claimed',
    sourceUrl: 'https://taostats.io',
    verifiedDate: VERIFIED_DATE,
  },
  lium: {
    slug: 'lium',
    symbol: 'SN51',
    claimType: 'staking-utility',
    claimShortLabel: 'dTAO Subnet Token',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['dtao-subnet'],
    demandFunding: 'mixed',
    summary:
      'Bittensor SN51 GPU rental subnet alpha token; GPU fleet utilization is public, while fee-to-token buyback figures are not published via keyless JSON.',
    dataClass: 'claimed',
    sourceUrl: 'https://lium.io',
    verifiedDate: VERIFIED_DATE,
  },
  saygm: {
    slug: 'saygm',
    symbol: 'SN28',
    claimType: 'staking-utility',
    claimShortLabel: 'dTAO Subnet Token',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['dtao-subnet'],
    demandFunding: 'mixed',
    summary:
      'Bittensor SN28 TEE inference subnet alpha token participating in dTAO emissions.',
    dataClass: 'claimed',
    sourceUrl: 'https://saygm.com',
    verifiedDate: VERIFIED_DATE,
  },
  targon: {
    slug: 'targon',
    symbol: 'SN4',
    claimType: 'staking-utility',
    claimShortLabel: 'dTAO Subnet Token',
    takeRateLabel: 'Subnet emissions',
    documentedFeePct: null,
    mechanisms: ['dtao-subnet'],
    demandFunding: 'mixed',
    summary:
      'Bittensor SN4 inference subnet alpha token; public usage stats endpoint retired (410) so fee accrual is unverified.',
    dataClass: 'claimed',
    sourceUrl: 'https://targon.com',
    verifiedDate: VERIFIED_DATE,
  },
  morpheus: {
    slug: 'morpheus',
    symbol: 'MOR',
    claimType: 'staking-utility',
    claimShortLabel: 'Stake for Compute',
    takeRateLabel: 'Yield-funded',
    documentedFeePct: null,
    mechanisms: ['staking-access', 'credit-mint'],
    demandFunding: 'staked-credits',
    summary:
      'Holding and staking $MOR allocates peer-to-peer compute sessions funded by protocol staking yield rather than per-call fee burn.',
    dataClass: 'claimed',
    sourceUrl: 'https://mor.org',
    verifiedDate: VERIFIED_DATE,
  },
  nosana: {
    slug: 'nosana',
    symbol: 'NOS',
    claimType: 'staking-utility',
    claimShortLabel: 'Payment & Staking',
    takeRateLabel: 'Job fee / stake',
    documentedFeePct: null,
    mechanisms: ['staking', 'job-payment'],
    demandFunding: 'mixed',
    summary:
      '$NOS is used for Solana GPU job settlement and staking pools; standalone LLM inference fee share is not broken out publicly.',
    dataClass: 'claimed',
    sourceUrl: 'https://nosana.com',
    verifiedDate: VERIFIED_DATE,
  },
  phala: {
    slug: 'phala',
    symbol: 'PHA',
    claimType: 'staking-utility',
    claimShortLabel: 'Worker Staking',
    takeRateLabel: 'Unpublished',
    documentedFeePct: null,
    mechanisms: ['staking-collateral'],
    demandFunding: 'unknown',
    summary:
      '$PHA provides worker staking and compute governance for Phala TEE infrastructure; direct LLM API fee accrual is not publicly reported.',
    dataClass: 'claimed',
    sourceUrl: 'https://phala.com',
    verifiedDate: VERIFIED_DATE,
  },
  ionet: {
    slug: 'ionet',
    symbol: 'IO',
    claimType: 'staking-utility',
    claimShortLabel: 'Collateral & Fee',
    takeRateLabel: 'Unpublished (key)',
    documentedFeePct: null,
    mechanisms: ['staking-collateral', 'job-payment'],
    demandFunding: 'mixed',
    summary:
      '$IO serves as GPU supplier collateral and settlement medium; inference revenue and burn metrics are not exposed via keyless API.',
    dataClass: 'claimed',
    sourceUrl: 'https://io.net',
    verifiedDate: VERIFIED_DATE,
  },
  dolphin: {
    slug: 'dolphin',
    symbol: 'POD',
    claimType: 'staking-utility',
    claimShortLabel: 'Worker Emissions',
    takeRateLabel: 'Emissions-funded',
    documentedFeePct: null,
    mechanisms: ['worker-emissions'],
    demandFunding: 'mixed',
    summary:
      'GPU workers earn $POD emissions for serving open-weight inference; USD customer billing and fee-to-token capture are not published.',
    dataClass: 'claimed',
    sourceUrl: 'https://dphn.ai',
    verifiedDate: VERIFIED_DATE,
  },
  'arcium-blackthorn': {
    slug: 'arcium-blackthorn',
    symbol: 'ARX',
    claimType: 'staking-utility',
    claimShortLabel: 'MPC Node Staking',
    takeRateLabel: 'SOL compute fees',
    documentedFeePct: null,
    mechanisms: ['staking-collateral', 'delegation-rewards'],
    demandFunding: 'cash-backed',
    summary:
      'Arx MPC nodes stake $ARX as slashable collateral and share SOL-billed confidential compute fees with delegators; standalone LLM inference fees are not publicly metered.',
    dataClass: 'claimed',
    sourceUrl: 'https://docs.arcium.com',
    verifiedDate: VERIFIED_DATE,
  },
  nesa: {
    slug: 'nesa',
    symbol: 'NES',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 Gas · Mining',
    takeRateLabel: 'L1 query gas',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'staking-collateral', 'query-fees'],
    demandFunding: 'mixed',
    summary:
      '$NES is the gas, settlement, and slashable staking token for the Nesa sharded-inference L1; live mainnet inference fee volumes are not publicly verified.',
    dataClass: 'claimed',
    sourceUrl: 'https://nesa.ai',
    verifiedDate: VERIFIED_DATE,
  },
  openserv: {
    slug: 'openserv',
    symbol: 'SERV',
    claimType: 'staking-utility',
    claimShortLabel: 'Claimed 25% Burn',
    takeRateLabel: 'Claimed 25% API burn',
    documentedFeePct: null,
    mechanisms: ['claimed-buyback-burn', 'staking'],
    demandFunding: 'mixed',
    summary:
      'Docs state 25% of SERV Reasoning API revenue buys and burns $SERV alongside staking dividends, but neither API usage nor on-chain burn feeds are independently verified yet.',
    dataClass: 'claimed',
    sourceUrl: 'https://openserv.ai',
    verifiedDate: VERIFIED_DATE,
  },
  libertai: {
    slug: 'libertai',
    symbol: 'LTAI',
    claimType: 'staking-utility',
    claimShortLabel: 'Staking · x402',
    takeRateLabel: 'x402 / Aleph credits',
    documentedFeePct: null,
    mechanisms: ['staking', 'x402-credits'],
    demandFunding: 'mixed',
    summary:
      'LibertAI runs confidential LLM inference on Aleph Cloud with x402 USDC/credit billing; $LTAI serves governance/staking without a publicly metered fee-burn feed.',
    dataClass: 'claimed',
    sourceUrl: 'https://libertai.io',
    verifiedDate: VERIFIED_DATE,
  },
  cortensor: {
    slug: 'cortensor',
    symbol: 'COR',
    claimType: 'staking-utility',
    claimShortLabel: 'Miner Stake · Fees',
    takeRateLabel: 'Fees → incentives',
    documentedFeePct: null,
    mechanisms: ['staking-collateral', 'miner-rewards'],
    demandFunding: 'mixed',
    summary:
      '$COR is required for Proof-of-Inference miner collateral and holder staking; docs route network fees into the incentives pool, with no live public revenue feed.',
    dataClass: 'claimed',
    sourceUrl: 'https://cortensor.network',
    verifiedDate: VERIFIED_DATE,
  },
  warden: {
    slug: 'warden',
    symbol: 'WARD',
    claimType: 'l1-gas',
    claimShortLabel: 'L1 Gas · 3% Burn',
    takeRateLabel: 'L1 gas (3% burn)',
    documentedFeePct: null,
    mechanisms: ['l1-gas', 'staking', 'fee-burn'],
    demandFunding: 'mixed',
    summary:
      '$WARD is the Cosmos L1 gas abstraction and PoS staking token (docs specify a 3% protocol fee burn); standalone LLM inference fees are not separately metered.',
    dataClass: 'claimed',
    sourceUrl: 'https://wardenprotocol.org',
    verifiedDate: VERIFIED_DATE,
  },
};

export function getTokenAccrual(slug: string, symbol?: string): TokenAccrualProfile | undefined {
  const known = TOKEN_ACCRUAL_PROFILES[slug];
  if (known) return known;
  if (!symbol) return undefined;
  return {
    slug,
    symbol,
    claimType: 'unverified',
    claimShortLabel: 'Unverified',
    takeRateLabel: 'Unpublished',
    documentedFeePct: null,
    mechanisms: [],
    demandFunding: 'unknown',
    summary: `Token ($${symbol}) exists, but fee-to-token value accrual from inference demand has not been independently verified from primary endpoints.`,
    dataClass: 'claimed',
    sourceUrl: '',
    verifiedDate: VERIFIED_DATE,
  };
}
