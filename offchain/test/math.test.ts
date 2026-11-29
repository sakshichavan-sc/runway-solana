import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as m from "../src/math.ts";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, "vectors.json"), "utf8"));
const B = (x: number | boolean) => BigInt(x as number);

test("TS math matches Rust runway-math on 2,000 vectors", () => {
  for (const v of vectors) {
    const [a, po, fo, rb, hb, rbal, rt, seize] = v.sweep;
    const s = m.sweepSplit(m.DEFAULT_PARAMS, B(a), B(po), B(fo), B(rb), B(hb), B(rbal), B(rt), seize);
    assert.deepEqual([s.toPoolPrincipal, s.toPoolFee, s.toInsurance, s.toReserve, s.toAgent], v.split.map(B));

    const [amt, ta, ts, sh, back] = v.dep;
    assert.equal(m.sharesForDeposit(B(amt), B(ta), B(ts)), B(sh));
    assert.equal(m.assetsForShares(B(amt), B(ta), B(ts)), B(back));

    const [rev, bond, tier, nav, cyc, lim] = v.lim;
    assert.equal(m.creditLimit(m.DEFAULT_PARAMS, B(rev), B(bond), tier, B(nav), cyc), B(lim));

    const [t2, util, fee] = v.fee;
    assert.equal(m.drawFeeBps(m.DEFAULT_PARAMS, t2, B(util)), B(fee));
  }
});
