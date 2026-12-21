// No assignee waits on the issuer: records from the old credential-request flow open by themselves,
// and a locked transfer code opens again after an hour. Needs Postgres on 127.0.0.1:54329.
import { spawn, execSync } from "node:child_process";
import { createRequire } from "node:module";
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const require = createRequire(ROOT + "/package.json"); const pg = require("pg");
const DB = "postgres://postgres@127.0.0.1:54329/noappr", H = "http://127.0.0.1:4995";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists noappr" -c "create database noappr"`, { stdio: "ignore" });
const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: "holder", PORT: "4995", DATABASE_URL: DB, PASSKEY_PEPPER: "x" } });
let out = ""; c.stdout.on("data", (d) => out += d); c.stderr.on("data", (d) => process.stdout.write(d));
await new Promise((r) => { const t = setInterval(() => out.includes("listening") && (clearInterval(t), r()), 100); });
const db = new pg.Pool({ connectionString: DB });
const q = async (s, p) => (await db.query(s, p)).rows;
const post = (p, b) => fetch(H + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: H }, body: JSON.stringify(b) }).then((r) => r.json());
console.log(out.split("\n").filter((l) => /Opened|Register/.test(l)).join("\n"));
const A3 = "KPII-0001-BD-A00003";
ok((await q("select data->>'status' s from assignments where id=$1", [A3]))[0].s === "Issued", "the record that waited on the issuer is open to its assignee");
ok((await q("select 1 from credentials where id=$1", [A3])).length === 1 && (await q("select 1 from sealed_codes where id=$1", [A3])).length === 1, "with a transfer code, sealed for mailing");
ok((await q("select 1 from events where assignment=$1 and data->>'ev'='OpenedToAssignee'", [A3])).length === 1, "and the log says so");
ok((await q("select count(*)::int n from assignments where data->>'status' in ('AwaitingCredential','CredentialRequested')"))[0].n === 0, "nothing waits on the issuer");
ok((await post("/api/holder/start", { id: A3 })).mode === "code", "its assignee can open it with the code");
// lockout
const A4 = "KPII-0001-BD-A00004";
let r; for (let i = 0; i < 5; i++) r = await post("/api/holder/signin", { id: A4, passkey: "WRNG-WRNG-WRNG-WRNG" });
ok(r.code === "locked" && r.wait === 60, "5 wrong tries lock the code for an hour (" + JSON.stringify(r) + ")");
r = await post("/api/holder/start", { id: A4 });
ok(r.mode === "locked" && r.wait > 0, "start says it's locked, with the wait (" + r.wait + " min)");
await q("update credentials set updated_at = now() - interval '61 minutes' where id=$1", [A4]);
r = await post("/api/holder/start", { id: A4 });
ok(r.mode === "code", "after the hour it opens again by itself, nobody cleared it");
r = await post("/api/holder/signin", { id: A4, passkey: "WRNG-WRNG-WRNG-WRNG" });
ok(r.code === "mismatch" && r.left === 4, "with a fresh set of tries (" + JSON.stringify(r) + ")");
c.kill(); await db.end();
console.log(fails ? fails + " FAILED" : "ALL PASSED"); process.exit(fails ? 1 : 0);
