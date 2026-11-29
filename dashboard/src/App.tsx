import React, { useEffect, useMemo, useRef, useState } from "react";
import { Engine, RunwayError, SLOTS_PER_DAY, type Line } from "../../offchain/src/engine.ts";
import { buildWorld, simSites } from "../../offchain/src/simulate.ts";
import { agentDiligence, applyDiligence, fixtureFetcher, type DiligenceReport } from "../../offchain/src/diligence.ts";
import { decide, templateExplanation, type Decision } from "../../offchain/src/agent.ts";
import { buildBriefing, buildAlert } from "../../offchain/src/voice.ts";
import { Settings, loadSettings, speak, type VoiceSettings } from "./Voice.tsx";
import { score, type ScoreResult } from "../../offchain/src/scorer.ts";
import { toRaw as U, usdc, TIER_NAMES } from "../../offchain/src/math.ts";
import { DevnetView } from "./Devnet.tsx";

const AGENT_IDS = ["atlas", "mirage", "nova"] as const;
type AgentId = (typeof AGENT_IDS)[number];
const START_SLOT = 300_000_000;

const pct = (a: bigint, b: bigint) => (b === 0n ? 0 : Number((a * 10_000n) / b) / 100);
const $ = (v: bigint, dp = 0) => `$${usdc(v, dp)}`;
const day = (slot: number) => `Day ${Math.floor((slot - START_SLOT) / SLOTS_PER_DAY)}`;

interface Toast { tone: "good" | "bad"; text: React.ReactNode }

/** Atlas's market: sells research at $0.01/call; extra compute costs $0.004/call. */
const MARKET = { demandPerDay: 100_000, capacityPerDay: 70_000, pricePerCall: 0.01, computeCostPerCall: 0.004, horizonDays: 14 };

function useWorld() {
  return useMemo(() => {
    const w = buildWorld(42);
    const scores = {} as Record<AgentId, ScoreResult>;
    for (const a of w.agents) scores[a.id as AgentId] = score({ agent: a.address, now: w.now, payments: w.payments, wallets: w.wallets, publicFunders: w.publicFunders });
    return { w, scores };
  }, []);
}

function freshEngine() {
  const e = new Engine();
  e.slot = START_SLOT;
  e.registerSupplier("gpu", "Inference Cloud");
  e.registerSupplier("data", "Data Feeds Co");
  for (const id of AGENT_IDS) e.fundAgent(id, U(6_000));
  e.fundLender("Lender A", U(250_000));
  e.fundLender("Lender B", U(100_000));
  return e;
}

export default function App() {
  const { w, scores: baseScores } = useWorld();
  const [dd, setDd] = useState<Partial<Record<AgentId, DiligenceReport>>>({});
  useEffect(() => {
    const fx = fixtureFetcher(simSites(w));
    Promise.all(w.agents.map(async (a) => [a.id, await agentDiligence({ siteUrl: a.site, expectedPayTo: a.linePda, fetcher: fx })] as const))
      .then((rs) => setDd(Object.fromEntries(rs)));
  }, [w]);
  const ddReady = AGENT_IDS.every((id) => dd[id]);
  const scores = useMemo(() => {
    const out = {} as Record<AgentId, ScoreResult>;
    for (const id of AGENT_IDS) out[id] = dd[id] ? applyDiligence(baseScores[id], dd[id]!) : baseScores[id];
    return out;
  }, [dd, baseScores]);
  const [voice, setVoice] = useState<VoiceSettings>(loadSettings);
  const [showSettings, setShowSettings] = useState(false);
  const [decision, setDecision] = useState<Decision | null>(null);
  const eng = useRef<Engine>(freshEngine());
  const [, setTick] = useState(0);
  const [mode, setMode] = useState<"demo" | "devnet">("demo");
  const [sel, setSel] = useState<AgentId>("atlas");
  const [done, setDone] = useState<number>(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [lastRibbon, setLastRibbon] = useState(0);
  const e = eng.current;
  const refresh = () => setTick((t) => t + 1);

  /** Run an action; protocol rejections become a visible, explained toast. */
  const act = (fn: () => React.ReactNode | void, okText?: React.ReactNode) => {
    const before = e.sweeps.length;
    try {
      const r = fn();
      setToast(okText || r ? { tone: "good", text: (r as React.ReactNode) ?? okText } : null);
    } catch (err) {
      if (err instanceof RunwayError) setToast({ tone: "bad", text: <>Rejected by the program: <code>{err.code}</code>{err.message.includes(":") ? ` — ${err.message.split(": ").slice(1).join(": ")}` : ""}</> });
      else setToast({ tone: "bad", text: String(err) });
    }
    if (e.sweeps.length > before) setLastRibbon(e.sweeps.length);
    e.checkInvariants();
    refresh();
  };

  const steps: { title: string; detail: string; run: () => React.ReactNode }[] = [
    {
      title: "Fund the lending pool",
      detail: "Two lenders deposit USDC and receive pool shares.",
      run: () => { e.deposit("Lender A", U(250_000)); e.deposit("Lender B", U(100_000)); return "Pool funded with $350,000. Shares minted 1:1."; },
    },
    {
      title: "Underwrite three agents",
      detail: "The scorer reads each agent's x402 revenue and Firecrawl checks its website. Only signed scores can open a line.",
      run: () => {
        e.openLine("atlas", scores.atlas, U(2_500));
        e.openLine("nova", scores.nova, U(100));
        try { e.openLine("mirage", scores.mirage, U(2_500)); } catch { /* expected */ }
        setSel("mirage");
        return <>Atlas and Nova approved. Mirage declined: {$(scores.mirage.grossRevenue30d)} claimed, only {$(scores.mirage.verifiedRevenue30d)} verified, and its website promises “guaranteed returns”.</>;
      },
    },
    {
      title: "Atlas decides to borrow",
      detail: "The agent sees unserved demand, checks the return and repayment time, and draws compute on its own.",
      run: () => {
        setSel("atlas");
        const l = e.line("atlas");
        const d0 = decide(MARKET, { status: l.status, limit: Number(l.limit) / 1e6, owed: Number(l.principalOwed + l.feeOwed) / 1e6, feeBps: 400, repayBps: 1500, daysToDue: 30, baseRevenuePerDay: 700 }, "gpu");
        const d1 = { ...d0, explanation: templateExplanation("Atlas", d0) };
        setDecision(d1);
        if (d1.action !== "borrow") return <>Atlas decided not to borrow: {d1.reasons.at(-1)}</>;
        const amt = U(d1.amount);
        const id = e.draw("atlas", "gpu", amt);
        e.settle(id, (amt * 85n) / 100n);
        e.closeDraw(id, "atlas");
        return <>Atlas borrowed {$(amt)} of compute from Inference Cloud (expected return {Math.round(d1.metrics.roi * 100)}%). It used 85%; {$(amt - (amt * 85n) / 100n)} went back to lenders, not to Atlas.</>;
      },
    },
    {
      title: "Atlas tries to take the cash",
      detail: "Draw to its own wallet instead of a supplier.",
      run: () => { setSel("atlas"); e.draw("atlas", "atlas-own-wallet", U(200)); return ""; },
    },
    {
      title: "Atlas earns, lockbox repays",
      detail: "A month of x402 sales land in the lockbox. Each sweep pays lenders first.",
      run: () => {
        setSel("atlas");
        for (let i = 0; i < 30 && e.line("atlas").principalOwed + e.line("atlas").feeOwed > 0n; i++) { e.receiveRevenue("atlas", U(950 + ((i * 37) % 110))); e.sweep("atlas"); e.advanceDays(1); }
        const l = e.line("atlas");
        return l.repaidCycles > 0 ? <>Repaid in full. Limit stepped up to {$(l.limit)}.</> : <>Still owes {$(l.principalOwed + l.feeOwed, 2)}.</>;
      },
    },
    {
      title: "Nova diverts its revenue",
      detail: "Nova borrows, then points its x402 payTo at its own wallet. The watchdog notices.",
      run: () => {
        setSel("nova");
        const l = e.line("nova");
        const d = e.draw("nova", "data", l.limit); e.settle(d, l.limit); e.closeDraw(d, "nova");
        l.payToIsLockbox = false;
        e.receiveRevenue("nova", U(380));
        e.freeze("nova", "payTo no longer the credit line");
        alertVoice(buildAlert("freeze", "Nova Inference", "Its payment address no longer points at its credit line."));
        return <>Watchdog froze Nova. New draws are blocked and an expected loss of {$(l.provision, 2)} was booked against the pool.</>;
      },
    },
    {
      title: "Grace ends, Nova defaults",
      detail: "Anyone can trigger default once the on-chain deadline passes. Losses run through the waterfall.",
      run: () => {
        setSel("nova");
        const l = e.line("nova");
        if (e.slot <= l.dueSlot + e.ops.graceSlots) e.slot = l.dueSlot + e.ops.graceSlots + 1;
        const wf = e.defaultLine("nova");
        alertVoice(buildAlert("default", "Nova Inference", `The bond covered ${(Number(wf.fromBond) / 1e6).toFixed(2)} dollars.`));
        return <>Loss covered by bond {$(wf.fromBond, 2)}, reserve {$(wf.fromReserve, 2)}, insurance {$(wf.fromInsurance, 2)}. Lenders lost {$(wf.toSenior, 2)}.</>;
      },
    },
  ];

  const runStep = (i: number) => {
    act(() => steps[i].run());
    setDone((d) => Math.max(d, i + 1));
  };
  const reset = () => { eng.current = freshEngine(); setDone(0); setToast(null); setSel("atlas"); setLastRibbon(0); setDecision(null); refresh(); };

  const briefing = () => buildBriefing({
    navUsd: Number(e.nav()) / 1e6, sharePrice: Number(e.sharePrice()) / 1e6, feesUsd: Number(e.pool.totalFees) / 1e6,
    lossesUsd: Number(e.pool.totalLosses) / 1e6, insuranceUsd: Number(e.pool.insurance) / 1e6, utilizationPct: Number(e.utilization()) / 100,
    lines: [...e.lines.values()].map((l) => ({ name: w.agents.find((a) => a.id === l.agent)!.name, status: l.status, owedUsd: Number(l.principalOwed + l.feeOwed) / 1e6, limitUsd: Number(l.limit) / 1e6 })),
  });
  const say = async (text: string) => {
    const r = await speak(text, voice);
    if (r.error) setToast({ tone: "bad", text: <>Voice: {r.error} Using the browser voice instead.</> });
  };
  const alertVoice = (text: string) => { if (voice.alerts) void say(text); };

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <h1>Runway</h1>
          <p>Working capital for AI agents, repaid from their own x402 revenue. Borrowed money can only be spent with approved suppliers.</p>
        </div>
        <div className="top-actions">
        <button className="btn ghost" onClick={() => void say(briefing())}>Hear pool briefing</button>
        <button className="btn ghost" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>Settings</button>
        <div className="mode" role="group" aria-label="Data source">
          <button aria-pressed={mode === "demo"} onClick={() => setMode("demo")}>Simulation</button>
          <button aria-pressed={mode === "devnet"} onClick={() => setMode("devnet")}>Devnet</button>
        </div>
        </div>
      </header>
      {showSettings && <Settings value={voice} onChange={setVoice} onTest={() => void say("Runway voice is working.")} />}

      {mode === "devnet" ? <DevnetView /> : (
        <>
          <PoolBar e={e} />
          <div className="grid">
            <div className="col">
              <section className="panel" aria-labelledby="book-h">
                <h2 id="book-h">Loan book</h2>
                <div className="book">
                  {w.agents.map((a) => (
                    <AgentRow key={a.id} id={a.id as AgentId} name={a.name} kind={a.kind} s={scores[a.id as AgentId]} line={e.lines.get(a.id)} triedOpen={done >= 2} current={sel === a.id} onClick={() => setSel(a.id as AgentId)} maxGross={scores.mirage.grossRevenue30d} />
                  ))}
                </div>
              </section>
              <section className="panel" aria-labelledby="ctl-h">
                <h2 id="ctl-h">Manual controls</h2>
                <div className="controls">
                  <button className="btn ghost" onClick={() => act(() => { e.receiveRevenue(sel, U(500)); return `$500 x402 payment sent to ${sel}.`; })}>Pay {sel} $500</button>
                  <button className="btn ghost" onClick={() => act(() => { e.sweep(sel); })}>Sweep lockbox</button>
                  <button className="btn ghost" onClick={() => act(() => { e.advanceDays(1); return `Advanced to ${day(e.slot)}.`; })}>Advance 1 day</button>
                  <button className="btn ghost" onClick={() => act(() => { e.markLate(sel); })}>Mark late</button>
                  <button className="btn ghost" onClick={() => act(() => { e.freeze(sel, "manual"); })}>Freeze</button>
                  <button className="btn ghost" onClick={() => act(() => { e.unfreeze(sel); })}>Unfreeze</button>
                  <button className="btn ghost" onClick={() => act(() => { e.defaultLine(sel); })}>Trigger default</button>
                </div>
              </section>
            </div>

            <div className="col">
              <AgentFile id={sel} a={w.agents.find((x) => x.id === sel)!} s={scores[sel]} line={e.lines.get(sel)} e={e} lastRibbon={lastRibbon} dd={dd[sel]} decision={sel === "atlas" ? decision : null} />
            </div>

            <div className="col col-right">
              <section className="panel" aria-labelledby="sc-h">
                <h2 id="sc-h">Demo scenario</h2>
                <ol className="steps">
                  {steps.map((st, i) => (
                    <li key={st.title} className={`step ${i < done ? "done" : ""} ${i === done ? "next" : ""}`}>
                      <div><strong>{st.title}</strong><small>{st.detail}</small></div>
                      <button className="btn" disabled={i !== done || (i === 1 && !ddReady)} onClick={() => runStep(i)} aria-label={`Run: ${st.title}`}>{i < done ? "Done" : "Run"}</button>
                    </li>
                  ))}
                </ol>
                {toast && <div className={`toast ${toast.tone}`} role="status">{toast.text}</div>}
                <div className="controls" style={{ marginTop: 12 }}>
                  <button className="btn ghost" onClick={reset}>Reset simulation</button>
                </div>
              </section>
              <Ledger e={e} />
            </div>
          </div>
          <p className="footnote">
            Built on Solana with Supabase (indexer and live feed), Firecrawl (website due diligence) and ElevenLabs (voice briefings). Simulation mode runs the same accounting as the Solana program: identical risk math (cross-checked against the Rust crate on 2,000 vectors) and the same instruction rules and error codes. Signatures shown here are simulated. Switch to Devnet to see live transactions.
          </p>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- pool

function PoolBar({ e }: { e: Engine }) {
  const p = e.pool;
  const total = p.idle + p.outstanding;
  const navNum = e.nav();
  const price = e.sharePrice();
  const outW = pct(p.outstanding - (p.provisions < p.outstanding ? p.provisions : p.outstanding), total);
  const provW = pct(p.provisions, total);
  const util = Number(e.utilization()) / 100;
  return (
    <section className="pool" aria-label="Lending pool">
      <div className="pool-figs">
        <div className="fig"><b className="num">{$(navNum)}</b><span>Pool value</span></div>
        <div className="fig"><b className="num">{usdc(price, 4)}</b><span>Share price (USDC)</span></div>
        <div className="fig small"><b className="num">{util.toFixed(1)}%</b><span>Lent out (cap 80%)</span></div>
        <div className="fig small"><b className="num delta-up">{$(p.totalFees, 2)}</b><span>Fees earned</span></div>
        <div className="fig small"><b className="num">{$(p.insurance, 2)}</b><span>Insurance fund</span></div>
        <div className="fig small"><b className={`num ${p.totalLosses > 0n ? "delta-down" : ""}`}>{$(p.totalLosses, 2)}</b><span>Lender losses</span></div>
      </div>
      <div className="bar" role="img" aria-label={`Outstanding ${util.toFixed(1)} percent of pool`}>
        <i className="seg-out" style={{ width: `${outW}%` }} />
        <i className="seg-prov" style={{ width: `${provW}%` }} />
        <span className="cap" style={{ left: "80%" }} />
      </div>
      <div className="bar-legend">
        <span><em style={{ background: "#22395a", outline: "1px solid #4a6286" }} />Idle cash {$(p.idle)}</span>
        <span><em style={{ background: "var(--lender)" }} />Lent to agents {$(p.outstanding)}</span>
        <span><em style={{ background: "var(--danger)" }} />Expected loss {$(p.provisions, 2)}</span>
        <span>White line: 80% lending cap</span>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- loan book

function statusOf(line: Line | undefined, s: ScoreResult, triedOpen: boolean) {
  if (line) return line.status;
  if (triedOpen && s.tier === null) return "Declined";
  return "None";
}

function AgentRow(props: { id: AgentId; name: string; kind: string; s: ScoreResult; line?: Line; triedOpen: boolean; current: boolean; onClick: () => void; maxGross: bigint }) {
  const { s, line } = props;
  const st = statusOf(line, s, props.triedOpen);
  return (
    <button className="agent" aria-current={props.current} onClick={props.onClick}>
      <div className="agent-head">
        <strong>{props.name}</strong>
        <span className={`pill ${st}`}>{st === "None" ? "No line" : st}</span>
      </div>
      <div className="agent-head"><small>{props.kind}</small><small className="num">Score {s.score}{s.tier !== null ? ` · Tier ${TIER_NAMES[s.tier]}` : ""}</small></div>
      <div className="revpair">
        <div className="gross"><span>Claimed</span><span className="track"><i style={{ width: `${pct(s.grossRevenue30d, props.maxGross)}%` }} /></span><span className="num">{$(s.grossRevenue30d)}</span></div>
        <div className="verified"><span>Verified</span><span className="track"><i style={{ width: `${pct(s.verifiedRevenue30d, props.maxGross)}%` }} /></span><span className="num">{$(s.verifiedRevenue30d)}</span></div>
      </div>
    </button>
  );
}

// ---------------------------------------------------------------- underwriting file

function AgentFile({ id, a, s, line, e, lastRibbon, dd, decision }: { id: AgentId; a: { name: string; kind: string; blurb: string; address: string; site: string }; s: ScoreResult; line?: Line; e: Engine; lastRibbon: number; dd?: DiligenceReport; decision: Decision | null }) {
  const maxW = Math.max(...s.weekly.slice(0, 4), 1);
  const needle = Math.min(100, s.score / 10);
  const sweeps = e.sweeps.map((x, i) => ({ ...x, i })).filter((x) => x.agent === id).slice(-10).reverse();
  const owedNow = line ? line.principalOwed + line.feeOwed : 0n;
  const drawnCycle = line ? line.totalRepaid + owedNow : 0n;
  const st = statusOf(line, s, e.events.some((ev) => ev.kind === "open_line"));
  return (
    <>
      <section className="panel" aria-labelledby="file-h">
        <div className="file-head">
          <div>
            <h2 id="file-h">{a.name}</h2>
            <p>{a.kind}. {a.blurb}.</p>
            <div className="addr">{a.address}</div>
          </div>
          <span className={`pill ${st}`}>{st === "None" ? "No line" : st}</span>
        </div>

        <div className="scale" aria-label={`Credit score ${s.score} of 1000`}>
          <div className="scale-wrap">
            <div className="scale-track">
              <div className="z0">Declined</div><div className="z1">Tier C</div><div className="z2">Tier B</div><div className="z3">Tier A</div>
            </div>
            <span className="needle" style={{ left: `calc(${needle}% - 1px)` }}><b className="num">{s.score}</b></span>
          </div>
          <div className="scale-ticks"><span>0</span><span>350</span><span>550</span><span>750</span><span>1000</span></div>
        </div>

        <div className="split2">
          <div>
            <h3>Why this score</h3>
            <ul className="reasons">{s.reasons.filter((r) => !r.code.startsWith("DD_")).map((r) => <li key={r.code} className={r.impact}>{r.detail}</li>)}</ul>
            {dd && (
              <>
                <h3>Website check <span className="via">Firecrawl · {dd.pagesCrawled} pages · {dd.scoreAdjustment >= 0 ? "+" : ""}{dd.scoreAdjustment} points</span></h3>
                <ul className="reasons">{dd.checks.map((c) => <li key={c.id} className={c.ok ? "positive" : "negative"}>{c.detail}</li>)}</ul>
                <div className="addr">{a.site}</div>
              </>
            )}
          </div>
          <div>
            <h3>Verified revenue by week</h3>
            <div className="weeks" aria-hidden="true">
              {s.weekly.slice(0, 4).map((v, i) => <div key={i} style={{ height: `${(v / maxW) * 100}%` }}><span className="num">${Math.round(v).toLocaleString()}</span></div>)}
            </div>
            <div className="weeks-l"><span>Wk 1</span><span>Wk 2</span><span>Wk 3</span><span>Wk 4</span></div>
            <h3>Credit line</h3>
            {line ? (
              <dl className="terms">
                <dt>Limit</dt><dd>{$(line.limit)}</dd>
                <dt>Owed now</dt><dd>{$(owedNow, 2)}</dd>
                <dt>Bond posted</dt><dd>{$(line.bond)}</dd>
                <dt>Reserve held</dt><dd>{$(line.reserve, 2)}</dd>
                <dt>Repaid cycles</dt><dd>{line.repaidCycles}</dd>
                <dt>Due</dt><dd>{line.status === "Defaulted" ? "Written off" : line.dueSlot ? day(line.dueSlot) : "Nothing due"}</dd>
                <dt>x402 payTo</dt><dd className={line.payToIsLockbox ? "" : "bad"}>{line.payToIsLockbox ? "Credit line" : "Changed"}</dd>
                {line.writtenOff > 0n && <><dt>Written off</dt><dd className="bad">{$(line.writtenOff, 2)}</dd></>}
              </dl>
            ) : <p className="empty">{s.tier === null ? "Declined. The scorer will not sign a score for this agent, so the program can't open a line." : "No line yet. Run step 2."}</p>}
          </div>
        </div>
      </section>

      {decision && (
        <section className="panel decision" aria-labelledby="dec-h">
          <h2 id="dec-h">Atlas's own decision</h2>
          <p className="decision-head"><b>{decision.action === "borrow" ? `Borrow $${decision.amount.toLocaleString()}` : "Hold"}</b> for compute from Inference Cloud</p>
          <ul className="reasons">{decision.reasons.map((r, i) => <li key={i} className="neutral">{r}</li>)}</ul>
          <dl className="terms compact">
            <dt>Expected extra revenue</dt><dd>${decision.metrics.extraRevenue.toLocaleString()}</dd>
            <dt>Fee</dt><dd>${decision.metrics.fee.toLocaleString()}</dd>
            <dt>Expected profit</dt><dd>${decision.metrics.profit.toLocaleString()}</dd>
            <dt>Payback from lockbox</dt><dd>{decision.metrics.paybackDays} days</dd>
          </dl>
          <p className="footnote">The decision rules are fixed and auditable. An optional LLM review (free Groq or Gemini key) can explain or veto a loan, but can never borrow more.</p>
        </section>
      )}

      <section className="panel" aria-labelledby="lb-h">
        <h2 id="lb-h">Where each payment went</h2>
        {line && !line.payToIsLockbox && <div className="toast bad" style={{ marginTop: 0, marginBottom: 12 }}>This agent's x402 payTo no longer points at its credit line, so new payments bypass the lockbox. The watchdog can freeze the line; only the on-chain deadline can trigger default.</div>}
        {sweeps.length === 0 ? <p className="empty">No revenue swept yet. Each x402 payment lands in the line's lockbox; a sweep splits it between lenders, the reserve and the agent.</p> : (
          <div className="ribbons">
            {sweeps.map((x) => {
              const t = x.amount === 0n ? 1n : x.amount;
              const sp = x.split;
              return (
                <div key={x.i} className={`ribbon ${x.seized ? "seized" : ""} ${x.i + 1 === lastRibbon ? "ribbon-new" : ""}`} title={`${$(x.amount, 2)}: lenders ${$(sp.toPoolPrincipal + sp.toPoolFee, 2)}, insurance ${$(sp.toInsurance, 2)}, reserve ${$(sp.toReserve, 2)}, agent ${$(sp.toAgent, 2)}`}>
                  <span className="num">{$(x.amount)}{x.seized ? " seized" : ""}</span>
                  <span className="r">
                    <i className="l" style={{ width: `${pct(sp.toPoolPrincipal + sp.toPoolFee, t)}%` }} />
                    <i className="n" style={{ width: `${pct(sp.toInsurance, t)}%` }} />
                    <i className="v" style={{ width: `${pct(sp.toReserve, t)}%` }} />
                    <i className="a" style={{ width: `${pct(sp.toAgent, t)}%` }} />
                  </span>
                </div>
              );
            })}
          </div>
        )}
        <div className="legend">
          <span><em style={{ background: "var(--lender)" }} />Lenders</span>
          <span><em style={{ background: "var(--insure)" }} />Insurance</span>
          <span><em style={{ background: "var(--reserve)" }} />Agent reserve</span>
          <span><em style={{ background: "var(--agent)" }} />Agent</span>
          <span>Red outline: line late or frozen, so lenders take everything</span>
        </div>
        {line && drawnCycle > 0n && (
          <div className="owed">
            <div className="track"><i style={{ width: `${pct(line.totalRepaid, drawnCycle)}%` }} /></div>
            <p className="num">Repaid {$(line.totalRepaid, 2)} of {$(drawnCycle, 2)} borrowed plus fees</p>
          </div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------- ledger

function Ledger({ e }: { e: Engine }) {
  const evs = [...e.events].reverse().slice(0, 60);
  return (
    <section className="panel" aria-labelledby="led-h">
      <h2 id="led-h">Program log</h2>
      <ul className="ledger">
        {evs.map((ev) => (
          <li key={ev.seq} className={ev.tone}>
            <span className="when">{day(ev.slot)}</span>
            <span className="what"><b>{ev.kind}</b>{ev.text}<div className="sig">sim tx {ev.sig}</div></span>
          </li>
        ))}
      </ul>
    </section>
  );
}
