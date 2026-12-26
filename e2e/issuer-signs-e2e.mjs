// The issuer signs every ledger transaction in Xaman (TOKEN_SIGNER=issuer, the default), end to end on
// the real XRP Ledger testnet. The registry holds no key: the owner chooses the issuer's own wallet
// with a Xaman sign-in, the bond's token is created from it, and each send or take-back waits in the
// console until the issuer approves it in Xaman. Here the test plays Xaman: it signs each request's
// transaction with the issuer's wallet, submits it, and reports its hash, as the app does.
//
// Needs Postgres on 127.0.0.1:54329, the apps built, and the XRPL testnet. Takes a few minutes.
//   NODE_USE_ENV_PROXY=1 node e2e/issuer-signs-e2e.mjs
import { spawn, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeXaman, connectWallet } from "./fake-xaman.mjs";
const require = createRequire(new URL("../package.json", import.meta.url));
const xrpl = require("xrpl");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DB = "postgres://postgres@127.0.0.1:54329/isigns";
const I = "http://localhost:5094", H = "http://localhost:5095";
const RPC = "https://testnet.xrpl-labs.com";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rpc = async (method, params) => {
  for (let i = 0; ; i++) {
    try { const j = await (await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params: [params] }) })).json(); return j.result; }
    catch (e) { if (i > 4) throw e; await sleep(3000); }
  }
};
async function xfund() {
  const w = xrpl.Wallet.generate();
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://faucet.altnet.rippletest.net/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ destination: w.classicAddress }) }).catch(() => null);
    if (r?.ok) break; await sleep(4000);
  }
  for (let i = 0; i < 30; i++) { if ((await rpc("account_info", { account: w.classicAddress, ledger_index: "validated" })).account_data) return w; await sleep(2000); }
  throw new Error("not funded");
}
/** Signs and submits as the wallet; returns { result, hash }. */
async function xsend(w, tx) {
  const [a, cur] = await Promise.all([rpc("account_info", { account: w.classicAddress, ledger_index: "current" }), rpc("ledger_current", {})]);
  const { tx_blob, hash } = w.sign({ ...tx, Account: w.classicAddress, Sequence: a.account_data.Sequence, Fee: "12", LastLedgerSequence: cur.ledger_current_index + 20 });
  const s = await rpc("submit", { tx_blob });
  if (/^te[fml]/.test(s.engine_result)) return { result: s.engine_result, hash };
  for (let i = 0; i < 40; i++) { await sleep(2000); const t = await rpc("tx", { transaction: hash }); if (t.validated) return { result: t.meta.TransactionResult, hash }; }
  return { result: "timeout", hash };
}
const mptOf = async (acct, id) => Number((await rpc("account_objects", { account: acct, type: "mptoken", ledger_index: "validated" })).account_objects?.find((o) => o.MPTokenIssuanceID === id)?.MPTAmount || 0);

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists isigns" -c "create database isigns"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
const xaman = await startFakeXaman(5099);
process.on("exit", () => xaman.close());
const env = { ...process.env, ...xaman.env, DATABASE_URL: DB, PASSKEY_PEPPER: "x", TOKEN_MODEL: "units", XRPL_NFTS: "testnet", TOKEN_SYNC_MS: "6000",
  HOLDER_RP_ID: "holder.test", HOLDER_ORIGIN: "https://holder.test", ASSIGNEE_URL: "https://registry.example",
  NODE_USE_ENV_PROXY: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_NO_WARNINGS: "1" };
delete env.TOKEN_SIGNER; delete env.STELLAR_NFTS; delete env.HEDERA_NFTS;
const start = (app, port) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...env, APP: app, PORT: String(port) } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (/Tokens|units/.test(String(d))) process.stdout.write("[" + app + "] " + d); if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("issuer", 5094);
await start("holder", 5095);

const jar = new Map();
const api = async (method, path, body) => {
  const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I, Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") }, body: body ? JSON.stringify(body) : undefined });
  for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch { j = { text: t }; }
  return { status: r.status, body: j };
};
const iss = async (path, body = {}) => { const r = await api("POST", path, { issuer: "iss_kpii", ...body }); if (r.status !== 200) throw Object.assign(new Error(path + " " + r.status + " " + r.body.error), { status: r.status }); return r.body; };
ok((await api("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer user signs up");
const psql = (q) => execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -d isigns -tAc "${q.replace(/"/g, '\\"')}"`).toString().trim();
psql("insert into memberships (user_id, issuer_id, role) select id, 'iss_kpii', 'owner' from users");
const state = async () => (await api("GET", "/api/state?issuer=iss_kpii")).body;
async function until(what, test, secs = 180) {
  for (let t = Date.now(); Date.now() - t < secs * 1000; await sleep(3000)) { const v = await test().catch(() => null); if (v) return v; }
  ok(false, "timed out: " + what); return null;
}
const R = "KPII-0001-BD-A00001", B = "KPII-0001-BD";
const waiting = async () => (await iss("/api/issuer/ledger")).waiting;
/** The issuer approves one waiting transaction in "Xaman": signs what it was asked to, submits it, reports the hash. */
async function approveAs(w, op, { sign = true } = {}) {
  const p = await iss("/api/issuer/ledger/ask", { id: op.id });
  const tx = xaman.payloads.get(p.uuid).txjson;
  const r = sign ? await xsend(w, tx) : null;
  xaman.approve(p.uuid, w.classicAddress, r?.hash);
  return { p, tx, r, answer: await iss("/api/issuer/ledger/answer", { id: op.id }) };
}

// 1. Nothing goes to the ledger until the issuer chooses its wallet.
let led = await iss("/api/issuer/ledger");
ok(led.signer === "issuer" && led.account === null && led.waiting.length === 0, "the issuer signs; no wallet is chosen yet, so nothing waits");
ok(!(await state()).nftLedger?.ledgers?.xrpl?.account && !(await state()).nftLedger?.ledgers?.xrpl?.vault, "the registry has no ledger account of its own");
await sleep(8000);
ok(psql("select count(*) from xrpl_state where k like '%seed%'") === "0", "and holds no key: none was made");

// 2. The owner chooses the issuer's wallet with a Xaman sign-in.
const IW = await xfund();
const ws = await iss("/api/issuer/ledger/wallet/start");
ok(/issue KPII Sample Issuer's bond tokens/.test(xaman.payloads.get(ws.uuid).instruction), "the Xaman sign-in says what the wallet is for");
ok((await iss("/api/issuer/ledger/wallet/finish", { uuid: ws.uuid })).state === "pending", "nothing is set before it's approved");
xaman.approve(ws.uuid, IW.classicAddress);
ok((await iss("/api/issuer/ledger/wallet/finish", { uuid: ws.uuid })).account === IW.classicAddress, "approved: the issuer's own wallet issues its tokens");
let e = await iss("/api/issuer/ledger/wallet/finish", { uuid: ws.uuid }).then(() => null, (x) => x);
ok(e?.status === 409, "the sign-in counts once (" + e?.status + ")");

// 3. Creating the bond's token waits for the issuer's approval in Xaman.
const create = await until("the token's creation waiting", async () => (await waiting()).find((o) => o.kind === "create" && o.bond === B));
ok(/Create the token for KPII-0001-BD/.test(create.says) && create.account === IW.classicAddress, "\"" + create.says + "\" waits for the issuer, from its wallet");
ok(!(await state()).nfts?.some((n) => n.kind === "bond" && n.ref === B), "the token isn't there until the issuer approves");
const c1 = await approveAs(IW, create);
ok(c1.tx.TransactionType === "MPTokenIssuanceCreate" && c1.tx.Account === IW.classicAddress && c1.r.result === "tesSUCCESS", "the issuer signs the token's creation in Xaman: " + c1.r.result);
const mpt = (await until("the token on the register", async () => (await state()).nfts?.find((n) => n.kind === "bond" && n.ref === B && n.tokenId)))?.tokenId;
ok(!!mpt && mpt.endsWith(Buffer.from(xrpl.decodeAccountID(IW.classicAddress)).toString("hex").toUpperCase()), "the bond's token is issued by the issuer's own wallet (" + mpt + ")");
ok((await state()).events.some((x) => x.ev === "TokenCreated" && x.ref.includes(IW.classicAddress) && x.ref.includes("approved in Xaman")), "its history says the issuer approved it");
await sleep(8000);
ok(!(await waiting()).some((o) => o.bond === B), "no units wait: no holder has a wallet that can take them yet");
ok((await waiting()).filter((o) => o.kind === "create").map((o) => o.bond).join() === "KPII-0002-BD,KPII-0003-BD", "each of the issuer's other bonds waits for its own token");

// 4. A holder connects a wallet and adds the token; sending them their units waits for the issuer.
const hcall = async (path, body) => { const r = await fetch(H + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: H }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(path + " " + r.status + " " + (j.error || "")), { status: r.status }); return j; };
const si = await hcall("/api/holder/signin", { id: R, passkey: "7KQM-R4XW-9TPH-C2NV" });
const [W, X] = await Promise.all([xfund(), xfund()]);
await connectWallet(hcall, xaman, si.token, W.classicAddress);
const add = await hcall("/api/holder/units/add-token", { token: si.token });
ok(xaman.payloads.get(add.uuid).txjson.MPTokenIssuanceID === mpt, "the holder adds the issuer's token in Xaman");
const addR = await xsend(W, xaman.payloads.get(add.uuid).txjson);
xaman.approve(add.uuid, W.classicAddress, addR.hash);
await hcall("/api/holder/units/add-token/check", { token: si.token, uuid: add.uuid });
const give = await until("the units waiting for the issuer", async () => (await waiting()).find((o) => o.kind === "give" && o.record === R));
ok(give.units === 170000 && give.address === W.classicAddress && /Send 170,000 units of KPII-0001-BD to/.test(give.says), "\"" + give.says + "\" waits for the issuer");
const hs = (await (await fetch(H + "/api/state")).json()).nfts?.find((n) => n.ref === R && n.kind === "record");
ok(hs?.waiting?.[0]?.kind === "give" && hs.waiting[0].units === 170000, "the assignee's page can say their units are waiting for the issuer");
ok(await mptOf(W.classicAddress, mpt) === 0, "nothing is sent before the issuer approves");

// 5. Expired in Xaman: it waits to be asked for again. A hash of some other transaction is refused.
{
  const p = await iss("/api/issuer/ledger/ask", { id: give.id });
  ok((await iss("/api/issuer/ledger/ask", { id: give.id })).uuid === p.uuid, "asking again while it's open gives the same Xaman request");
  xaman.expire(p.uuid);
  ok((await iss("/api/issuer/ledger/answer", { id: give.id })).state === "expired" && (await waiting()).find((o) => o.id === give.id)?.state === "awaiting",
    "expired in Xaman, it waits to be approved again");
  const p2 = await iss("/api/issuer/ledger/ask", { id: give.id });
  xaman.approve(p2.uuid, IW.classicAddress, addR.hash); // a hash, but of the holder's own transaction
  await iss("/api/issuer/ledger/answer", { id: give.id });
  const f = await until("the wrong transaction refused", async () => (await waiting()).find((o) => o.id === give.id && o.state === "failed"));
  ok(!!f && await mptOf(W.classicAddress, mpt) === 0 && !(await state()).nfts?.some((n) => n.ref === R && n.units > 0), "a transaction that isn't the one asked for counts for nothing");
}
const give2 = await until("the send waiting again", async () => (await waiting()).find((o) => o.kind === "give" && o.record === R && o.state === "awaiting"));
const g = await approveAs(IW, give2);
ok(g.tx.TransactionType === "Payment" && g.tx.Destination === W.classicAddress && g.tx.Amount.value === "170000" && g.r.result === "tesSUCCESS", "the issuer approves the send in Xaman: " + g.r.result);
ok(!!(await until("the register sees the units in W", async () => (await state()).nfts?.some((n) => n.ref === R && n.address === W.classicAddress && n.units === 170000))),
  "the 170,000 units are in the holder's wallet, and the register knows it");
ok(await mptOf(W.classicAddress, mpt) === 170000, "on the ledger too");
ok((await state()).events.some((x) => x.id === R && x.ev === "UnitsIssued" && /approved by the issuer in Xaman/.test(x.ref)), "recorded as approved by the issuer");

// 6. The holder sends units on: the register follows without anyone's approval.
ok((await xsend(X, { TransactionType: "MPTokenAuthorize", MPTokenIssuanceID: mpt })).result === "tesSUCCESS", "another wallet adds the token");
ok((await xsend(W, { TransactionType: "Payment", Destination: X.classicAddress, Amount: { mpt_issuance_id: mpt, value: "500" } })).result === "tesSUCCESS", "the holder sends 500 units to it");
const child = await until("a record for the receiver", async () => psql(`select id from assignments where data->>'origin' = 'LedgerTransfer' and data->>'party' = 'Wallet ${X.classicAddress}'`));
ok(!!child && Number(psql(`select data->>'units' from assignments where id = '${R}'`)) === 16950000, "the register records the transfer as a new assignment, with no approval needed");

// 7. A lost wallet: the issuer resets it; taking the units back waits for its approval.
ok((await iss("/api/issuer/record/wallet-reset", { id: R, reason: "Phone lost; the Xaman account can't be recovered.", docHash: "0x" + "ab".repeat(32) })).ok, "the issuer resets the holder's lost wallet");
const take = await until("the take-back waiting", async () => (await waiting()).find((o) => o.kind === "take" && o.record === R));
ok(take.units === 169500 && take.address === W.classicAddress, "\"" + take.says + "\" waits for the issuer");
const t = await approveAs(IW, take);
ok(t.tx.TransactionType === "Clawback" && t.tx.Holder === W.classicAddress && t.r.result === "tesSUCCESS", "the issuer approves the take-back in Xaman: " + t.r.result);
ok(!!(await until("the units taken back", async () => (await mptOf(W.classicAddress, mpt)) === 0 && !(await state()).nfts?.some((n) => n.ref === R && n.units > 0))),
  "the units are back off the ledger; the register still holds the assignment");
ok(psql("select count(*) from xrpl_state where k like '%seed%'") === "0", "the registry never held a key");

// 8. The console's Ledger tab: the issuing wallet, and what waits (the other bonds' tokens), approved in Xaman.
{
  const { chromium } = require("playwright");
  const SHOTS = process.argv[2] || "";
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await ctx.addCookies([...jar].map(([name, value]) => ({ name, value, url: I })));
  const page = await ctx.newPage();
  await page.goto(I + "/");
  // The user belongs to two issuers: switch to the one with the bonds.
  await page.locator("select").first().waitFor({ timeout: 15000 });
  await page.locator("select").first().selectOption({ label: "KPII" });
  await page.getByText("KPII Sample Issuer").first().waitFor({ timeout: 15000 }).catch(() => {});
  await page.getByTestId("ledger-waiting").waitFor({ timeout: 40000 }).catch(() => {});
  ok(await page.getByTestId("ledger-waiting").count() === 1 && /2 ledger transactions are waiting for your approval/.test(await page.getByTestId("ledger-waiting").innerText()),
    "browser: the console says what's waiting for the issuer's approval");
  await page.getByRole("button", { name: /^Ledger/ }).first().click();
  await page.getByTestId("issuing-wallet").waitFor({ timeout: 10000 }).catch(() => {});
  ok((await page.getByTestId("issuing-wallet").innerText().catch(() => "")) === IW.classicAddress, "browser: the Ledger tab shows the issuer's own wallet");
  ok(await page.getByTestId("ledger-op").count() === 2, "browser: each waiting transaction is listed");
  if (SHOTS) await page.screenshot({ path: SHOTS + "/ledger-tab.png", fullPage: true });
  await page.getByTestId("ledger-op").first().getByRole("button", { name: "Approve in Xaman" }).click();
  await page.getByTestId("xaman-ask").waitFor({ timeout: 10000 }).catch(() => {});
  ok(await page.getByTestId("xaman-ask").count() === 1 && /Create the token for KPII-0002-BD/.test(await page.getByTestId("xaman-ask").innerText()), "browser: Approve in Xaman shows the request to scan");
  if (SHOTS) await page.screenshot({ path: SHOTS + "/ledger-approve.png" });
  const op = (await waiting()).find((o) => o.bond === "KPII-0002-BD");
  const tx = xaman.payloads.get(op.request.uuid).txjson;
  const r = await xsend(IW, tx);
  xaman.approve(op.request.uuid, IW.classicAddress, r.hash);
  await page.getByTestId("xaman-ask").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
  ok(!(await page.getByTestId("xaman-ask").count()) && r.result === "tesSUCCESS", "browser: approved in Xaman, the dialog closes");
  ok(!!(await until("the second token", async () => (await state()).nfts?.some((n) => n.kind === "bond" && n.ref === "KPII-0002-BD" && n.tokenId))), "and the bond's token is made");
  await browser.close();
}

console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
