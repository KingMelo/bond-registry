// Xaman sign-in for issuer accounts, end to end against a stand-in for Xaman's platform API:
// connect a Xaman account while signed in, sign in with it (API and browser), and the refusals.
//
// Needs Postgres on 127.0.0.1:54329 and the apps built (npm run build). Run from the repo root:
//   node e2e/xaman-signin-e2e.mjs [screenshot-dir]
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/xse";
const I = "http://localhost:5012";
const XPORT = 5099;
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// The stand-in for Xaman: payloads it issued, and what the person did with each.
const payloads = new Map(); let seq = 0;
const approve = (id, account, identifier) => { for (const p of payloads.values()) if (p.identifier === id) Object.assign(p, { signed: true, account, ...(identifier ? { identifier } : {}) }); };
const fake = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d));
  req.on("end", () => {
    const send = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers["x-api-key"] !== "k" || req.headers["x-api-secret"] !== "s") return send({ error: "auth" }, 403);
    const path = req.url.replace("/api/v1/platform/", "");
    if (path === "payload" && req.method === "POST") {
      const b = JSON.parse(body);
      if (b.txjson?.TransactionType !== "SignIn" || b.options?.submit !== false) return send({ error: "bad" }, 400);
      const uuid = "00000000-0000-4000-8000-" + String(++seq).padStart(12, "0");
      payloads.set(uuid, { signed: false, identifier: b.custom_meta.identifier });
      // A 1x1 PNG stands in for the QR code.
      const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      return send({ uuid, next: { always: "https://xumm.app/sign/" + uuid }, refs: { qr_png: png } });
    }
    if (path.startsWith("payload/")) {
      const uuid = path.slice(8), p = payloads.get(uuid);
      if (!p) return send({ error: "nf" }, 404);
      return send({ meta: { uuid, resolved: p.signed, signed: p.signed, cancelled: false, expired: false },
        payload: { tx_type: "SignIn" }, response: { account: p.signed ? p.account : null }, custom_meta: { identifier: p.identifier } });
    }
    if (path.startsWith("kyc-status/")) return send({ kycApproved: true });
    send({ error: "unknown" }, 404);
  });
});
await new Promise((r) => fake.listen(XPORT, r));

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists xse" -c "create database xse"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
await new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: "issuer", PORT: "5012", DATABASE_URL: DB, SEED_SAMPLE: "0",
    ADMIN_SETUP_CODE: "setup-123", PASSKEY_PEPPER: "x", XAMAN_API_URL: `http://127.0.0.1:${XPORT}/api/v1/platform`, XAMAN_API_KEY: "k", XAMAN_API_SECRET: "s",
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[issuer err] " + d));
  setTimeout(() => rej(new Error("issuer didn't start")), 20000);
});

// A browser of our own: one cookie jar per "browser".
const browser = () => {
  const jar = new Map();
  return async (method, path, body) => {
    const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I,
      Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") }, body: body ? JSON.stringify(body) : undefined });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const v = kv.slice(i + 1);
      if (v === "" || /Max-Age=0/.test(sc)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), v); }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
};
const MINE = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", OTHER = "rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY";

const a = browser();
ok((await a("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer owner signs up");
const b = browser();
ok((await b("POST", "/api/auth/signup", { email: "other@beta.example", password: "long enough pw", name: "Other", legalName: "Beta Capital", issuerCode: "BETA" })).status === 200, "second issuer signs up");
ok((await a("GET", "/api/auth/me")).body.xaman === true, "/me says Xaman is available");

// Signing in with a Xaman account that isn't connected.
const anon = browser();
let s = await anon("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
ok(s.status === 200 && s.body.qr && s.body.link, "sign-in request starts with a QR code and a link");
ok((await anon("POST", "/api/auth/xaman/check", { id: s.body.id })).body.state === "pending", "pending until approved");
ok((await anon("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 409, "finishing before approval is refused");
approve(s.body.id, MINE);
ok((await anon("POST", "/api/auth/xaman/check", { id: s.body.id })).body.state === "signed", "signed once approved");
let f = await anon("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 403 && /isn't connected/.test(f.body.error), "an unconnected Xaman account can't sign in");
ok((await anon("GET", "/api/auth/me")).body.user === null, "and no session was made");

// Connecting needs a signed-in user.
ok((await anon("POST", "/api/auth/xaman/start", { purpose: "connect" })).status === 401, "connecting needs a sign-in");
s = await a("POST", "/api/auth/xaman/start", { purpose: "connect" });
approve(s.body.id, MINE);
f = await a("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 200 && f.body.address === MINE, "owner connects a Xaman account");
ok((await a("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 400, "the request can't be used twice");
let w = (await a("GET", "/api/auth/wallets")).body.wallets;
ok(w.length === 1 && w[0].address === MINE && w[0].kycApproved === true, "it's listed, with Xaman's KYC flag");
s = await b("POST", "/api/auth/xaman/start", { purpose: "connect" });
approve(s.body.id, MINE);
ok((await b("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 409, "another account can't take the same Xaman account");

// Signing in with it.
const c = browser();
s = await c("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await c("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 200, "signs in with the connected Xaman account");
ok((await c("GET", "/api/auth/me")).body.user?.email === "owner@acme.example", "as the owner, with the owner's issuers");

// Refusals: another browser's request, and a request Xaman returns for something else.
const d = browser(), e = browser();
s = await d("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await e("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 400, "a request started in another browser is refused");
s = await d("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE, "xrq_something_else");
f = await d("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 400 && /different request/.test(f.body.error), "a request Xaman returns for something else is refused");

// Disconnecting.
ok((await b("POST", "/api/auth/wallets/remove", { id: w[0].id })).status === 404, "another account can't disconnect it");
ok((await a("POST", "/api/auth/wallets/remove", { id: w[0].id })).status === 200, "the owner disconnects it");
const g = browser();
s = await g("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await g("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 403, "a disconnected Xaman account can't sign in");

// In the browser: connect from the Xaman tab, sign out, sign in with Xaman.
const br = await chromium.launch();
const page = await br.newPage({ viewport: { width: 900, height: 900 } });
await page.goto(I);
await page.getByPlaceholder("you@example.com").fill("owner@acme.example");
await page.locator("input[type=password]").fill("long enough pw");
await page.getByRole("button", { name: "Sign in", exact: true }).click();
await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 15000 });
await page.getByRole("button", { name: "Xaman", exact: true }).click();
await page.getByTestId("xaman-panel").waitFor();
await page.getByRole("button", { name: /Connect Xaman/ }).click();
await page.getByAltText("QR code to scan with Xaman").waitFor();
const pending = [...payloads.entries()].pop()[1];
approve(pending.identifier, OTHER);
await page.getByTestId("xaman-wallet").waitFor({ timeout: 10000 });
ok((await page.getByTestId("xaman-wallet").innerText()).includes(OTHER), "browser: Xaman connected from the Xaman tab");
ok(await page.getByRole("button", { name: "Connect another Xaman account" }).isEnabled(), "browser: the button is ready again for another account");
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-tab.png", fullPage: true });
await page.getByRole("button", { name: "Sign out" }).click();
await page.getByTestId("xaman-sign_in").waitFor();
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-signin.png", fullPage: true });
await page.getByRole("button", { name: /Sign in with Xaman/ }).click();
await page.getByAltText("QR code to scan with Xaman").waitFor();
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-qr.png", fullPage: true });
approve([...payloads.entries()].pop()[1].identifier, OTHER);
await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 10000 });
ok(true, "browser: signed in with Xaman");
await br.close();

fake.close();
console.log(fails ? fails + " failed" : "all passed");
process.exit(fails ? 1 : 0);
