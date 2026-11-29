/**
 * Watchdog process wired to devnet + Supabase.
 *   BORROWERS='[{"name":"atlas","endpoint":"http://localhost:4021/research"}]' npx tsx scripts/watchdog-run.ts
 */
import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import * as C from "./common.ts";
import { runWatchdog } from "../src/watchdog.ts";

const sb = process.env.SUPABASE_URL ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY!, { realtime: { transport: ws as any } }) : null;
const list: { name: string; endpoint: string }[] = JSON.parse(process.env.BORROWERS ?? "[]");
const watchdog = C.kp("watchdog");

await runWatchdog({
  intervalMs: Number(process.env.INTERVAL_MS ?? 10_000),
  borrowers: async () => list.map((b) => {
    const agent = C.kp(b.name).publicKey;
    return { agent: b.name, linePda: C.linePda(agent).toBase58(), endpoint: b.endpoint };
  }),
  revenue: async () => ({ last72h: 1, avgDaily30d: 0 }), // TODO: query payments table for lockbox inflows
  freeze: async (name, reason) => {
    const line = C.linePda(C.kp(name).publicKey);
    try {
      const sig = await C.program.methods.freeze(reason).accountsPartial({ authority: watchdog.publicKey, line }).signers([watchdog]).rpc();
      console.log(`FROZE ${name} reason=${reason}`, C.explorer(sig));
      return sig;
    } catch (e: any) {
      console.log(`freeze ${name} skipped: ${e.error?.errorCode?.code ?? e.message}`);
      return "";
    }
  },
  record: async (r) => {
    console.log(new Date().toISOString(), r.agent, r.ok ? "OK" : r.alert, r.detail);
    if (sb && r.alert) await sb.from("watchdog_alerts").insert({ agent: C.kp(r.agent).publicKey.toBase58(), code: r.alert, detail: r.detail, freeze_tx: r.tx });
  },
});
