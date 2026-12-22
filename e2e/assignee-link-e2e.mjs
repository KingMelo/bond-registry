// Browser end-to-end: an assignment's own link, /assignee/<random token>. It opens that assignment's
// sign-in: the transfer code from the printout the first time, the passkey after. The record number
// or a made-up token opens nothing. The letter carries the link; the code stays on the sealed page.
//
// Needs Postgres on 127.0.0.1:54329 and the apps built (npm run build). Run from the repo root:
//   node e2e/assignee-link-e2e.mjs [screenshot-dir]
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/alink";
const pg = require("pg");
const I = "http://localhost:5052", P = "http://localhost:5053", H = "http://localhost:5054";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H32 = () => "0x" + crypto.randomBytes(32).toString("hex");

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists alink" -c "create database alink"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill())); // stop the servers even when a step throws
const start = (app, port, extra = {}) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: app, PORT: String(port), DATABASE_URL: DB, SEED_SAMPLE: "0",
    ADMIN_SETUP_CODE: "setup-123", PASSKEY_PEPPER: "x", ...extra } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("platform", 5053);
await start("issuer", 5052);
await start("holder", 5054);

const jar = {};
async function call(base, method, path, body) {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: base, Cookie: jar[base] || "" }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) jar[base] = sc.split(";")[0];
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(path + " " + r.status + " " + (j.error || ""));
  return j;
}
await call(P, "POST", "/api/auth/setup", { setupCode: "setup-123", name: "Owner", email: "o@x.test", password: "owner-pass-123" });
await call(I, "POST", "/api/auth/login", { email: "o@x.test", password: "owner-pass-123" });
await call(P, "POST", "/api/auth/login", { email: "o@x.test", password: "owner-pass-123" });
const iss = await call(I, "POST", "/api/issuers", { legalName: "Penson Trust", issuerCode: "PENS" });
const issuerId = iss.issuer?.id || (await call(I, "GET", "/api/auth/me")).issuers[0].id;
const st = () => call(I, "GET", "/api/state?issuer=" + issuerId);
const icommit = async (body) => call(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], reg: [], events: [], ...body });
const TOTAL = 10_000_000_000, A1 = "PENS-0001-BD-A00001", CODE = "7KQM-R4XW-9TPH-C2NV";
await icommit({ bonds: [{ id: "PENS-0001-BD", title: "Series A", face: TOTAL, total: TOTAL, unassigned: TOTAL, redeemed: 0, prior: [],
  registered: "Nov 8, 2026", instrumentHash: H32(), ucc1: { number: "DE-1", office: "Delaware", date: "Nov 7, 2026", hash: H32(), file: "u.pdf" } }] });
await call(I, "POST", "/api/issuer/passkey", { issuer: issuerId, id: A1, passkey: CODE });
await icommit({ bonds: [{ ...(await st()).bonds[0], unassigned: TOTAL - 1_000_000 }], reg: [{ origin: "Issuer", parent: null, assignor: "Penson Trust", party: "Company A", contact: "D", position: "", address: "addr",
  status: "Issued", created: "Nov 9, 2026", accepted: null, filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null,
  id: A1, bond: "PENS-0001-BD", units: 1_000_000, issuedUnits: 1_000_000, docHash: H32() }] });
await icommit({ reg: [{ ...(await st()).reg[0], instrumentMail: "9407 1000 0000 0000 0000 01", passkeyMail: "9407 1000 0000 0000 0000 01", mailedOn: new Date().toISOString().slice(0, 10), mailingDoc: H32() }] });

// ---- the browser, with a virtual passkey device (platform authenticator, face/fingerprint passes)
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("[page error] " + e.message));
const cdp = await ctx.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
  protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
const shot = async (name) => SHOTS && page.screenshot({ path: SHOTS + "/" + name + ".png", fullPage: true });


const { assigneeLink, packetHtml } = await import("../src/print-packet.js");
const { link: token } = await call(I, "POST", "/api/issuer/record-link", { issuer: issuerId, id: A1 });
ok(/^[a-z2-9]{20}$/.test(token), "the record's link is a random token, not its number: " + token);
ok((await call(I, "POST", "/api/issuer/record-link", { issuer: issuerId, id: A1 })).link === token, "and it stays the same each time it's asked for");
ok(!JSON.stringify(await call(H, "GET", "/api/state")).includes(token), "the public record list never carries the link");
const link = assigneeLink(H, token);
await page.goto(link);
await page.getByLabel("Transfer code").waitFor({ timeout: 15000 });
ok(!page.url().includes(A1) && !page.url().includes("#"), "the link opens the assignment's sign-in, asking for the transfer code: " + page.url());
await page.getByLabel("Transfer code").fill(CODE);
await shot("1-linked");
await page.getByRole("button", { name: "Continue" }).click();
await page.getByRole("heading", { name: "Set up this device" }).waitFor({ timeout: 15000 });
await page.getByRole("button", { name: "Set up device key" }).click();
await page.getByRole("heading", { name: "Review this assignment" }).waitFor({ timeout: 20000 });
ok(true, "the code from the printout signs in and the passkey is set up");

await page.goto("about:blank"); // the tab with the (virtual) passkey device
await page.goto(link);
await page.getByRole("button", { name: "Sign in with your passkey" }).click();
await page.getByRole("heading", { name: "Review this assignment" }).waitFor({ timeout: 20000 });
ok(true, "afterwards the same link and the passkey open the assignment");

// Guessing doesn't work: the record number, or a made-up token, opens nothing.
const pw = await browser.newContext().then((c) => c.newPage());
await pw.goto(H + "/assignee/" + A1);
await pw.waitForTimeout(2500);
ok(await pw.getByText("That link isn't a link to an assignment.").count() > 0 && !(await pw.getByLabel("Transfer code").count()), "the record number as a link opens nothing");
await pw.goto(H + "/assignee/" + "a".repeat(20));
await pw.waitForTimeout(2500);
ok(await pw.getByText(/doesn't open any assignment/).count() > 0, "a made-up token opens nothing");

// The packet: the letter carries the link and its QR code; the code is only on the sealed page.
const html = packetHtml({ rec: (await st()).reg[0], code: CODE, link: token, bond: (await st()).bonds[0], from: "Penson Trust", issuer: "Penson Trust", site: H, qr: "<svg/>" });
const [letter, slip] = html.split("code-page");
ok(letter.includes(link) && letter.includes("<svg/>") && !letter.includes("7KQM"), "the letter shows the assignment's link and QR code, never the code");
ok(slip.includes(CODE) && slip.includes(link), "the sealed page holds the transfer code and where to use it");
await browser.close();
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
