// Deleting a partial assignment from the issuer console's API: allowed while no delivery receipt is on
// record and it hasn't taken effect; the amount goes back to the bond or the assignor's record, and
// everything kept for it goes, except one line in the bond's log.
//
// Needs Postgres on 127.0.0.1:54329. Run from the repo root: node e2e/delete-record-e2e.mjs
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/delrec";
const pg = require("pg");
const I = "http://localhost:5062", P = "http://localhost:5063", H = "http://localhost:5064";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H32 = () => "0x" + crypto.randomBytes(32).toString("hex");

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists delrec" -c "create database delrec"`, { stdio: "ignore" });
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
await start("platform", 5063);
await start("issuer", 5062);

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
const del = (id) => call(I, "POST", "/api/issuer/record/delete", { issuer: issuerId, id });
const bondNow = async () => (await st()).bonds[0];

const { link } = await call(I, "POST", "/api/issuer/record-link", { issuer: issuerId, id: A1 });
ok((await bondNow()).unassigned === TOTAL - 1_000_000, "A00001 holds $10,000.00 of the bond");

// Taken effect, or the receipt recorded: no.
await q(`update assignments set data = data || '{"receivedOn":"2026-11-12","receiptRef":"0xab"}' where id = $1`, [A1]);
ok(/delivery receipt/.test(await tryCall(I, "POST", "/api/issuer/record/delete", { issuer: issuerId, id: A1 }) || ""), "with a delivery receipt on record, it can't be deleted");
await q(`update assignments set data = data - 'receivedOn' - 'receiptRef' || '{"status":"Accepted"}' where id = $1`, [A1]);
ok(/accepted/.test(await tryCall(I, "POST", "/api/issuer/record/delete", { issuer: issuerId, id: A1 }) || ""), "once it's in effect, it can't be deleted");
await q(`update assignments set data = data || '{"status":"Issued"}' where id = $1`, [A1]);

// An assign-out of $10.40 from A00001 (made here directly), so A00001 has a child.
const C1 = A1 + "-1";
await q(`update assignments set data = jsonb_set(data, '{units}', to_jsonb((data->>'units')::numeric - 1040)) where id = $1`, [A1]);
await q(`insert into assignments (id, bond, data) values ($1, 'PENS-0001-BD', $2)`, [C1, { id: C1, bond: "PENS-0001-BD", origin: "AssignOut", parent: A1,
  assignor: "Company A", party: "Company D", status: "Issued", units: 1040, issuedUnits: 1040, created: "Nov 12, 2026" }]);
ok(/assign-outs/.test(await tryCall(I, "POST", "/api/issuer/record/delete", { issuer: issuerId, id: A1 }) || ""), "a record with assign-outs can't be deleted before them");
await del(C1);
ok(!(await st()).reg.some((a) => a.id === C1) && (await st()).reg.find((a) => a.id === A1).units === 1_000_000, "deleting the assign-out gives its $10.40 back to A00001");

// The record itself.
await icommit({ events: [{ eid: crypto.randomUUID(), bond: "PENS-0001-BD", id: A1, t: "Nov 12, 2026 09:00", ev: "Mailed", actor: "ISSUER", ref: "9407" }] });
ok((await q("select count(*)::int n from events where assignment = $1", [A1]))[0].n > 0, "A00001 has history before");
await del(A1);
const s = await st();
ok(!s.reg.some((a) => a.id === A1), "A00001 is gone from the register");
ok(s.bonds[0].unassigned === TOTAL, "its $10,000.00 is back in the bond's unassigned amount");
ok((await q("select count(*)::int n from events where assignment = $1", [A1]))[0].n === 0, "its history is gone");
for (const t of ["credentials", "sealed_codes"]) ok((await q(`select count(*)::int n from ${t} where id = $1`, [A1]))[0].n === 0, "its " + t.replace("_", " ") + " are gone");
ok((await q("select count(*)::int n from record_links where token = $1", [link]))[0].n === 0, "its link opens nothing now");
const logged = s.events.filter((e) => e.ev === "AssignmentDeleted").map((e) => e.ref);
ok(logged.length === 2 && logged.some((r) => r.startsWith(A1 + ", $10,000.00 back to the bond")) && logged.some((r) => r.startsWith(C1 + ", $10.40 back to " + A1)),
  "the bond's log keeps one line for each: " + logged.join(" | "));
ok(/No such record/.test(await tryCall(I, "POST", "/api/issuer/record/delete", { issuer: issuerId, id: A1 }) || ""), "deleting it again says there's no such record");

await db.end();
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
