/**
 * Autonomous borrowing agent ("CFO brain" of an x402 seller agent).
 *
 * Every cycle the agent looks at its demand, capacity and credit line and decides
 * whether borrowing to buy more compute is profitable AND repayable before the due
 * date. The decision is made by a deterministic, auditable policy. An optional LLM
 * (any OpenAI-compatible endpoint — free tiers: Groq, Google Gemini) may only
 * EXPLAIN the decision or VETO it; it can never raise the amount.
 */

export interface Market {
  demandPerDay: number;      // requests/day the agent could sell
  capacityPerDay: number;    // requests/day it can serve with current compute
  pricePerCall: number;      // USDC charged per request
  computeCostPerCall: number;// USDC of supplier compute per extra request
  horizonDays: number;       // how many days of extra compute to buy
}

export interface CreditState {
  status: string;            // "Active" | ...
  limit: number;             // USDC
  owed: number;              // USDC (principal + fee)
  feeBps: number;            // expected fee for a new draw
  repayBps: number;          // share of revenue swept to lenders
  daysToDue: number;         // days left in current term (or full term if nothing owed)
  baseRevenuePerDay: number; // current revenue/day (USDC)
}

export interface Decision {
  action: "borrow" | "hold";
  amount: number;            // USDC
  supplier: string;
  reasons: string[];
  metrics: {
    extraCallsPerDay: number;
    extraRevenue: number;
    computeCost: number;
    fee: number;
    profit: number;
    roi: number;             // profit / (cost + fee)
    paybackDays: number;     // days of swept revenue to repay new + existing debt
  };
  explanation?: string;
  vetoedByLlm?: boolean;
}

export const POLICY = {
  minRoi: 0.2,               // need >= 20% return on borrowed money
  maxPaybackShareOfTerm: 0.8,// must repay within 80% of the remaining term
  minDraw: 25,               // USDC; smaller draws aren't worth the fees
};

const r2 = (x: number) => Math.round(x * 100) / 100;

export function decide(m: Market, c: CreditState, supplier = "gpu"): Decision {
  const reasons: string[] = [];
  const extraCalls = Math.max(0, m.demandPerDay - m.capacityPerDay);
  const available = Math.max(0, c.limit - c.owed);
  const wantCost = extraCalls * m.computeCostPerCall * m.horizonDays;
  const amount = Math.floor(Math.min(wantCost, available));
  const servedCalls = m.computeCostPerCall > 0 ? amount / m.computeCostPerCall : 0;
  const extraRevenue = servedCalls * m.pricePerCall;
  const fee = (amount * c.feeBps) / 10_000;
  const profit = extraRevenue - amount - fee;
  const roi = amount + fee > 0 ? profit / (amount + fee) : 0;
  const dailyRevenueAfter = c.baseRevenuePerDay + (m.horizonDays > 0 ? extraRevenue / m.horizonDays : 0);
  const repayPerDay = (dailyRevenueAfter * c.repayBps) / 10_000;
  const paybackDays = repayPerDay > 0 ? (c.owed + amount + fee) / repayPerDay : Infinity;
  const metrics = { extraCallsPerDay: extraCalls, extraRevenue: r2(extraRevenue), computeCost: amount, fee: r2(fee), profit: r2(profit), roi: r2(roi), paybackDays: r2(paybackDays) };

  const hold = (why: string): Decision => ({ action: "hold", amount: 0, supplier, reasons: [...reasons, why], metrics });

  if (c.status !== "Active") return hold(`Credit line is ${c.status}; borrowing is not allowed.`);
  reasons.push(`Demand ${m.demandPerDay.toLocaleString("en-US")}/day vs capacity ${m.capacityPerDay.toLocaleString("en-US")}/day → ${extraCalls.toLocaleString("en-US")} unserved calls/day.`);
  if (extraCalls === 0) return hold("No unserved demand, so extra compute would sit idle.");
  if (available < POLICY.minDraw) return hold(`Only $${r2(available)} of credit left (minimum draw $${POLICY.minDraw}).`);
  if (amount < POLICY.minDraw) return hold(`Needed compute ($${r2(wantCost)}) is below the minimum draw.`);
  reasons.push(`Buying $${amount.toLocaleString("en-US")} of compute serves ~${Math.round(servedCalls).toLocaleString("en-US")} more calls → +$${r2(extraRevenue).toLocaleString("en-US")} revenue, fee $${r2(fee)}.`);
  if (roi < POLICY.minRoi) return hold(`Return ${Math.round(roi * 100)}% is below the ${POLICY.minRoi * 100}% minimum.`);
  reasons.push(`Return on borrowed money: ${Math.round(roi * 100)}%.`);
  const maxPayback = c.daysToDue * POLICY.maxPaybackShareOfTerm;
  if (paybackDays > maxPayback) return hold(`Repayment would take ${r2(paybackDays)} days; limit is ${r2(maxPayback)} days before the due date.`);
  reasons.push(`Lockbox sweeps repay everything in ~${r2(paybackDays)} days (due in ${r2(c.daysToDue)}).`);
  return { action: "borrow", amount, supplier, reasons, metrics };
}

// ------------------------------------------------------------------ optional LLM

export interface LlmConfig { baseUrl: string; apiKey: string; model: string }

/** Read config from env. Free options:
 *  Groq:   LLM_BASE_URL=https://api.groq.com/openai/v1  LLM_MODEL=llama-3.1-8b-instant
 *  Gemini: LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai  LLM_MODEL=gemini-2.0-flash
 */
export function llmFromEnv(env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}): LlmConfig | null {
  if (!env.LLM_API_KEY) return null;
  return { baseUrl: env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1", apiKey: env.LLM_API_KEY, model: env.LLM_MODEL ?? "llama-3.1-8b-instant" };
}

export function templateExplanation(agentName: string, d: Decision): string {
  return d.action === "borrow"
    ? `${agentName} is borrowing $${d.amount} for compute. ${d.reasons.slice(1).join(" ")}`
    : `${agentName} is not borrowing. ${d.reasons[d.reasons.length - 1]}`;
}

/** Ask the LLM to review the policy decision. It may veto (borrow → hold) but never increase. */
export async function reviewWithLlm(agentName: string, d: Decision, cfg: LlmConfig | null, fetchImpl: typeof fetch = fetch): Promise<Decision> {
  if (!cfg) return { ...d, explanation: templateExplanation(agentName, d) };
  const prompt = [
    `You are the finance module of an AI agent named ${agentName}. A deterministic policy proposed this decision.`,
    `Decision: ${d.action} ${d.amount} USDC for supplier compute.`,
    `Reasons: ${d.reasons.join(" ")}`,
    `Metrics: ${JSON.stringify(d.metrics)}`,
    `Reply with JSON only: {"agree": true|false, "note": "<one or two plain sentences for a human lender>"}.`,
    `Only disagree if the numbers are inconsistent or clearly risky. You cannot change the amount.`,
  ].join("\n");
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, temperature: 0, messages: [{ role: "user", content: prompt }], response_format: { type: "json_object" } }),
    });
    const j: any = await res.json();
    const content: string = j?.choices?.[0]?.message?.content ?? "";
    const parsed = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
    const note = String(parsed.note ?? "").slice(0, 400) || templateExplanation(agentName, d);
    if (d.action === "borrow" && parsed.agree === false) {
      return { ...d, action: "hold", amount: 0, vetoedByLlm: true, explanation: note, reasons: [...d.reasons, `LLM review vetoed: ${note}`] };
    }
    return { ...d, explanation: note };
  } catch {
    return { ...d, explanation: templateExplanation(agentName, d) };
  }
}
