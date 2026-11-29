//! Emits JSON test vectors so the TypeScript port can be checked against Rust.
use runway_math::*;

fn main() {
    let p = RiskParams::default();
    let mut x: u64 = 0x1234_5678_9ABC_DEF1;
    let mut next = || { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x };
    let mut out = Vec::new();
    for _ in 0..2_000 {
        let a = next() % 50_000_000_000; let po = next() % 50_000_000_000; let fo = next() % 5_000_000_000;
        let rb = next() % 10_001; let hb = next() % (10_001 - rb);
        let rbal = next() % 2_000_000_000; let rt = next() % 2_000_000_000; let seize = next() % 2 == 0;
        let s = sweep_split(&p, a, po, fo, rb, hb, rbal, rt, seize).unwrap();
        let ta = next() % 10_000_000_000_000; let ts = next() % 10_000_000_000_000; let amt = next() % 100_000_000_000;
        let sh = shares_for_deposit(amt, ta, ts).unwrap();
        let back = assets_for_shares(amt, ta, ts).unwrap();
        let rev = next() % 100_000_000_000; let bond = next() % 10_000_000_000; let tier = (next() % 3) as u8;
        let nav = next() % 10_000_000_000_000; let cyc = (next() % 5) as u32;
        let lim = credit_limit(&p, rev, bond, Tier::from_u8(tier).unwrap(), nav, cyc).unwrap();
        let util = next() % 10_001;
        let fee = draw_fee_bps(&p, Tier::from_u8(tier).unwrap(), util);
        out.push(format!(
            "{{\"sweep\":[{a},{po},{fo},{rb},{hb},{rbal},{rt},{seize}],\"split\":[{},{},{},{},{}],\"dep\":[{amt},{ta},{ts},{sh},{back}],\"lim\":[{rev},{bond},{tier},{nav},{cyc},{lim}],\"fee\":[{tier},{util},{fee}]}}",
            s.to_pool_principal, s.to_pool_fee, s.to_insurance, s.to_reserve, s.to_agent
        ));
    }
    println!("[{}]", out.join(","));
}
