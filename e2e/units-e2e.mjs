// Bond units, end to end on the real XRP Ledger and Stellar testnets (TOKEN_MODEL=units): each bond
// gets a token on both; records in effect get units (held by the registry until the holder names a
// wallet); a holder sends units from their wallet and the register records a new partial assignment;
// units sent back to the issuer return to the bond; a holder recovers to a new wallet with their
// passkey; a move to Stellar (approved by the issuer) takes the units back and issues them there,
// where a send is followed the same way. The register adds up to each bond's total throughout.
//
// Needs Postgres on 127.0.0.1:54329, the apps built, and both testnets. Takes several minutes.
//   NODE_USE_ENV_PROXY=1 node e2e/units-e2e.mjs
import { spawn, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeXaman, connectWallet } from "./fake-xaman.mjs";
const require = createRequire(new URL("../package.json", import.meta.url));
const xrpl = require("xrpl");
const { Keypair, Horizon, TransactionBuilder, Operation, Asset, Networks } = require("@stellar/stellar-sdk");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DB = "postgres://postgres@127.0.0.1:54329/units";
const I = "http://localhost:5034", H = "http://localhost:5035";
const RPC = "https://testnet.xrpl-labs.com";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the XRP Ledger, from the holders' side
const rpc = async (method, params) => (await (await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ method, params: [params] }) })).json()).result;
async function xfund() {
  const w = xrpl.Wallet.generate();
  for (let i = 0; i < 3; i++) {
    const r = await fetch("https://faucet.altnet.rippletest.net/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ destination: w.classicAddress }) });
    if (r.ok) break; await sleep(3000);
  }
  for (let i = 0; i < 30; i++) { if ((await rpc("account_info", { account: w.classicAddress, ledger_index: "validated" })).account_data) return w; await sleep(2000); }
  throw new Error("not funded");
}
async function xsend(w, tx) {
  const [a, cur] = await Promise.all([rpc("account_info", { account: w.classicAddress, ledger_index: "current" }), rpc("ledger_current", {})]);
  const { tx_blob, hash } = w.sign({ ...tx, Account: w.classicAddress, Sequence: a.account_data.Sequence, Fee: "12", LastLedgerSequence: cur.ledger_current_index + 20 });
  const s = await rpc("submit", { tx_blob });
  if (/^te[fml]/.test(s.engine_result)) return s.engine_result;
  for (let i = 0; i < 40; i++) { await sleep(2000); const t = await rpc("tx", { transaction: hash }); if (t.validated) return t.meta.TransactionResult; }
  return "timeout";
}
const mptOf = async (acct, id) => Number((await rpc("account_objects", { account: acct, type: "mptoken", ledger_index: "validated" })).account_objects?.find((o) => o.MPTokenIssuanceID === id)?.MPTAmount || 0);

// ---- Stellar, from the holders' side
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
async function sfund() { const k = Keypair.random(); const r = await fetch("https://friendbot.stellar.org/?addr=" + k.publicKey()); if (!r.ok) throw new Error("friendbot"); return k; }
async function ssend(k, ops) {
  const a = await horizon.loadAccount(k.publicKey());
  let b = new TransactionBuilder(a, { fee: "1000", networkPassphrase: Networks.TESTNET }).setTimeout(60);
  for (const o of ops) b = b.addOperation(o);
  const t = b.build(); t.sign(k);
  try { await horizon.submitTransaction(t); return "ok"; } catch (e) { return JSON.stringify(e?.response?.data?.extras?.result_codes || e.message); }
}

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists units" -c "create database units"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
const xaman = await startFakeXaman(5039);
process.on("exit", () => xaman.close());
const env = { ...process.env, ...xaman.env, DATABASE_URL: DB, PASSKEY_PEPPER: "x", TOKEN_MODEL: "units", TOKEN_SIGNER: "registry", XRPL_NFTS: "testnet", STELLAR_NFTS: "testnet", TOKEN_SYNC_MS: "8000",
  HOLDER_RP_ID: "holder.test", HOLDER_ORIGIN: "https://holder.test", ASSIGNEE_URL: "https://registry.example",
  NODE_USE_ENV_PROXY: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_NO_WARNINGS: "1" };
const start = (app, port) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...env, APP: app, PORT: String(port) } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (/Tokens|units|testnet/.test(String(d))) process.stdout.write("[" + app + "] " + d); if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("issuer", 5034);
await start("holder", 5035);

const jar = new Map();
const api = async (method, path, body) => {
  const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") }, body: body ? JSON.stringify(body) : undefined });
  for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch { j = { text: t }; }
  return { status: r.status, body: j };
};
ok((await api("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer user signs up");
const psql = (q) => execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d units -tAc "${q.replace(/"/g, '\\"')}"`).toString().trim();
psql("insert into memberships (user_id, issuer_id, role) select id, 'iss_kpii', 'owner' from users");
const state = async () => (await api("GET", "/api/state?issuer=iss_kpii")).body;
async function until(what, test, secs = 240) {
  for (let t = Date.now(); Date.now() - t < secs * 1000; await sleep(3000)) { const v = await test().catch(() => null); if (v) return v; }
  ok(false, "timed out: " + what); return null;
}
const held = async (ref, ledger) => (await state()).nfts?.filter((n) => n.ref === ref && n.kind === "record" && n.ledger === ledger && n.units > 0) || [];
const units = (id) => Number(psql(`select data->>'units' from assignments where id = '${id}'`));
const addsUp = (b) => psql(`select (b.data->>'total')::numeric = (b.data->>'unassigned')::numeric + (b.data->>'redeemed')::numeric
  + coalesce((select sum((a.data->>'units')::numeric) from assignments a where a.bond = b.id and a.data->>'status' not in ('Redeemed','Superseded','Cancelled','Rejected')), 0) from bonds b where b.id = '${b}'`) === "t";
const R = "KPII-0001-BD-A00001", B = "KPII-0001-BD";

// 1. Each bond's token on both ledgers; records in effect get their units, held by the registry.
const s0 = await until("tokens on both ledgers", async () => { const s = await state(); return ["xrpl", "stellar"].every((l) => s.nfts?.some((n) => n.ref === B && n.kind === "bond" && n.ledger === l && n.tokenId)) && s; });
const mpt = s0.nfts.find((n) => n.ref === B && n.kind === "bond" && n.ledger === "xrpl").tokenId;
const sid = s0.nfts.find((n) => n.ref === B && n.kind === "bond" && n.ledger === "stellar").tokenId;
const L = s0.nftLedger.ledgers;
ok(s0.nftLedger.model === "units" && L.xrpl.vault && L.stellar.vault && /^BU/.test(sid), "the console knows the model, both ledgers and the registry's vaults (" + mpt + ", " + sid + ")");
await until("A00001's units in the vault", async () => (await held(R, "xrpl")).some((h) => h.heldByRegistry && h.units === 170000));
ok(await mptOf(L.xrpl.vault, mpt) >= 200000, "the vault holds A00001's 170,000 units and A00002's 30,000 on the XRP Ledger");
ok(!(await held(R, "stellar")).length, "a record's units are on its one ledger");

// 2. The holder connects their wallet in Xaman: the units go there.
const hcall = async (path, body) => { const r = await fetch(H + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: H }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(path + " " + r.status + " " + (j.error || "")), { status: r.status }); return j; };
const si = await hcall("/api/holder/signin", { id: R, passkey: "7KQM-R4XW-9TPH-C2NV" });
const [W, X, W2] = await Promise.all([xfund(), xfund(), xfund()]);
let e = await hcall("/api/holder/nft/wallet", { token: si.token, wallet: W.classicAddress }).then(() => null, (x) => x);
ok(e?.status === 403, "the access code alone can't name a wallet: it's connected in Xaman");
ok((await connectWallet(hcall, xaman, si.token, W.classicAddress)).wallet === W.classicAddress, "the holder connects their wallet with Xaman");
await sleep(12000);
ok((await held(R, "xrpl")).some((h) => h.heldByRegistry), "until the wallet opts in to the token, the registry keeps holding the units");
// The portal asks Xaman to add the token to the connected wallet (the stand-in Xaman doesn't submit, so the wallet sends the same transaction itself).
{
  const add = await hcall("/api/holder/units/add-token", { token: si.token });
  const tx = xaman.payloads.get(add.uuid).txjson;
  ok(tx.TransactionType === "MPTokenAuthorize" && tx.MPTokenIssuanceID === mpt && tx.Account === W.classicAddress,
    "the portal's \"Add the token in Xaman\" asks the connected wallet to add the bond's token");
  ok((await hcall("/api/holder/units/add-token/check", { token: si.token, uuid: add.uuid })).state === "pending", "it waits for the approval");
  ok(await xsend(W, tx) === "tesSUCCESS", "approved, the wallet adds the token");
  xaman.approve(add.uuid, W.classicAddress);
  ok((await hcall("/api/holder/units/add-token/check", { token: si.token, uuid: add.uuid })).state === "signed", "the portal sees it's signed and asks for a sync");
}
for (const w of [X, W2]) ok(await xsend(w, { TransactionType: "MPTokenAuthorize", MPTokenIssuanceID: mpt }) === "tesSUCCESS", "a wallet opts in to the bond's token");
await until("units in W", async () => (await mptOf(W.classicAddress, mpt)) === 170000);
ok(!!(await until("the register sees them in W", async () => (await held(R, "xrpl")).some((h) => h.address === W.classicAddress && h.units === 170000))),
  "the 170,000 units are in the holder's wallet, and the register knows it");

// 3. The holder sends 500 units to X from their wallet: a new record for X.
{ const r = await xsend(W, { TransactionType: "Payment", Destination: X.classicAddress, Amount: { mpt_issuance_id: mpt, value: "500" } }); ok(r === "tesSUCCESS", "W sends 500 units to X (" + r + ")"); }
const child = await until("a record for X", async () => psql(`select id from assignments where data->>'origin' = 'LedgerTransfer' and data->>'party' = 'Wallet ${X.classicAddress}'`));
ok(units(child) === 50000 && units(R) === 16950000 && psql(`select data->>'parent' from assignments where id = '${child}'`) === R, "X's record holds $500.00 from A00001, which keeps $169,500.00");
ok(psql(`select count(*) from sealed_codes where id = '${child}'`) === "1", "the new record has its own access code, sealed for the issuer");
ok(psql(`select string_agg(data->>'ev', ',' order by seq) from events where assignment in ('${R}', '${child}') and data->>'ev' in ('UnitsSent','AssignedOnLedger')`) === "UnitsSent,AssignedOnLedger", "the transfer is in both records' event logs");
ok(addsUp(B), "the bond still adds up to its total");

// 4. X sends 100 back to the issuer: those dollars return to the bond's unassigned amount.
const unassigned = Number(psql(`select data->>'unassigned' from bonds where id = '${B}'`));
ok(await xsend(X, { TransactionType: "Payment", Destination: L.xrpl.account, Amount: { mpt_issuance_id: mpt, value: "100" } }) === "tesSUCCESS", "X sends 100 units back to the issuing account");
await until("X's record at $400", async () => units(child) === 40000);
ok(Number(psql(`select data->>'unassigned' from bonds where id = '${B}'`)) === unassigned + 10000 && addsUp(B), "the $100.00 is back in the bond's unassigned amount, and it adds up");

// 5. A new wallet, approved from the current one: the registry claws the units back and issues them there.
e = await hcall("/api/holder/nft/wallet", { token: si.token, wallet: W2.classicAddress }).then(() => null, (x) => x);
ok(e?.status === 403, "a connected wallet can't be swapped with the access code");
ok((await connectWallet(hcall, xaman, si.token, W2.classicAddress, W.classicAddress)).replaced === W.classicAddress, "the current wallet approves its replacement in Xaman");
await until("units in W2", async () => (await mptOf(W2.classicAddress, mpt)) === 169500);
ok(await mptOf(W.classicAddress, mpt) === 0, "recovered: the old wallet's 169,500 units were clawed back, and the new wallet has them");

// 6. A move to Stellar, approved by the issuer: the XRP Ledger units go, Stellar units arrive.
const [S, T] = await Promise.all([sfund(), sfund()]);
const asset = new Asset(sid.split(":")[0], sid.split(":")[1]);
for (const k of [S, T]) ok(await ssend(k, [Operation.changeTrust({ asset })]) === "ok", "a Stellar wallet adds the bond's asset");
const rq = await hcall("/api/holder/nft/wallet", { token: si.token, ledger: "stellar", wallet: S.publicKey() });
ok(rq.pending?.ledger === "stellar", "the move to Stellar waits for the issuer");
ok((await api("POST", "/api/issuer/nft/ledger-request", { issuer: "iss_kpii", ref: R, approve: true })).status === 200, "the issuer approves it");
await until("units on Stellar", async () => (await held(R, "stellar")).some((h) => h.address === S.publicKey() && h.units === 169500));
ok(await mptOf(W2.classicAddress, mpt) === 0, "the XRP Ledger units were taken back");

// 7. On Stellar, S sends 200 to T: a new record for T.
ok(await ssend(S, [Operation.payment({ destination: T.publicKey(), asset, amount: "200" })]) === "ok", "S sends 200 units to T");
const child2 = await until("a record for T", async () => psql(`select id from assignments where data->>'party' = 'Wallet ${T.publicKey()}'`));
ok(units(child2) === 20000 && units(R) === 16930000 && addsUp(B), "T's record holds $200.00; A00001 keeps $169,300.00; the bond adds up");

// 8. No differences between wallets and the register; what the public sees.
await sleep(10000);
ok(psql(`select coalesce(string_agg(last_error, ' | '), '') from token_assets where bond = '${B}'`) === "", "every wallet's balance matches the register");
const toml = await (await fetch(H + "/.well-known/stellar.toml")).text();
ok(toml.includes(`code="${asset.getCode()}"`) && toml.includes("display_decimals=0"), "stellar.toml names the bond's asset for wallets");
const pub = await (await fetch(H + "/api/state")).json();
ok(pub.nfts.some((n) => n.ref === child2 && n.ledger === "stellar" && n.units === 200) && !pub.nfts.some((n) => n.setting), "the public registry shows each record's units, without settings");
{
  const r = await fetch(I + "/api/issuer/extract", { method: "POST", headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") },
    body: JSON.stringify({ issuer: "iss_kpii", id: child2 }) });
  const html = await r.text();
  ok(r.status === 200 && html.includes("made by a transfer on the ledger") && html.includes(S.publicKey()) && html.includes("A transfer of units on a public ledger"), "the certified extract shows the transfer that made the record");
}

console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
