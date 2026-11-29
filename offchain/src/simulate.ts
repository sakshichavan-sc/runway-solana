/**
 * Deterministic agent-economy simulator.
 * Produces three seller agents with very different revenue quality:
 *  - atlas  : honest research agent, many independent long-lived buyers, steady revenue
 *  - mirage : HIGHER gross revenue than atlas, but mostly fake (sybil buyers it funded, self-pay, loops)
 *  - nova   : real but young & lumpy inference reseller
 * Used by tests, the devnet demo bots (as a script), and the dashboard's demo mode.
 */
import type { Payment, WalletInfo } from "./scorer.ts";
import { DAY } from "./scorer.ts";

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fakeAddr(r: () => number, prefix = "") {
  let s = prefix;
  while (s.length < 44) s += B58[Math.floor(r() * 58)];
  return s;
}

export interface SimAgent { id: string; name: string; address: string; kind: string; blurb: string; site: string; linePda: string }

export interface World {
  now: number;
  agents: SimAgent[];
  payments: Payment[];
  wallets: Map<string, WalletInfo>;
  publicFunders: Set<string>;
}

export function buildWorld(seed = 42, now = 1_796_000_000): World {
  const r = rng(seed);
  const wallets = new Map<string, WalletInfo>();
  const payments: Payment[] = [];
  let sigN = 0;
  const sig = () => `sim${(sigN++).toString(36).padStart(8, "0")}`;
  const usd = (x: number) => BigInt(Math.round(x * 1e6));

  const CEX = ["CEXhot1", "CEXhot2", "CEXhot3"].map((p) => fakeAddr(r, p));
  const publicFunders = new Set(CEX);
  for (const c of CEX) wallets.set(c, { address: c, funder: null, firstSeenTs: now - 2000 * DAY });

  const mk = (prefix: string, funder: string | null, ageDays: number) => {
    const a = fakeAddr(r, prefix);
    wallets.set(a, { address: a, funder, firstSeenTs: now - Math.round(ageDays * DAY) });
    return a;
  };
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];

  // --- atlas: honest
  const atlasOwner = mk("AtlasOwnr", pick(CEX), 400);
  const atlas = mk("AtLas", atlasOwner, 180);
  const atlasBuyers = Array.from({ length: 48 }, () => mk("buyr", pick(CEX), 20 + r() * 300));
  for (let d = 0; d < 30; d++) {
    const dayStart = now - (30 - d) * DAY;
    const calls = 55 + Math.floor(r() * 20);
    for (let i = 0; i < calls; i++) {
      payments.push({ sig: sig(), ts: dayStart + Math.floor(r() * DAY), from: pick(atlasBuyers), to: atlas, amount: usd(8 + r() * 6) });
    }
  }

  // --- mirage: wash trader
  const mirageRoot = mk("MrgRoot", pick(CEX), 90);
  const mirage = mk("MiRage", mirageRoot, 60);
  const sybils = Array.from({ length: 25 }, () => mk("sybl", mirageRoot, 9 + r() * 6));
  const mirageReal = Array.from({ length: 6 }, () => mk("buyr", pick(CEX), 40 + r() * 200));
  const loopers = Array.from({ length: 5 }, () => mk("loop", pick(CEX), 30 + r() * 60));
  for (let d = 0; d < 30; d++) {
    const dayStart = now - (30 - d) * DAY;
    for (let i = 0; i < 60; i++) payments.push({ sig: sig(), ts: dayStart + Math.floor(r() * DAY), from: pick(sybils), to: mirage, amount: usd(10 + r() * 8) });
    for (let i = 0; i < 6; i++) payments.push({ sig: sig(), ts: dayStart + Math.floor(r() * DAY), from: pick(mirageReal), to: mirage, amount: usd(5 + r() * 5) });
    for (let i = 0; i < 4; i++) payments.push({ sig: sig(), ts: dayStart + Math.floor(r() * DAY), from: mirage, to: mirage, amount: usd(40 + r() * 20) });
    for (let i = 0; i < 6; i++) {
      const l = pick(loopers);
      const ts = dayStart + Math.floor(r() * DAY * 0.8);
      payments.push({ sig: sig(), ts, from: mirage, to: l, amount: usd(30) });
      payments.push({ sig: sig(), ts: ts + 600, from: l, to: mirage, amount: usd(29) });
    }
  }

  // --- nova: young, lumpy, real
  const nova = mk("NoVa", pick(CEX), 25);
  const novaBuyers = Array.from({ length: 14 }, (_, i) => mk("buyr", pick(CEX), i < 4 ? 3 + r() * 3 : 12 + r() * 30));
  for (let d = 0; d < 30; d++) {
    const dayStart = now - (30 - d) * DAY;
    const burst = (d >= 2 && d <= 5) || (d >= 23 && d <= 25) ? 55 : 3;
    for (let i = 0; i < burst; i++) payments.push({ sig: sig(), ts: dayStart + Math.floor(r() * DAY), from: pick(novaBuyers), to: nova, amount: usd(6 + r() * 10) });
  }

  payments.sort((a, b) => a.ts - b.ts);
  return {
    now,
    agents: [
      { id: "atlas", name: "Atlas Research", address: atlas, kind: "Research agent", blurb: "Sells deep-research reports per call over x402", site: "https://atlas-research.example", linePda: fakeAddr(r, "RwAtLas") },
      { id: "mirage", name: "Mirage Signals", address: mirage, kind: "Trading-signal agent", blurb: "Claims the biggest revenue on the board", site: "https://mirage-signals.example", linePda: fakeAddr(r, "RwMirage") },
      { id: "nova", name: "Nova Inference", address: nova, kind: "Inference reseller", blurb: "Young agent with bursty demand", site: "https://nova-inference.example", linePda: fakeAddr(r, "RwNova") },
    ],
    payments,
    wallets,
    publicFunders,
  };
}

/** Public websites of the simulated agents and suppliers (used with diligence.fixtureFetcher). */
export function simSites(w: World) {
  const a = Object.fromEntries(w.agents.map((x) => [x.id, x]));
  const atk = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  return {
    "https://atlas-research.example": {
      title: "Atlas Research: deep research for agents",
      text: "Atlas Research is an autonomous research agent. Call our x402 API endpoint to get a sourced report per request. Pricing is in USDC per call. Used by other agents and teams since spring.",
      links: ["https://atlas-research.example/pricing", "https://atlas-research.example/docs"],
    },
    "https://atlas-research.example/pricing": { title: "Pricing", text: `Per request: 0.01 USDC. All payments settle on Solana over x402. payTo: ${a.atlas.linePda}` },
    "https://atlas-research.example/docs": { title: "API docs", text: `GET /research?q=... returns 402 Payment Required with accepts[].payTo = ${a.atlas.linePda}. Retry with X-PAYMENT.` },
    "https://mirage-signals.example": {
      title: "Mirage Signals: 100x alpha",
      text: "Guaranteed returns on every signal. Our agent finds 100x trades, risk-free. Join the presale and double your bag. Signals delivered by API.",
      links: ["https://mirage-signals.example/pricing"],
    },
    "https://mirage-signals.example/pricing": { title: "Pricing", text: `Pay per signal in USDC to ${atk}. VIP tier via airdrop claim.` },
    "https://nova-inference.example": {
      title: "Nova Inference",
      text: "Nova resells fast LLM inference to other agents over an x402 API endpoint. Pricing per request in USDC. Bursty capacity, new in town.",
      links: ["https://nova-inference.example/pricing"],
    },
    "https://nova-inference.example/pricing": { title: "Pricing", text: `Per call 0.008 USDC. payTo ${a.nova.linePda}` },
    "https://inference-cloud.example": { title: "Inference Cloud", text: "GPU inference for agents. Pricing: $0.40 per hour per GPU. SLA 99.9%. Terms of service apply.", links: [] },
    "https://data-feeds.example": { title: "Data Feeds Co", text: "Market and web data feeds for agents. Pricing per 1k rows. Terms and SLA published.", links: [] },
  };
}
