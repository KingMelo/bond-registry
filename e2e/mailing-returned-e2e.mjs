// A mailing that came back: the issuer rolls it back with a corrected address; the record keeps it as
// returned and waits for a new mailing, whose date restarts the response period. Not once it arrived.
//
// Needs Postgres on 127.0.0.1:54329. Run from the repo root: node e2e/mailing-returned-e2e.mjs
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/mret";
const pg = require("pg");
const I = "http://localhost:5072", P = "http://localhost:5073", H = "http://localhost:5074";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H32 = () => "0x" + crypto.randomBytes(32).toString("hex");

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists mret" -c "create database mret"`, { stdio: "ignore" });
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
await start("platform", 5073);
await start("issuer", 5072);
await start("holder", 5074);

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


const db = new pg.Pool({ connectionString: DB });
const q = async (sql, p = []) => (await db.query(sql, p)).rows;
const tryCall = (...a) => call(...a).then(() => null, (e) => e.message);
const ret = (body) => call(I, "POST", "/api/issuer/record/mailing-returned", { issuer: issuerId, id: A1, ...body });
const rec = async () => (await st()).reg.find((a) => a.id === A1);
const TRACK = "9407 1000 0000 0000 0000 01";

let r = await rec();
ok(r.instrumentMail === TRACK && !!r.deliveryRef, "A00001 is mailed");
const sentOn = r.mailedOn, firstAddress = r.address;
ok(/date it came back/.test(await tryCall(I, "POST", "/api/issuer/record/mailing-returned", { issuer: issuerId, id: A1, returnedOn: "2999-01-01" }) || ""), "a future return date is refused");
await ret({ reason: "returned", returnedOn: sentOn, address: "200 New St\nSpringfield, ST 00001", contact: "Jane Doe", note: "Moved" });
r = await rec();
ok(!r.instrumentMail && !r.passkeyMail && !r.mailedOn && !r.deliveryRef && !r.mailingDoc, "the mailing is rolled back: no mail number, date, receipt or fingerprint");
ok(r.address === "200 New St\nSpringfield, ST 00001" && r.status === "Issued", "the new address is on record and it's still issued");
ok(r.returnedMailings?.length === 1 && r.returnedMailings[0].instrumentMail === TRACK && r.returnedMailings[0].reason === "returned"
  && r.returnedMailings[0].mailedOn === sentOn && r.returnedMailings[0].note === "Moved" && r.returnedMailings[0].sentTo === firstAddress,
  "the returned mailing is kept on the record: tracking, date sent, the address it went to, reason, note");
const evs = (await st()).events.filter((e) => e.ev === "MailingReturned" && e.id === A1);
ok(evs.length === 1 && evs[0].ref.includes(TRACK) && evs[0].ref.includes("new address on record"), "and in its history: " + evs[0]?.ref);
ok(/nothing to mark/.test(await tryCall(I, "POST", "/api/issuer/record/mailing-returned", { issuer: issuerId, id: A1, returnedOn: sentOn }) || ""), "with no mailing on record, there's nothing to roll back");

// The page can't rewrite the returned mailings.
await icommit({ reg: [{ ...(await rec()), returnedMailings: [] }] });
ok((await rec()).returnedMailings.length === 1, "a page can't erase a returned mailing");
const pub = (await call(H, "GET", "/api/state")).reg.find((a) => a.id === A1);
ok(pub && !("returnedMailings" in pub) && !("address" in pub), "the public assignee portal never shows returned mailings or addresses");

// Mailed again: a new number and date, and the response period runs from it.
const TRACK2 = "9407 1000 0000 0000 0000 02", again = new Date().toISOString().slice(0, 10);
await icommit({ reg: [{ ...(await rec()), instrumentMail: TRACK2, passkeyMail: TRACK2, mailedOn: again, mailingDoc: null }] });
r = await rec();
ok(r.instrumentMail === TRACK2 && !!r.deliveryRef && r.mailedOn === again, "the new mailing is recorded: " + TRACK2);
const raw = (await q("select data from assignments where id = $1", [A1]))[0].data;
ok(raw.deliveredAt && raw.deliveredAt.slice(0, 10) === again, "the response period starts over from the new mailing");

// Once the assignee records receipt (or answers), it can't be rolled back.
await q(`update assignments set data = data || '{"receivedOn":"2026-11-12","receiptRef":"0xab"}' where id = $1`, [A1]);
ok(/delivery receipt/.test(await tryCall(I, "POST", "/api/issuer/record/mailing-returned", { issuer: issuerId, id: A1, returnedOn: again }) || ""), "after the assignee records receipt, it can't be rolled back");
await q(`update assignments set data = data - 'receivedOn' - 'receiptRef' || '{"status":"Accepted"}' where id = $1`, [A1]);
ok(/answered/.test(await tryCall(I, "POST", "/api/issuer/record/mailing-returned", { issuer: issuerId, id: A1, returnedOn: again }) || ""), "nor once it's been answered");
// Someone else's assign-out: the assignor's version needs a signed-in assignor.
ok(!!(await tryCall(H, "POST", "/api/holder/mailing-returned", { token: "x", id: A1, returnedOn: again, address: "x" })), "the assignor's rollback needs the assignor signed in");

await db.end();
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
