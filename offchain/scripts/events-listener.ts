/**
 * Streams Anchor events from the Runway program into Supabase `program_events`
 * (the dashboard's Devnet tab shows them live).
 *   npx tsx scripts/events-listener.ts
 */
import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import * as C from "./common.ts";

const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { realtime: { transport: ws as any } });
const NAMES = ["deposited", "withdrawRequested", "withdrawClaimed", "lineOpened", "scoreRefreshed", "drawn", "settled", "drawClosed", "swept", "lineLate", "lineFrozen", "lineUnfrozen", "lineDefaulted", "lineClosed", "paramsProposed", "paramsApplied", "pausedSet"];

const jsonSafe = (o: any): any =>
  o === null || o === undefined ? o
  : typeof o === "bigint" ? o.toString()
  : o?.toBase58 ? o.toBase58()
  : o?.toString && o?.constructor?.name === "BN" ? o.toString()
  : Array.isArray(o) ? o.map(jsonSafe)
  : typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, jsonSafe(v)]))
  : o;

for (const name of NAMES) {
  C.program.addEventListener(name as any, async (ev: any, slot: number, signature: string) => {
    const data = jsonSafe(ev);
    const pretty = name.charAt(0).toUpperCase() + name.slice(1);
    console.log(slot, pretty, signature.slice(0, 16), JSON.stringify(data));
    const { error } = await sb.from("program_events").upsert({ signature, slot, ts: new Date().toISOString(), name: pretty, line: data.line ?? null, data });
    if (error) console.error("supabase:", error.message);
  });
}
console.log(`Listening to ${C.PROGRAM_ID.toBase58()} on ${C.RPC} ...`);
