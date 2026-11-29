import React, { useEffect, useState } from "react";

/**
 * Live devnet view: reads the Pool account straight from RPC (raw layout decode)
 * and the event feed / scores / watchdog alerts from Supabase (public read).
 * Settings persist in localStorage when available.
 */

interface Settings { rpc: string; pool: string; supabaseUrl: string; supabaseKey: string }
const KEY = "runway.devnet.settings";
const load = (): Settings => {
  try { const s = localStorage.getItem(KEY); if (s) return JSON.parse(s); } catch { /* storage unavailable */ }
  return { rpc: "https://api.devnet.solana.com", pool: "", supabaseUrl: "", supabaseKey: "" };
};

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b64ToBytes(b64: string) { const s = atob(b64); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }

/** Pool layout: 8 disc + 5 x 32 pubkeys, then u64s (see programs/runway/src/state.rs). */
function decodePool(data: Uint8Array) {
  const dv = new DataView(data.buffer, data.byteOffset);
  const o = 8 + 32 * 5;
  const u = (i: number) => Number(dv.getBigUint64(o + i * 8, true)) / 1e6;
  return { idle: u(0), outstanding: u(1), provisions: u(2), insurance: u(3), pendingShares: u(4), fees: u(5), losses: u(6) };
}

const fmt = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const ex = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

export function DevnetView() {
  const [s, setS] = useState<Settings>(load);
  const [pool, setPool] = useState<ReturnType<typeof decodePool> | null>(null);
  const [events, setEvents] = useState<any[]>([]);
  const [scores, setScores] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const [err, setErr] = useState<string>("");

  const save = (n: Settings) => { setS(n); try { localStorage.setItem(KEY, JSON.stringify(n)); } catch { /* ignore */ } };

  useEffect(() => {
    if (!s.pool && !s.supabaseUrl) return;
    let stop = false;
    const tick = async () => {
      try {
        setErr("");
        if (s.pool) {
          const r = await fetch(s.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [s.pool, { encoding: "base64" }] }) });
          const j = await r.json();
          const d = j.result?.value?.data?.[0];
          if (d) setPool(decodePool(b64ToBytes(d))); else setErr("Pool account not found on this RPC.");
        }
        if (s.supabaseUrl && s.supabaseKey) {
          const h = { apikey: s.supabaseKey, Authorization: `Bearer ${s.supabaseKey}` };
          const get = (q: string) => fetch(`${s.supabaseUrl}/rest/v1/${q}`, { headers: h }).then((r) => r.json());
          const [ev, sc, al] = await Promise.all([
            get("program_events?select=*&order=slot.desc&limit=50"),
            get("latest_scores?select=agent,score,tier,verified_rev_raw,gross_rev_raw,reasons,risk_flags"),
            get("watchdog_alerts?select=*&order=created_at.desc&limit=20"),
          ]);
          if (!stop) { setEvents(Array.isArray(ev) ? ev : []); setScores(Array.isArray(sc) ? sc : []); setAlerts(Array.isArray(al) ? al : []); }
        }
      } catch (e) { setErr(String(e)); }
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(id); };
  }, [s]);

  return (
    <div className="col">
      <section className="panel" aria-labelledby="dv-h">
        <h2 id="dv-h">Connect to devnet</h2>
        <form className="form" onSubmit={(ev) => { ev.preventDefault(); const f = new FormData(ev.currentTarget); save({ rpc: String(f.get("rpc")), pool: String(f.get("pool")), supabaseUrl: String(f.get("su")), supabaseKey: String(f.get("sk")) }); }}>
          <label>RPC URL<input name="rpc" defaultValue={s.rpc} /></label>
          <label>Pool address (printed by <code>devnet.ts init</code>)<input name="pool" defaultValue={s.pool} placeholder="Pool PDA" /></label>
          <label>Supabase URL<input name="su" defaultValue={s.supabaseUrl} placeholder="https://xxxx.supabase.co" /></label>
          <label>Supabase anon key<input name="sk" defaultValue={s.supabaseKey} placeholder="public anon key (read-only by RLS)" /></label>
          <div><button className="btn" type="submit">Connect</button></div>
        </form>
        {err && <div className="toast bad" role="alert">{err}</div>}
      </section>

      {pool && (
        <section className="pool" aria-label="Live pool">
          <div className="pool-figs">
            <div className="fig"><b className="num">{fmt(pool.idle + pool.outstanding - pool.provisions)}</b><span>Pool value</span></div>
            <div className="fig small"><b className="num">{fmt(pool.outstanding)}</b><span>Lent to agents</span></div>
            <div className="fig small"><b className="num">{fmt(pool.idle)}</b><span>Idle cash</span></div>
            <div className="fig small"><b className="num delta-up">{fmt(pool.fees)}</b><span>Fees earned</span></div>
            <div className="fig small"><b className="num">{fmt(pool.insurance)}</b><span>Insurance fund</span></div>
            <div className="fig small"><b className="num">{fmt(pool.losses)}</b><span>Lender losses</span></div>
          </div>
        </section>
      )}

      {(scores.length > 0 || events.length > 0 || alerts.length > 0) && (
        <div className="split2">
          <section className="panel">
            <h2>Signed scores</h2>
            {scores.length === 0 ? <p className="empty">No scores yet. Run <code>npm run score</code>.</p> : (
              <dl className="terms">{scores.map((x) => <React.Fragment key={x.agent}><dt className="addr">{x.agent}</dt><dd>{x.score} · {x.tier === null ? "Declined" : `Tier ${"ABC"[x.tier]}`}</dd></React.Fragment>)}</dl>
            )}
            <h2 style={{ marginTop: 18 }}>Watchdog alerts</h2>
            {alerts.length === 0 ? <p className="empty">No alerts. Every borrower's x402 payTo still points at its credit line.</p> : (
              <ul className="reasons">{alerts.map((a) => <li key={a.id} className="negative">{a.code}: {a.detail} {a.freeze_tx && <a href={ex(a.freeze_tx)} target="_blank" rel="noreferrer">freeze tx</a>}</li>)}</ul>
            )}
          </section>
          <section className="panel">
            <h2>Program log</h2>
            <ul className="ledger">
              {events.map((ev) => (
                <li key={ev.signature + ev.name}>
                  <span className="when num">{ev.slot}</span>
                  <span className="what"><b>{ev.name}</b><a className="sig" href={ex(ev.signature)} target="_blank" rel="noreferrer">{ev.signature.slice(0, 20)}…</a></span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
      <p className="footnote">Devnet mode reads only public data: the pool account from RPC, and events, scores and alerts through Supabase's read-only policy.</p>
      {void B58}
    </div>
  );
}
