// Browser end-to-end: an assignment's own link, /assignee/<random token>. It opens that assignment's
// sign-in, which the access code from the printout opens, every time. The record number
// or a made-up token opens nothing. The printout is one letter with the link, its QR code and the code.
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

// ---- the browser
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("[page error] " + e.message));
const shot = async (name) => SHOTS && page.screenshot({ path: SHOTS + "/" + name + ".png", fullPage: true });


const { assigneeLink, packetHtml } = await import("../src/print-packet.js");
const { link: token } = await call(I, "POST", "/api/issuer/record-link", { issuer: issuerId, id: A1 });
ok(/^[a-z2-9]{20}$/.test(token), "the record's link is a random token, not its number: " + token);
ok((await call(I, "POST", "/api/issuer/record-link", { issuer: issuerId, id: A1 })).link === token, "and it stays the same each time it's asked for");
ok(!JSON.stringify(await call(H, "GET", "/api/state")).includes(token), "the public record list never carries the link");
const link = assigneeLink(H, token);
await page.goto(link);
await page.getByLabel("Access code").waitFor({ timeout: 15000 });
ok(!page.url().includes(A1) && !page.url().includes("#"), "the link opens the assignment's sign-in, asking for the access code: " + page.url());
await page.getByLabel("Access code").fill(CODE);
await shot("1-linked");
await page.getByRole("button", { name: "Continue" }).click();
await page.getByRole("heading", { name: "Review this assignment" }).waitFor({ timeout: 20000 });
ok(!(await page.getByText("Set up this device").count()), "the code from the printout opens it, with no device to set up");

const again = await browser.newContext().then((c) => c.newPage());
await again.goto(link);
await again.getByLabel("Access code").fill(CODE);
await again.getByRole("button", { name: "Continue" }).click();
await again.getByRole("heading", { name: "Review this assignment" }).waitFor({ timeout: 20000 });
ok(true, "afterwards, on another device, the same link and the same code open it again");

// Guessing doesn't work: the record number, or a made-up token, opens nothing.
const pw = await browser.newContext().then((c) => c.newPage());
await pw.goto(H + "/assignee/" + A1);
await pw.waitForTimeout(2500);
ok(await pw.getByText("That link isn't a link to an assignment.").count() > 0 && !(await pw.getByLabel("Access code").count()), "the record number as a link opens nothing");
await pw.goto(H + "/assignee/" + "a".repeat(20));
await pw.waitForTimeout(2500);
ok(await pw.getByText(/doesn't open any assignment/).count() > 0, "a made-up token opens nothing");

// The packet: one letter with everything, the link, its QR code, the code, and the units.
const html = packetHtml({ rec: (await st()).reg[0], code: CODE, link: token, bond: (await st()).bonds[0], from: "Penson Trust", issuer: "Penson Trust", site: H, qr: "<svg/>",
  token: { ledger: "xrpl", tokenId: "000A28486CA45C39D630FCFB23641AB5069684A7AD7C798B" } });
ok((html.match(/<section class="page/g) || []).length === 1, "the printout is a single letter, no separate code page");
ok(html.includes(link) && html.includes("<svg/>") && html.includes(CODE), "it carries the assignment's link, its QR code and the access code");
ok(!/sealed envelope|own envelope/i.test(html), "and never mentions a separate sealed envelope");
ok(html.includes("10,000 units") && html.includes("000A28486CA45C39D630FCFB23641AB5069684A7AD7C798B") && /Connect your wallet with Xaman/.test(html) && /opt in/.test(html),
  "it explains the units on the XRP Ledger: how many, the token, and how to take them into a wallet");
const plain = packetHtml({ rec: (await st()).reg[0], code: CODE, link: token, bond: (await st()).bonds[0], from: "Penson Trust", issuer: "Penson Trust", site: H });
ok(!/units on the/.test(plain), "without tokens switched on, the letter leaves the units out");
await call(I, "POST", "/api/auth/name", { name: "  King-Joseph:   Penson II " });
ok((await call(I, "GET", "/api/auth/me")).user.name === "King-Joseph: Penson II", "you can set your name as it appears on mailings");
await call(I, "POST", "/api/auth/name", { name: "Owner" });
{
  const before = (await st()).issuer.legalName;
  await call(I, "POST", "/api/issuer/legal-name", { issuer: issuerId, legalName: "  The Penson   Trust/Estate " });
  const after = await st();
  ok(after.issuer.legalName === "The Penson Trust/Estate", "the owner can change the issuer's legal name");
  ok(after.events.some((e) => e.ev === "IssuerRenamed" && e.ref === before + " → The Penson Trust/Estate"), "and the bond's history records it");
  ok(/legal name/.test(await call(I, "POST", "/api/issuer/legal-name", { issuer: issuerId, legalName: "x" }).then(() => "", (e) => e.message)), "a blank or one-letter name is refused");
}
const me = (await st()).issuer;
ok(me.signedInAs === "Owner", "the console knows who is signed in, for the packet's Sent by line");
const signed = packetHtml({ rec: (await st()).reg[0], code: CODE, link: token, bond: (await st()).bonds[0], from: "Penson Trust", sentBy: me.signedInAs + " for Penson Trust", issuer: "Penson Trust", site: H });
ok(/<footer>[^<]*Sent by Owner for Penson Trust/.test(signed) && /Penson Trust has assigned you/.test(signed), "the footer names the person sending it for the issuer; the issuer stays the assignor");
{
  ok((await st()).issuer.contactEmail === null, "an issuer starts with no contact email");
  const cctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await cctx.addCookies([{ name: jar[I].split("=")[0], value: jar[I].slice(jar[I].indexOf("=") + 1), url: I }]);
  const con = await cctx.newPage();
  await con.goto(I + "/");
  await con.getByTestId("contact-email").waitFor({ timeout: 15000 });
  ok(/none yet: packets can't be printed without one/.test(await con.getByTestId("contact-email").innerText()), "the console's header says there's no contact email yet, with a way to add it");
  con.once("dialog", (d) => d.accept("questions@penson.test"));
  await con.getByTestId("edit-contact-email").click();
  await con.getByText("Questions to: questions@penson.test").waitFor({ timeout: 10000 }).catch(() => {});
  ok(await con.getByText("Questions to: questions@penson.test").count() === 1, "added from the header, it shows there");
  if (SHOTS) await con.screenshot({ path: SHOTS + "/contact-email.png" });
  await cctx.close();
  ok(/email address/.test(await call(I, "POST", "/api/issuer/contact-email", { issuer: issuerId, email: "not an email" }).then(() => "", (e) => e.message)), "something that isn't an email is refused");
  await call(I, "POST", "/api/issuer/contact-email", { issuer: issuerId, email: " questions@penson.test " });
  ok((await st()).issuer.contactEmail === "questions@penson.test", "the owner sets the contact email");
  ok((await call(I, "GET", "/api/auth/me")).issuers[0].contactEmail === "questions@penson.test", "the account page has it");
  const pub = await call(H, "GET", "/api/state");
  ok(pub.issuers.find((i) => i.id === issuerId)?.contactEmail === "questions@penson.test", "it's public with the issuer, so assignors print it on their packets too");
  const withMail = packetHtml({ rec: (await st()).reg[0], code: CODE, link: token, bond: (await st()).bonds[0], from: "Penson Trust", issuer: "Penson Trust", contact: "questions@penson.test", site: H });
  ok(/Questions about this assignment: email <b>questions@penson.test<\/b>/.test(withMail) && /<footer>[^<]*Questions: questions@penson.test<\/footer>/.test(withMail),
    "the packet prints the contact email, in Good to know and the footer");
}
ok(/@page \{ size: letter; margin: 0; \}/.test(signed), "no page margin, so the browser prints no about:blank header or footer");
await browser.close();
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
