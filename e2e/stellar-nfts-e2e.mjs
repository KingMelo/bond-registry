// Stellar tokens, end to end on the real Stellar testnet, alongside the XRP Ledger: every approved
// bond is anchored on both; a record's NFT moves to Stellar when the issuer chooses it; the token goes
// to the assignee's wallet as a claimable balance and is claimed there; a locked token can't be sent
// on; a transferable one can, and the register follows it; a holder paying it back burns it, and the
// registry issues it again. Then what the public registry shows (stellar.toml, the extract).
//
// Needs Postgres on 127.0.0.1:54329, the apps built (npm run build), Stellar's testnet Horizon and
// Friendbot, and the XRPL testnet. Takes a few minutes. Run from the repo root:
//   NODE_USE_ENV_PROXY=1 node e2e/stellar-nfts-e2e.mjs
import crypto from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { newDevice, signs, created } from "./fake-device.mjs";
const require = createRequire(new URL("../package.json", import.meta.url));
const S = require("@stellar/stellar-sdk");
const { Keypair, Horizon, TransactionBuilder, Operation, Asset, Networks } = S;

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DB = "postgres://postgres@127.0.0.1:54329/snft";
const I = "http://localhost:5024", H = "http://localhost:5025";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

// ---- the ledger, from the assignees' side
async function fund() {
  const k = Keypair.random();
  const r = await fetch("https://friendbot.stellar.org/?addr=" + k.publicKey());
  if (!r.ok) throw new Error("friendbot " + r.status);
  return k;
}
async function send(k, ops) {
  const a = await horizon.loadAccount(k.publicKey());
  let b = new TransactionBuilder(a, { fee: "1000", networkPassphrase: Networks.TESTNET }).setTimeout(60);
  for (const o of ops) b = b.addOperation(o);
  const tx = b.build(); tx.sign(k);
  try { await horizon.submitTransaction(tx); return "ok"; }
  catch (e) { const rc = e?.response?.data?.extras?.result_codes; return rc ? [rc.transaction, ...(rc.operations || [])].join(",") : e.message; }
}
const line = async (acct, code, issuer) => (await horizon.loadAccount(acct)).balances.find((b) => b.asset_code === code && b.asset_issuer === issuer);

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists snft" -c "create database snft"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
const env = { ...process.env, DATABASE_URL: DB, PASSKEY_PEPPER: "x", XRPL_NFTS: "testnet", STELLAR_NFTS: "testnet", XRPL_SYNC_MS: "10000", STELLAR_SYNC_MS: "10000",
  STELLAR_LOW_XLM: "1000000", HOLDER_RP_ID: "holder.test", HOLDER_ORIGIN: "https://holder.test", ASSIGNEE_URL: "https://registry.example",
  NODE_USE_ENV_PROXY: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_NO_WARNINGS: "1" };
const start = (app, port) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...env, APP: app, PORT: String(port) } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (/Stellar|XRPL:/.test(String(d))) process.stdout.write("[" + app + "] " + d); if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("issuer", 5024);

const jar = new Map();
const api = async (method, path, body) => {
  const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") },
    body: body ? JSON.stringify(body) : undefined });
  for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
ok((await api("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer user signs up");
execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d snft -q -c "insert into memberships (user_id, issuer_id, role) select id, 'iss_kpii', 'owner' from users"`);
const psql = (q) => execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d snft -tAc "${q.replace(/"/g, '\\"')}"`).toString().trim();
const state = async () => (await api("GET", "/api/state?issuer=iss_kpii")).body;
const on = async (ref, ledger) => (await state()).nfts?.find((n) => n.ref === ref && n.ledger === ledger && n.nftId);
async function until(what, test, secs = 180) {
  for (let t = Date.now(); Date.now() - t < secs * 1000; await sleep(3000)) { const v = await test(); if (v) return v; }
  ok(false, "timed out: " + what); return null;
}
const settings = (ref, s) => api("POST", "/api/issuer/nft/settings", { issuer: "iss_kpii", ref, ...s });
const R = "KPII-0001-BD-A00001";

// 1. Every approved bond is anchored on both ledgers; records stay on the default one (the XRP Ledger).
const BONDS = ["KPII-0001-BD", "KPII-0002-BD", "KPII-0003-BD"];
await until("bonds on Stellar", async () => { const s = await state(); return BONDS.every((b) => s.nfts?.some((n) => n.ref === b && n.ledger === "stellar" && n.nftId)); });
let s = await state();
const st = s.nftLedger.ledgers.stellar;
ok(st && /^G/.test(st.account) && /^G/.test(st.vault) && s.nftLedger.ledgers.xrpl && s.nftLedger.default === "xrpl", "the console knows both ledgers, and the registry's Stellar accounts");
ok(BONDS.every((b) => s.nfts.some((n) => n.ref === b && n.ledger === "xrpl")), "every bond is on the XRP Ledger too");
ok(!s.nfts.some((n) => n.ref === R && n.ledger === "stellar"), "a record stays on the default ledger");
const issuerAcct = await horizon.loadAccount(st.account);
ok(issuerAcct.flags.auth_clawback_enabled && issuerAcct.flags.auth_revocable && issuerAcct.home_domain === "registry.example",
  "the issuing account has clawback on, and the registry as its home domain");
{
  const b = s.nfts.find((n) => n.ref === "KPII-0001-BD" && n.ledger === "stellar");
  const l = await line(st.vault, b.code, st.account);
  ok(/^BR[A-Z2-9]{10}$/.test(b.code) && l && l.balance === "0.0000001" && l.limit === "0.0000001", "the bond's token: one indivisible unit, held by the vault (" + b.code + ")");
  const t = await horizon.transactions().transaction(b.mintTx).call();
  const json = psql("select anchor from stellar_tokens where ref = 'KPII-0001-BD' and burned_at is null");
  ok(t.memo_type === "hash" && Buffer.from(t.memo, "base64").toString("hex") === crypto.createHash("sha256").update(json).digest("hex") && JSON.parse(json).bond === "KPII-0001-BD",
    "its mint's memo is the SHA-256 of the fingerprints it anchors");
}

// 2. The record's NFT moves to Stellar: burned on the XRP Ledger, minted on Stellar.
const W = await fund(), X = await fund();
ok((await settings(R, { ledger: "stellar", wallet: "rNotStellar" })).status === 400, "an XRP address isn't a Stellar wallet");
ok((await settings(R, { ledger: "stellar", wallet: st.vault })).status === 400, "the registry's own vault is refused");
ok((await settings(R, { ledger: "hedera" })).status === 400, "a ledger that isn't on is refused");
const xOld = (await on(R, "xrpl"))?.nftId;
ok((await settings(R, { ledger: "stellar" })).status === 200, "the issuer moves the record's NFT to Stellar");
let n = await until("record on Stellar", async () => on(R, "stellar"));
await until("XRPL NFT burned", async () => !(await on(R, "xrpl")));
ok(psql(`select burn_reason from xrpl_nfts where nft_id = '${xOld}'`) === "the record's NFT moved to Stellar", "its XRP Ledger NFT is burned: it moved to Stellar");
ok(n && n.heldByRegistry && !n.offerId, "the registry holds the new token until a wallet is on record");

// 3. To the assignee's wallet as a claimable balance; claimed there; locked.
ok((await settings(R, { ledger: "stellar", wallet: W.publicKey() })).status === 200, "the issuer records the assignee's Stellar wallet");
n = await until("claimable balance for W", async () => { const x = await on(R, "stellar"); return x?.offerId && x.offerTo === W.publicKey() && x; });
const asset = new Asset(n.code, st.account);
ok(await send(W, [Operation.changeTrust({ asset }), Operation.claimClaimableBalance({ balanceId: n.offerId })]) === "ok", "W claims it, adding the token as it does");
n = await until("W holds it", async () => { const x = await on(R, "stellar"); return x?.owner === W.publicKey() && x.locked && x; });
ok(n && !n.heldByRegistry && !n.offerId, "the register sees W holds it");
ok(!(await line(st.vault, n.code, st.account)), "the vault's trustline is closed once it's claimed");
await send(X, [Operation.changeTrust({ asset })]);
ok((await send(W, [Operation.payment({ destination: X.publicKey(), asset, amount: "0.0000001" })])) !== "ok", "locked: W can't send it on");

// 4. Transferable: the locked one is clawed back, a new one claimed, and sent on; the register follows.
const lockedCode = n.code;
await settings(R, { ledger: "stellar", wallet: W.publicKey(), transferable: true });
n = await until("transferable token offered", async () => { const x = await on(R, "stellar"); return x?.code !== lockedCode && x?.transferable && x.offerId && x; });
ok((await line(W.publicKey(), lockedCode, st.account))?.balance === "0.0000000", "the locked token was clawed back from W");
ok(psql(`select burn_reason from stellar_tokens where code = '${lockedCode}'`) === "transferability changed", "burned because transferability changed");
const asset2 = new Asset(n.code, st.account);
await send(W, [Operation.changeTrust({ asset: asset2 }), Operation.claimClaimableBalance({ balanceId: n.offerId })]);
await until("W holds the transferable one", async () => (await on(R, "stellar"))?.owner === W.publicKey());
await send(X, [Operation.changeTrust({ asset: asset2 })]);
ok(await send(W, [Operation.payment({ destination: X.publicKey(), asset: asset2, amount: "0.0000001" })]) === "ok", "W sends the transferable token to X");
n = await until("register sees X", async () => { const x = await on(R, "stellar"); return x?.owner === X.publicKey() && x; });
ok(n && psql(`select wallet || ' ' || updated_by from xrpl_nft_refs where ref = '${R}'`) === X.publicKey() + " ledger", "the wallet on record follows it to X");
ok(psql(`select count(*) from events where assignment = '${R}' and data->>'ev' = 'NFTTransferred'`) === "1", "the move is in the event log");

// 5. X pays it back to the issuing account (which burns it): the registry issues it again, to X.
const paidCode = n.code;
ok(await send(X, [Operation.payment({ destination: st.account, asset: asset2, amount: "0.0000001" })]) === "ok", "X pays the token back to the issuing account");
n = await until("re-issued to X", async () => { const x = await on(R, "stellar"); return x?.code !== paidCode && x?.offerTo === X.publicKey() && x; });
ok(n && psql(`select burn_reason from stellar_tokens where code = '${paidCode}'`) === "burned by its holder", "recorded as burned by its holder, and issued again to the wallet on record");

// 6. What the public registry shows.
await start("holder", 5025);
const toml = await (await fetch(H + "/.well-known/stellar.toml")).text();
ok(toml.includes(`ACCOUNTS=["${st.account}"]`) && toml.includes(`code="${n.code}"`) && toml.includes(`name="Assignment ${R}"`) && !toml.includes(paidCode),
  "stellar.toml names the issuing account and each live token, for wallets");
const pub = await (await fetch(H + "/api/state")).json();
const pr = pub.nfts.find((x) => x.ref === R && x.ledger === "stellar");
ok(pr && pr.code === n.code && !pr.setting && pub.nftLedger.ledgers.stellar.account === st.account, "the public registry shows the token, without the issuer's settings");
const meta = await (await fetch(H + "/api/nft/" + R + "?amount=" + (n.units / 100).toFixed(2))).json();
ok(meta.name?.startsWith("Assignment " + R), "the token's metadata is served for Stellar too");
{
  const r = await fetch(I + "/api/issuer/extract", { method: "POST", headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") },
    body: JSON.stringify({ issuer: "iss_kpii", id: R }) });
  const html = await r.text();
  ok(r.status === 200 && html.includes("The record on public ledgers") && html.includes("Stellar testnet") && html.includes(n.code)
    && html.includes("the record&#39;s NFT moved to Stellar") && html.includes("Its SHA-256 (the mint&#39;s memo)"),
    "the certified extract shows the Stellar token, its memo's hash, and the burned XRP Ledger NFT with why");
}

// 7. The assignee asks to move it back to the XRP Ledger: nothing moves until the issuer approves.
const hcall = async (path, body) => { const r = await fetch(H + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: H }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(path + " " + r.status + " " + (j.error || "")), { status: r.status }); return j; };
const phone = newDevice();
const si = await hcall("/api/holder/signin", { id: R, passkey: "7KQM-R4XW-9TPH-C2NV" });
const cr = created(phone, si.enroll);
const kp = await hcall("/api/holder/key/prepare", { token: si.token, ...cr });
await hcall("/api/holder/key", { token: si.token, ...cr, assertion: signs(phone, kp.challenge) });
const tok = si.token;
const stellarCode = n.code;
let rq = await hcall("/api/holder/nft/wallet", { token: tok, ledger: "xrpl" });
ok(rq.pending?.ledger === "xrpl", "the assignee's move to another ledger is a request");
ok((await hcall("/api/holder/nft/request", { token: tok })).request?.ledger === "xrpl", "the portal shows it waiting");
s = await state();
ok(s.nfts.find((x) => x.ref === R && x.setting)?.setting.request?.ledger === "xrpl", "the console sees the request");
await sleep(15000);
ok((await on(R, "stellar"))?.code === stellarCode && !(await on(R, "xrpl")), "nothing moves while it waits");
ok((await api("POST", "/api/issuer/nft/ledger-request", { issuer: "iss_other", ref: R, approve: true })).status === 403, "another issuer's caller can't approve it");
ok((await api("POST", "/api/issuer/nft/ledger-request", { issuer: "iss_kpii", ref: R, approve: false, reason: "not now" })).status === 200, "the issuer declines it");
ok(!(await hcall("/api/holder/nft/request", { token: tok })).request && (await on(R, "stellar"))?.code === stellarCode, "declined: cleared, and the token stays on Stellar");
ok((await api("POST", "/api/issuer/nft/ledger-request", { issuer: "iss_kpii", ref: R, approve: true })).status === 409, "nothing left to approve");
await hcall("/api/holder/nft/wallet", { token: tok, ledger: "xrpl" });
ok(!(await hcall("/api/holder/nft/request", { token: tok, withdraw: true })).request, "the assignee can withdraw a request");
await hcall("/api/holder/nft/wallet", { token: tok, ledger: "xrpl" });
ok((await api("POST", "/api/issuer/nft/ledger-request", { issuer: "iss_kpii", ref: R, approve: true })).status === 200, "the issuer approves the next one");
await until("back on the XRP Ledger", async () => (await on(R, "xrpl")) && !(await on(R, "stellar")));
ok(psql(`select burn_reason from stellar_tokens where code = '${stellarCode}'`) === "the record's NFT moved to XRP Ledger", "approved: the Stellar token is burned, and an XRP Ledger NFT issued");
ok(psql(`select string_agg(data->>'ev', ',' order by seq) from events where assignment = '${R}' and data->>'ev' like 'NFTLedgerChange%'`)
  === "NFTLedgerChangeRequested,NFTLedgerChangeDeclined,NFTLedgerChangeRequested,NFTLedgerChangeWithdrawn,NFTLedgerChangeRequested,NFTLedgerChangeApproved",
  "every request, decline, withdrawal and approval is in the event log");

console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
