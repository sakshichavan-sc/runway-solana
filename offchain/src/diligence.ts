/**
 * Off-chain due diligence with Firecrawl.
 *
 * Before the scorer signs, Runway crawls the borrower's public web presence the
 * way a credit analyst would read a company's website:
 *   - is the business real and does it describe a paid x402 service?
 *   - does its public pricing/docs page publish the credit-line PDA as payTo?
 *     (and NOT some other wallet — an early warning of revenue diversion)
 *   - does the copy contain scam / exploit red flags?
 * Suppliers get a similar check before the admin approves them.
 *
 * Diligence only ADJUSTS the score and adds reason codes. It never hard-declines on
 * its own (web pages are noisy); hard declines come from on-chain revenue evidence.
 *
 * Free by default: with FIRECRAWL_API_KEY it uses Firecrawl's /scrape (free tier
 * credits); without a key it falls back to a plain fetch + HTML-to-text.
 */

export interface PageText { url: string; ok: boolean; status: number; title: string; text: string; links: string[]; via: "firecrawl" | "fetch" | "fixture" }

export type Fetcher = (url: string) => Promise<PageText>;

const SOLANA_ADDR = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

export const RED_FLAGS = [
  "guaranteed return", "guaranteed profit", "risk-free", "risk free", "100x", "1000x", "double your",
  "presale", "airdrop claim", "send sol to", "we were hacked", "exploit", "rug pull", "withdrawals paused",
];

const SERVICE_WORDS = ["x402", "api", "per request", "per call", "pricing", "usdc", "endpoint", "agent"];

/** Firecrawl scrape (v1 API). Throws on transport error so callers can fall back. */
export function firecrawlFetcher(apiKey: string, base = "https://api.firecrawl.dev/v1"): Fetcher {
  return async (url) => {
    const res = await fetch(`${base}/scrape`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ url, formats: ["markdown", "links"], onlyMainContent: false, timeout: 30000 }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j?.success) {
      return { url, ok: false, status: j?.data?.metadata?.statusCode ?? res.status, title: "", text: String(j?.error ?? ""), links: [], via: "firecrawl" };
    }
    const d = j.data ?? {};
    return {
      url, ok: (d.metadata?.statusCode ?? 200) < 400, status: d.metadata?.statusCode ?? 200,
      title: d.metadata?.title ?? "", text: d.markdown ?? "", links: d.links ?? [], via: "firecrawl",
    };
  };
}

/** Zero-cost fallback: fetch + crude HTML to text. */
export function plainFetcher(): Fetcher {
  return async (url) => {
    try {
      const res = await fetch(url, { headers: { "user-agent": "RunwayDiligence/1.0" } });
      const html = await res.text();
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
      const links = [...html.matchAll(/href="([^"]+)"/gi)].map((m) => new URL(m[1], url).toString());
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
        .replace(/\s+/g, " ").trim();
      return { url, ok: res.ok, status: res.status, title, text, links, via: "fetch" };
    } catch (e) {
      return { url, ok: false, status: 0, title: "", text: String(e), links: [], via: "fetch" };
    }
  };
}

/** Use Firecrawl if a key is configured, falling back to plain fetch per page on failure. */
export function defaultFetcher(apiKey = (globalThis as any).process?.env?.FIRECRAWL_API_KEY as string | undefined): Fetcher {
  const plain = plainFetcher();
  if (!apiKey) return plain;
  const fc = firecrawlFetcher(apiKey);
  return async (url) => {
    try {
      const r = await fc(url);
      return r.ok ? r : await plain(url);
    } catch {
      return plain(url);
    }
  };
}

export interface Check { id: string; ok: boolean; weight: number; detail: string }

export interface DiligenceReport {
  subject: string;
  pagesCrawled: number;
  via: string;
  checks: Check[];
  scoreAdjustment: number; // added to the 0-1000 credit score
  redFlags: string[];
  addressesSeen: string[];
}

/** Pick the most useful sub-pages to crawl (pricing, docs, about, status). */
export function pickPages(home: PageText, max = 3): string[] {
  const want = ["pricing", "docs", "api", "about", "terms", "status"];
  const host = (() => { try { return new URL(home.url).host; } catch { return ""; } })();
  const same = home.links.filter((l) => { try { return new URL(l).host === host; } catch { return false; } });
  const picked: string[] = [];
  for (const w of want) {
    const hit = same.find((l) => l.toLowerCase().includes(w) && !picked.includes(l));
    if (hit) picked.push(hit);
    if (picked.length >= max) break;
  }
  return picked;
}

export async function agentDiligence(opts: { siteUrl: string; expectedPayTo?: string; fetcher?: Fetcher; maxPages?: number }): Promise<DiligenceReport> {
  const fetcher = opts.fetcher ?? defaultFetcher();
  const home = await fetcher(opts.siteUrl);
  const pages = [home];
  if (home.ok) for (const u of pickPages(home, opts.maxPages ?? 3)) pages.push(await fetcher(u));
  const live = pages.filter((p) => p.ok);
  const all = live.map((p) => p.text).join("\n").toLowerCase();
  const rawAll = live.map((p) => p.text).join("\n");

  const checks: Check[] = [];
  checks.push({ id: "SITE_LIVE", ok: home.ok && home.text.length > 80, weight: 50, detail: home.ok ? `Website reachable (${live.length} page${live.length === 1 ? "" : "s"} read)` : `Website unreachable (status ${home.status})` });

  const serviceHits = SERVICE_WORDS.filter((w) => all.includes(w));
  checks.push({ id: "DESCRIBES_SERVICE", ok: serviceHits.length >= 3, weight: 40, detail: serviceHits.length >= 3 ? `Describes a paid API service (${serviceHits.slice(0, 4).join(", ")})` : "Site does not clearly describe a paid service" });

  const addrs = [...new Set(rawAll.match(SOLANA_ADDR) ?? [])];
  if (opts.expectedPayTo) {
    const published = addrs.includes(opts.expectedPayTo);
    const others = addrs.filter((a) => a !== opts.expectedPayTo);
    checks.push({
      id: "PAYTO_PUBLISHED", ok: published && others.length === 0, weight: 60,
      detail: published
        ? others.length === 0 ? "Public docs list the credit line as the payment address" : `Docs list the credit line, but also ${others.length} other address(es)`
        : others.length ? `Docs advertise a different payment address (${others[0].slice(0, 6)}…)` : "No payment address published",
    });
  }

  const flags = RED_FLAGS.filter((f) => all.includes(f));
  checks.push({ id: "NO_RED_FLAGS", ok: flags.length === 0, weight: 120, detail: flags.length ? `Red-flag language: “${flags.slice(0, 3).join("”, “")}”` : "No scam or exploit language found" });

  // Score adjustment: failed checks subtract their weight; a fully clean profile adds a small bonus.
  let adj = 0;
  for (const c of checks) if (!c.ok) adj -= c.weight;
  if (checks.every((c) => c.ok)) adj += 40;

  return {
    subject: opts.siteUrl, pagesCrawled: pages.length, via: [...new Set(pages.map((p) => p.via))].join("+"),
    checks, scoreAdjustment: adj, redFlags: flags, addressesSeen: addrs,
  };
}

export async function supplierDiligence(opts: { siteUrl: string; fetcher?: Fetcher }): Promise<DiligenceReport> {
  const fetcher = opts.fetcher ?? defaultFetcher();
  const home = await fetcher(opts.siteUrl);
  const pages = [home];
  if (home.ok) for (const u of pickPages(home, 2)) pages.push(await fetcher(u));
  const all = pages.filter((p) => p.ok).map((p) => p.text).join("\n").toLowerCase();
  const flags = RED_FLAGS.filter((f) => all.includes(f));
  const checks: Check[] = [
    { id: "SITE_LIVE", ok: home.ok, weight: 100, detail: home.ok ? "Supplier website reachable" : "Supplier website unreachable" },
    { id: "HAS_PRICING_OR_TERMS", ok: /pricing|terms|sla|per hour|per token|\$\d/.test(all), weight: 50, detail: /pricing|terms|sla/.test(all) ? "Publishes pricing or terms" : "No pricing or terms found" },
    { id: "NO_RED_FLAGS", ok: flags.length === 0, weight: 150, detail: flags.length ? `Red-flag language: “${flags[0]}”` : "No scam or exploit language found" },
  ];
  let adj = 0;
  for (const c of checks) if (!c.ok) adj -= c.weight;
  return { subject: opts.siteUrl, pagesCrawled: pages.length, via: [...new Set(pages.map((p) => p.via))].join("+"), checks, scoreAdjustment: adj, redFlags: flags, addressesSeen: [] };
}

/** Fold a diligence report into a credit score result (pure). */
export function applyDiligence<T extends { score: number; tier: 0 | 1 | 2 | null; reasons: { code: string; impact: string; detail: string }[] }>(s: T, d: DiligenceReport): T {
  const score = Math.max(0, Math.min(1000, s.score + d.scoreAdjustment));
  const hardDeclined = s.tier === null && s.reasons.some((r) => r.code === "DECLINE" && r.detail.includes("hard"));
  const tier: T["tier"] = hardDeclined ? null : score >= 750 ? 0 : score >= 550 ? 1 : score >= 350 ? 2 : null;
  const reasons = [
    ...s.reasons.filter((r) => r.code !== "DECLINE"),
    ...d.checks.map((c) => ({ code: `DD_${c.id}`, impact: c.ok ? "positive" : "negative", detail: `Web check: ${c.detail}` })),
  ];
  if (tier === null) reasons.push({ code: "DECLINE", impact: "negative", detail: hardDeclined ? "Declined: hard risk flag" : "Declined: score below 350 after due diligence" });
  return { ...s, score, tier, reasons };
}

/** Deterministic site fixtures for the simulator / dashboard (same code path as live crawling). */
export function fixtureFetcher(pages: Record<string, { title: string; text: string; links?: string[] }>): Fetcher {
  return async (url) => {
    const p = pages[url];
    if (!p) return { url, ok: false, status: 404, title: "", text: "", links: [], via: "fixture" };
    return { url, ok: true, status: 200, title: p.title, text: p.text, links: p.links ?? [], via: "fixture" };
  };
}
