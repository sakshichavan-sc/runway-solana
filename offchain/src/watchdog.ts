/**
 * Runway watchdog — risk MONITOR, not enforcer.
 *
 * It can only call `freeze` (stop new draws, seize revenue, book a provision).
 * Slashing happens on-chain from facts (due slot + grace), never on its word.
 *
 * Checks per borrower:
 *  1. PAYTO_CHANGED   — the agent's live x402 endpoint must advertise the
 *                       credit-line PDA as `payTo` (v1 JSON body or v2 PAYMENT-REQUIRED header).
 *  2. ENDPOINT_DOWN   — endpoint unreachable for N consecutive probes.
 *  3. REVENUE_COLLAPSE— lockbox inflow over the last 72h < 30% of the 30-day daily average.
 */

export type AlertCode = "PAYTO_CHANGED" | "ENDPOINT_DOWN" | "REVENUE_COLLAPSE";
export const REASON_CODES: Record<AlertCode, number> = { PAYTO_CHANGED: 1, ENDPOINT_DOWN: 2, REVENUE_COLLAPSE: 3 };

export interface Borrower {
  agent: string;
  linePda: string; // expected payTo
  endpoint: string; // a paid x402 resource of the agent
}

export interface PaymentRequirement {
  scheme: string;
  network: string;
  payTo: string;
  asset?: string;
  maxAmountRequired?: string;
}

/** Extract payment requirements from a 402 response (x402 v1 body or v2 header). */
export function parsePaymentRequired(status: number, headers: Record<string, string | null | undefined>, body: string): PaymentRequirement[] {
  if (status !== 402) return [];
  const header = headers["payment-required"] ?? headers["PAYMENT-REQUIRED"];
  const tryJson = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
  let doc: any = null;
  if (header) doc = tryJson(Buffer.from(header, "base64").toString("utf8")) ?? tryJson(header);
  if (!doc) doc = tryJson(body);
  const accepts: any[] = doc?.accepts ?? [];
  return accepts
    .filter((a) => a && typeof a.payTo === "string")
    .map((a) => ({ scheme: a.scheme, network: a.network, payTo: a.payTo, asset: a.asset, maxAmountRequired: a.maxAmountRequired ?? a.amount }));
}

/** All Solana requirements must pay the line PDA; any other Solana payTo is a diversion. */
export function payToOk(reqs: PaymentRequirement[], linePda: string): boolean {
  const sol = reqs.filter((r) => String(r.network).toLowerCase().includes("solana"));
  return sol.length > 0 && sol.every((r) => r.payTo === linePda);
}

export interface RevenueWindow { last72h: number; avgDaily30d: number }
export function revenueCollapsed(w: RevenueWindow): boolean {
  return w.avgDaily30d > 0 && w.last72h / 3 < 0.3 * w.avgDaily30d;
}

export interface ProbeResult { agent: string; ok: boolean; alert?: AlertCode; detail: string }

export async function probe(b: Borrower, fetchImpl: typeof fetch = fetch): Promise<ProbeResult> {
  try {
    const res = await fetchImpl(b.endpoint, { method: "GET", headers: { accept: "application/json" } });
    const headers: Record<string, string | null> = {};
    res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    const reqs = parsePaymentRequired(res.status, headers, await res.text());
    if (res.status !== 402) return { agent: b.agent, ok: true, detail: `status ${res.status} (not a paywalled response)` };
    if (!payToOk(reqs, b.linePda)) {
      const seen = reqs.map((r) => r.payTo).join(",");
      return { agent: b.agent, ok: false, alert: "PAYTO_CHANGED", detail: `payTo=${seen} expected ${b.linePda}` };
    }
    return { agent: b.agent, ok: true, detail: "payTo = credit line PDA" };
  } catch (e) {
    return { agent: b.agent, ok: false, alert: "ENDPOINT_DOWN", detail: String(e) };
  }
}

/**
 * Long-running loop. `freeze` is injected so this file stays dependency-free;
 * see scripts/watchdog-run.ts for the @solana/web3.js + Anchor wiring.
 */
export async function runWatchdog(opts: {
  borrowers: () => Promise<Borrower[]>;
  revenue: (agent: string) => Promise<RevenueWindow>;
  freeze: (agent: string, reason: number) => Promise<string>;
  record?: (r: ProbeResult & { tx?: string }) => Promise<void>;
  intervalMs?: number;
  downThreshold?: number;
  once?: boolean;
}) {
  const downs = new Map<string, number>();
  do {
    for (const b of await opts.borrowers()) {
      let r = await probe(b);
      if (r.alert === "ENDPOINT_DOWN") {
        const n = (downs.get(b.agent) ?? 0) + 1; downs.set(b.agent, n);
        if (n < (opts.downThreshold ?? 5)) r = { ...r, ok: true, alert: undefined };
      } else downs.delete(b.agent);
      if (!r.alert && revenueCollapsed(await opts.revenue(b.agent))) r = { agent: b.agent, ok: false, alert: "REVENUE_COLLAPSE", detail: "72h inflow < 30% of 30d average" };
      let tx: string | undefined;
      if (r.alert) tx = await opts.freeze(b.agent, REASON_CODES[r.alert]);
      await opts.record?.({ ...r, tx });
    }
    if (!opts.once) await new Promise((res) => setTimeout(res, opts.intervalMs ?? 15_000));
  } while (!opts.once);
}
