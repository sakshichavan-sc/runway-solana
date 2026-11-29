/** Registers the two demo suppliers (run once; safe to re-run, skips existing). */
import * as C from "./common.ts";

for (const [key, label] of [["supplier-gpu", "Inference Cloud"], ["supplier-data", "Data Feeds Co"]]) {
  const auth = C.kp(key).publicKey;
  const pda = C.supplierPda(auth);
  if (await C.connection.getAccountInfo(pda)) { console.log(`${label}: already registered (${pda.toBase58()})`); continue; }
  const sig = await C.program.methods.registerSupplier(label)
    .accountsPartial({ payer: C.admin.publicKey, admin: C.admin.publicKey, supplierAuthority: auth, supplierPayout: C.ata(auth) })
    .rpc();
  console.log(`${label}: registered`, C.explorer(sig));
}
