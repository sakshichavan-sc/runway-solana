/**
 * Autonomous borrower on devnet. The agent reads its own credit line from chain,
 * decides with the policy in src/agent.ts (optionally reviewed by a free LLM),
 * and if it decides to borrow it calls `draw` itself — no human in the loop.
 *
 *   AGENT=atlas DEMAND=100000 CAPACITY=70000 npx tsx scripts/agent-run.ts
 *   (add LLM_API_KEY / LLM_BASE_URL / LLM_MODEL for an LLM-written explanation)
 */
import * as C from "./common.ts";
import { decide, reviewWithLlm, llmFromEnv } from "../src/agent.ts";
import { draw } from "./devnet.ts";

const name = process.env.AGENT ?? "atlas";
const agent = C.kp(name).publicKey;
const line: any = await C.program.account.creditLine.fetch(C.linePda(agent));
const config: any = await C.program.account.config.fetch(C.configPda);
const n = (x: any) => Number(x.toString()) / 1e6;
const slot = await C.connection.getSlot();
const SLOT_SEC = 0.4;
const owed = n(line.principalOwed) + n(line.feeOwed);
const daysToDue = line.dueSlot.toString() !== "0"
  ? Math.max(0, (Number(line.dueSlot.toString()) - slot) * SLOT_SEC / 86_400)
  : Number(config.params.termSlots.toString()) * SLOT_SEC / 86_400;

const status = Object.keys(line.status)[0];
const decision = decide(
  {
    demandPerDay: Number(process.env.DEMAND ?? 100_000),
    capacityPerDay: Number(process.env.CAPACITY ?? 70_000),
    pricePerCall: Number(process.env.PRICE ?? 0.01),
    computeCostPerCall: Number(process.env.COMPUTE_COST ?? 0.004),
    horizonDays: Number(process.env.HORIZON_DAYS ?? 14),
  },
  {
    status: status.charAt(0).toUpperCase() + status.slice(1),
    limit: n(line.limit), owed,
    feeBps: Number(config.params.tierFeeBps[line.tier].toString()),
    repayBps: Number(config.params.repayBps.toString()),
    // Demo params use minutes; treat the configured term as 30 business days for the policy.
    daysToDue: process.env.DEMO_DAYS_TO_DUE ? Number(process.env.DEMO_DAYS_TO_DUE) : Math.max(daysToDue, 30),
    baseRevenuePerDay: Number(process.env.BASE_REVENUE ?? 700),
  },
);
const reviewed = await reviewWithLlm(name, decision, llmFromEnv());
console.log(`\n${name.toUpperCase()} decision: ${reviewed.action.toUpperCase()} ${reviewed.amount ? "$" + reviewed.amount : ""}`);
for (const r of reviewed.reasons) console.log("  - " + r);
console.log(`\n${reviewed.explanation}\n`);
if (reviewed.action === "borrow") await draw(name, reviewed.amount, "supplier-gpu");
