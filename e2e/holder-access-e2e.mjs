// End-to-end: assignees act with the access code printed on their letter (a connected wallet's
// Xaman approvals are covered in holder-wallet-e2e.mjs). Every act is kept, each over a challenge
// built from the act itself, and the suite checks them again at the end.
//
// Needs Postgres on 127.0.0.1:54329. Run from the repo root: node e2e/holder-access-e2e.mjs
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const pg = require("pg");
// A fake phone: passkeys that answer like a browser's WebAuthn.
import { newDevice, created, signs, holderPasskeySignIn } from "./fake-device.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DB = "postgres://postgres@127.0.0.1:54329/hke";
const I = "http://127.0.0.1:4992", P = "http://127.0.0.1:4993", H = "http://127.0.0.1:4994";
const RP_ID = "holder.test";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H32 = () => "0x" + crypto.randomBytes(32).toString("hex");
const b64u = (b) => Buffer.from(b).toString("base64url");

// ---------- servers
const records = await import(ROOT + "/server/records.js");
const holderKeys = await import(ROOT + "/server/holder-keys.js");
execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists hke" -c "create database hke"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill())); // stop the servers even when a step throws
const start = (app, port, extra = {}) => new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: app, PORT: String(port), DATABASE_URL: DB, SEED_SAMPLE: "0",
    ADMIN_SETUP_CODE: "setup-123", PASSKEY_PEPPER: "x",
    HOLDER_RP_ID: RP_ID, HOLDER_ORIGIN: "https://holder.test", RESPONSE_CHECK_MS: "1500", ...extra } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; process.env.VERBOSE && process.stdout.write("[" + app + "] " + d); if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[" + app + " err] " + d));
  setTimeout(() => rej(new Error(app + " didn't start")), 20000);
});
await start("platform", 4993);
await start("issuer", 4992);
await start("holder", 4994);

const jar = {};
async function call(base, method, path, body) {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: base, Cookie: jar[base] || "" }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) jar[base] = sc.split(";")[0];
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(path + " " + r.status + " " + (j.error || "")); e.status = r.status; throw e; }
  return j;
}
const tryCall = async (...a) => { try { await call(...a); return null; } catch (e) { return e; } };
await call(P, "POST", "/api/auth/setup", { setupCode: "setup-123", name: "Owner", email: "o@x.test", password: "owner-pass-123" });
await call(I, "POST", "/api/auth/login", { email: "o@x.test", password: "owner-pass-123" });
await call(P, "POST", "/api/auth/login", { email: "o@x.test", password: "owner-pass-123" });
const iss = await call(I, "POST", "/api/issuers", { legalName: "Penson Trust", issuerCode: "PENS" });
const issuerId = iss.issuer?.id || (await call(I, "GET", "/api/auth/me")).issuers[0].id;

const st = () => call(I, "GET", "/api/state?issuer=" + issuerId);
const hst = () => call(H, "GET", "/api/state");
let n = 0; const ev = (bond, id, name, ref = "—") => ({ eid: "e" + (++n) + "-" + Date.now(), bond, id, t: "now", ev: name, actor: "X", ref });
const icommit = async ({ bonds = [], reg = [], events = [] }) => call(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds, reg, events });
const rec = async (id) => (await st()).reg.find((a) => a.id === id);
const hrec = async (id) => (await hst()).reg.find((a) => a.id === id);
const bondNow = async () => (await st()).bonds.find((b) => b.id === "PENS-0001-BD");
// The passkey signatures kept for a record (or signed by it).
async function sigs(where, id) {
  const db = new pg.Client({ connectionString: DB }); await db.connect();
  const r = (await db.query(`select * from holder_signatures where ${where} = $1 order by seq`, [id])).rows; await db.end();
  return r;
}

/** Signs in with the access code on the letter. */
async function signIn(id, code) {
  const r = await call(H, "POST", "/api/holder/signin", { id, passkey: code });
  if (!r.ok) throw new Error("sign-in failed: " + r.code);
  return r;
}
/** A holder save: ask what to sign, sign it on the device, then save. */
async function hsave(token, dev, body, o = {}) {
  const full = { base: (await hst()).version, bonds: [], events: [], ...body, token };
  const { sign } = await call(H, "POST", "/api/holder/prepare", full);
  const assertions = sign.map((x) => signs(o.signWith || dev, x.challenge, o));
  return call(H, "POST", "/api/commit", { ...full, assertions });
}

// 1. Bond and an issued assignment, mailed with its access code.
const TOTAL = 10_000_000_000;
await icommit({ bonds: [{ id: "PENS-0001-BD", title: "Series A", face: TOTAL, total: TOTAL, unassigned: TOTAL, redeemed: 0, prior: [],
  registered: "Nov 8, 2026", instrumentHash: H32(), ucc1: { number: "DE-1", office: "Delaware", date: "Nov 7, 2026", hash: H32(), file: "u.pdf" } }] });
const base = { origin: "Issuer", parent: null, assignor: "Penson Trust", party: "Company A", contact: "D", position: "", address: "addr",
  status: "Issued", created: "Nov 9, 2026", accepted: null, filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null };
async function issue(id, units, code) {
  const b = await bondNow();
  await call(I, "POST", "/api/issuer/passkey", { issuer: issuerId, id, passkey: code });
  await icommit({ bonds: [{ ...b, unassigned: b.unassigned - units }], reg: [{ ...base, id, bond: "PENS-0001-BD", units, issuedUnits: units, docHash: H32() }],
    events: [ev("PENS-0001-BD", id, "AssignmentIssued")] });
  const r = await rec(id);
  if (id.endsWith("A00001")) {
    const bad = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [],
      reg: [{ ...r, instrumentMail: "9407 " + id.slice(-5), passkeyMail: "9407 " + id.slice(-5) }] });
    ok(bad?.status === 400, "the issuer's mailing needs the date sent (" + bad?.status + ")");
  }
  await icommit({ reg: [{ ...r, instrumentMail: "9407 " + id.slice(-5), passkeyMail: "9407 " + id.slice(-5), mailedOn: new Date().toISOString().slice(0, 10), mailingDoc: H32() }] });
}
const CODE1 = "7KQM-R4XW-9TPH-C2NV";
await issue("PENS-0001-BD-A00001", 1_000_000, CODE1);

// 2. Nobody acts for the holder without signing in with the access code.
let a1 = await hrec("PENS-0001-BD-A00001");
let e = await tryCall(H, "POST", "/api/commit", { reg: [{ ...a1, status: "Accepted" }], events: [] });
ok(e?.status === 401, "a save with no session is refused (" + e?.status + ")");
e = await tryCall(H, "POST", "/api/commit", { token: "forged.token", reg: [{ ...a1, status: "Accepted" }], events: [] });
ok(e?.status === 401, "nor with a made-up session (" + e?.status + ")");
const phone = newDevice();
ok(!a1.opened, "before it's opened, the register says so");
const s1 = await call(H, "POST", "/api/holder/signin", { id: a1.id, passkey: CODE1 });
ok(s1.ok && s1.token && !s1.enroll, "the access code opens a session, with no device to set up");
ok((await hrec(a1.id)).opened === true && (await st()).events.some((x) => x.id === a1.id && x.ev === "AccessCodeUsed"), "the register notes that it was opened, in its history too");
ok((await call(I, "POST", "/api/issuer/access-code/reveal", { issuer: issuerId, id: a1.id })).code === CODE1, "once opened, the issuer can still show the code and reprint the packet");
ok((await call(H, "POST", "/api/holder/signin", { id: a1.id, passkey: CODE1 })).ok, "and it keeps opening the assignment: it's the assignee's to keep");
ok((await call(H, "POST", "/api/holder/start", { id: a1.id })).mode === "code", "Holder access keeps asking for the code");
e = await tryCall(H, "POST", "/api/holder/key/prepare", { token: s1.token });
ok(e?.status === 404, "there's no device-key setup any more (" + e?.status + ")");
{
  const bad = await call(H, "POST", "/api/holder/signin", { id: a1.id, passkey: "AAAA-AAAA-AAAA-AAAA" });
  ok(!bad.ok && bad.code === "mismatch", "a wrong code doesn't open it (" + bad.code + ", " + bad.left + " tries left)");
}

// 3. The assignee's acts go through on the access code's session (no wallet connected yet).
a1 = await hrec(a1.id);
await hsave(s1.token, phone, { reg: [{ ...a1, status: "Accepted", accepted: "now", effective: "holder" }], events: [ev(a1.bond, a1.id, "Acknowledged")] });
ok((await hrec(a1.id)).status === "Accepted", "the assignee's acceptance is saved");

// 4. Assign out $10.40 (by the assignor). It's open to the assignee at once.
a1 = await hrec(a1.id);
const child = { id: "PENS-0001-BD-A00001-1", bond: "PENS-0001-BD", parent: a1.id, origin: "AssignOut", questionsTo: "questions@company-a.test", assignor: "Company A", party: "Company D",
  contact: "M", position: "", address: "addr", units: 1040, issuedUnits: 1040, status: "Issued", created: "Nov 9, 2026",
  accepted: null, docHash: H32(), filingRef: null, deliveryRef: null };
e = await hsave(s1.token, phone, { reg: [{ ...a1, units: a1.units - 1040 }, { ...child, id: "PENS-0001-BD-A00009" }] }).then(() => null, (x) => x);
ok(e?.status === 400, "an assign-out can't take an issuer-style ID (" + e?.status + ")");
e = await hsave(s1.token, phone, { reg: [{ ...a1, units: a1.units - 1040 }, { ...child, id: "PENS-0001-BD-A00001-1-1" }] }).then(() => null, (x) => x);
ok(e?.status === 400, "nor a second dash: everything under A00001 is A00001-<n> (" + e?.status + ")");
await hsave(s1.token, phone, { reg: [{ ...a1, units: a1.units - 1040 }, child], events: [ev(a1.bond, child.id, "AssignedOut")] });
ok(child.id === "PENS-0001-BD-A00001-1", "an assign-out from A00001 is numbered A00001-1");
ok((await rec(child.id)).accessCode === "unused", "the assign-out made the assignee's access code");
ok(!JSON.stringify(await call(H, "GET", "/api/state")).includes("accessCode"), "the public record list never carries it");
const CODE2 = (await call(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: child.id })).code;
ok(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(CODE2), "the assignor gets the new assignee's access code: " + CODE2.slice(0, 4) + "-…");
const again = (await call(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: child.id })).code;
const byIssuer = (await call(I, "POST", "/api/issuer/access-code/reveal", { issuer: issuerId, id: child.id })).code;
const byIssuer2 = (await call(I, "POST", "/api/issuer/access-code/reveal", { issuer: issuerId, id: child.id })).code;
ok(again === CODE2 && byIssuer === CODE2 && byIssuer2 === CODE2, "the issuer (and assignor) can review it as many times as needed");
e = await tryCall(H, "POST", "/api/commit", { reg: [{ ...(await hrec(child.id)), status: "CredentialRequested" }], events: [] });
ok([401, 403].includes(e?.status), "there's no unsigned 'request access' path any more (" + e?.status + ")");
let c2 = await hrec(child.id);

// 5. The new holder signs in on their own phone and rejects it, with a reason: the $10.40 goes back.
const LONG = "The amount on the instrument I received does not match the register, and I never agreed to take this portion. " +
  "I have not signed anything with the assignor about it and I would like the issuer to look into how this assignment was created. " +
  "Please return the amount to the assignor's record.";
const phone2 = newDevice();
const s2 = await signIn(child.id, CODE2);
{
  ok((await call(H, "POST", "/api/holder/signin", { id: child.id, passkey: CODE2 })).ok, "the new assignee's code keeps opening their assignment");
  ok((await call(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: child.id })).code === CODE2, "once they've opened it, the assignor can still show their code");
}
a1 = await hrec(a1.id); c2 = await hrec(child.id);
e = await tryCall(H, "POST", "/api/commit", { token: s2.token, reg: [{ ...a1, party: "Company D" }], events: [] });
ok(e?.status === 403, "the new holder can't edit their assignor's record (" + e?.status + ")");
e = await hsave(s2.token, phone2, { reg: [{ ...c2, units: c2.units + 500 }, { ...a1, units: a1.units - 500 }] }).then(() => null, (x) => x);
ok(e?.status === 422, "nor move units from it into their own (" + e?.status + ")");
e = await hsave(s1.token, phone, { reg: [{ ...c2, status: "Rejected", rejectionReason: LONG }, { ...a1, units: a1.units + 1040 }] }).then(() => null, (x) => x);
ok(e?.status === 403, "the assignor can't reject on the new holder's behalf (" + e?.status + ")");
e = await hsave(s1.token, phone, { reg: [{ ...a1, units: a1.units + 1 }] }).then(() => null, (x) => x);
ok(e?.status === 422, "a holder can't raise their own amount (" + e?.status + ")");
e = await hsave(s2.token, phone2, { reg: [{ ...c2, status: "Rejected", rejectionReason: "Not the amount we agreed." }, { ...a1, units: a1.units + 1040 }] }).then(() => null, (x) => x);
ok(e?.status === 400 && /255/.test(e.message), "a rejection needs at least 255 characters of reason (" + e?.status + ")");
await hsave(s2.token, phone2, { reg: [{ ...c2, status: "Rejected", rejectionReason: LONG }, { ...a1, units: a1.units + 1040 }],
  events: [ev(c2.bond, c2.id, "AssignmentRejected", "see reason")] });
ok((await hrec(a1.id)).units === 1_000_000, "the rejected $10.40 is back on A00001");
ok((await call(I, "POST", "/api/issuer/access-code/reveal", { issuer: issuerId, id: child.id })).code === CODE2, "the code stays on file for the issuer");

// 5b. The UCC-3 for an assignment the issuer made is the issuer's: the holder can't record it.
{
  a1 = await hrec(a1.id);
  e = await hsave(s1.token, phone, { reg: [{ ...a1, filingNumber: "UCC3-2026-0417", filingDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 403, "the holder can't record the UCC-3 for the assignment they were given (" + e?.status + ")");
  const r1 = await rec(a1.id);
  e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [{ ...r1, filingNumber: "UCC3-2026-0417" }] });
  ok(e?.status === 400, "the issuer's UCC-3 needs the filed copy attached (" + e?.status + ")");
  const doc = H32();
  await icommit({ reg: [{ ...(await rec(a1.id)), filingNumber: "UCC3-2026-0417", filingDoc: doc, filingFile: "ucc3.pdf", filedOn: "Nov 10, 2026", filedBy: "Penson Trust" }],
    events: [ev(a1.bond, a1.id, "FilingRecorded", "UCC3-2026-0417")] });
  ok((await rec(a1.id)).filingRef === records.filingRef(a1.id, "UCC3-2026-0417", doc), "the issuer's UCC-3 is recorded (number and filed copy)");
  ok(!(await sigs("assignment", a1.id)).some((r) => r.fn === "recordFiling"), "as the issuer's act: no assignee signature was asked for it");
}

// 6. Locks are the assignee's: they lift their own, and the issuer can't lift or make one. A pledge
// names its lender; once the lender claims it with the code the assignee gives them, only they release it.
const unlocked = (r) => ({ ...r, status: "Accepted", lockKind: null, lockReason: null, lockedOn: null, pledgeTo: null, pledgeContact: null });
a1 = await hrec(a1.id);
e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [],
  reg: [{ ...(await rec(a1.id)), status: "Locked", lockKind: "sale", lockReason: "x" }] });
ok(e?.status === 403, "the issuer can't lock an assignee's record (" + e?.status + ")");
await hsave(s1.token, phone, { reg: [{ ...a1, status: "Locked", lockKind: "sale", lockReason: "Pending sale", lockedOn: "now" }], events: [ev(a1.bond, a1.id, "Locked")] });
e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [unlocked(await rec(a1.id))] });
ok(e?.status === 403, "the issuer can't unlock it (" + e?.status + ")");
await hsave(s1.token, phone, { reg: [unlocked(await hrec(a1.id))], events: [ev(a1.bond, a1.id, "Unlocked")] });
ok((await hrec(a1.id)).status === "Accepted", "the assignee unlocks it themselves");
a1 = await hrec(a1.id);
e = await hsave(s1.token, phone, { reg: [{ ...a1, status: "Locked", lockKind: "pledge", lockReason: "Pledged", lockedOn: "now" }] }).then(() => null, (x) => x);
ok(e?.status === 400, "a pledge has to name its lender (" + e?.status + ")");
await hsave(s1.token, phone, { reg: [{ ...a1, status: "Locked", lockKind: "pledge", lockReason: "Pledged", lockedOn: "now", pledgeTo: "First Bank, N.A." }],
  events: [ev(a1.bond, a1.id, "Locked", "Pledged to First Bank, N.A.")] });
const LID = a1.id + "~P";
e = await tryCall(I, "POST", "/api/issuer/passkey", { issuer: issuerId, id: LID, passkey: "AAAA-BBBB-CCCC-DDDD" });
ok(e?.status === 403, "the issuer can't set the lender's code (" + e?.status + ")");
e = await tryCall(I, "POST", "/api/issuer/access-code/reveal", { issuer: issuerId, id: LID });
ok(e?.status === 403, "or see it (" + e?.status + ")");
e = await tryCall(H, "POST", "/api/holder/assignee-code", { token: s2.token, id: LID });
ok(!!e, "nor can another assignee (" + e?.status + ")");
const lenderCode = (await call(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: LID })).code;
ok(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(lenderCode), "the assignee gets their lender's access code to give them (" + lenderCode.slice(0, 4) + "…)");
// Before the lender claims it, the assignee can withdraw the pledge; the lender's code then stops working.
await hsave(s1.token, phone, { reg: [unlocked(await hrec(a1.id))] });
e = await tryCall(H, "POST", "/api/holder/signin", { id: LID, passkey: lenderCode }).then((r) => r);
ok(!e?.ok, "withdrawn before it was claimed: the lender's code no longer opens anything (" + (e?.code || e?.status) + ")");
await hsave(s1.token, phone, { reg: [{ ...(await hrec(a1.id)), status: "Locked", lockKind: "pledge", lockReason: "Pledged", lockedOn: "now", pledgeTo: "First Bank, N.A." }] });
const { code: bankCode, link: bankLink } = await call(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: LID });
ok(bankCode !== lenderCode, "a new pledge gets a new code");
ok(/^[a-z2-9]{20}$/.test(bankLink || "") && !bankLink.includes(a1.id.toLowerCase()), "the lender gets a random link of their own, not the record number (" + bankLink + ")");
{
  const r = await call(H, "POST", "/api/holder/start", { link: bankLink });
  ok(r.mode === "code" && r.id === LID, "the lender's link opens the pledge's claim, asking for the code");
  const r2 = await call(H, "POST", "/api/holder/start", { link: "b".repeat(20) });
  ok(r2.mode === "none", "a made-up link opens nothing");
}
const bank = newDevice();
const sb = await signIn(LID, bankCode);
ok(sb.ok && !!sb.token, "the lender opens the pledge with it, which claims it");
ok((await hrec(a1.id)).pledgeClaimed === true, "the register shows the pledge as claimed");
e = await tryCall(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: LID });
ok(e?.status === 409, "and the code is gone (" + e?.status + ")");
e = await hsave(s1.token, phone, { reg: [unlocked(await hrec(a1.id))] }).then(() => null, (x) => x);
ok(e?.status === 403, "now the assignee can't unlock it (" + e?.status + ")");
e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [unlocked(await rec(a1.id))] });
ok(e?.status === 403, "nor can the issuer (" + e?.status + ")");
e = await hsave(sb.token, bank, { reg: [{ ...(await hrec(a1.id)), status: "Superseded" }] }).then(() => null, (x) => x);
ok(e?.status === 403, "the lender can do nothing but release it (" + e?.status + ")");
await hsave(sb.token, bank, { reg: [unlocked(await hrec(a1.id))], events: [ev(a1.bond, a1.id, "PledgeReleased")] });
ok((await hrec(a1.id)).status === "Accepted" && !(await hrec(a1.id)).pledgeClaimed, "the lender releases it: back in effect");
ok((await call(H, "POST", "/api/holder/start", { id: LID })).mode === "none", "and the lender's sign-in is done");
{
  const db = new pg.Client({ connectionString: DB }); await db.connect();
  const rows = (await db.query("select * from holder_signatures where signer = $1 order by seq", [LID])).rows; await db.end();
  ok(rows.map((r) => r.fn).join(",") === "releasePledge" && rows[0].assertion.kind === "access-code",
    "the release is kept as the lender's act, made with their access code (" + rows.map((r) => r.fn).join(", ") + ")");
}
a1 = await hrec(a1.id);
e = await hsave(s1.token, phone, { reg: [{ ...a1, status: "PendingRedemption" }], events: [ev(a1.bond, a1.id, "RedemptionRequested")] }).then(() => null, (x) => x);
ok(e?.status === 403, "a holder can't request redemption through the registry (" + e?.status + ")");
// The issuer pays under the paperwork and records the redemption, with the payment confirmation's hash.
{
  const b0 = await bondNow(), r1 = await rec(a1.id);
  await icommit({ bonds: [{ ...b0, redeemed: b0.redeemed + r1.units }], reg: [{ ...r1, status: "Redeemed", redeemedOn: "now" }],
    events: [ev(a1.bond, a1.id, "Redeemed", H32())] });
    ok((await rec(a1.id)).status === "Redeemed", "the issuer's redemption is recorded, with no holder request");
}

// 6b. Replacing an assignment in effect: the issuer proposes; nothing changes unless its assignee consents.
{
  const A2 = "PENS-0001-BD-A00008", A3 = "PENS-0001-BD-A00009", CODE2 = "MNPQ-RSTV-WXYZ-2345";
  await issue(A2, 5_000, CODE2);
  const dev2 = newDevice(), s4 = await signIn(A2, CODE2);
  await hsave(s4.token, dev2, { reg: [{ ...(await hrec(A2)), status: "Accepted", accepted: "now" }] });
  e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [{ ...(await rec(A2)), status: "Superseded" }] });
  ok(e?.status === 403, "the issuer can't replace an assignment in effect on its own (" + e?.status + ")");
  const proposal = { newId: A3, party: "Estate of Company A", contact: "Executor", address: "1 Probate Way", docHash: H32(), reasonDoc: H32(), proposedOn: "Nov 21, 2026", assignor: "Penson Trust (replacement)" };
  await call(I, "POST", "/api/issuer/passkey", { issuer: issuerId, id: A3, passkey: "HJKL-MNPQ-RSTV-WXYZ" });
  await icommit({ reg: [{ ...(await rec(A2)), replacement: proposal }], events: [ev("PENS-0001-BD", A2, "ReplacementProposed", A3)] });
  const seen = (await hrec(A2)).replacement;
  ok(seen?.newId === A3 && !("address" in seen) && !("contact" in seen), "the assignee sees the proposal; the new assignee's contact details stay with the issuer");
  e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [{ ...(await rec(A2)), replacement: { ...proposal, party: "Someone else" } }] });
  ok(e?.status === 409, "a pending proposal can't be changed, only withdrawn (" + e?.status + ")");
  e = await tryCall(I, "POST", "/api/commit", { issuer: issuerId, base: (await st()).version, bonds: [], events: [], reg: [{ ...(await rec(A2)), replacementAnswer: "consented", status: "Superseded" }] });
  ok(e?.status === 403, "and the issuer can't answer it for the assignee (" + e?.status + ")");
  await hsave(s4.token, dev2, { reg: [{ ...(await hrec(A2)), replacementAnswer: "declined" }] });
  ok((await rec(A2)).status === "Accepted" && (await rec(A2)).replacementAnswer === "declined" && !(await rec(A3)), "the assignee declines: nothing changes");
  await icommit({ reg: [{ ...(await rec(A2)), replacement: { ...proposal, proposedOn: "Nov 22, 2026" } }] });
  const b0 = await bondNow();
  await hsave(s4.token, dev2, { reg: [{ ...(await hrec(A2)), replacementAnswer: "consented", status: "Superseded" }] });
  const old = await rec(A2), nu = await rec(A3), b1 = await bondNow();
  ok(old.status === "Superseded" && nu?.status === "Issued" && nu.units === 5_000 && nu.parent === A2 && nu.origin === "Replacement" && nu.docHash === proposal.docHash,
    "proposed again, the assignee consents: " + A2 + " is replaced by " + A3 + " for the same $50.00, with the proposed paper");
  ok(b1.unassigned === b0.unassigned, "and the bond still adds up");
  const fns = (await sigs("signer", A2)).map((r) => r.fn);
  ok(fns.includes("declineReplacement") && fns.includes("consentReplacement"), "both answers are kept as the assignee's acts (" + fns.join(", ") + ")");
}

// 7. Another assignment, opened and accepted with its access code.
const CODE3 = "QRST-UVWX-YZ23-4567";
await issue("PENS-0001-BD-A00003", 500_000, CODE3);
const fresh = newDevice();
const s3b = await signIn("PENS-0001-BD-A00003", CODE3);
ok((await hrec("PENS-0001-BD-A00003")).opened && !(await hrec("PENS-0001-BD-A00003")).deviceKey, "A00003 is opened, with no device key");
let a3 = await hrec("PENS-0001-BD-A00003");
await hsave(s3b.token, fresh, { reg: [{ ...a3, status: "Accepted", accepted: "now", effective: "holder" }], events: [ev(a3.bond, a3.id, "Acknowledged")] });

// 8. No answer within 30 days: the register records only that it was offered and not answered.
// It doesn't say it was accepted or took effect, and not a day sooner.
await issue("PENS-0001-BD-A00004", 1234, "AAAA-BBBB-CCCC-DDDD");
const backdate = async (d) => { const db = new pg.Client({ connectionString: DB }); await db.connect();
  await db.query(`update assignments set data = data || jsonb_build_object('deliveredAt', (now() - make_interval(days => $1))::text) where id = 'PENS-0001-BD-A00004'`, [d]); await db.end(); };
await backdate(29);
await new Promise((r) => setTimeout(r, 4000));
ok(!(await rec("PENS-0001-BD-A00004")).noResponseAsOf, "29 days after the mailing, nothing is recorded");
await backdate(31);
let lapsed = null;
for (let i = 0; i < 30 && !lapsed; i++) { await new Promise((r) => setTimeout(r, 1000)); const x = await rec("PENS-0001-BD-A00004"); if (x.noResponseAsOf) lapsed = x; }
ok(!!lapsed && lapsed.status === "Issued" && !lapsed.effective && !lapsed.accepted,
  "after 30 days with no authenticated response, the register records only that; it stays an offer, not accepted (" + lapsed?.status + ")");
{
  const evs = (await st()).events.filter((e) => e.id === "PENS-0001-BD-A00004" && e.actor === "SYSTEM").map((e) => e.ev + ": " + e.ref);
  ok(evs.length === 1 && /^NoAuthenticatedResponse: Offered; mailed .*; no authenticated response within 30 days$/.test(evs[0]), "its event says exactly that (" + evs[0] + ")");
}
await new Promise((r) => setTimeout(r, 3000));
ok((await st()).events.filter((e) => e.id === "PENS-0001-BD-A00004" && e.ev === "NoAuthenticatedResponse").length === 1, "and it's recorded once");

// 8a. The issuer corrects A00004's contact and address; no assignee signature is involved.
{
  const r4 = await rec("PENS-0001-BD-A00004");
  await icommit({ reg: [{ ...r4, contact: "J. Doe, Treasurer", address: "Company A\n2 New St\nDover, DE 19901" }] });
  ok((await rec(r4.id)).contact === "J. Doe, Treasurer", "the issuer's correction is saved");
}

// 8b. It repeats: the holder of A00003 (in effect, on their new phone) assigns out in turn.
{
  const a3 = await hrec("PENS-0001-BD-A00003");
  const g = { id: "PENS-0001-BD-A00003-1", bond: "PENS-0001-BD", parent: a3.id, origin: "AssignOut", questionsTo: "questions@company-a.test", assignor: "Company A", party: "Company E",
    contact: "N", position: "", address: "addr", units: 2500, issuedUnits: 2500, status: "Issued", created: "Nov 10, 2026",
    accepted: null, docHash: H32(), filingRef: null, deliveryRef: null };
  await hsave(s3b.token, fresh, { reg: [{ ...a3, units: a3.units - 2500 }, g], events: [ev(a3.bond, g.id, "AssignedOut")] });
  ok((await rec(g.id)).accessCode === "unused", "the next assignee's access code is made the same way");
  const other = await tryCall(H, "POST", "/api/holder/assignee-code", { token: s1.token, id: g.id });
  ok(other?.status === 403, "another holder can't see it (" + other?.status + ")");
  const gc = (await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: g.id })).code;
  ok(gc && gc !== CODE2, "its assignor gets it, a different code");

  // The assignor mails it and records the mailing: the mail number and date.
  let gr = await hrec(g.id);
  e = await hsave(s1.token, phone, { reg: [{ ...gr, instrumentMail: "9407 1111", mailedOn: "2026-11-09", mailingDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 403, "only its assignor records the mailing (" + e?.status + ")");
  e = await hsave(s3b.token, fresh, { reg: [{ ...gr, instrumentMail: "9407 1111", mailedOn: "2999-01-01", mailingDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "not with a future date (" + e?.status + ")");
  // The certified mail receipt is optional when the mailing is recorded.
  await hsave(s3b.token, fresh, { reg: [{ ...gr, instrumentMail: "9407 2222 3333", mailedOn: "2026-11-09" }],
    events: [ev(g.bond, g.id, "DeliveryRecorded", "mailed 2026-11-09")] });
  let onc = await rec(g.id);
  ok(onc.deliveryRef === records.deliveryRef(g.id, "9407 2222 3333", undefined, null) && !onc.mailingDoc && onc.mailedOn === "2026-11-09" && Date.parse(onc.deliveredAt) === Date.parse("2026-11-09"),
    "the assignor's mailing is recorded without the receipt, and its date starts the assignee's 30 days");
  ok((await sigs("assignment", g.id)).some((r) => r.fn === "recordMailing" && r.signer === a3.id), "kept as the assignor's act");
  // ... and attached later, by the assignor, signed: the record's fingerprint takes it in.
  const mdoc = H32();
  gr = await hrec(g.id);
  await hsave(s3b.token, fresh, { reg: [{ ...gr, mailingDoc: mdoc, mailingFile: "ps3800.pdf" }], events: [ev(g.bond, g.id, "MailReceiptAttached", mdoc)] });
  onc = await rec(g.id);
  ok(onc.mailingDoc === mdoc && onc.deliveryRef === records.deliveryRef(g.id, "9407 2222 3333", undefined, mdoc) && onc.mailedOn === "2026-11-09"
    && Date.parse(onc.deliveredAt) === Date.parse("2026-11-09"), "the receipt can be attached later; the mailing's date and the 30 days don't move");
  ok((await sigs("assignment", g.id)).filter((r) => r.fn === "recordMailing" && r.signer === a3.id).length === 2, "attaching it is kept as their act too");
  gr = await hrec(g.id);
  await hsave(s3b.token, fresh, { reg: [{ ...gr, mailingDoc: H32() }] }).catch(() => {});
  ok((await rec(g.id)).mailingDoc === mdoc, "once attached, the receipt stays as it is");
  gr = await hrec(g.id);
  e = await hsave(s3b.token, fresh, { reg: [{ ...gr, instrumentMail: "9407 9999", mailedOn: "2026-11-09", mailingDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 409, "it's recorded once (" + e?.status + ")");
  // A page that hasn't caught up (no deliveryRef, no mail number) isn't a second mailing.
  gr = await hrec(g.id);
  await hsave(s3b.token, fresh, { reg: [{ ...gr, deliveryRef: null, mailedOn: undefined }] });
  ok((await hrec(g.id)).deliveryRef === onc.deliveryRef, "a page that hasn't caught up doesn't undo or repeat the mailing");

  // The assignor records the UCC-3 for the assign-out they made; once.
  gr = await hrec(g.id);
  const gdoc = H32();
  e = await hsave(s3b.token, fresh, { reg: [{ ...gr, filingNumber: "UCC3-2026-0555" }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "an assign-out's UCC-3 needs the filed copy attached (" + e?.status + ")");
  await hsave(s3b.token, fresh, { reg: [{ ...gr, filingNumber: "UCC3-2026-0555", filingDoc: gdoc, filingFile: "ucc3.pdf", filedOn: "Nov 11, 2026", filedBy: "Company A" }],
    events: [ev(g.bond, g.id, "FilingRecorded", "UCC3-2026-0555")] });
    ok((await rec(g.id)).filingRef === records.filingRef(g.id, "UCC3-2026-0555", gdoc)
    && (await sigs("assignment", g.id)).some((r) => r.fn === "recordFiling" && r.signer === a3.id), "the assignor's UCC-3 for their assign-out is recorded, as their act");
  gr = await hrec(g.id);
  e = await hsave(s3b.token, fresh, { reg: [{ ...gr, filingNumber: "UCC3-OTHER", filingDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 409, "it's recorded once (" + e?.status + ")");
}

// 8b2. The assignor has the issuer's steps for their portion: the packet's sender and questions email,
// the UCC-3 at creation, and cancelling until a delivery receipt is recorded (opened or not).
{
  let a3 = await hrec("PENS-0001-BD-A00003");
  const mk = (n, extra = {}) => ({ id: "PENS-0001-BD-A00003-" + n, bond: "PENS-0001-BD", parent: a3.id, origin: "AssignOut", assignor: "Company A", party: "Company H",
    contact: "H", position: "", address: "addr", units: 1000, issuedUnits: 1000, status: "Issued", created: "Nov 12, 2026",
    accepted: null, docHash: H32(), filingRef: null, deliveryRef: null, ...extra });
  e = await hsave(s3b.token, fresh, { reg: [{ ...a3, units: a3.units - 1000 }, mk(2)] }).then(() => null, (x) => x);
  ok(e?.status === 400 && /email/.test(e.message), "a new assign-out needs the email its packet prints for questions (" + e?.status + ")");
  const udoc = H32();
  await hsave(s3b.token, fresh, { reg: [{ ...a3, units: a3.units - 1000 }, mk(2, { questionsTo: "ops@company-a.test", sentBy: "Pat Lee for Company A",
    filingNumber: "UCC3-2026-0777", filingDoc: udoc, filingFile: "ucc3.pdf" })], events: [ev(a3.bond, "PENS-0001-BD-A00003-2", "AssignedOut")] });
  const h = await rec("PENS-0001-BD-A00003-2");
  ok(h.filingRef === records.filingRef(h.id, "UCC3-2026-0777", udoc) && h.filedBy === "Company A", "its UCC-3 can be recorded when it's made, filed by the assignor");
  ok(h.questionsTo === "ops@company-a.test" && h.sentBy === "Pat Lee for Company A", "the issuer sees who sends it and the email for questions");
  const pubH = await hrec(h.id);
  ok(!("questionsTo" in pubH) && !("sentBy" in pubH), "the public register doesn't show them");
  const hc = await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: h.id });
  ok(hc.questionsTo === "ops@company-a.test" && hc.sentBy === "Pat Lee for Company A", "the assignor gets them back with the code, for reprinting the packet");
  // Opened by its assignee, and still the assignor can cancel it: no delivery receipt yet.
  await signIn(h.id, hc.code);
  ok((await hrec(h.id)).opened === true, "the new assignee has opened it");
  a3 = await hrec(a3.id);
  await hsave(s3b.token, fresh, { reg: [{ ...pubH, ...(await hrec(h.id)), status: "Cancelled" }, { ...a3, units: a3.units + 1000 }], events: [ev(a3.bond, h.id, "AssignOutCancelled")] });
  ok((await hrec(h.id)).status === "Cancelled" && (await rec(h.id)).questionsTo === "ops@company-a.test", "the assignor cancels it after it's opened, before any delivery receipt; what it printed stays");
  // With a delivery receipt recorded, it's the assignee's to answer.
  const gcode = (await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: "PENS-0001-BD-A00003-1" })).code;
  const sg = await signIn("PENS-0001-BD-A00003-1", gcode);
  const gr = await hrec("PENS-0001-BD-A00003-1");
  await hsave(sg.token, null, { reg: [{ ...gr, receiptMail: "9407 2222 3333", receivedOn: "2026-11-12", receiptDoc: H32(), receiptFile: "delivered.pdf" }] });
  a3 = await hrec(a3.id);
  e = await hsave(s3b.token, fresh, { reg: [{ ...(await hrec(gr.id)), status: "Cancelled" }, { ...a3, units: a3.units + 2500 }] }).then(() => null, (x) => x);
  ok(e?.status === 409 && (await hrec(gr.id)).status === "Issued", "once the delivery receipt is recorded, the assignor can't cancel it (" + e?.status + ")");
}

// 8d. The assignor replaces an assign-out, as the issuer replaces its own: directly while it's an
// offer, by a proposal its assignee answers once it's in effect. The amount never changes.
{
  let a3 = await hrec("PENS-0001-BD-A00003");
  const base = { bond: "PENS-0001-BD", parent: a3.id, origin: "AssignOut", assignor: "Company A", contact: "R", position: "", address: "addr",
    units: 1500, issuedUnits: 1500, status: "Issued", created: "Nov 13, 2026", accepted: null, filingRef: null, deliveryRef: null, questionsTo: "ops@company-a.test" };
  const R1 = "PENS-0001-BD-A00003-3", R2 = "PENS-0001-BD-A00003-4", R3 = "PENS-0001-BD-A00003-5";
  await hsave(s3b.token, fresh, { reg: [{ ...a3, units: a3.units - 1500 }, { ...base, id: R1, party: "Company R", docHash: H32() }], events: [ev(a3.bond, R1, "AssignedOut")] });
  const held = (await hrec(a3.id)).units;
  const r1code = (await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: R1 })).code;
  const sr1 = await signIn(R1, r1code);
  let r1 = await hrec(R1);
  e = await hsave(sr1.token, null, { reg: [{ ...r1, status: "Superseded" }] }).then(() => null, (x) => x);
  ok(e?.status === 403, "the assignee can't replace it themselves (" + e?.status + ")");
  e = await hsave(s3b.token, fresh, { reg: [{ ...r1, status: "Superseded", supersededDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "a replacement comes with the new assignment, in the same save (" + e?.status + ")");
  const why = H32();
  e = await hsave(s3b.token, fresh, { reg: [{ ...r1, status: "Superseded", supersededDoc: why }, { ...base, id: R2, replaces: R1, units: 1400, issuedUnits: 1400, party: "Estate of R", docHash: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "for the same amount (" + e?.status + ")");
  await hsave(s3b.token, fresh, { reg: [{ ...r1, status: "Superseded", supersededDoc: why }, { ...base, id: R2, replaces: R1, party: "Estate of R", docHash: H32(), sentBy: "Pat Lee for Company A" }],
    events: [ev(a3.bond, R1, "AssignmentReplaced"), ev(a3.bond, R2, "AssignedOut")] });
  const o1 = await rec(R1), n1 = await rec(R2);
  ok(o1.status === "Superseded" && o1.replacedBy === R2 && o1.supersededDoc === why && n1.status === "Issued" && n1.replaces === R1 && n1.units === 1500,
    "while it's an offer, the assignor replaces it: superseded, and a new assign-out for the same amount");
  ok((await hrec(a3.id)).units === held, "the assignor's own amount doesn't move");
  ok((await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: R2 })).code, "the new assignment has its own access code for the assignor's packet");
  ok((await sigs("assignment", R1)).some((r) => r.fn === "replaceAssignOut" && r.signer === a3.id), "the replacement is kept as the assignor's act");

  // In effect: a proposal. R2's assignee opens and accepts it first.
  const sr2 = await signIn(R2, (await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: R2 })).code);
  await hsave(sr2.token, null, { reg: [{ ...(await hrec(R2)), status: "Accepted", accepted: "now", effective: "holder" }], events: [ev(a3.bond, R2, "Acknowledged")] });
  let r2 = await hrec(R2);
  e = await hsave(s3b.token, fresh, { reg: [{ ...r2, status: "Superseded", supersededDoc: H32() }, { ...base, id: R3, replaces: R2, party: "X", docHash: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 403, "once it's in effect it can't be replaced directly (" + e?.status + ")");
  const prop = { newId: R3, party: "Heir of R", contact: "H. Heir", address: "1 Heir St", docHash: H32(), docFile: "new.pdf", reasonDoc: H32(), proposedOn: "Nov 14, 2026", sentBy: "Pat Lee for Company A" };
  e = await hsave(s3b.token, fresh, { reg: [{ ...r2, replacement: prop }] }).then(() => null, (x) => x);
  ok(e?.status === 400 && /email/.test(e.message), "a proposal needs the email its new packet prints (" + e?.status + ")");
  await hsave(s3b.token, fresh, { reg: [{ ...r2, replacement: { ...prop, questionsTo: "ops@company-a.test" } }], events: [ev(a3.bond, R2, "ReplacementProposed")] });
  r2 = await hrec(R2);
  ok(r2.replacement?.newId === R3 && r2.replacement.byAssignor && !r2.replacement.questionsTo && !r2.replacement.address, "proposed; the register shows who it's to, not their address or the email");
  ok((await sigs("assignment", R2)).some((r) => r.fn === "proposeReplacement" && r.signer === a3.id), "the proposal is kept as the assignor's act");
  a3 = await hrec(a3.id);
  e = await hsave(s3b.token, fresh, { reg: [{ ...a3, units: a3.units - 100 }, { ...base, id: R3, units: 100, issuedUnits: 100, party: "Z", docHash: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 409, "its number is held while the proposal waits (" + e?.status + ")");
  // A save from a page with only the public part of the proposal leaves it as it is.
  const ucdoc = H32();
  await hsave(s3b.token, fresh, { reg: [{ ...r2, filingNumber: "UCC3-R2", filingDoc: ucdoc, filingFile: "u.pdf" }] });
  ok((await rec(R2)).replacement?.address === "1 Heir St" && (await rec(R2)).filingNumber === "UCC3-R2", "other saves from the page leave the proposal as it is");
  r2 = await hrec(R2);
  await hsave(s3b.token, fresh, { reg: [{ ...r2, replacement: { ...r2.replacement, withdrawnOn: "Nov 15, 2026" } }] });
  ok((await rec(R2)).replacement.withdrawnOn === "Nov 15, 2026" && (await rec(R2)).replacement.address === "1 Heir St", "the assignor can withdraw it");
  r2 = await hrec(R2);
  await hsave(s3b.token, fresh, { reg: [{ ...r2, replacement: { ...prop, proposedOn: "Nov 16, 2026", questionsTo: "ops@company-a.test" } }] });
  r2 = await hrec(R2);
  await hsave(sr2.token, null, { reg: [{ ...r2, replacementAnswer: "declined" }] });
  ok((await hrec(R2)).status === "Accepted" && (await hrec(R2)).replacementAnswer === "declined", "its assignee can decline: nothing changes");
  r2 = await hrec(R2);
  await hsave(s3b.token, fresh, { reg: [{ ...r2, replacement: { ...prop, proposedOn: "Nov 17, 2026", questionsTo: "heirs@company-a.test" } }] });
  r2 = await hrec(R2);
  ok(!r2.replacementAnswer, "a new proposal after a decline waits for a new answer");
  await hsave(sr2.token, null, { reg: [{ ...r2, replacementAnswer: "consented", status: "Superseded" }] });
  const n3 = await rec(R3);
  ok((await hrec(R2)).status === "Superseded" && n3?.origin === "AssignOut" && n3.parent === a3.id && n3.replaces === R2 && n3.units === 1500
    && n3.status === "Issued" && n3.questionsTo === "heirs@company-a.test" && n3.sentBy === "Pat Lee for Company A",
    "its assignee agrees: superseded, and the proposed assign-out is made from the same assignor's record");
  ok((await hrec(a3.id)).units === a3.units, "the assignor's own amount doesn't move");
  const c3 = await call(H, "POST", "/api/holder/assignee-code", { token: s3b.token, id: R3 });
  ok(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(c3.code) && c3.questionsTo === "heirs@company-a.test", "the assignor gets its access code for the packet, like any assign-out");
  ok((await call(H, "POST", "/api/holder/signin", { id: R3, passkey: c3.code })).ok, "and it opens the new assignment");
}

// 8c. The assignee records their own delivery receipt (the issuer mailed A00003): once.
{
  let a3 = await hrec("PENS-0001-BD-A00003");
  e = await hsave(s3b.token, fresh, { reg: [{ ...a3, receiptMail: "9407 A00003", receivedOn: "2026-11-10" }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "a receipt needs the receipt attached (" + e?.status + ")");
  const doc = H32();
  e = await hsave(s3b.token, fresh, { reg: [{ ...a3, receivedOn: "2026-11-10", receiptDoc: doc }] }).then(() => null, (x) => x);
  ok(e?.status === 400, "and the tracking number on it (" + e?.status + ")");
  await hsave(s3b.token, fresh, { reg: [{ ...a3, receiptMail: "9407-00003", receivedOn: "2026-11-10", receiptDoc: doc, receiptFile: "green-card.pdf" }],
    events: [ev(a3.bond, a3.id, "ReceiptRecorded", "received 2026-11-10")] });
    const rc = await rec(a3.id);
  ok(rc.receiptRef === records.receiptRef(a3.id, "9407-00003", "2026-11-10", doc) && rc.receivedOn === "2026-11-10"
    && (await sigs("assignment", a3.id)).some((r) => r.fn === "recordReceipt" && r.signer === a3.id),
    "the assignee's delivery receipt is recorded (tracking number, date, receipt), as their act");
  const mine3 = await hrec(a3.id);
  ok(mine3.receiptMatches === true && !("receiptMail" in mine3), "its tracking number matches the issuer's mailing, and stays out of the public register");
  a3 = await hrec(a3.id);
  e = await hsave(s3b.token, fresh, { reg: [{ ...a3, receiptMail: "1", receivedOn: "2026-11-11", receiptDoc: H32() }] }).then(() => null, (x) => x);
  ok(e?.status === 409, "it's recorded once (" + e?.status + ")");
  e = await hsave(s1.token, phone, { reg: [{ ...a3, receiptMail: "1", receivedOn: "2026-11-10", receiptDoc: H32() }] }).then(() => null, (x) => x);
  ok(e && e.status >= 400, "nobody else can record it (" + e?.status + ")");
}

// 9. Every kept act checks out again: its challenge is rebuilt from exactly what it records.
{
  const db = new pg.Client({ connectionString: DB }); await db.connect();
  const rows = (await db.query("select * from holder_signatures order by seq")).rows; await db.end();
  const good = rows.filter((r) => r.assertion.kind === "access-code" && holderKeys.challengeFor({ signerId: r.signer, nonce: r.nonce, fn: r.fn, args: r.args }) === r.challenge).length;
  ok(rows.length > 0 && good === rows.length, "all " + rows.length + " kept acts check out again, each made with its access code (" + good + ")");
  const mine = rows.filter((r) => r.signer === "PENS-0001-BD-A00001").map((r) => r.fn);
  ok(mine.join(",") === "accept,assignOut,lock,unlock,lock,unlock,lock", "A00001's acts are all there: accept, assign out, and each lock and unlock (" + mine.join(", ") + ")");
  const nonces = rows.filter((r) => r.signer === "PENS-0001-BD-A00001").map((r) => r.nonce);
  ok(nonces.join(",") === "0,1,2,3,4,5,6", "each at the next count, so none can be replayed (" + nonces.join(",") + ")");
}

console.log(fails ? `${fails} FAILED` : "ALL PASSED");
for (const c of procs) c.kill();
process.exit(fails ? 1 : 0);
