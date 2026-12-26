// An assignee's wallet: they connect it in Xaman (a stand-in Xaman here), their units go to it, and
// from then on every act on the assignment needs an approval in Xaman from that wallet: the access
// code alone only opens the page. Replacing the wallet takes the current one's approval. Then the
// same in the assignee portal, in a browser.
//
// Needs Postgres on 127.0.0.1:54329 and a built app (npm run build). Run from the repo root:
// node e2e/holder-wallet-e2e.mjs
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");
const pg = require("pg");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DB = "postgres://postgres@127.0.0.1:54329/hwallet";
const I = "http://localhost:5082", P = "http://localhost:5083", H = "http://localhost:5084", XPORT = 5089;
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H32 = () => "0x" + crypto.randomBytes(32).toString("hex");
const WALLET = "rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY", OTHER = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", THIRD = "rwhaYGnJMexktjhxAKzRwoCcQ2g6hvBDWu";

// The stand-in for Xaman: each SignIn it issued, and who approved it.
const payloads = new Map(); let seq = 0;
const approve = (uuid, account) => Object.assign(payloads.get(uuid), { signed: true, account });
const lastUuid = () => [...payloads.keys()].pop();
const fake = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d));
  req.on("end", () => {
    const send = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers["x-api-key"] !== "k" || req.headers["x-api-secret"] !== "s") return send({ error: "auth" }, 403);
    const path = req.url.replace("/api/v1/platform/", "");
    if (path === "payload" && req.method === "POST") {
      const b = JSON.parse(body);
      if (b.txjson?.TransactionType !== "SignIn" || b.options?.submit !== false) return send({ error: "bad" }, 400);
      if ([...payloads.values()].some((p) => p.identifier === b.custom_meta.identifier)) return send({ error: "identifier in use" }, 400);
      const uuid = "00000000-0000-4000-8000-" + String(++seq).padStart(12, "0");
      payloads.set(uuid, { signed: false, identifier: b.custom_meta.identifier, instruction: b.custom_meta.instruction });
      const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      return send({ uuid, next: { always: "https://xumm.app/sign/" + uuid }, refs: { qr_png: png } });
    }
    if (path.startsWith("payload/")) {
      const uuid = path.slice(8), p = payloads.get(uuid);
      if (!p) return send({ error: "nf" }, 404);
      return send({ meta: { uuid, resolved: p.signed, signed: p.signed, cancelled: false, expired: false },
        payload: { tx_type: "SignIn" }, response: { account: p.signed ? p.account : null }, custom_meta: { identifier: p.identifier } });
    }
    send({ error: "unknown" }, 404);
  });
});
await new Promise((r) => fake.listen(XPORT, r));

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists hwallet" -c "create database hwallet"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => { procs.forEach((c) => c.kill()); fake.close(); });
const start = (app, port) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: app, PORT: String(port), DATABASE_URL: DB, SEED_SAMPLE: "0",
    ADMIN_SETUP_CODE: "setup-123", PASSKEY_PEPPER: "x", SESSION_SECRET: "s3cret",
    XAMAN_API_URL: `http://127.0.0.1:${XPORT}/api/v1/platform`, XAMAN_API_KEY: "k", XAMAN_API_SECRET: "s" } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("platform", 5083);
await start("issuer", 5082);
await start("holder", 5084);

const jar = {};
async function call(base, method, path, body) {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: base, Cookie: jar[base] || "" }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) jar[base] = sc.split(";")[0];
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(path + " " + r.status + " " + (j.error || "")); e.status = r.status; throw e; }
  return j;
}
const tryCall = (...a) => call(...a).then(() => null, (e) => e);
await call(P, "POST", "/api/auth/setup", { setupCode: "setup-123", name: "Owner", email: "o@x.test", password: "owner-pass-123" });
await call(I, "POST", "/api/auth/login", { email: "o@x.test", password: "owner-pass-123" });
const iss = await call(I, "POST", "/api/issuers", { legalName: "Penson Trust", issuerCode: "PENS" });
const issuerId = iss.issuer?.id || (await call(I, "GET", "/api/auth/me")).issuers[0].id;
const st = () => call(I, "GET", "/api/state?issuer=" + issuerId);
const hst = () => call(H, "GET", "/api/state");
const hrec = async (id) => (await hst()).reg.find((a) => a.id === id);
const icommit = async (body) => call(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], reg: [], events: [], ...body });
const TOTAL = 10_000_000_000;
await icommit({ bonds: [{ id: "PENS-0001-BD", title: "Series A", face: TOTAL, total: TOTAL, unassigned: TOTAL, redeemed: 0, prior: [],
  registered: "Nov 8, 2026", instrumentHash: H32(), ucc1: { number: "DE-1", office: "Delaware", date: "Nov 7, 2026", hash: H32(), file: "u.pdf" } }] });
async function issue(id, code) {
  await call(I, "POST", "/api/issuer/passkey", { issuer: issuerId, id, passkey: code });
  const b = (await st()).bonds[0];
  await icommit({ bonds: [{ ...b, unassigned: b.unassigned - 1_000_000 }], reg: [{ origin: "Issuer", parent: null, assignor: "Penson Trust", party: "Company A", contact: "D", position: "", address: "addr",
    status: "Issued", created: "Nov 9, 2026", accepted: null, filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null,
    id, bond: "PENS-0001-BD", units: 1_000_000, issuedUnits: 1_000_000, docHash: H32() }] });
}
const A1 = "PENS-0001-BD-A00001", CODE = "7KQM-R4XW-9TPH-C2NV";
await issue(A1, CODE);

// Saves as the portal makes them: ask what the save does, get it approved if a wallet is connected, save.
async function hsave(token, reg, { approveAs, reuse } = {}) {
  const full = { base: (await hst()).version, bonds: [], events: [], reg, token };
  const { sign } = await call(H, "POST", "/api/holder/prepare", full);
  let approval = null;
  if (sign.some((x) => x.wallet)) {
    if (reuse) approval = reuse;
    else if (approveAs) {
      const r = await call(H, "POST", "/api/holder/approve", { token, challenges: sign.map((x) => x.challenge), what: "accept" });
      approve(r.uuid, approveAs); approval = r.uuid;
    }
  }
  await call(H, "POST", "/api/commit", { ...full, ...(approval ? { approval } : {}) });
  return { sign, approval };
}

// 1. Opened with the access code; no wallet yet.
const s = await call(H, "POST", "/api/holder/signin", { id: A1, passkey: CODE });
ok(s.ok && !s.wallet, "the access code opens it; no wallet is connected yet");
let mine = await call(H, "POST", "/api/holder/mine", { token: s.token });
ok(mine.wallet === null && mine.xaman === true, "the page offers to connect one with Xaman");

// 2. Connecting: a Xaman sign-in proves the wallet is theirs.
let w = await call(H, "POST", "/api/holder/wallet/start", { token: s.token });
ok(/^[0-9a-f]{24}\.[0-9a-f]{8}$/.test(payloads.get(w.uuid).identifier) && /connect this wallet to your assignment PENS-0001-BD-A00001/.test(payloads.get(w.uuid).instruction),
  "a Xaman sign-in names what it's for: " + payloads.get(w.uuid).instruction);
let e = await tryCall(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
ok(e?.status === 409, "nothing is connected before it's approved in Xaman (" + e?.status + ")");
approve(w.uuid, WALLET);
const other = await tryCall(H, "POST", "/api/holder/wallet/finish", { token: "x.y", uuid: w.uuid });
ok(other?.status === 401, "someone without the session can't use the approval (" + other?.status + ")");
const fin = await call(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
ok(fin.ok && fin.wallet === WALLET, "approved: the wallet is connected (" + fin.wallet + ")");
ok((await hrec(A1)).walletConnected === true && !("wallet" in (await hrec(A1))), "the public register shows that a wallet is connected, not which");
ok((await st()).reg.find((a) => a.id === A1).wallet === WALLET, "the issuer sees which");
ok((await st()).events.some((x) => x.id === A1 && x.ev === "WalletConnected" && x.ref.includes(WALLET)), "and its history records it");
e = await tryCall(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
ok(!e, "finishing again with the same wallet changes nothing");

// 3. From now on, acts need the wallet's approval in Xaman.
let a = await hrec(A1);
const accept = (r) => [{ ...r, status: "Accepted", accepted: "now", effective: "holder" }];
e = await hsave(s.token, accept(a)).then(() => null, (x) => x);
ok(e?.status === 400 && /Xaman/.test(e.message), "the access code alone can't accept any more (" + e?.status + ")");
{
  const full = { base: (await hst()).version, bonds: [], events: [], reg: accept(a), token: s.token };
  const { sign } = await call(H, "POST", "/api/holder/prepare", full);
  const r = await call(H, "POST", "/api/holder/approve", { token: s.token, challenges: sign.map((x) => x.challenge), what: "accept" });
  approve(r.uuid, OTHER);
  e = await tryCall(H, "POST", "/api/commit", { ...full, approval: r.uuid });
  ok(e?.status === 403, "an approval from another wallet is refused (" + e?.status + ")");
  const r2 = await call(H, "POST", "/api/holder/approve", { token: s.token, challenges: ["0xdead"], what: "something else" });
  approve(r2.uuid, WALLET);
  e = await tryCall(H, "POST", "/api/commit", { ...full, approval: r2.uuid });
  ok(e?.status === 409, "so is the wallet's approval of something else (" + e?.status + ")");
}
const done = await hsave(s.token, accept(await hrec(A1)), { approveAs: WALLET });
ok((await hrec(A1)).status === "Accepted", "approved in Xaman from the connected wallet, it's accepted");
{
  const db = new pg.Client({ connectionString: DB }); await db.connect();
  const k = (await db.query("select assertion from holder_signatures where signer = $1 and fn = 'accept'", [A1])).rows[0]?.assertion; await db.end();
  ok(k?.kind === "xaman" && k.account === WALLET && k.uuid === done.approval, "the act is kept with the Xaman approval that made it");
}
a = await hrec(A1);
e = await hsave(s.token, [{ ...a, status: "Locked", lockKind: "sale", lockReason: "x", lockedOn: "now" }], { reuse: done.approval }).then(() => null, (x) => x);
ok(e?.status === 409, "an approval counts once: it can't be replayed for another act (" + e?.status + ")");

// 4. Another wallet needs the current one's approval.
w = await call(H, "POST", "/api/holder/wallet/start", { token: s.token });
approve(w.uuid, OTHER);
const ask = await call(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
ok(ask.needsApproval?.current === WALLET && /replace this wallet/.test(payloads.get(ask.needsApproval.uuid).instruction),
  "switching to another wallet asks the current one to approve");
approve(ask.needsApproval.uuid, THIRD);
e = await tryCall(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid, approval: ask.needsApproval.uuid });
ok(e?.status === 403 && (await call(H, "POST", "/api/holder/mine", { token: s.token })).wallet === WALLET, "approved from any other wallet, nothing changes (" + e?.status + ")");
const ask2 = await call(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
approve(ask2.needsApproval.uuid, WALLET);
const rep = await call(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid, approval: ask2.needsApproval.uuid });
ok(rep.wallet === OTHER && rep.replaced === WALLET, "approved by the current wallet, the new one replaces it");
ok((await st()).events.some((x) => x.id === A1 && x.ev === "WalletReplaced"), "recorded as a replacement");

// 4b. A lost wallet: the issuer resets it at the assignee's signed request. The access code alone
// works again until they connect a new one, with no approval from the lost wallet.
{
  const reset = (body) => tryCall(I, "POST", "/api/issuer/record/wallet-reset", { issuer: issuerId, id: A1, ...body });
  e = await reset({ reason: "Phone lost; the Xaman account can't be recovered.", });
  ok(e?.status === 400, "a reset needs the assignee's signed request (" + e?.status + ")");
  e = await reset({ reason: "lost", docHash: H32() });
  ok(e?.status === 400, "and a reason (" + e?.status + ")");
  e = await tryCall(H, "POST", "/api/issuer/record/wallet-reset", { issuer: issuerId, id: A1, reason: "Phone lost; the Xaman account can't be recovered.", docHash: H32() });
  ok(!!e, "the assignee portal can't reset a wallet (" + e?.status + ")");
  const req = H32();
  e = await reset({ reason: "Phone lost; the Xaman account can't be recovered.", docHash: req, docFile: "request.pdf" });
  ok(!e, "the issuer resets it");
  const ir = (await st()).reg.find((x) => x.id === A1);
  ok(ir.wallet === null && ir.walletResets?.[0]?.address === OTHER && ir.walletResets[0].docHash === req, "the wallet is off the record; the reset is kept with the request's hash");
  ok((await st()).events.some((x) => x.id === A1 && x.ev === "WalletReset" && x.ref.includes(OTHER)) && (await hrec(A1)).walletConnected === false,
    "the public history shows the reset");
  e = await reset({ reason: "Phone lost; the Xaman account can't be recovered.", docHash: H32() });
  ok(e?.status === 409, "with no wallet connected there's nothing to reset (" + e?.status + ")");
  // The access code alone confirms acts again.
  const lockR = (r) => [{ ...r, status: "Locked", lockKind: "sale", lockReason: "Listing it", lockedOn: "now" }];
  const r1 = await hsave(s.token, lockR(await hrec(A1)));
  ok((await hrec(A1)).status === "Locked" && !r1.sign.some((x) => x.wallet), "after the reset the access code confirms acts again");
  await hsave(s.token, [{ ...(await hrec(A1)), status: "Accepted", lockKind: null, lockReason: null, lockedOn: null }]);
  // A new wallet connects without the lost one's approval.
  w = await call(H, "POST", "/api/holder/wallet/start", { token: s.token });
  approve(w.uuid, WALLET);
  const fin2 = await call(H, "POST", "/api/holder/wallet/finish", { token: s.token, uuid: w.uuid });
  ok(fin2.wallet === WALLET && !fin2.needsApproval && !fin2.replaced, "a new wallet connects without the lost one's approval");
}

// 5. In the portal: open with the code, connect, then accept with an approval in Xaman.
const A2 = "PENS-0001-BD-A00002", CODE2 = "MNPQ-RSTV-WXYZ-2345";
await issue(A2, CODE2);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(H + "/assignee");
await page.getByLabel("Assignment ID").fill(A2);
await page.getByRole("button", { name: "Continue" }).click();
await page.getByLabel("Access code").fill(CODE2.toLowerCase().replace(/-/g, " "));
ok(await page.getByLabel("Access code").inputValue() === CODE2, "the code box formats what's typed");
await page.getByRole("button", { name: "Continue" }).click();
await page.getByRole("heading", { name: "Review this assignment" }).waitFor({ timeout: 20000 });
ok(!(await page.getByText("Set up this device").count()), "browser: no device setup; straight to the assignment");
await page.keyboard.press("Escape");
await page.getByRole("button", { name: /Skip/ }).click().catch(() => {});
await page.getByRole("button", { name: "Connect your wallet with Xaman" }).click();
await page.getByTestId("xaman-request").waitFor({ timeout: 10000 });
approve(lastUuid(), THIRD);
await page.getByTestId("holder-wallet").getByText(THIRD).waitFor({ timeout: 15000 });
ok(true, "browser: connected with Xaman; the page shows the wallet");
await page.getByRole("button", { name: "Accept", exact: true }).click();
await page.getByRole("dialog", { name: "Approve in Xaman" }).waitFor({ timeout: 10000 }).catch(async (x) => {
  await page.screenshot({ path: "/tmp/claude-0/s/121616732720/scratchpad/hw-fail.png", fullPage: true });
  console.log("PAGE:", (await page.locator("body").innerText()).slice(0, 3000)); throw x; });
ok(/approve accept/.test(payloads.get(lastUuid()).instruction), "browser: accepting asks for approval in Xaman (" + payloads.get(lastUuid()).instruction + ")");
ok((await hrec(A2)).status === "Issued", "nothing is saved while it waits");
approve(lastUuid(), THIRD);
for (let i = 0; i < 30 && (await hrec(A2)).status !== "Accepted"; i++) await new Promise((r) => setTimeout(r, 500));
ok((await hrec(A2)).status === "Accepted", "browser: approved in Xaman, the acceptance is saved");
await browser.close();

console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
