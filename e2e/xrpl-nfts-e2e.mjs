// XRPL NFTs, end to end on the real XRPL testnet: the sample register's bonds and assignments in
// effect get NFTs; an NFT is offered to the assignee's wallet and accepted there; a locked NFT can't
// be sent on; a transferable one can, and the register sees where it went; a new amount, a closed
// record and a new wallet each burn the old NFT and issue a new one. Then what the public registry
// shows, and the console's NFT panel in a browser.
//
// Needs Postgres on 127.0.0.1:54329, the apps built (npm run build) and the XRPL testnet (JSON-RPC
// at testnet.xrpl-labs.com, and the faucet). Takes a few minutes. Run from the repo root:
//   NODE_USE_ENV_PROXY=1 node e2e/xrpl-nfts-e2e.mjs [screenshot-dir]
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const xrpl = require("xrpl");
const { chromium } = require("playwright");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/xnft";
const I = "http://localhost:5014", H = "http://localhost:5015";
const RPC = "https://testnet.xrpl-labs.com", XPORT = 5097;
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the ledger, from the assignees' side
const rpc = async (method, params) => (await (await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ method, params: [params] }) })).json()).result;
async function fund() {
  const w = xrpl.Wallet.generate();
  const r = await fetch("https://faucet.altnet.rippletest.net/accounts", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ destination: w.classicAddress }) });
  if (!r.ok) throw new Error("faucet " + r.status);
  for (let i = 0; i < 30; i++) { if ((await rpc("account_info", { account: w.classicAddress, ledger_index: "validated" })).account_data) return w; await sleep(2000); }
  throw new Error("not funded");
}
async function send(w, tx) {
  const [a, cur] = await Promise.all([rpc("account_info", { account: w.classicAddress, ledger_index: "current" }), rpc("ledger_current", {})]);
  const { tx_blob, hash } = w.sign({ ...tx, Account: w.classicAddress, Sequence: a.account_data.Sequence, Fee: "12", LastLedgerSequence: cur.ledger_current_index + 20 });
  const s = await rpc("submit", { tx_blob });
  if (/^te[fml]/.test(s.engine_result)) return { result: s.engine_result };
  for (let i = 0; i < 40; i++) { await sleep(2000); const t = await rpc("tx", { transaction: hash }); if (t.validated) return { result: t.meta.TransactionResult, meta: t.meta }; }
  return { result: "timeout" };
}
const nftsOf = async (acct) => (await rpc("account_nfts", { account: acct, ledger_index: "validated" })).account_nfts || [];

// ---- a stand-in for Xaman's platform API: the accept link
const asked = [];
const fake = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d));
  req.on("end", () => {
    const b = body ? JSON.parse(body) : {};
    asked.push(b);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ uuid: "11111111-0000-4000-8000-000000000001", next: { always: "https://xumm.app/sign/11111111" }, refs: { qr_png: "data:image/png;base64,AA==" } }));
  });
});
await new Promise((r) => fake.listen(XPORT, r));

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists xnft" -c "create database xnft"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
const env = { ...process.env, DATABASE_URL: DB, PASSKEY_PEPPER: "x", XRPL_NFTS: "testnet", XRPL_SYNC_MS: "10000",
  ASSIGNEE_URL: "https://registry.example", XAMAN_API_URL: `http://127.0.0.1:${XPORT}/api/v1/platform`, XAMAN_API_KEY: "k", XAMAN_API_SECRET: "s",
  NODE_USE_ENV_PROXY: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_NO_WARNINGS: "1" };
const start = (app, port) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...env, APP: app, PORT: String(port) } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (/XRPL:/.test(String(d))) process.stdout.write("[" + app + "] " + d); if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("issuer", 5014);

// The issuer console, signed in as a member of the sample issuer.
const jar = new Map();
const api = async (method, path, body) => {
  const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") },
    body: body ? JSON.stringify(body) : undefined });
  for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
ok((await api("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer user signs up");
execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d xnft -q -c "insert into memberships (user_id, issuer_id, role) select id, 'iss_kpii', 'owner' from users"`);
const psql = (q) => execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d xnft -tAc "${q.replace(/"/g, '\\"')}"`).toString().trim();
const state = async () => (await api("GET", "/api/state?issuer=iss_kpii")).body;
const nftOf = async (ref) => (await state()).nfts?.find((n) => n.ref === ref);
async function until(what, test, secs = 150) {
  for (let t = Date.now(); Date.now() - t < secs * 1000; await sleep(3000)) { const v = await test(); if (v) return v; }
  ok(false, "timed out: " + what); return null;
}
const settings = (ref, s) => api("POST", "/api/issuer/nft/settings", { issuer: "iss_kpii", ref, ...s });

// 1. The sample register: three approved bonds, three assignments in effect (A00004 is still an offer).
const LIVE = ["KPII-0001-BD", "KPII-0002-BD", "KPII-0003-BD", "KPII-0001-BD-A00001", "KPII-0001-BD-A00002", "KPII-0002-BD-A00001"];
await until("six NFTs minted", async () => { const s = await state(); return LIVE.every((r) => s.nfts?.find((n) => n.ref === r)?.nftId); });
let s = await state();
const minter = s.nftLedger.minter;
ok(s.nftLedger.network === "testnet" && /^r/.test(minter), "the console knows the ledger and the minting account");
ok(!s.nfts.some((n) => n.ref === "KPII-0001-BD-A00004" && n.nftId), "an offer not yet accepted has no NFT");
const onLedger = await nftsOf(minter);
for (const ref of LIVE) {
  const n = s.nfts.find((x) => x.ref === ref), l = onLedger.find((x) => x.NFTokenID === n.nftId);
  const uri = l && Buffer.from(l.URI, "hex").toString();
  ok(l && l.Flags === 1 && uri === `https://registry.example/assignee?id=${ref}&amount=${(n.units / 100).toFixed(2)}#verify`,
    ref + ": on the ledger, burnable, not transferable, URI " + uri);
}
ok(new Set(onLedger.filter((l) => s.nfts.some((n) => n.nftId === l.NFTokenID && n.ref.startsWith("KPII-0001"))).map((l) => l.NFTokenTaxon)).size === 1,
  "one bond's NFTs share a taxon");
ok(psql("select count(*) from events where data->>'ev' = 'NFTMinted'") === "6", "each mint is in the event log");
// Each mint transaction's memo anchors the fingerprints on record.
const memoOf = async (hash) => { const t = await rpc("tx", { transaction: hash }); const m = (t.tx_json || t).Memos?.[0]?.Memo;
  return m && { type: Buffer.from(m.MemoType, "hex").toString(), data: JSON.parse(Buffer.from(m.MemoData, "hex").toString()) }; };
{
  const bondData = JSON.parse(psql("select data from bonds where id = 'KPII-0001-BD'"));
  const m = await memoOf(s.nfts.find((x) => x.ref === "KPII-0001-BD").mintTx);
  ok(m?.type === "bond-registry/anchor/v1" && m.data.bond === "KPII-0001-BD" && m.data.instrument === bondData.instrumentHash
    && m.data.ucc1 === bondData.ucc1.number && m.data.ucc1File === bondData.ucc1.hash && m.data.total === (bondData.total / 100).toFixed(2),
    "the bond NFT's mint anchors the instrument and UCC-1 fingerprints: " + JSON.stringify(m?.data));
  const recData = JSON.parse(psql("select data from assignments where id = 'KPII-0001-BD-A00001'"));
  const mr = await memoOf(s.nfts.find((x) => x.ref === "KPII-0001-BD-A00001").mintTx);
  ok(mr?.data.record === "KPII-0001-BD-A00001" && mr.data.instrument === recData.docHash, "an assignment NFT's mint anchors its signed instrument");
  ok(s.nfts.find((x) => x.ref === "KPII-0001-BD").anchor?.instrument === bondData.instrumentHash, "the console gets the anchored fingerprints");
}
// A bond NFT minted before fingerprints were anchored is re-issued once with them.
{
  const before = s.nfts.find((x) => x.ref === "KPII-0003-BD").nftId;
  psql("update xrpl_nfts set anchor = null where ref = 'KPII-0003-BD' and burned_at is null");
  await settings("KPII-0001-BD-A00001", {}); // any change starts a sync of KPII-0001-BD; KPII-0003-BD waits for the timer
  const after = await until("re-anchored", async () => { const x = await nftOf("KPII-0003-BD"); return x?.nftId && x.nftId !== before && x.anchor && x; });
  ok(after && psql("select burn_reason from xrpl_nfts where nft_id = '" + before + "'") === "re-issued to anchor its document fingerprints", "an NFT without fingerprints is re-issued with them");
}

// 2. Offered to the assignee's wallet, and accepted there.
const [walletA, walletB] = await Promise.all([fund(), fund()]);
ok((await settings("KPII-0001-BD-A00001", { wallet: "rNotAnAddress" })).status === 400, "a bad address is refused");
ok((await settings("KPII-0001-BD-A00001", { wallet: minter })).status === 400, "the minting account itself is refused");
ok((await api("POST", "/api/issuer/nft/settings", { issuer: "iss_other", ref: "KPII-0001-BD-A00001", wallet: walletA.classicAddress })).status === 403, "another issuer's caller is refused");
ok((await settings("KPII-0001-BD-A00001", { wallet: walletA.classicAddress })).status === 200, "the issuer records the assignee's wallet");
let n = await until("offer to A", async () => { const x = await nftOf("KPII-0001-BD-A00001"); return x?.offerId && x.offerTo === walletA.classicAddress && x; });
const link = await api("POST", "/api/issuer/nft/accept-link", { issuer: "iss_kpii", ref: "KPII-0001-BD-A00001" });
ok(link.status === 200 && link.body.link && asked.at(-1)?.txjson?.TransactionType === "NFTokenAcceptOffer" && asked.at(-1).txjson.NFTokenSellOffer === n.offerId
  && asked.at(-1).options.force_network === "TESTNET", "a Xaman link for the assignee to accept it");
ok((await send(walletA, { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: n.offerId })).result === "tesSUCCESS", "A accepts the offer");
n = await until("owner A", async () => { const x = await nftOf("KPII-0001-BD-A00001"); return x?.owner === walletA.classicAddress && x; });
ok(n && !n.offerId, "the register sees A holds it");

// 3. Locked: A can't send it on.
const tryOffer = await send(walletA, { TransactionType: "NFTokenCreateOffer", NFTokenID: n.nftId, Amount: "0", Flags: 1, Destination: walletB.classicAddress });
ok(tryOffer.result !== "tesSUCCESS", "a locked NFT can't be offered on (" + tryOffer.result + ")");

// 4. Made transferable: a new NFT (the old one burned from A's wallet), offered to A again.
const oldId = n.nftId;
await settings("KPII-0001-BD-A00001", { wallet: walletA.classicAddress, transferable: true });
n = await until("transferable reissue", async () => { const x = await nftOf("KPII-0001-BD-A00001"); return x?.nftId !== oldId && x?.transferable && x.offerId && x; });
ok(!(await nftsOf(walletA.classicAddress)).some((l) => l.NFTokenID === oldId), "the locked NFT was burned out of A's wallet");
await send(walletA, { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: n.offerId });
await until("A holds the transferable one", async () => (await nftOf("KPII-0001-BD-A00001"))?.owner === walletA.classicAddress);
const giveB = await send(walletA, { TransactionType: "NFTokenCreateOffer", NFTokenID: n.nftId, Amount: "0", Flags: 1, Destination: walletB.classicAddress });
ok(giveB.result === "tesSUCCESS", "A can offer a transferable NFT on");
const offerB = (giveB.meta.AffectedNodes || []).map((x) => x.CreatedNode).find((x) => x?.LedgerEntryType === "NFTokenOffer")?.LedgerIndex;
ok((await send(walletB, { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: offerB })).result === "tesSUCCESS", "B takes it");
n = await until("register follows the move to B", async () => { const x = await nftOf("KPII-0001-BD-A00001"); return x?.owner === walletB.classicAddress && x; });
ok(n && psql("select count(*) from events where data->>'ev' = 'NFTTransferred'") === "1", "the move is in the event log");
ok(n?.nftId && n.transferable, "the transferable NFT isn't burned for moving");

// 5. A new amount: the old NFT is burned and a new one issued for it.
const before2 = (await nftOf("KPII-0001-BD-A00002")).nftId;
psql(`update assignments set data = data || '{"units": 2500000}' where id = 'KPII-0001-BD-A00002'`);
n = await until("new amount", async () => { const x = await nftOf("KPII-0001-BD-A00002"); return x?.units === 2500000 && x.nftId !== before2 && x.nftId && x; });
ok(n && !(await nftsOf(minter)).some((l) => l.NFTokenID === before2), "the old amount's NFT is burned");

// 6. Closed: burned, nothing new.
psql(`update assignments set data = data || '{"status": "Redeemed"}' where id = 'KPII-0001-BD-A00002'`);
await until("closed record burned", async () => !(await nftOf("KPII-0001-BD-A00002"))?.nftId);
ok(psql("select burn_reason from xrpl_nfts where ref = 'KPII-0001-BD-A00002' order by created_at desc limit 1") === "the record is no longer in effect", "burned because it closed");

// 7. A locked NFT and a new wallet on record: burned from the old wallet, issued to the new one.
await settings("KPII-0002-BD-A00001", { wallet: walletA.classicAddress });
n = await until("offer to A", async () => { const x = await nftOf("KPII-0002-BD-A00001"); return x?.offerTo === walletA.classicAddress && x; });
await send(walletA, { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: n.offerId });
const lockedId = (await until("A holds it", async () => { const x = await nftOf("KPII-0002-BD-A00001"); return x?.owner === walletA.classicAddress && x; })).nftId;
await settings("KPII-0002-BD-A00001", { wallet: walletB.classicAddress });
n = await until("reissued to B", async () => { const x = await nftOf("KPII-0002-BD-A00001"); return x?.nftId !== lockedId && x?.offerTo === walletB.classicAddress && x; });
ok(n && !(await nftsOf(walletA.classicAddress)).some((l) => l.NFTokenID === lockedId), "the old wallet's NFT is burned, the new wallet is offered one");

// 8. Re-issue on request.
const beforeBond = (await nftOf("KPII-0003-BD")).nftId;
ok((await api("POST", "/api/issuer/nft/reissue", { issuer: "iss_kpii", ref: "KPII-0001-BD-A00001" })).status === 200, "re-issue on request");
ok((await nftOf("KPII-0001-BD-A00001"))?.setting?.wallet === walletB.classicAddress, "the wallet on record followed the transferable NFT to B");
n = await until("re-issued to the current holder", async () => { const x = await nftOf("KPII-0001-BD-A00001"); return x?.nftId && x.owner === minter && x.offerTo === walletB.classicAddress && x; });
ok(!!n, "a re-issue is offered to the current holder (B), not the original wallet (A)");
ok(n && (await nftOf("KPII-0003-BD")).nftId === beforeBond, "other NFTs are left alone");

// 9. The public registry: the same NFTs, without the issuer's settings or errors.
await start("holder", 5015);
const pub = await (await fetch(H + "/api/state")).json();
ok(pub.nfts?.length >= 5 && pub.nfts.every((x) => !("setting" in x) && !("error" in x)) && pub.nftLedger?.minter === minter, "the public registry lists the NFTs, without the issuer's settings");

// 9b. The certified extract: the record's NFT with links, its burned NFTs, and nothing about Canton.
{
  const r = await fetch(I + "/api/issuer/extract", { method: "POST", headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") },
    body: JSON.stringify({ issuer: "iss_kpii", id: "KPII-0001-BD-A00001" }) });
  const html = await r.text(), live = await nftOf("KPII-0001-BD-A00001");
  ok(r.status === 200 && html.includes("The record on the XRP Ledger") && html.includes(`href="https://testnet.xrpl.org/nft/${live.nftId}"`),
    "the certified extract links to the record's NFT on the ledger");
  ok(html.includes("Earlier NFTs for this record") && !/canton/i.test(html), "and lists its burned NFTs, with no Canton section");
  ok(html.includes("On the ledger: Signed instrument (SHA-256)") && html.includes("Its mint transaction"), "and the fingerprints anchored on the ledger, for the record and the bond");
}

// 10. In a browser: the console's NFT panel, and the public verify page.
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto(I + "/");
await page.getByPlaceholder("you@example.com").fill("owner@acme.example");
await page.locator("input[type=password]").fill("long enough pw");
await page.getByRole("button", { name: /^Sign in$/ }).click();
await page.locator("select").first().selectOption("iss_kpii");
await page.getByText("Bonds", { exact: true }).first().click();
await page.getByText("Sample Bond 1").first().click();
ok(/Held by the registry/.test(await page.getByTestId("bond-nft").innerText()), "the bond shows its NFT");
await page.getByText("A00001 · issuer-originated").first().click();
const panel = page.getByTestId("nft-panel");
await panel.waitFor({ timeout: 15000 });
ok(/XRP Ledger/.test(await panel.innerText()), "the record shows its NFT panel");
if (SHOTS) await panel.screenshot({ path: SHOTS + "/nft-panel.png" });
const pp = await browser.newPage({ viewport: { width: 390, height: 900 } });
await pp.goto(H + "/assignee?id=KPII-0001-BD-A00001#verify");
await pp.getByText("XRP Ledger NFT").first().waitFor({ timeout: 15000 });
ok(true, "the public verify page shows the NFT");
ok(await pp.getByText("NFT minted on the XRP Ledger").count() > 0, "its history names the NFT events in words");
if (SHOTS) await pp.screenshot({ path: SHOTS + "/nft-verify.png", fullPage: true });
await browser.close();

console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
