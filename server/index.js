// API and static server for the registry.
// The same code runs as three Railway services against one Postgres:
//   APP=holder    the public interest registry, shared by every approved issuer
//   APP=issuer    the issuer console: issuer accounts, each seeing only its own bonds
//   APP=platform  the platform console: staff review issuers and bonds; no holder data

import express from "express";
import pg from "pg";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ISSUERS, BONDS, ASSIGNMENTS, PASSKEYS, EVENTS } from "./seed.js";
import * as records from "./records.js";
import * as canton from "./canton.js";
import * as holderKeys from "./holder-keys.js";
import * as extract from "./extract.js";
import * as xaman from "./xaman.js";
import * as wallets from "./wallets.js";
import * as nftMod from "./nfts.js";
import * as tokens from "./tokens.js";
// TOKEN_MODEL=units: the bond's units on each ledger are what holders own, and the register follows
// them (tokens.js). Otherwise each record has an NFT as proof of the register (nfts.js).
const nfts = tokens.enabled ? tokens : nftMod;

const APP = ["issuer", "platform"].includes(process.env.APP) ? process.env.APP : "holder";
const PORT = Number(process.env.PORT) || 3000;
const PEPPER = process.env.PASSKEY_PEPPER || "";
const MAX_ATTEMPTS = 5;
// A transfer code locked by wrong tries opens again by itself after this long; nobody has to clear it.
const LOCK_MINUTES = 60;
const SESSION_DAYS = 7;
// Password reset: a link by email, good for one hour and one use. Mail goes out through Resend.
const RESET_MINUTES = 60;
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_URL = process.env.RESEND_API_URL || "https://api.resend.com/emails";
const MAIL_FROM = process.env.MAIL_FROM || "Bond Registry <onboarding@resend.dev>";
// Links are built from configuration, never from the request's Host header.
const PUBLIC_URL = (process.env.PUBLIC_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : "http://localhost:" + PORT))
  .replace(/\/+$/, "");
const INVITE_DAYS = 7;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "1" ? { rejectUnauthorized: false } : false,
});

const TERMINAL = ["Redeemed", "Superseded", "Cancelled", "Rejected"];
// How long an assignee has to answer an offer after its mailing. Past it, the register records only
// that no authenticated response came; it doesn't decide what that means.
const RESPONSE_DAYS = Number(process.env.RESPONSE_DAYS || 30);
// Never stored in the record itself: credential state lives in its own table.
const SECRET_KEYS = ["passkey", "credLocked", "hasPasskey", "attempts", "chain", "deviceKey", "accessCode", "opened", "walletConnected", "wallet",
  // Kept by the server only: the holder's device key and when the mailing went out.
  "holder", "deliveredAt",
  // A pledge's lender's passkey, and whether they've claimed it (shown, never taken from a page).
  "lender", "pledgeClaimed"];
// Contact details and mail numbers stay out of the public holder portal.
const HOLDER_HIDDEN = ["address", "instrumentMail", "passkeyMail", "receiptMail", "requestedContact", "returnedMailings", "questionsTo", "sentBy"];
// Issuer codes that would be confusing or are kept for the platform.
const RESERVED_CODES = ["ADMIN", "TEST", "DEMO", "NULL", "ROOT", "SYSTEM"];
// Issuers whose records the public registry shows. A suspended issuer's history stays verifiable.
const PUBLIC_STATUSES = ["approved", "suspended"];

/* ---------------- schema and seed ---------------- */

async function migrate() {
  const c = await pool.connect();
  try {
    // Both services start together; one migrates while the other waits.
    await c.query("select pg_advisory_lock(424242)");
    await c.query(`
      create table if not exists meta (k text primary key, version bigint not null);
      ${records.SCHEMA}
      ${canton.SCHEMA}
      ${extract.SCHEMA}
      ${nftMod.SCHEMA}
      ${tokens.SCHEMA}
      create table if not exists bonds (id text primary key, data jsonb not null);
      create table if not exists assignments (
        id text primary key, bond text not null, data jsonb not null,
        created_at timestamptz not null default clock_timestamp());
      -- Xaman approvals an assignee gave from their connected wallet: each counts once.
      create table if not exists holder_approvals (uuid text primary key, used_at timestamptz not null default now());
      create table if not exists credentials (
        id text primary key, salt text not null, hash text not null,
        attempts int not null default 0, locked boolean not null default false,
        updated_at timestamptz not null default now());
      -- A new assignee's access code, made when the assignor's device signs the assign-out and
      -- sealed so only the issuer can open it, once, to mail it. Emptied once opened.
      create table if not exists sealed_codes (
        id text primary key, sealed text not null, created_at timestamptz not null default now(),
        revealed_at timestamptz, revealed_by text);
      create table if not exists events (
        seq bigserial primary key, eid text unique not null, bond text, assignment text,
        data jsonb not null, created_at timestamptz not null default now());
      create or replace function events_append_only() returns trigger language plpgsql as
        $$ begin raise exception 'events are append-only'; end $$;
      drop trigger if exists events_no_change on events;
      create trigger events_no_change before update or delete on events
        for each row execute function events_append_only();

      create table if not exists issuers (
        id text primary key, code text unique not null, legal_name text not null,
        status text not null default 'pending', created_at timestamptz not null default now(),
        reviewed_at timestamptz);
      create table if not exists users (
        id text primary key, email text unique not null, name text not null,
        pw_salt text not null, pw_hash text not null, is_admin boolean not null default false,
        created_at timestamptz not null default now());
      create table if not exists memberships (
        user_id text not null references users(id) on delete cascade,
        issuer_id text not null references issuers(id) on delete cascade,
        role text not null, created_at timestamptz not null default now(),
        primary key (user_id, issuer_id));
      create table if not exists invites (
        code_hash text primary key, issuer_id text not null references issuers(id) on delete cascade,
        created_by text not null, created_at timestamptz not null default now(),
        expires_at timestamptz not null, used_by text);
      create table if not exists password_resets (
        token_hash text primary key, user_id text not null references users(id) on delete cascade,
        app text not null, created_at timestamptz not null default now(), expires_at timestamptz not null,
        used_at timestamptz);
      create table if not exists sessions (
        token_hash text primary key, user_id text not null references users(id) on delete cascade,
        created_at timestamptz not null default now(), expires_at timestamptz not null);
      alter table bonds add column if not exists issuer_id text;
      -- Each bond waits for platform review; bonds from before reviews existed count as approved.
      alter table bonds add column if not exists review text not null default 'approved';
      alter table bonds add column if not exists review_note text;
      alter table bonds add column if not exists reviewed_by text;
      alter table bonds add column if not exists reviewed_at timestamptz;
      alter table issuers add column if not exists reviewed_by text;
      -- The platform owner's own issuers skip both reviews.
      alter table issuers add column if not exists trusted boolean not null default false;
      alter table issuers add column if not exists contact_email text;
      -- The issuer's own XRP wallet: its bonds' tokens are issued from it, and it signs every ledger
      -- transaction in Xaman. The registry holds no key for it.
      alter table issuers add column if not exists xrpl_account text;
      alter table users add column if not exists platform_role text;
      -- Wallets an issuer user signs in with, in place of the password: Xaman (xrpl), Stellar or
      -- Hedera. One user per wallet at a time; disconnecting one sets removed_at.
      create table if not exists user_wallets (
        id text primary key, user_id text not null references users(id) on delete cascade,
        address text not null, kyc_approved boolean, added_at timestamptz not null default now(),
        removed_at timestamptz);
      alter table user_wallets add column if not exists network text not null default 'xrpl';
      drop index if exists user_wallets_active_address;
      create unique index if not exists user_wallets_active_wallet on user_wallets (network, address) where removed_at is null;
      -- Wallet requests (a Xaman request, or a Stellar or Hedera challenge): to sign in, or to
      -- connect a wallet to the signed-in user. Each is tied to the browser that asked (by a
      -- cookie) and used once.
      -- Each record's own link on the assignee portal, /assignee/<token>: random, so nobody can
      -- reach someone's sign-in page by guessing the next record number. Never in the public state.
      create table if not exists record_links (
        token text primary key, record text unique not null, created_at timestamptz not null default now());
      create table if not exists wallet_requests (
        id text primary key, xaman_uuid text not null, purpose text not null,
        user_id text references users(id) on delete cascade, address text, used_at timestamptz,
        expires_at timestamptz not null, created_at timestamptz not null default now());
      alter table wallet_requests add column if not exists network text not null default 'xrpl';
      alter table wallet_requests add column if not exists message text;
      alter table wallet_requests alter column xaman_uuid drop not null;
      alter table invites add column if not exists kind text not null default 'issuer';
      alter table invites alter column issuer_id drop not null;
      update users set platform_role = 'owner' where is_admin and platform_role is null;
      -- Each bond and record carries its own revision, so a stale save is caught per record.
      alter table bonds add column if not exists rev bigint not null default 0;
      alter table assignments add column if not exists rev bigint not null default 0;
    `);
    const { rows } = await c.query("select version from meta where k = 'v'");
    if (rows.length === 0) await seed(c, 1);
    // A register from before issuer accounts belongs to the sample issuer.
    const orphans = await c.query("select count(*)::int as n from bonds where issuer_id is null");
    if (orphans.rows[0].n > 0) {
      await insertIssuers(c);
      await c.query("update bonds set issuer_id = $1 where issuer_id is null", [ISSUERS[0].id]);
      console.log(`Assigned ${orphans.rows[0].n} existing bonds to issuer ${ISSUERS[0].code}`);
    }
    // Amounts are whole cents. A register from when one unit was $1 is converted once, and every
    // bond and record gets a new revision so a browser tab still holding dollar figures can't save them.
    if (!(await c.query("select 1 from meta where k = 'units'")).rows.length) {
      await c.query(`
        update bonds set rev = rev + 1, data = data || jsonb_build_object(
          'total', (data->>'total')::numeric * 100,
          'face', coalesce((data->>'face')::numeric, (data->>'total')::numeric) * 100,
          'unassigned', (data->>'unassigned')::numeric * 100,
          'redeemed', coalesce((data->>'redeemed')::numeric, 0) * 100,
          'prior', (select coalesce(jsonb_agg(p || jsonb_build_object('units', (p->>'units')::numeric * 100)), '[]'::jsonb)
                    from jsonb_array_elements(coalesce(data->'prior', '[]'::jsonb)) p))`);
      await c.query(`
        update assignments set rev = rev + 1, data = data || jsonb_build_object(
          'units', (data->>'units')::numeric * 100,
          'issuedUnits', coalesce((data->>'issuedUnits')::numeric, (data->>'units')::numeric) * 100)`);
      await c.query("insert into meta (k, version) values ('units', 100)");
      await c.query("update meta set version = version + 1 where k = 'v'");
      console.log("Converted amounts to cents");
    }
    // Prior instruments recorded before entries carried a holder and mailing number are cleared
    // once, at the owner's request; their amounts go back to unassigned. The events that recorded
    // them stay in the append-only log as history.
    if (!(await c.query("select 1 from meta where k = 'prior_v2'")).rows.length) {
      const cleared = await c.query(`
        update bonds set rev = rev + 1, data = data || jsonb_build_object(
          'unassigned', (data->>'unassigned')::numeric + coalesce((select sum((p->>'units')::numeric)
            from jsonb_array_elements(data->'prior') p where coalesce((p->>'reversed')::boolean, false) = false), 0),
          'prior', '[]'::jsonb)
        where jsonb_array_length(coalesce(data->'prior', '[]'::jsonb)) > 0`);
      await c.query("insert into meta (k, version) values ('prior_v2', 1)");
      if (cleared.rowCount) {
        await c.query("update meta set version = version + 1 where k = 'v'");
        console.log(`Cleared prior instruments on ${cleared.rowCount} bonds`);
      }
    }
    // No assignee waits on the issuer: a record still held for the issuer to verify its assignee
    // (from the old credential-request flow) is opened to them now, with a transfer code if it
    // has none, sealed for whoever mails it. Runs on every start; finds nothing once done.
    const waiting = (await c.query(`select id, bond, data from assignments
      where data->>'status' in ('AwaitingCredential', 'CredentialRequested')`)).rows;
    for (const r of waiting) {
      if (!(await c.query("select 1 from credentials where id = $1", [r.id])).rows.length) {
        const code = genAccessCode();
        await setPasskey(c, r.id, code);
        await c.query("insert into sealed_codes (id, sealed) values ($1, $2) on conflict (id) do update set sealed = excluded.sealed, revealed_at = null, revealed_by = null", [r.id, seal(code)]);
      }
      await c.query(`update assignments set rev = rev + 1, data = (data - 'requestedParty' - 'requestedBy' - 'requestedContact' - 'requestedOn')
        || '{"status": "Issued"}'::jsonb where id = $1`, [r.id]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), r.bond, r.id,
        { bond: r.bond, id: r.id, t: stampNow(), ev: "OpenedToAssignee", actor: "REGISTRY", ref: "no issuer approval needed" }]);
    }
    if (waiting.length) {
      await c.query("update meta set version = version + 1 where k = 'v'");
      console.log(`Opened ${waiting.length} records that were waiting on the issuer`);
    }
    // The test records are removed once, at the owner's request: every assignment record with its
    // history, signatures, access codes, extracts and wallet settings. Each bond keeps its total,
    // all of it unassigned again (less any prior instruments). Units on a ledger for these records
    // are taken back by the next token sync, which finds no record that wants them.
    if (!(await c.query("select 1 from meta where k = 'purge_records_v1'")).rows.length) {
      const ids = (await c.query("select id from assignments order by id")).rows.map((r) => r.id);
      if (ids.length) {
        await c.query("begin");
        const like = ids.map((i) => i + "~%");
        await c.query("alter table events disable trigger events_no_change");
        await c.query("delete from events where assignment = any($1)", [ids]);
        await c.query("alter table events enable trigger events_no_change");
        await c.query("delete from holder_signatures where assignment = any($1) or signer = any($1)", [ids]);
        await c.query("delete from credentials where id = any($1) or id like any($2)", [ids, like]);
        await c.query("delete from sealed_codes where id = any($1)", [ids]);
        await c.query("delete from record_links where record = any($1)", [ids]);
        await c.query("delete from extracts where record = any($1)", [ids]);
        await c.query("delete from xrpl_nft_refs where ref = any($1)", [ids]);
        await c.query("delete from canton_holders where record = any($1)", [ids]);
        await c.query("delete from assignments where id = any($1)", [ids]);
        await c.query(`update bonds set rev = rev + 1, data = data || jsonb_build_object('redeemed', 0,
          'unassigned', (data->>'total')::numeric - coalesce((select sum((p->>'units')::numeric)
            from jsonb_array_elements(coalesce(data->'prior', '[]'::jsonb)) p where coalesce((p->>'reversed')::boolean, false) = false), 0))`);
        await c.query("update meta set version = version + 1 where k = 'v'");
        await c.query("insert into meta (k, version) values ('purge_records_v1', 1)");
        await c.query("commit");
        console.log(`Removed ${ids.length} test records: ${ids.join(", ")}`);
      } else await c.query("insert into meta (k, version) values ('purge_records_v1', 1)");
    }
    const n = (await c.query(`select (select count(*) from issuers)::int as issuers, (select count(*) from bonds)::int as bonds,
      (select count(*) from assignments)::int as records, (select count(*) from users)::int as users`)).rows[0];
    console.log(`Register: ${n.issuers} issuers, ${n.bonds} bonds, ${n.records} records, ${n.users} users`);
  } finally {
    await c.query("select pg_advisory_unlock(424242)").catch(() => {});
    c.release();
  }
}

async function insertIssuers(c) {
  for (const i of ISSUERS)
    await c.query(
      `insert into issuers (id, code, legal_name, status, reviewed_at) values ($1, $2, $3, $4, now())
       on conflict (id) do nothing`, [i.id, i.code, i.legalName, i.status]);
}

// SEED_SAMPLE=0 starts an empty register: no sample issuer, bonds or holders.
async function seed(c, version) {
  await c.query("insert into meta (k, version) values ('purge_records_v1', 1) on conflict (k) do nothing"); // a new register has no test records to remove
  if (process.env.SEED_SAMPLE === "0") {
    await c.query("insert into meta (k, version) values ('v', $1)", [version]);
    return;
  }
  await insertIssuers(c);
  for (const b of BONDS)
    await c.query("insert into bonds (id, data, issuer_id) values ($1, $2, $3)", [b.id, b, b.issuerId]);
  for (const a of ASSIGNMENTS)
    await c.query("insert into assignments (id, bond, data) values ($1, $2, $3)", [a.id, a.bond, a]);
  for (const [id, key] of Object.entries(PASSKEYS)) await setPasskey(c, id, key);
  for (const e of EVENTS)
    await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)",
      [crypto.randomUUID(), e.bond, e.id, e]);
  await c.query("insert into meta (k, version) values ('v', $1)", [version]);
}

/* ---------------- passkeys and passwords ---------------- */

const normKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const hashKey = (key, salt) => crypto.scryptSync(normKey(key) + PEPPER, salt, 32).toString("hex");
const scrypt = promisify(crypto.scrypt);
const hashPassword = async (pw, salt) => (await scrypt(String(pw), salt, 64)).toString("hex");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sameHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const newId = (prefix) => prefix + "_" + crypto.randomBytes(9).toString("base64url");

// A record's link token: 20 lowercase letters and digits (about 100 bits), made the first time it's asked for.
const LINK_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const LINK_RE = /^[a-z2-9]{20}$/;
async function linkOf(c, id) {
  const made = Array.from(crypto.randomBytes(20), (b) => LINK_ALPHABET[b % 32]).join("");
  await c.query("insert into record_links (token, record) values ($1, $2) on conflict (record) do nothing", [made, id]);
  return (await c.query("select token from record_links where record = $1", [id])).rows[0].token;
}

// Access codes: 16 characters from an alphabet with no look-alikes, grouped in fours.
function genAccessCode() {
  const set = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  while (out.length < 16) for (const b of crypto.randomBytes(32)) if (b < 248 && out.length < 16) out += set[b % set.length];
  return out.match(/.{4}/g).join("-");
}
// Sealed with AES-256-GCM under a key only the servers have (all three share the pepper and database).
const SEAL_KEY = crypto.createHash("sha256").update("sealed-codes:" + (process.env.ACCESS_CODE_KEY || PEPPER + process.env.DATABASE_URL)).digest();
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", SEAL_KEY, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}
function unseal(s) {
  const [iv, tag, body] = String(s).split(".").map((x) => Buffer.from(x, "base64url"));
  const d = crypto.createDecipheriv("aes-256-gcm", SEAL_KEY, iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString("utf8");
}

async function setPasskey(c, id, key) {
  const salt = crypto.randomBytes(16).toString("hex");
  await c.query(
    `insert into credentials (id, salt, hash) values ($1, $2, $3)
     on conflict (id) do update set salt = $2, hash = $3, attempts = 0, locked = false, updated_at = now()`,
    [id, salt, hashKey(key, salt)]);
}

/* ---------------- relayer scope ----------------
   The holder portal stands in for the relayer: it may only make the
   holder-initiated transitions in the spec. Everything else is the issuer's. */

const RELAYER_MOVES = {
  // Acknowledged, or refused with a reason; an assign-out can also be cancelled by its assignor
  // until a delivery receipt is recorded, or replaced by them.
  Issued: ["Accepted", "Rejected", "Cancelled", "Superseded"],
  // Redemption isn't requested through the registry: the fiduciary paperwork tells holders where
  // to get paid, and the issuer records the outcome.
  // Superseded: emptied by assign-outs, or replaced with the assignee's consent.
  Accepted: ["Locked", "Superseded"],
  // Unlocked by the assignee, or a claimed pledge released by its lender.
  Locked: ["Accepted"],
};

// A rejection explains itself: the issuer and the assignor read it.
const REJECTION_MIN = 255;

// What a holder may change on their own record: its status (checked by relayerAllows) and the
// notes that go with each move. Everything else on a record is the issuer's.
const FILING_FIELDS = ["filingNumber", "filedBy", "filedOn", "filingDoc", "filingFile", "filingRef"];
// An assign-out's certified mailing, recorded by its assignor; the assignee's delivery receipt, by the assignee.
const MAILING_FIELDS = ["instrumentMail", "mailedOn", "mailingDoc", "mailingFile", "deliveryRef"];
const RECEIPT_FIELDS = ["receiptMail", "receivedOn", "receiptDoc", "receiptFile", "receiptRef", "receiptMatches"];
const HOLDER_FIELDS = ["status", "units", "accepted", "effective", "effectiveOn", "rejectionReason", "rejectedOn",
  "lockKind", "lockReason", "lockedOn", "pledgeTo", "pledgeContact", "replacementAnswer", ...RECEIPT_FIELDS];
// What a pledge's lender may change: releasing it, which clears the lock.
const LENDER_FIELDS = ["status", "lockKind", "lockReason", "lockedOn", "pledgeTo", "pledgeContact"];
const LOCK_FIELDS = ["lockKind", "lockReason", "lockedOn", "pledgeTo", "pledgeContact"];
const IGNORED = ["rev", "chain", "deviceKey", "hasPasskey", "credLocked", "holder", "opened", "walletConnected", "wallet", "deliveredAt", "noResponseAsOf", "cancelledBy", "address", "instrumentMail", "passkeyMail", "requestedContact"];
function changedFields(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((k) => !IGNORED.includes(k) || k === "requestedContact")
    .filter((k) => k in after && JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
}

function relayerAllows(before, after) {
  if (!before) return after.origin === "AssignOut" && after.status === "Issued";
  if (before.status === after.status) return true;
  return (RELAYER_MOVES[before.status] || []).includes(after.status);
}

/* ---------------- app ---------------- */

class Reject extends Error { constructor(status, message) { super(message); this.status = status; } }

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.disable("x-powered-by");
// Which build is serving, so an open page can tell when a newer one is live and offer a reload.
const BUILD = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RAILWAY_DEPLOYMENT_ID || String(Date.now());
app.use((req, res, next) => { res.set("X-Registry-Build", BUILD); next(); });

// omni-stance.com is the landing page for all three applications. On that bare domain only the
// landing page itself is served: the assignee portal stays on its own address (an assignee's
// passkey belongs to it), and every other path is an older Omni-Stance link, sent to the records.
const LANDING_HOSTS = (process.env.LANDING_HOSTS || "omni-stance.com,www.omni-stance.com").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const ASSIGNEE_SITE = (process.env.ASSIGNEE_URL || "https://registry.omni-stance.com").replace(/\/+$/, "");
const RECORDS_SITE = (process.env.RECORDS_URL || "https://record.omni-stance.com").replace(/\/+$/, "");
// www.omni-stance.com forwards to omni-stance.com, path and query kept. It can be attached to any
// of the three services (a service has only so many custom domains), so every one of them does this.
const WWW_HOSTS = (process.env.WWW_HOSTS || "www.omni-stance.com").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const LANDING_URL = (process.env.LANDING_URL || "https://omni-stance.com").replace(/\/+$/, "");
app.use((req, res, next) => {
  if (!WWW_HOSTS.includes(String(req.hostname || "").toLowerCase())) return next();
  res.redirect(["GET", "HEAD"].includes(req.method) ? 301 : 308, LANDING_URL + req.originalUrl);
});
if (APP === "holder") app.use((req, res, next) => {
  if (!LANDING_HOSTS.includes(String(req.hostname || "").toLowerCase())) return next();
  if (["GET", "HEAD"].includes(req.method) && ["/", "/home.html"].includes(req.path)) return next();
  const to = /^\/(assignee|holder|api)(\/|$)/.test(req.path) ? ASSIGNEE_SITE : RECORDS_SITE;
  res.redirect(req.method === "GET" || req.method === "HEAD" ? 301 : 308, to + req.originalUrl);
});

const version = async (c) => Number((await c.query("select version from meta where k = 'v'")).rows[0].version);
const bump = (c) => c.query("update meta set version = version + 1 where k = 'v' returning version")
  .then((r) => Number(r.rows[0].version));

// XRPL NFTs: the module records its mints, burns and offers in the event log, and bumps the
// register's version so open pages pick them up.
nfts.init({ pool, seal, unseal, bump: () => bump(pool), stampNow: () => stampNow(), dayLabel: () => dayLabel(),
  // A record made by a transfer on the ledger: its holder's access code, sealed for the issuer to give them.
  openAccess: async (c, id) => {
    const code = genAccessCode();
    await setPasskey(c, id, code);
    await c.query("insert into sealed_codes (id, sealed) values ($1, $2) on conflict (id) do nothing", [id, seal(code)]);
  },
  event: (bond, id, ev, ref) => pool.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)",
    [crypto.randomUUID(), bond, id, { bond, id, t: stampNow(), ev, actor: "REGISTRY", ref }]) });

// Per-IP limit for anything that checks a secret.
const hits = new Map();
const limited = (key, max = 20) => {
  const now = Date.now(), h = hits.get(key) || { n: 0, t: now };
  if (now - h.t > 60_000) { h.n = 0; h.t = now; }
  h.n++; hits.set(key, h);
  return h.n > max;
};

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof Reject || (e?.status >= 400 && e?.status < 500 && !e.code)) return res.status(e.status).json({ error: e.message });
    next(e);
  }
};

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally { c.release(); }
}

/* The holder's device key, as the apps show it. */
function activeKey(data) {
  const k = data?.holder;
  return k && k.x ? k : null;
}
/* A pledge's lender signs in as "<record>~P", with their own passkey, kept on the record as `lender`. */
const LENDER = records.LENDER;
const isLender = (id) => String(id || "").endsWith(LENDER);
const baseOf = (id) => (isLender(id) ? String(id).slice(0, -LENDER.length) : String(id || ""));
// Who a sign-in or signature stands for: a record's assignee (the record itself), or its pledge's
// lender, as a record of its own whose key is the lender's. None for a lender once there's no pledge.
// `signing`: checking a signature made in this very save, after which the pledge may already be released.
async function subjectOf(q, id, { forUpdate = false, signing = false } = {}) {
  const d = (await q.query("select data from assignments where id = $1" + (forUpdate ? " for update" : ""), [baseOf(id)])).rows[0]?.data;
  if (!d || !isLender(id)) return d;
  // Signing: also once released, for the release's own signature (in the register, then on Canton).
  if (!(signing && d.lender) && (d.status !== "Locked" || d.lockKind !== "pledge" || !d.pledgeTo)) return null;
  return { ...d, id, party: d.pledgeTo, holder: d.lender || null, lenderOf: d.id };
}
const keyPath = (id) => (isLender(id) ? "lender" : "holder");
// A pledge its lender has claimed and not yet released: then only they can lift the lock.
const claimed = (d) => !!(d?.lender && !d.lender.releasedOn);
const LOCK_KINDS = ["pledge", "sale", "compromise", "other"];
const dayLabel = () => new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const isoDay = () => new Date().toISOString().slice(0, 10);

/* Whether the assignee has opened their assignment with its access code (or, before access codes
   were reusable, set up a passkey on it). */
const openedBy = (data) => !!(data?.holder?.since || activeKey(data));
/* The XRPL wallet the assignee connected (with Xaman): from then on it approves their acts. */
const walletOf = (data) => data?.holder?.wallet || null;

function deviceKeyOf(data) {
  const k = activeKey(data);
  return k ? { fingerprint: holderKeys.fingerprint(k.x), since: k.since, credId: k.credId } : null;
}

/* Reads the register for a set of bonds. The holder portal hides contact details. */
async function readState(bondFilter, params) {
  const [bonds, regs, creds, events] = await Promise.all([
    pool.query(`select data, issuer_id, review, review_note, rev from bonds b where ${bondFilter} order by id`, params),
    pool.query(`select a.data, a.rev from assignments a join bonds b on b.id = a.bond where ${bondFilter} order by a.created_at, a.id`, params),
    pool.query(`select k.id, k.locked and k.updated_at > now() - interval '${LOCK_MINUTES} minutes' as locked from credentials k join assignments a on a.id = k.id join bonds b on b.id = a.bond where ${bondFilter}`, params),
    pool.query(`select e.eid, e.data from events e join bonds b on b.id = e.bond where ${bondFilter} order by e.seq desc`, params),
  ]);
  const cred = new Map(creds.rows.map((r) => [r.id, r]));
  const sealedRows = APP === "holder" ? [] : (await pool.query(
    `select s.id, s.revealed_at, s.revealed_by from sealed_codes s join assignments a on a.id = s.id join bonds b on b.id = a.bond where ${bondFilter}`, params)).rows;
  // "unused" (the name stays for the apps): the assignee's access code is on file and can be shown.
  const sealed = new Map(sealedRows.map((r) => [r.id, "unused"]));
  return {
    bonds: bonds.rows.map((r) => {
      const { chain: _c, ...data } = r.data;
      const b = { ...data, issuerId: r.issuer_id, review: r.review, reviewNote: r.review_note, rev: Number(r.rev) };
      // Prior instruments name their holder; the public site gets amounts only.
      if (APP === "holder") b.prior = (b.prior || []).map(({ id, units, reversed }) => ({ id, units, reversed }));
      return b;
    }),
    reg: regs.rows.map(({ data, rev }) => {
      const out = { ...data, rev: Number(rev), hasPasskey: cred.has(data.id), credLocked: cred.get(data.id)?.locked || false,
        deviceKey: deviceKeyOf(data), opened: openedBy(data), walletConnected: !!data.holder?.wallet,
        ...(APP === "holder" ? {} : { accessCode: sealed.get(data.id) || null, wallet: data.holder?.wallet?.address || null }) };
      delete out.holder;
      out.pledgeClaimed = claimed(data);
      delete out.lender;
      // A replacement proposal names the new assignee; their contact details stay with the issuer.
      if (APP === "holder" && out.replacement) {
        const { newId, party, proposedOn, docHash, reasonDoc, withdrawnOn, byAssignor } = out.replacement;
        out.replacement = { newId, party, proposedOn, docHash, reasonDoc, withdrawnOn: withdrawnOn || null, ...(byAssignor ? { byAssignor: true } : {}) };
      }
      delete out.chain;
      delete out.tx;
      if (APP === "holder") for (const k of HOLDER_HIDDEN) delete out[k];
      return out;
    }),
    events: events.rows.map((r) => ({ ...r.data, eid: r.eid })),
    responseDays: RESPONSE_DAYS,
    ...(nfts.enabled ? { nfts: await nfts.listFor(pool, [...bonds.rows.map((r) => r.data.id), ...regs.rows.map((r) => r.data.id)], { withErrors: APP === "issuer" }),
      nftLedger: await nfts.info({ issuer: APP === "issuer", xaman: APP !== "platform" && xaman.configured() }) } : {}),
  };
}

/* An offer the assignee hasn't answered within the response period after its mailing: the register
   records exactly that, and nothing more. It doesn't say the assignment was accepted or took effect;
   what follows from no authenticated response is for counsel to determine. The record stays an
   offer, and the assignee can still accept or reject it. Runs on the issuer service. */
async function recordNoResponseWhenDue() {
  const due = (await pool.query(
    `select id, bond, data, rev from assignments
     where data->>'status' = 'Issued' and data->>'deliveredAt' is not null and data->>'noResponseAsOf' is null
       and (data->>'deliveredAt')::timestamptz + make_interval(days => $1) <= now()
     order by created_at limit 50`, [RESPONSE_DAYS])).rows;
  for (const r of due) {
    try {
      const asOf = new Date().toISOString().slice(0, 10);
      await tx(async (c) => {
        await applyCommit(c, {
          bonds: [],
          reg: [{ ...r.data, noResponseAsOf: asOf, rev: Number(r.rev) }],
          events: [{ eid: crypto.randomUUID(), bond: r.bond, id: r.id, t: stampNow(), ev: "NoAuthenticatedResponse", actor: "SYSTEM",
            ref: "Offered; mailed " + String(r.data.mailedOn || r.data.deliveredAt).slice(0, 10) + "; no authenticated response within " + RESPONSE_DAYS + " days" }],
        });
        await bump(c);
      });
      console.log(`${r.id}: offered, no authenticated response within ${RESPONSE_DAYS} days`);
      if (canton.enabled) await canton.recordNoResponse(pool, r.id).catch((e) => console.error("Canton: no response", r.id, "-", e.message));
    } catch (e) {
      if (e.status !== 409) console.error("Recording no response", r.id, e.message); // 409: someone changed it meanwhile; next round
    }
  }
}

/* Saves one commit after the caller's own checks; enforces the units rule for the bonds given.
   A changed bond or record must carry the revision it was loaded at; a new one carries none.
   Returns the new revisions so the app can keep editing without reloading. */
async function applyCommit(c, { bonds, reg, events, issuerId, autoApprove = false, authFor }) {
  const touched = [...new Set([...bonds.map((b) => b.id), ...reg.map((a) => a.bond)])];
  // Lock the bonds involved, so two saves can't each pass the units rule on their own.
  if (touched.length) await c.query("select id from bonds where id = any($1) order by id for update", [touched]);
  const revs = { bonds: {}, reg: {} };
  const stale = (id) => new Reject(409, id + " changed since you loaded it.");
  // What was stored before this save, so the signed acts are exactly the changes.
  const oldRecs = new Map((await c.query("select id, data from assignments where id = any($1)", [reg.map((a) => a.id)])).rows.map((r) => [r.id, r.data]));
  const savedRecs = [];

  for (const b of bonds) {
    if (b.rev == null) {
      // A new bond waits for platform review. The platform owner's own goes live once its UCC-1 is recorded.
      const r = await c.query(
        "insert into bonds (id, data, issuer_id, review) values ($1, $2, $3, $4) on conflict (id) do nothing returning rev, review",
        [b.id, stripBond(b), issuerId ?? b.issuerId, autoApprove && ucc1Complete(b) ? "approved" : "pending"]);
      if (!r.rowCount) throw stale(b.id);
      revs.bonds[b.id] = Number(r.rows[0].rev);
    } else {
      const r = await c.query(
        `update bonds set data = $2, rev = rev + 1,
           review = case when $4 and review = 'pending' then 'approved' else review end
         where id = $1 and rev = $3 returning rev, review, data`,
        [b.id, stripBond(b), b.rev, autoApprove && ucc1Complete(b)]);
      if (!r.rowCount) throw stale(b.id);
      revs.bonds[b.id] = Number(r.rows[0].rev);
    }
  }
  for (const a of reg) {
    const { rev, ...data } = a;
    if (rev == null) {
      const r = await c.query(
        "insert into assignments (id, bond, data) values ($1, $2, $3) on conflict (id) do nothing returning rev, data", [a.id, a.bond, data]);
      if (!r.rowCount) throw stale(a.id);
      revs.reg[a.id] = Number(r.rows[0].rev);
      savedRecs.push(r.rows[0].data);
    } else {
      // Merge, so fields one app doesn't see are never wiped by the other.
      const r = await c.query(
        "update assignments set data = data || $2, rev = rev + 1 where id = $1 and rev = $3 returning rev, data", [a.id, data, rev]);
      if (!r.rowCount) throw stale(a.id);
      revs.reg[a.id] = Number(r.rows[0].rev);
      savedRecs.push(r.rows[0].data);
    }
  }
  for (const e of events) {
    const { eid, ...data } = e;
    await c.query(
      "insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4) on conflict (eid) do nothing",
      [eid, data.bond, data.id, data]);
  }
  // An assignee's own acts each need their passkey's signature (assignee portal saves only).
  if (authFor) for (const act of records.signedActions({ before: oldRecs, after: savedRecs })) await authFor(act);

  // Units rule, per bond: prior + live + unassigned + redeemed = total.
  if (!touched.length) return revs;
  const check = await c.query(`
    select b.id,
      (b.data->>'total')::numeric as total,
      (b.data->>'unassigned')::numeric + (b.data->>'redeemed')::numeric
        + coalesce((select sum((p->>'units')::numeric) from jsonb_array_elements(b.data->'prior') p
                    where coalesce((p->>'reversed')::boolean, false) = false), 0)
        + coalesce((select sum((a.data->>'units')::numeric) from assignments a
                    where a.bond = b.id and a.data->>'status' not in ('Redeemed','Superseded','Cancelled','Rejected')), 0) as counted
    from bonds b where b.id = any($1)`, [touched]);
  const bad = check.rows.find((r) => Number(r.total) !== Number(r.counted));
  if (bad) throw new Reject(422, bad.id + " would no longer add up to its total. Nothing was saved.");
  return revs;
}

// A bond's UCC-1 is complete once its filing number, office, date and filed copy's hash are all recorded.
const ucc1Complete = (b) => !!(b?.ucc1 && ["number", "office", "date", "hash"].every((k) => String(b.ucc1[k] || "").trim()));

// Field by field: Postgres stores JSON keys in its own order.
const sameUcc1 = (x, y) => ["number", "office", "date", "hash", "file"].every((k) => (x?.[k] || "") === (y?.[k] || ""));

// Ownership and review live in their own columns, set by the server only.
// Prior instruments are append-only: an entry once recorded can only be marked reversed, with a
// reason. A new entry names the instrument, its holder and an amount.
function checkPrior(b, before) {
  const prior = Array.isArray(b.prior) ? b.prior : [];
  const was = new Map(((before && before.prior) || []).map((p) => [p.id, p]));
  for (const p of prior) {
    const o = was.get(p.id);
    if (o) {
      for (const k of ["ref", "holder", "mail", "units", "recordedOn"])
        if ((o[k] ?? null) !== (p[k] ?? null)) throw new Reject(422, "A recorded prior instrument can't be changed; reverse it instead.");
      if (o.reversed && !p.reversed) throw new Reject(422, "A reversed prior instrument stays reversed.");
      if (p.reversed && !o.reversed && !String(p.reversedReason || "").trim()) throw new Reject(400, "Give a reason for the reversal.");
      was.delete(p.id);
    } else {
      if (!String(p.ref || "").trim()) throw new Reject(400, "Enter the prior instrument's identifier.");
      if (!String(p.holder || "").trim()) throw new Reject(400, "Enter who holds " + p.ref + ".");
      if (!Number.isInteger(p.units) || p.units <= 0) throw new Reject(400, "Enter the amount for " + p.ref + ".");
      // An identifier is used once per bond, even after a reversal: the register keeps the reversed entry.
      const key = String(p.ref).trim().toUpperCase();
      const clash = prior.find((q) => q !== p && String(q.ref || "").trim().toUpperCase() === key);
      if (clash) throw new Reject(422, p.ref + (clash.reversed ? " was recorded before and reversed; use a distinct identifier." : " is already recorded on this bond."));
    }
  }
  if (was.size) throw new Reject(422, "A recorded prior instrument can't be removed; reverse it instead.");
}

const stripBond = (b) => { const { issuerId, review, reviewNote, rev, chain: _c, ...rest } = b; return rest; };

/* A replacement of an assignment in effect, proposed by the issuer: the new record's details and
   paper, and the memo saying why. A pending proposal can only be withdrawn; a new one replaces one
   that was answered or withdrawn. It takes effect only when the assignee consents. */
function checkReplacement(a, b4, idPattern = null) {
  const was = b4.replacement || null, now = a.replacement || null;
  if (JSON.stringify(was) === JSON.stringify(now)) return;
  const pending = was && !was.withdrawnOn && !b4.replacementAnswer;
  if (pending) {
    const same = now && Object.keys({ ...was, ...now }).every((k) => k === "withdrawnOn" || JSON.stringify(was[k] ?? null) === JSON.stringify(now[k] ?? null));
    if (!same || !now.withdrawnOn)
      throw new Reject(409, "A replacement is waiting for " + a.id + "'s assignee; it can only be withdrawn.");
    return;
  }
  if (!now) throw new Reject(409, "A replacement on record stays on record.");
  if (b4.status !== "Accepted") throw new Reject(409, "Only an assignment in effect takes a replacement proposal; " + a.id + " is " + b4.status + ".");
  if (!(idPattern || new RegExp("^" + a.bond.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-A\\d{5}$")).test(String(now.newId || ""))) throw new Reject(400, "The replacement needs its new record number.");
  if (!records.isHash(now.docHash)) throw new Reject(400, "Attach the replacement's signed instrument. Only its SHA-256 is kept.");
  if (!records.isHash(now.reasonDoc)) throw new Reject(400, "Attach the replacement memo. Only its SHA-256 is kept.");
  if (!String(now.party || "").trim() || !String(now.address || "").trim()) throw new Reject(400, "Enter who the replacement is to, and where to mail it.");
  if (now.withdrawnOn) throw new Reject(400, "A new proposal can't start withdrawn.");
  a.replacementAnswer = null; a.replacementAnsweredOn = null;
}

// A new record needs the SHA-256 of its signed instrument: no paper, no record.
function needsDocument(before, a) {
  if (!before && !records.isHash(a.docHash))
    throw new Reject(400, "Attach the signed assignment instrument for " + a.id + ". Only its SHA-256 hash is kept.");
}

/** Whether the tracking number on a receipt is one the sender recorded (spacing and case aside); null before any mailing is. */
function mailMatches(rec, receiptMail) {
  const norm = (x) => String(x || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  const sent = [rec?.instrumentMail, rec?.passkeyMail].map(norm).filter(Boolean);
  return sent.length ? sent.includes(norm(receiptMail)) : null;
}

function cleanRecord(raw) {
  const a = { ...raw };
  for (const k of SECRET_KEYS) delete a[k];
  return a;
}


/* ======================= holder portal ======================= */

if (APP === "holder") {
  app.get("/api/state", wrap(async (req, res) => {
    const v = await version(pool);
    if (req.query.since && Number(req.query.since) === v) return res.json({ version: v, unchanged: true });
    const filter = "b.review = 'approved' and b.issuer_id in (select id from issuers where status = any($1))";
    const [state, issuers] = await Promise.all([
      readState(filter, [PUBLIC_STATUSES]),
      pool.query("select id, code, legal_name, status, contact_email from issuers where status = any($1) order by code", [PUBLIC_STATUSES]),
    ]);
    res.json({ version: v, ...state,
      issuers: issuers.rows.map((i) => ({ id: i.id, code: i.code, legalName: i.legal_name, status: i.status, contactEmail: i.contact_email || null })) });
  }));

  // ---- holder sessions: the mailed access code opens one record for a while.
  const SESSION_SECRET = process.env.HOLDER_SESSION_SECRET || sha256("holder-session:" + PEPPER + process.env.DATABASE_URL);
  const HOLDER_SESSION_MIN = 30;
  const signToken = (id) => {
    const body = Buffer.from(JSON.stringify({ id, exp: Date.now() + HOLDER_SESSION_MIN * 60_000 })).toString("base64url");
    return body + "." + crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  };
  const readToken = (t) => {
    const [body, mac] = String(t || "").split(".");
    if (!body || !mac) return null;
    const want = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
    if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
    const v = JSON.parse(Buffer.from(body, "base64url").toString());
    return v.exp > Date.now() ? v : null;
  };
  const needSession = (t) => {
    const v = readToken(t);
    if (!v) throw new Reject(401, "Your session has ended. Sign in again with your assignment ID and access code.");
    return v;
  };
  // Passkeys belong to this site: its host name and origin.
  const site = (req) => {
    const host = req.get("host") || "";
    return { rpId: process.env.HOLDER_RP_ID || req.hostname, origins: [process.env.HOLDER_ORIGIN || req.protocol + "://" + host] };
  };
  const deviceDoc = records.deviceDoc;
  const keyArgs = (rec, x, y, doc) => [rec.bond, rec.id, x, y, doc];
  const startNonce = (data) => Number(data?.holder?.nonce || 0);
  const challengeOf = (signerId, nonce, fn, args) => holderKeys.challengeFor({ signerId, nonce, fn, args });

  /**
   * One holder save. `mode.collect` gathers what the device must sign (nothing is kept: the caller
   * rolls back); otherwise each signed call needs the next assertion in `mode.assertions`.
   */
  async function holderSave(c, body, mode, req) {
    const { bonds = [], reg = [], events = [] } = body || {};
    if (bonds.length) throw new Reject(403, "The assignee portal cannot change bonds.");
    const session = readToken(body?.token);
    const clean = [], units = [], consented = [], released = [], withdrawn = [], replacedOuts = [];
    for (const raw of reg) {
      const a = cleanRecord(raw);
      for (const k of HOLDER_HIDDEN) if (!(k in raw) || raw[k] === undefined) delete a[k];
      const owner = (await c.query(
        "select i.status, b.review from bonds b join issuers i on i.id = b.issuer_id where b.id = $1", [a.bond])).rows[0];
      if (!owner || owner.status !== "approved" || owner.review !== "approved")
        throw new Reject(403, "This bond's issuer is not accepting changes right now.");
      const before = (await c.query("select data from assignments where id = $1", [a.id])).rows[0]?.data;
      if (before && before.bond !== a.bond) throw new Reject(403, "A record can't move to another bond.");
      if (before && TERMINAL.includes(before.status))
        throw new Reject(422, a.id + " is " + before.status + " and cannot be changed.");
      if (!relayerAllows(before, a))
        throw new Reject(403, "The assignee portal can't move " + a.id + " from " + (before?.status || "nothing") + " to " + a.status + ".");
      // An assign-out is numbered under the issuer-made assignment it descends from, with one dash:
      // A00001-1, A00001-2, … however far down the line (its parent is kept on the record).
      const root = String(a.parent || "").replace(/(-A\d+)-\d+$/, "$1");
      if (!before && !new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-[1-9]\\d*$").test(String(a.id || "")))
        throw new Reject(400, "An assignment made from " + a.parent + " is numbered " + root + "-1, -2 and so on.");
      // Who may make this change, and which fields: a new assignee asking for access needs nobody's
      // session; everything else needs the session of the record's holder, or of the assignor for
      // their own assign-outs. Amounts are checked against the save as a whole, below.
      // A recorded UCC-3 is the server's: a page that hasn't caught up (no filingRef yet) or leaves
      // the fields out isn't asking to change it. A different number still is, and is refused below.
      if (before?.filingNumber && (a.filingNumber == null || a.filingNumber === before.filingNumber))
        for (const k of FILING_FIELDS) { if (before[k] === undefined) delete a[k]; else a[k] = before[k]; }
      // Likewise a recorded mailing or receipt: a page that hasn't caught up isn't asking to change it.
      // A certified mail receipt can come later: attaching one to a recorded mailing that has none is its own change.
      const lateReceipt = !!(before?.deliveryRef && !before.mailingDoc && a.mailingDoc && a.mailingDoc !== before.mailingDoc);
      if (before?.deliveryRef && !("instrumentMail" in raw) && (a.mailedOn == null || a.mailedOn === before.mailedOn))
        for (const k of ["deliveryRef", "mailedOn", ...(lateReceipt ? [] : ["mailingDoc", "mailingFile"])]) { if (before[k] === undefined) delete a[k]; else a[k] = before[k]; }
      // Once attached, the receipt stays as it is.
      if (before?.mailingDoc) { a.mailingDoc = before.mailingDoc; a.mailingFile = before.mailingFile; }
      if (before?.receiptRef && (a.receivedOn == null || a.receivedOn === before.receivedOn))
        for (const k of RECEIPT_FIELDS) { if (before[k] === undefined) delete a[k]; else a[k] = before[k]; }
      // The record of no authenticated response, and of who cancelled, are the server's alone.
      if (before?.noResponseAsOf) a.noResponseAsOf = before.noResponseAsOf; else delete a.noResponseAsOf;
      if (before?.cancelledBy) a.cancelledBy = before.cancelledBy; else delete a.cancelledBy;
      // Returned mailings are the server's record, added to only by the returned-mailing action.
      if (before?.returnedMailings) a.returnedMailings = before.returnedMailings; else delete a.returnedMailings;
      // A replacement proposal is the issuer's, or an assign-out's assignor's (checked below); the assignee only answers it.
      const askedReplacement = a.replacement;
      if (before?.replacement) a.replacement = before.replacement; else delete a.replacement;
      for (const k of ["replacementAnsweredOn", "unlockedOn", "unlockedBy", "releasedOn"]) if (before?.[k] !== undefined) a[k] = before[k]; else delete a[k];
      const changed = before ? changedFields(before, a) : [];
      {
        if (!session) throw new Reject(401, "Sign in with your assignment ID and access code first.");
        const me = (await c.query("select data->>'parent' as parent, data->>'origin' as origin from assignments where id = $1", [session.id])).rows[0];
        const role = isLender(session.id) ? (before && a.id === baseOf(session.id) ? "lender" : null)
          : a.id === session.id ? "holder"
          : (before?.origin || a.origin) === "AssignOut" && (before ? before.parent : a.parent) === session.id ? "assignor"
          : before && me?.origin === "AssignOut" && me.parent === a.id ? "parent" : null;
        if (!role) throw new Reject(403, "You're signed in to " + session.id + "; " + a.id + " isn't yours to change.");
        const may = role === "lender" ? LENDER_FIELDS : role === "holder" ? HOLDER_FIELDS
          : role === "assignor" ? ["status", "units", ...FILING_FIELDS, ...MAILING_FIELDS, "replacement", "supersededDoc", "replacedBy"] : ["status", "units"];
        // Replacing an assign-out, by its assignor, as the issuer replaces its own: while it's an offer,
        // directly (a new assign-out for the same amount, in the same save); once it's in effect, a
        // proposal its assignee consents to or declines.
        if (role === "assignor" && before) {
          const childId = new RegExp("^" + String(before.parent).replace(/(-A\d+)-\d+$/, "$1").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-[1-9]\\d*$");
          // The page only ever has the public part of a proposal (as the register shows it): that, unchanged, isn't a change.
          const pubOf = (r) => r ? JSON.stringify(["newId", "party", "proposedOn", "docHash", "reasonDoc"].map((k) => r[k] ?? null)) : "null";
          const asked = askedReplacement ?? null, was = before.replacement ?? null;
          const sameProposal = pubOf(asked) === pubOf(was);
          if (sameProposal && !!asked?.withdrawnOn === !!was?.withdrawnOn) a.replacement = was ?? undefined;
          else {
            // Withdrawing: the proposal on record, marked withdrawn.
            a.replacement = sameProposal && asked?.withdrawnOn ? { ...was, withdrawnOn: String(asked.withdrawnOn) } : asked;
            checkReplacement(a, before, childId);
            const p = a.replacement;
            if (p && !p.withdrawnOn && JSON.stringify(p) !== JSON.stringify(before.replacement ?? null)) {
              p.questionsTo = String(p.questionsTo || "").trim();
              if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.questionsTo)) throw new Reject(400, "Enter the email address the new assignee can write to with questions.");
              if (!String(p.contact || "").trim()) throw new Reject(400, "Name the person the replacement is addressed to.");
              if ((await c.query("select 1 from assignments where id = $1", [p.newId])).rowCount) throw new Reject(409, p.newId + " is already on the register.");
              Object.assign(p, { byAssignor: true, assignor: before.assignor, sentBy: String(p.sentBy || "").trim().slice(0, 200) || null });
            }
            changed.push("replacement");
          }
          if (a.replacement === undefined) delete a.replacement;
          if (a.status === "Superseded" && before.status !== "Superseded") {
            if (before.status !== "Issued") throw new Reject(403, a.id + " is in effect: propose the replacement, and it takes effect when its assignee consents.");
            if (!records.isHash(a.supersededDoc)) throw new Reject(400, "Attach the document behind the replacement. Only its SHA-256 is kept.");
            const next = reg.find((r) => r.replaces === a.id);
            if (!next || next.parent !== before.parent || Number(next.units) !== Number(before.units) || (await c.query("select 1 from assignments where id = $1", [next.id])).rowCount)
              throw new Reject(400, "Replace " + a.id + " with a new assignment for the same " + (Number(before.units) / 100).toFixed(2) + ", in the same save.");
            a.replacedBy = next.id;
          } else { if (before.supersededDoc === undefined) delete a.supersededDoc; else a.supersededDoc = before.supersededDoc;
            if (before.replacedBy === undefined) delete a.replacedBy; else a.replacedBy = before.replacedBy; }
        }
        // A new assign-out that replaces another names it, and it must be superseded in the same save.
        if (role === "assignor" && !before && (await c.query(`select 1 from assignments where data->'replacement'->>'newId' = $1
            and data->'replacement'->>'withdrawnOn' is null and data->>'replacementAnswer' is null`, [a.id])).rowCount)
          throw new Reject(409, a.id + " is held for a pending replacement; reload and try again.");
        if (role === "assignor" && !before && a.replaces != null) {
          const old = reg.find((r) => r.id === a.replaces);
          if (!old || old.status !== "Superseded" || old.parent !== a.parent) throw new Reject(400, a.id + " can only replace an assign-out superseded in the same save.");
        }
        if (role !== "assignor" || before) { if (before?.replaces === undefined) delete a.replaces; else a.replaces = before.replaces; }
        // The mailing of an assign-out: by its assignor, once, before the assignee answers. Its date starts the 30 days.
        const mailing = before && (("instrumentMail" in raw && raw.instrumentMail !== before.instrumentMail) || (a.mailedOn && a.mailedOn !== before.mailedOn));
        if (mailing) {
          if (role !== "assignor") throw new Reject(403, "The mailing of " + a.id + " is recorded by whoever sent it.");
          if (before.deliveryRef) throw new Reject(409, "The mailing of " + a.id + " is already recorded.");
          if (before.status !== "Issued") throw new Reject(409, a.id + " has already been answered.");
          if (!String(a.instrumentMail || "").trim()) throw new Reject(400, "Enter the certified mail number.");
          const t = Date.parse(a.mailedOn || "");
          if (!t || t > Date.now()) throw new Reject(400, "Enter the date it was sent (not a future date).");
          // The certified mail receipt is optional here; it can be attached later.
          if (a.mailingDoc != null && !records.isHash(a.mailingDoc)) throw new Reject(400, "The certified mail receipt didn't read as a file. Attach it again.");
          if (a.mailingDoc == null) { a.mailingDoc = null; a.mailingFile = null; }
          a.instrumentMail = String(a.instrumentMail).trim();
          if (before.receiptMail) a.receiptMatches = mailMatches({ instrumentMail: a.instrumentMail }, before.receiptMail);
          a.deliveredAt = new Date(t).toISOString(); // the response period runs from here
          changed.push("deliveryRef");
        }
        // The certified mail receipt, attached after the mailing was recorded: by whoever sent it, once.
        if (lateReceipt && !mailing) {
          if (role !== "assignor") throw new Reject(403, "The certified mail receipt for " + a.id + " is added by whoever sent it.");
          if (!records.isHash(a.mailingDoc)) throw new Reject(400, "The certified mail receipt didn't read as a file. Attach it again.");
          // The mailing's fingerprint, now with the receipt (its mail numbers aren't sent by the page).
          a.deliveryRef = records.deliveryRef(a.id, before.instrumentMail, before.passkeyMail, a.mailingDoc);
          changed.push("deliveryRef");
        }
        // The assignee's delivery receipt: once, with the receipt attached (only its hash is kept).
        if (before && changed.some((k) => RECEIPT_FIELDS.includes(k))) {
          if (before.receiptRef) throw new Reject(409, "A delivery receipt is already recorded for " + a.id + ".");
          const t = Date.parse(a.receivedOn || "");
          if (!t || t > Date.now()) throw new Reject(400, "Enter the date you received it (not a future date).");
          if (!records.isHash(a.receiptDoc)) throw new Reject(400, "Attach the delivery receipt. Only its SHA-256 is kept.");
          if (!String(a.receiptMail || "").trim()) throw new Reject(400, "Enter the certified mail number on the receipt.");
          a.receiptMail = String(a.receiptMail).trim();
          a.receiptMatches = mailMatches(before, a.receiptMail);
        }
        // The holder's UCC-3: once, with the filed copy attached (only its hash is kept).
        // The UCC-3: the issuer records it for assignments it issues; a holder records it only for an
        // assign-out they made, never for the assignment they were given.
        if (before && changed.some((k) => FILING_FIELDS.includes(k))) {
          if (role !== "assignor") throw new Reject(403, "The UCC-3 for " + a.id + " is recorded by " + (before.origin === "AssignOut" ? "its assignor" : "the issuer") + ".");
          if (before.filingRef || before.filingNumber) throw new Reject(409, "A UCC-3 is already recorded for " + a.id + ".");
          if (!String(a.filingNumber || "").trim()) throw new Reject(400, "Enter the UCC-3 filing number.");
          if (!records.isHash(a.filingDoc)) throw new Reject(400, "Attach the filed UCC-3. Only its SHA-256 is kept.");
        }
        if (before && changed.some((k) => !may.includes(k))) throw new Reject(403, "You can't change " + changed.filter((k) => !may.includes(k)).join(", ") + " on " + a.id + ".");
        // The assignor can only cancel an assign-out; the parent of a new holder only closes when emptied.
        if (role === "assignor" && before && a.status !== before.status && !["Cancelled", "Superseded"].includes(a.status)) throw new Reject(403, "Only the new assignee can do that.");
        if (role === "assignor" && before && a.status === "Cancelled" && before.status !== "Cancelled") a.cancelledBy = "assignor";
        // As the issuer deletes its own: until a delivery receipt is recorded.
        if (role === "assignor" && before && a.status === "Cancelled" && before.status !== "Cancelled" && (before.receiptRef || before.receivedOn))
          throw new Reject(409, a.party + "'s delivery receipt is recorded for " + a.id + "; only they can accept or reject it now.");
        // A new assign-out: what its packet prints (who sends it, and the email for questions), and its
        // UCC-3 if it's filed already. The assignor does for their portion what the issuer does for its own.
        if (role === "assignor" && !before) {
          a.questionsTo = String(a.questionsTo || "").trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.questionsTo) || a.questionsTo.length > 200)
            throw new Reject(400, "Enter the email address the assignee can write to with questions.");
          a.sentBy = String(a.sentBy || "").replace(/\s+/g, " ").trim().slice(0, 200) || null;
          if (a.filingNumber || a.filingDoc) {
            a.filingNumber = String(a.filingNumber || "").trim();
            if (!a.filingNumber) throw new Reject(400, "Enter the UCC-3 filing number.");
            if (!records.isHash(a.filingDoc)) throw new Reject(400, "Attach the filed UCC-3. Only its SHA-256 is kept.");
            a.filedBy = a.assignor; a.filedOn = a.filedOn || stampNow().replace(/ \d\d:\d\d$/, "");
          } else for (const k of FILING_FIELDS) delete a[k];
        }
        // Those stay as the assignor set them (the page doesn't get them back).
        if (before) for (const k of ["questionsTo", "sentBy"]) { if (before[k] === undefined) delete a[k]; else a[k] = before[k]; }
        if (role === "holder" && before?.origin === "AssignOut" && a.status === "Cancelled") throw new Reject(403, "The assignee can reject it, not cancel it.");
        if (role === "parent" && a.status !== before.status && !(a.status === "Superseded" && Number(a.units) === 0)) throw new Reject(403, "You can't change " + a.id + ".");
        if (role === "holder" && a.status === "Accepted" && before?.status === "Issued") Object.assign(a, { effective: "holder" });
        // Locks: the assignee's. A pledge names its lender; once the lender claims it, only they release it.
        if (before && before.status === "Accepted" && a.status === "Locked") {
          if (role !== "holder") throw new Reject(403, "Only the assignee can lock " + a.id + ".");
          if (!LOCK_KINDS.includes(a.lockKind)) throw new Reject(400, "Choose what the lock is for.");
          if (a.lockKind === "pledge") {
            a.pledgeTo = String(a.pledgeTo || "").trim();
            if (!a.pledgeTo) throw new Reject(400, "Name the lender the record is pledged to.");
          } else { a.pledgeTo = null; a.pledgeContact = null; }
        }
        if (before && before.status === "Locked" && a.status === "Accepted") {
          if (claimed(before) && role !== "lender") throw new Reject(403, "Its lender has claimed the pledge; only they can release " + a.id + ".");
          if (!claimed(before) && role !== "holder") throw new Reject(403, "Only the assignee can unlock " + a.id + ".");
          for (const k of LOCK_FIELDS) a[k] = null;
          Object.assign(a, { unlockedOn: isoDay(), unlockedBy: role === "lender" ? "lender" : "assignee" });
          if (role === "lender") { a.releasedOn = isoDay(); released.push(a.id); } else withdrawn.push(a.id);
        }
        if (role === "lender" && (!before || a.status !== "Accepted" || before.status !== "Locked")) throw new Reject(403, "A lender can only release the pledge.");
        if (before?.status === "Locked" && a.status === "Locked" && LOCK_FIELDS.some((k) => changed.includes(k)))
          throw new Reject(409, "A lock can't be changed while it's on; lift it first.");
        // A replacement the issuer proposed: the assignee consents (the record ends as replaced) or declines.
        if (before && changed.includes("replacementAnswer")) {
          const p = before.replacement;
          if (role !== "holder" || !p || p.withdrawnOn || before.replacementAnswer) throw new Reject(409, "There's no replacement waiting for your answer on " + a.id + ".");
          if (a.replacementAnswer === "consented") {
            if (before.status !== "Accepted" || a.status !== "Superseded") throw new Reject(409, before.status === "Locked" ? "Unlock " + a.id + " before agreeing to replace it." : "Only an assignment in effect can be replaced.");
            a.supersededDoc = p.reasonDoc;
            consented.push({ before, p });
          } else if (a.replacementAnswer === "declined") {
            if (a.status !== before.status) throw new Reject(409, "Declining a replacement leaves the assignment as it is.");
          } else throw new Reject(400, "Answer the replacement: consent or decline.");
          a.replacementAnsweredOn = isoDay();
        }
        if (before?.status === "Issued" && a.status === "Superseded" && role !== "assignor")
          throw new Reject(403, "Only " + a.id + "'s assignor can replace it while it's an offer.");
        if (before && before.status === "Accepted" && a.status === "Superseded" && role === "holder" && a.replacementAnswer !== "consented")
          throw new Reject(403, a.id + " can only be replaced with your consent to the issuer's proposal.");
      }
      units.push({ a, before });
      needsDocument(before, a);
      if (before?.status === "Issued" && a.status === "Rejected") {
        const why = String(a.rejectionReason || "").trim();
        if (why.length < REJECTION_MIN)
          throw new Reject(400, "Explain the rejection in at least " + REJECTION_MIN + " characters (this one has " + why.length + ").");
        // The amount goes back where it came from: the assignor's record for an assign-out (sent
        // with this save), otherwise the bond's unassigned balance, which only the server changes.
        if (before.origin !== "AssignOut") {
          const r = await c.query(
            `update bonds set data = jsonb_set(data, '{unassigned}', to_jsonb((data->>'unassigned')::numeric + $2)), rev = rev + 1
             where id = $1`, [a.bond, Number(before.units)]);
          if (!r.rowCount) throw new Reject(404, "No such bond.");
        }
      }
      clean.push(records.normalizeRecord(a));
    }
    // Amounts only move with an assign-out: a new child takes units from its parent; a cancelled or
    // rejected child gives them back. Nothing else in a holder save may change an amount.
    const delta = new Map();
    const add = (id, n) => delta.set(id, (delta.get(id) || 0) + n);
    for (const { a, before } of units) {
      if (!before) {
        if (!(Number.isInteger(a.units) && a.units > 0 && a.issuedUnits === a.units)) throw new Reject(400, "Enter a whole number of cents for the assignment.");
        add(a.parent, -a.units);
      } else if (a.origin === "AssignOut" && ["Cancelled", "Rejected"].includes(a.status) && a.status !== before.status) add(a.parent, Number(before.units));
      // Replaced by its assignor while an offer: the amount passes to the new assign-out in the same save.
      else if (a.origin === "AssignOut" && before.status === "Issued" && a.status === "Superseded" && a.replacedBy) add(a.parent, Number(before.units));
    }
    for (const { a, before } of units) {
      if (!before) continue;
      const want = Number(before.units) + (delta.get(a.id) || 0);
      if (Number(a.units) !== want && !(TERMINAL.includes(a.status) && Number(a.units) === Number(before.units)))
        throw new Reject(422, a.id + "'s amount doesn't match the transfer being made.");
      delta.delete(a.id);
    }
    for (const [id, d] of delta) if (d) throw new Reject(422, "The save must include " + id + " with its amount adjusted.");
    // A consented replacement: the issuer's new record, as proposed, takes the old one's place.
    for (const { before, p } of consented) {
      if ((await c.query("select 1 from assignments where id = $1", [p.newId])).rowCount) throw new Reject(409, p.newId + " is already on the register; ask the issuer to propose again.");
      if (p.byAssignor) {
        // The assignor's replacement: a new assign-out from the same record, for the same amount.
        const rec = records.normalizeRecord({ origin: "AssignOut", parent: before.parent, replaces: before.id, bond: before.bond, id: p.newId,
          assignor: before.assignor, party: p.party, contact: p.contact || "", position: "", address: p.address || "",
          units: Number(before.units), issuedUnits: Number(before.units), status: "Issued", created: dayLabel(), accepted: null,
          docHash: p.docHash, docFile: p.docFile || null, filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null,
          questionsTo: p.questionsTo, sentBy: p.sentBy || null });
        clean.push(rec); replacedOuts.push(rec);
        events.push({ eid: crypto.randomUUID(), bond: before.bond, id: before.id, t: stampNow(), ev: "AssignmentReplaced", actor: "HOLDER", ref: p.reasonDoc },
          { eid: crypto.randomUUID(), bond: before.bond, id: p.newId, t: stampNow(), ev: "AssignedOut", actor: "HOLDER", ref: p.docHash });
        continue;
      }
      clean.push(records.normalizeRecord({ origin: "Replacement", parent: before.id, bond: before.bond, id: p.newId,
        assignor: p.assignor || "", party: p.party, contact: p.contact || "", position: "", address: p.address || "",
        units: Number(before.units), issuedUnits: Number(before.units), status: "Issued", created: dayLabel(), accepted: null,
        docHash: p.docHash, docFile: p.docFile || null, filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null }));
      events.push({ eid: crypto.randomUUID(), bond: before.bond, id: before.id, t: stampNow(), ev: "AssignmentReplaced", actor: "HOLDER", ref: p.reasonDoc },
        { eid: crypto.randomUUID(), bond: before.bond, id: p.newId, t: stampNow(), ev: "AssignmentIssued", actor: "ISSUER", ref: p.docHash });
    }

    const bondsOk = new Set(clean.map((a) => a.bond));
    for (const e of events) if (!bondsOk.has(e.bond)) throw new Reject(403, "An event must belong to a record being saved.");

    // Each signed act: the signer's key, its next count, and the challenge built from the act.
    const used = new Map();
    let next = 0;
    // Acts approved in the assignee's connected wallet: checked together, after the save is applied.
    const walletActs = [];
    const authFor = async (op) => {
      if (op.signer === "$SESSION" && session) op.signer = session.id;
      if (!session || op.signer !== session.id) throw new Reject(403, "Only the assignee of " + op.signer + " can sign this.");
      const data = await subjectOf(c, op.signer, { signing: true });
      const key = activeKey(data), wallet = walletOf(data);
      const nonce = startNonce(data) + (used.get(op.signer) || 0);
      const challenge = challengeOf(op.signer, nonce, op.fn, op.args);
      used.set(op.signer, (used.get(op.signer) || 0) + 1);
      // A connected wallet approves every act, in Xaman: then the access code alone only opens the page.
      if (wallet) {
        if (mode.collect) { mode.collect.push({ fn: op.fn, ref: op.ref, challenge, wallet: wallet.address }); return; }
        walletActs.push({ challenge, wallet: wallet.address });
        await records.keepSignature(c, { ...op, nonce, challenge, assertion: { kind: "xaman", uuid: String(mode.approval || ""), account: wallet.address } });
        return;
      }
      // No wallet yet: the session the access code opened is the authority.
      if (!key) {
        if (mode.collect) return;
        await records.keepSignature(c, { ...op, nonce, challenge, assertion: { kind: "access-code", session: op.signer } });
        return;
      }
      // An assignment secured with a passkey before access codes were reusable.
      if (mode.collect) { mode.collect.push({ fn: op.fn, ref: op.ref, challenge, credId: key.credId }); return; }
      const assertion = (mode.assertions || [])[next++];
      if (!assertion) throw new Reject(400, "This change needs your device's confirmation.");
      const kept = holderKeys.checkAssertion({ assertion, challenge, x: key.x, y: key.y, ...site(req) });
      await records.keepSignature(c, { ...op, nonce, challenge, assertion: kept });
    };
    const revs = await applyCommit(c, { bonds: [], reg: clean, events, authFor });
    if (walletActs.length && !mode.collect) await checkApproval(c, session.id, mode.approval, walletActs[0].wallet, walletActs.map((w) => w.challenge));
    // Each new assign-out gets its assignee's access code now, signed off by the assignor's device,
    // and sealed for the issuer. The assignor never sees it.
    if (!mode.collect)
      for (const a of [...units.filter((u) => !u.before && u.a.origin === "AssignOut").map((u) => u.a), ...replacedOuts]) {
        const code = genAccessCode();
        await setPasskey(c, a.id, code);
        await c.query("insert into sealed_codes (id, sealed) values ($1, $2) on conflict (id) do nothing", [a.id, seal(code)]);
      }
    for (const [id, n] of used)
      await c.query("update assignments set data = jsonb_set(data, $3::text[], to_jsonb($2::int)) where id = $1",
        [baseOf(id), startNonce(await subjectOf(c, id, { signing: true })) + n, "{" + keyPath(id) + ",nonce}"]);
    if (!mode.collect) {
      // A new pledge: its lender's one-time code, for the assignee to give them, sealed until they ask for it.
      for (const a of clean) {
        const b4 = units.find((u) => u.a.id === a.id)?.before;
        if (b4 && b4.status === "Accepted" && a.status === "Locked" && a.lockKind === "pledge") {
          const code = genAccessCode();
          await setPasskey(c, a.id + LENDER, code);
          // A new pledge, a new lender: whoever held an earlier one is done here.
          await c.query("update assignments set data = data - 'lender' where id = $1", [a.id]);
          if (canton.enabled) await c.query("delete from canton_holders where record = $1", [a.id + LENDER]);
          await c.query("insert into sealed_codes (id, sealed) values ($1, $2) on conflict (id) do update set sealed = excluded.sealed, revealed_at = null, revealed_by = null", [a.id + LENDER, seal(code)]);
        }
      }
      // A pledge withdrawn before its lender claimed it: their code stops working. Released: their passkey is done.
      for (const id of [...withdrawn, ...released]) {
        await c.query("delete from credentials where id = $1", [id + LENDER]);
        await c.query("delete from sealed_codes where id = $1", [id + LENDER]);
      }
      // Released: their passkey stays on record for the release's signature, marked done.
      for (const id of released) await c.query("update assignments set data = jsonb_set(data, '{lender,releasedOn}', to_jsonb($2::text)) where id = $1", [id, isoDay()]);
    }
    return revs;
  }

  class Collected extends Error {}

  // What the holder's device must sign for a save, before it's made.
  app.post("/api/holder/prepare", wrap(async (req, res) => {
    const collect = [];
    try { await tx(async (c) => { await holderSave(c, req.body, { collect }, req); throw new Collected(); }); }
    catch (e) { if (!(e instanceof Collected)) throw e; }
    res.json({ sign: collect });
  }));

  app.post("/api/commit", wrap(async (req, res) => {
    const nv = await tx(async (c) => {
      const revs = await holderSave(c, req.body, { assertions: req.body?.assertions || [], approval: req.body?.approval || null }, req);
      // XRPL NFTs follow the assignee's acts too: the issuer service syncs the bond (sent on commit).
      if (nfts.enabled) for (const b of new Set((req.body?.reg || []).map((a) => String(a.bond || "")).filter(Boolean))) await nfts.requestSync(c, b);
      return { version: await bump(c), revs };
    });
    res.json(nv);
  }));

  async function markOpened(c, id, data) {
    const lender = isLender(id), base = baseOf(id);
    const was = (await c.query("select data->$2 as k from assignments where id = $1", [base, keyPath(id)])).rows[0]?.k || {};
    await c.query("update assignments set data = data || jsonb_build_object($3::text, $2::jsonb), rev = rev + 1 where id = $1",
      [base, JSON.stringify({ ...was, nonce: Number(was.nonce || 0), since: stampNow(), ...(lender ? { claimedOn: isoDay() } : {}) }), keyPath(id)]);
    // The lender's code is spent once it claims the pledge; an assignee's stays on file, so the issuer
    // (and the assignor) can show it and reprint the packet at any time.
    if (lender) await c.query("delete from sealed_codes where id = $1", [id]);
    await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)",
      [crypto.randomUUID(), data.bond, base, { bond: data.bond, id: base, t: stampNow(), ev: lender ? "PledgeClaimed" : "AccessCodeUsed", actor: lender ? "LENDER" : "HOLDER",
        ref: lender ? data.party + " opened the pledge with their access code" : "First opened with its access code" }]);
    await bump(c);
  }

  // Xaman approvals from the assignee's connected wallet. Each request's identifier carries a hash of
  // exactly what it approves (and a random tail, as Xaman wants each one unique); each counts once.
  const approvalTag = (what) => crypto.createHmac("sha256", SESSION_SECRET).update(what).digest("hex").slice(0, 24);
  const newApprovalId = (what) => approvalTag(what) + "." + crypto.randomBytes(4).toString("hex");
  const actsKey = (signer, challenges) => "acts|" + signer + "|" + challenges.join("|");
  async function checkApproval(c, signer, uuid, account, challenges, what = actsKey(signer, challenges)) {
    if (!uuid) throw new Reject(400, "Approve this in Xaman, from the wallet connected to " + baseOf(signer) + ".");
    let r;
    try { r = await xaman.readSignIn(String(uuid)); } catch (e) { throw new Reject(502, e.message); }
    if (r.state !== "signed") throw new Reject(409, r.state === "pending" ? "Approve it in Xaman first." : "The Xaman request was " + r.state + ". Start again.");
    if (r.account !== account) throw new Reject(403, "That was approved from " + r.account + ", not the wallet connected to " + baseOf(signer) + " (" + account + ").");
    if (String(r.identifier || "").split(".")[0] !== approvalTag(what)) throw new Reject(409, "That Xaman approval was for something else. Start again.");
    const fresh = await c.query("insert into holder_approvals (uuid) values ($1) on conflict do nothing", [String(uuid)]);
    if (!fresh.rowCount) throw new Reject(409, "That Xaman approval has already been used. Start again.");
  }
  const xamanReady = () => { if (!xaman.configured()) throw new Reject(404, "Xaman isn't set up on this site yet."); };
  const xamanOut = (r) => ({ uuid: r.uuid, link: r.link, qr: r.qrPng });

  // Approving a save in Xaman: what it approves comes from /api/holder/prepare.
  app.post("/api/holder/approve", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    xamanReady();
    const data = await subjectOf(pool, session.id);
    const w = walletOf(data);
    if (!w) throw new Reject(409, "No wallet is connected to " + baseOf(session.id) + "; your access code approves your actions.");
    const challenges = (Array.isArray(req.body?.challenges) ? req.body.challenges : []).map(String);
    if (!challenges.length) throw new Reject(400, "Nothing to approve.");
    const what = String(req.body?.what || "a change").slice(0, 120);
    try {
      res.json(xamanOut(await xaman.createSignIn({ identifier: newApprovalId(actsKey(session.id, challenges)),
        instruction: "Interest Registry: approve " + what + " on " + baseOf(session.id) + ".", expireMinutes: 10 })));
    } catch (e) { throw new Reject(502, e.message); }
  }));
  // Where a Xaman request stands (approval or wallet connection).
  app.post("/api/holder/xaman/check", wrap(async (req, res) => {
    needSession(req.body?.token);
    xamanReady();
    try {
      const r = await xaman.readSignIn(String(req.body?.uuid || ""));
      res.json({ state: r.state, account: r.account || null });
    } catch (e) { throw new Reject(502, e.message); }
  }));
  // Connecting a wallet: the assignee signs in with it in Xaman, which proves it's theirs. Replacing a
  // connected wallet also needs the current one's approval.
  const walletKey = (signer) => "wallet|" + signer;
  const replaceKey = (signer, account) => "rewallet|" + signer + "|" + account;
  app.post("/api/holder/wallet/start", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    xamanReady();
    const data = await subjectOf(pool, session.id);
    if (!data) throw new Reject(404, "No such record.");
    if (TERMINAL.includes(data.status)) throw new Reject(409, baseOf(session.id) + " is " + data.status + ".");
    try {
      res.json(xamanOut(await xaman.createSignIn({ identifier: newApprovalId(walletKey(session.id)),
        instruction: "Interest Registry: connect this wallet to " + (isLender(session.id) ? "your pledge of " : "your assignment ") + baseOf(session.id) + ".", expireMinutes: 10 })));
    } catch (e) { throw new Reject(502, e.message); }
  }));
  app.post("/api/holder/wallet/finish", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    xamanReady();
    let r;
    try { r = await xaman.readSignIn(String(req.body?.uuid || "")); } catch (e) { throw new Reject(502, e.message); }
    if (r.state !== "signed") throw new Reject(409, r.state === "pending" ? "Approve it in Xaman first." : "The Xaman request was " + r.state + ". Start again.");
    if (String(r.identifier || "").split(".")[0] !== approvalTag(walletKey(session.id))) throw new Reject(409, "That Xaman request was for something else. Start again.");
    const account = r.account;
    const out = await tx(async (c) => {
      const data = await subjectOf(c, session.id, { forUpdate: true });
      if (!data) throw new Reject(404, "No such record.");
      const cur = walletOf(data);
      if (cur?.address === account) return { ok: true, wallet: account };
      if (cur) {
        // The current wallet approves the change: first ask, then check its answer.
        if (!req.body?.approval) {
          try {
            return { needsApproval: { current: cur.address, ...xamanOut(await xaman.createSignIn({ identifier: newApprovalId(replaceKey(session.id, account)),
              instruction: "Interest Registry: let " + account + " replace this wallet on " + baseOf(session.id) + ".", expireMinutes: 10 })) } };
          } catch (e) { throw new Reject(502, e.message); }
        }
        await checkApproval(c, session.id, req.body.approval, cur.address, [], replaceKey(session.id, account));
      }
      const fresh = await c.query("insert into holder_approvals (uuid) values ($1) on conflict do nothing", [String(req.body.uuid)]);
      if (!fresh.rowCount) throw new Reject(409, "That Xaman request has already been used. Start again.");
      const base = baseOf(session.id), path = keyPath(session.id);
      await c.query("update assignments set data = jsonb_set(data, $2::text[], $3::jsonb), rev = rev + 1 where id = $1",
        [base, "{" + path + ",wallet}", JSON.stringify({ network: "xrpl", address: account, since: stampNow() })]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), data.bond, base,
        { bond: data.bond, id: base, t: stampNow(), ev: cur ? "WalletReplaced" : "WalletConnected", actor: isLender(session.id) ? "LENDER" : "HOLDER",
          ref: "XRP Ledger " + account + (cur ? " (was " + cur.address + ")" : "") }]);
      // The assignee's units (or NFT) go to the wallet they connected.
      if (!isLender(session.id) && nfts.enabled) {
        await c.query(`insert into xrpl_nft_refs (ref, wallet, ledger, updated_at, updated_by) values ($1, $2, 'xrpl', now(), 'assignee')
          on conflict (ref) do update set wallet = excluded.wallet, ledger = 'xrpl', updated_at = now(), updated_by = 'assignee'
          where xrpl_nft_refs.ledger is null or xrpl_nft_refs.ledger = 'xrpl'`, [base, account]); // another ledger moves only with the issuer's approval
        await nfts.requestSync(c, data.bond);
      }
      await bump(c);
      return { ok: true, wallet: account, replaced: cur?.address || null, bond: data.bond };
    });
    res.json(out);
  }));

  // Holder access starts with the assignment ID alone. The answer says what opens it: the one-time
  // transfer code (until the holder has set up their passkey), or the passkey, with when it was set up.
  const ticketFor = (id, challenge, exp) => crypto.createHmac("sha256", SESSION_SECRET).update("signin|" + id + "|" + challenge + "|" + exp).digest("base64url");
  app.post("/api/holder/start", wrap(async (req, res) => {
    if (limited("start:" + req.ip)) return res.status(429).json({ error: "Too many attempts. Wait a minute and try again." });
    // An assignment's own link gives its token in place of the ID.
    const link = String(req.body?.link || "").trim().toLowerCase();
    if (link && !LINK_RE.test(link)) return res.json({ mode: "none", error: "That link isn't a link to an assignment." });
    const id = link ? (await pool.query("select record from record_links where token = $1", [link])).rows[0]?.record
      : String(req.body?.id || "").trim().toUpperCase();
    if (!id) return res.json({ mode: "none", error: "That link doesn't open any assignment. Check it against your mailing." });
    const data = await subjectOf(pool, id);
    if (!data) return res.json({ mode: "none", error: isLender(id) ? "There's no pledge of " + baseOf(id) + " to claim." : "No assignment with that ID is on the register." });
    if (TERMINAL.includes(data.status)) return res.json({ mode: "closed", status: data.status });
    const key = activeKey(data);
    if (key) {
      const challenge = "0x" + crypto.randomBytes(32).toString("hex"), exp = Date.now() + 5 * 60_000;
      return res.json({ mode: "passkey", id, credId: key.credId, since: key.since, fingerprint: holderKeys.fingerprint(key.x),
        challenge, exp, ticket: ticketFor(id, challenge, exp), rpId: site(req).rpId });
    }
    const cred = (await pool.query(`select locked and updated_at > now() - make_interval(mins => $2) as locked,
      ceil(extract(epoch from (updated_at + make_interval(mins => $2) - now())) / 60)::int as wait from credentials where id = $1`, [id, LOCK_MINUTES])).rows[0];
    if (!cred) return res.json({ mode: "none", error: "No access code has been issued for this assignment yet." });
    return res.json({ mode: cred.locked ? "locked" : "code", id, ...(cred.locked ? { wait: cred.wait } : {}) });
  }));

  app.post("/api/holder/signin-passkey", wrap(async (req, res) => {
    const { id, challenge, exp, ticket, assertion } = req.body || {};
    if (!(Number(exp) > Date.now()) || ticketFor(id, challenge, exp) !== ticket) throw new Reject(401, "That sign-in took too long. Start again.");
    const data = await subjectOf(pool, id);
    const key = activeKey(data);
    if (!key) throw new Reject(409, "This assignment has no passkey set up.");
    holderKeys.checkAssertion({ assertion, challenge, x: key.x, y: key.y, ...site(req) });
    res.json({ ok: true, token: signToken(id), rpId: site(req).rpId, device: { credId: key.credId, fingerprint: holderKeys.fingerprint(key.x), since: key.since } });
  }));

  app.post("/api/holder/signin", wrap(async (req, res) => {
    if (limited("signin:" + req.ip)) return res.status(429).json({ ok: false, code: "rate", error: "Too many attempts. Wait a minute and try again." });
    const { id, passkey } = req.body || {};
    const out = await tx(async (c) => {
      const cred = (await c.query(`select *, updated_at > now() - make_interval(mins => $2) as recent,
        ceil(extract(epoch from (updated_at + make_interval(mins => $2) - now())) / 60)::int as wait
        from credentials where id = $1 for update`, [id, LOCK_MINUTES])).rows[0];
      if (!cred) return { ok: false, code: "nokey" };
      if (cred.locked && cred.recent) return { ok: false, code: "locked", wait: cred.wait };
      // The lock has run out: a fresh set of tries.
      if (cred.locked) { cred.locked = false; cred.attempts = 0; await c.query("update credentials set attempts = 0, locked = false where id = $1", [id]); }
      if (sameHex(hashKey(passkey, cred.salt), cred.hash)) {
        if (cred.attempts > 0) await c.query("update credentials set attempts = 0 where id = $1", [id]);
        const data = await subjectOf(c, id);
        if (isLender(id) && !data) return { ok: false, code: "nokey", error: "There's no pledge of " + baseOf(id) + " to claim." };
        if (activeKey(data)) return { ok: false, code: "passkey", error: "This assignment is secured with a passkey. Sign in with it." };
        // The first time it's opened: recorded, and the code is no longer shown to whoever mailed it.
        // For a pledge's lender, this claims the pledge: from then on only they can release it.
        if (!data.holder?.since) await markOpened(c, id, data);
        return { ok: true, token: signToken(id), rpId: site(req).rpId, device: null, wallet: walletOf(data)?.address || null };
      }
      const attempts = cred.attempts + 1, locked = attempts >= MAX_ATTEMPTS;
      await c.query("update credentials set attempts = $2, locked = $3, updated_at = now() where id = $1", [id, attempts, locked]);
      if (locked) await bump(c); // the issuer's console shows the lockout
      return { ok: false, code: locked ? "locked" : "mismatch", left: MAX_ATTEMPTS - attempts, ...(locked ? { wait: LOCK_MINUTES } : {}) };
    });
    res.json(out);
  }));

  // The signed-in holder's own record details the public portal hides: the certified mail number.
  app.post("/api/holder/mine", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    if (isLender(session.id)) return res.json({ id: session.id, wallet: walletOf(await subjectOf(pool, session.id))?.address || null, xaman: xaman.configured() });
    const d = (await pool.query("select data from assignments where id = $1", [session.id])).rows[0]?.data;
    if (!d) throw new Reject(404, "No such record.");
    res.json({ id: d.id, instrumentMail: d.instrumentMail || null, passkeyMail: d.passkeyMail || null, receiptMail: d.receiptMail || null,
      wallet: walletOf(d)?.address || null, xaman: xaman.configured() });
  }));

  // The assignor's view of their new assignee's transfer code, to deliver with the signed
  // instrument: available until the assignee uses it.
  // An assignor's own assign-out: its mailing came back.
  app.post("/api/holder/mailing-returned", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    const id = String(req.body?.id || "");
    const bond = await tx((c) => returnMailing(c, id, req.body || {}, "ASSIGNOR", (d) => {
      if (d.origin !== "AssignOut" || d.parent !== session.id) throw new Reject(403, "That isn't one of your assign-outs.");
    }));
    if (nfts.enabled) nfts.syncBond(bond).catch((e) => console.error("NFTs: syncing", bond, "-", e.message));
    res.json({ ok: true });
  }));

  app.post("/api/holder/assignee-code", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    const id = String(req.body?.id || "");
    const out = await tx(async (c) => {
      // The lender's code for the assignee's own pledge, likewise until the lender uses it.
      if (id === session.id + LENDER && !isLender(session.id)) {
        const d = (await c.query("select data from assignments where id = $1", [session.id])).rows[0]?.data;
        const row = (await c.query("select * from sealed_codes where id = $1 for update", [id])).rows[0];
        if (!row) throw new Reject(claimed(d) ? 409 : 404, claimed(d) ? "Your lender has opened the pledge with their access code; it's no longer shown." : "Not saved yet.");
        await c.query("update sealed_codes set revealed_at = coalesce(revealed_at, now()), revealed_by = coalesce(revealed_by, 'assignee') where id = $1", [id]);
        return { code: unseal(row.sealed), link: await linkOf(c, id) };
      }
      const d = (await c.query("select data from assignments where id = $1", [id])).rows[0]?.data;
      if (!d) throw new Reject(404, "Not saved yet.");
      if (d.origin !== "AssignOut" || d.parent !== session.id) throw new Reject(403, "That isn't one of your assign-outs.");
      const row = (await c.query("select * from sealed_codes where id = $1 for update", [id])).rows[0];
      if (!row) throw new Reject(openedBy(d) ? 409 : 404, openedBy(d) ? d.party + "'s access code isn't on file: it was opened before codes were kept." : "Not saved yet.");
      const code = unseal(row.sealed);
      await c.query("update sealed_codes set revealed_at = coalesce(revealed_at, now()), revealed_by = coalesce(revealed_by, 'assignor') where id = $1", [id]);
      // What the assignor's packet prints, as they set it (kept off the public register).
      return { code, link: await linkOf(c, id), questionsTo: d.questionsTo || null, sentBy: d.sentBy || null };
    });
    res.json(out);
  }));

  // ---- Canton (pilot): the assignee's own keys, and their acts signed on Canton.
  // Off unless CANTON_JSON_URL is set. The register stays in control; these only mirror it.
  const cantonRecord = async (body) => {
    if (!canton.enabled) throw new Reject(404, "Canton isn't switched on for this registry.");
    const session = needSession(body?.token);
    // A lender's release is signed on Canton after the register has it: still theirs to sign then.
    const rec = await subjectOf(pool, session.id, { signing: true });
    if (!rec) throw new Reject(404, "No such record.");
    if (!activeKey(rec)) throw new Reject(409, "Set up your passkey first.");
    return rec;
  };
  const cantonCall = (fn) => wrap(async (req, res) => {
    const rec = await cantonRecord(req.body);
    try { res.json(await fn(rec, req.body || {})); }
    catch (e) { if (e.status) throw new Reject(e.status, e.message); throw e; }
  });
  app.post("/api/holder/canton/status", wrap(async (req, res) => {
    if (!canton.enabled) return res.json({ enabled: false });
    const rec = await cantonRecord(req.body);
    res.json(await canton.status(pool, rec));
  }));
  // The signed-in assignee's own record as Canton holds it: the contract and its history.
  app.post("/api/holder/canton/record", wrap(async (req, res) => {
    if (!canton.enabled) return res.json({ enabled: false });
    const rec = await cantonRecord(req.body);
    res.json({ enabled: true, ...(await canton.recordOnCanton(pool, rec)) });
  }));
  // A certified extract of the signed-in assignee's (or lender's) own record, to print.
  app.post("/api/holder/extract", wrap(async (req, res) => {
    const session = needSession(req.body?.token);
    const rec = await subjectOf(pool, session.id, { signing: true });
    if (!rec) throw new Reject(404, "No such record.");
    const madeBy = isLender(session.id) ? rec.party + ", lender on the pledge of " + rec.lenderOf : rec.party + ", assignee of record";
    const ex = await extract.make(pool, baseOf(rec.id), { madeBy, nfts });
    res.type("html").send(extract.render(ex, { verifyAt: PUBLIC_URL + "/assignee#verify" }));
  }));
  // ---- The assignee's own NFT: they record the XRP wallet it goes to, and get a Xaman request to accept it.
  async function holderNft(req) {
    if (!nfts.enabled) throw new Reject(404, "NFTs aren't switched on for this registry.");
    const session = needSession(req.body?.token);
    if (isLender(session.id)) throw new Reject(403, "The NFT is the assignee's; a lender can't change it.");
    const rec = (await pool.query("select bond, data from assignments where id = $1", [session.id])).rows[0];
    if (!rec) throw new Reject(404, "No such record.");
    return rec;
  }
  app.post("/api/holder/nft/wallet", wrap(async (req, res) => {
    const rec = await holderNft(req);
    const w = String(req.body?.wallet || "").trim() || null;
    const cur = (await pool.query("select ledger from xrpl_nft_refs where ref = $1", [rec.data.id])).rows[0];
    const ledger = req.body?.ledger ? String(req.body.ledger) : nfts.ledgerFor(cur?.ledger);
    // The wallet on the record's own ledger is connected in Xaman, which proves it's theirs: units
    // are what the holder owns, and a connected wallet is replaced only with its own approval.
    // A move to another ledger is only a request, which the issuer approves.
    if (ledger === nfts.ledgerFor(cur?.ledger) && (nfts.model === "units" || walletOf(rec.data)))
      throw new Reject(403, walletOf(rec.data) ? "Your wallet is connected with Xaman: use a different wallet from your assignment's page, approving it in Xaman."
        : "Connect your wallet with Xaman: your units go to the wallet you connect.");
    if (!nfts.ledgers.includes(ledger)) throw new Reject(400, "Choose a ledger the registry issues on: " + nfts.ledgers.map((l) => nfts.LEDGER_NAME[l]).join(", ") + ".");
    const bad = await nfts.checkWallet(ledger, w);
    if (bad) throw new Reject(400, bad);
    // Moving the NFT to another ledger burns it and mints a new one, so the issuer approves it first.
    if (ledger !== nfts.ledgerFor(cur?.ledger)) {
      await tx(async (c) => {
        await c.query(`insert into xrpl_nft_refs (ref, request_ledger, request_wallet, requested_at) values ($1, $2, $3, now())
          on conflict (ref) do update set request_ledger = excluded.request_ledger, request_wallet = excluded.request_wallet, requested_at = now()`, [rec.data.id, ledger, w]);
        await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), rec.bond, rec.data.id,
          { bond: rec.bond, id: rec.data.id, t: stampNow(), ev: "NFTLedgerChangeRequested", actor: "HOLDER", ref: nfts.LEDGER_NAME[ledger] + " " + (w || "—") }]);
        await bump(c);
      });
      return res.json({ ok: true, pending: { ledger, wallet: w } });
    }
    await tx(async (c) => {
      await c.query(`insert into xrpl_nft_refs (ref, wallet, ledger, updated_at, updated_by) values ($1, $2, $3, now(), 'assignee')
        on conflict (ref) do update set wallet = excluded.wallet, ledger = excluded.ledger, updated_at = now(), updated_by = 'assignee'`, [rec.data.id, w, ledger]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), rec.bond, rec.data.id,
        { bond: rec.bond, id: rec.data.id, t: stampNow(), ev: w ? "NFTWalletRecorded" : "NFTWalletRemoved", actor: "HOLDER", ref: nfts.LEDGER_NAME[ledger] + " " + (w || "—") }]);
      await bump(c);
      await nfts.requestSync(c, rec.bond);
    });
    res.json({ ok: true });
  }));
  // The assignee's pending request to move their NFT to another ledger, if any; and withdrawing it.
  app.post("/api/holder/nft/request", wrap(async (req, res) => {
    const rec = await holderNft(req);
    const r = (await pool.query("select wallet, ledger, request_ledger, request_wallet, requested_at from xrpl_nft_refs where ref = $1", [rec.data.id])).rows[0];
    if (req.body?.withdraw && r?.request_ledger) {
      await tx(async (c) => {
        await c.query("update xrpl_nft_refs set request_ledger = null, request_wallet = null, requested_at = null where ref = $1", [rec.data.id]);
        await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), rec.bond, rec.data.id,
          { bond: rec.bond, id: rec.data.id, t: stampNow(), ev: "NFTLedgerChangeWithdrawn", actor: "HOLDER", ref: nfts.LEDGER_NAME[r.request_ledger] }]);
        await bump(c);
      });
      return res.json({ request: null });
    }
    res.json({ request: r?.request_ledger ? { ledger: r.request_ledger, wallet: r.request_wallet, at: r.requested_at } : null,
      wallet: r?.wallet || null, ledger: nfts.ledgerFor(r?.ledger), passkey: !!activeKey(rec.data), connected: walletOf(rec.data)?.address || null });
  }));
  app.post("/api/holder/nft/accept-link", wrap(async (req, res) => {
    const rec = await holderNft(req);
    if (!xaman.configured()) throw new Reject(404, "Xaman isn't set up on this site. Accept the offer in your wallet with its offer ID.");
    const row = (await nfts.listFor(pool, [rec.data.id])).find((x) => x.ledger === "xrpl");
    if (!row?.offerId) throw new Reject(409, "There's no NFT waiting for you to accept on the XRP Ledger yet.");
    try {
      res.json(await xaman.createPayload({ txjson: { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: row.offerId, Account: row.offerTo },
        instruction: "Accept the NFT for your assignment " + rec.data.id + ".", expireMinutes: 60,
        network: nfts.xrpl.network === "mainnet" ? "MAINNET" : "TESTNET" }));
    } catch (e) { throw new Reject(502, e.message); }
  }));

  // Units: the assignee adds the bond's token (an MPT) to the wallet they connected, in Xaman, so the
  // registry can send their units there. Once it's signed the registry syncs at once.
  app.post("/api/holder/units/add-token", wrap(async (req, res) => {
    const rec = await holderNft(req);
    if (nfts.model !== "units") throw new Reject(404, "This registry issues NFTs, not units.");
    if (!xaman.configured()) throw new Reject(404, "Xaman isn't set up on this site. Add the token in your wallet with its ID.");
    const wallet = walletOf(rec.data)?.address || (await pool.query("select wallet from xrpl_nft_refs where ref = $1 and (ledger is null or ledger = 'xrpl')", [rec.data.id])).rows[0]?.wallet;
    if (!wallet) throw new Reject(409, "Connect your wallet first.");
    const token = (await nfts.listFor(pool, [rec.bond])).find((x) => x.kind === "bond" && x.ledger === "xrpl" && x.tokenId);
    if (!token) throw new Reject(409, "The bond's token isn't on the XRP Ledger yet. Try again in a few minutes.");
    try {
      res.json(await xaman.createPayload({ txjson: { TransactionType: "MPTokenAuthorize", MPTokenIssuanceID: token.tokenId, Account: wallet },
        instruction: "Add the token for " + rec.bond + " to this wallet, so your units of " + rec.data.id + " can be sent to it.", expireMinutes: 60,
        network: String(process.env.XRPL_NFTS || "").trim().toLowerCase() === "mainnet" ? "MAINNET" : "TESTNET" }));
    } catch (e) { throw new Reject(502, e.message); }
  }));
  app.post("/api/holder/units/add-token/check", wrap(async (req, res) => {
    const rec = await holderNft(req);
    let r;
    try { r = await xaman.readPayload(String(req.body?.uuid || "")); } catch (e) { throw new Reject(502, e.message); }
    if (r.state === "signed" && r.type && r.type !== "MPTokenAuthorize") throw new Reject(409, "That Xaman request was for something else.");
    if (r.state === "signed") { await nfts.requestSync(pool, rec.bond); nfts.syncBond(rec.bond)?.catch?.((e) => console.error("Units: syncing", rec.bond, "-", e.message)); }
    res.json({ state: r.state });
  }));

  async function unitsToml() {
    const a = await tokens.stellarAccounts();
    if (!a?.issuer) return null;
    const s = (v) => JSON.stringify(String(v));
    return ["# Bond Interest Registry: units of registered bonds, one per dollar. The register follows who holds them.",
      `NETWORK_PASSPHRASE=${s(process.env.STELLAR_NFTS === "mainnet" ? "Public Global Stellar Network ; September 2015" : "Test SDF Network ; September 2015")}`,
      `ACCOUNTS=[${s(a.issuer)}]`, "", "[DOCUMENTATION]", `ORG_NAME="Bond Interest Registry"`, `ORG_URL=${s(ASSIGNEE_SITE || PUBLIC_URL)}`, "",
      await tokens.tomlCurrencies(pool)].join("\n");
  }
  // Stellar wallets find each token's name and image here, through the issuing account's home domain.
  app.get("/.well-known/stellar.toml", wrap(async (req, res) => {
    const t = !nfts.ledgers.includes("stellar") ? null : nfts.model === "units" ? await unitsToml() : await nfts.stellar.toml(pool);
    if (!t) throw new Reject(404, "This registry issues no Stellar tokens.");
    res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "public, max-age=300").type("text/plain").send(t);
  }));
  // An NFT's metadata (its URI on the ledger points here): what wallets and explorers show for it.
  app.get("/api/nft/:ref", wrap(async (req, res) => {
    const ref = String(req.params.ref || "").toUpperCase();
    const pub = (await pool.query(`select b.id, b.data, i.legal_name from bonds b join issuers i on i.id = b.issuer_id
      where b.id = (select coalesce((select bond from assignments where id = $1), $1)) and i.status = any($2)`, [ref, PUBLIC_STATUSES])).rows[0];
    const rec = pub && (await pool.query("select data from assignments where id = $1", [ref])).rows[0]?.data;
    const m = pub && await nfts.metadata(pool, ref, req.query.amount, { bond: pub.data, record: rec ? { bond: rec.bond } : null, issuer: pub.legal_name });
    if (!m) throw new Reject(404, "No NFT on the register matches that.");
    res.set("Cache-Control", "public, max-age=300").set("Access-Control-Allow-Origin", "*").json(m);
  }));
  // Anyone can confirm an extract number: which record, when, and its contents' SHA-256. Never the contents.
  app.get("/api/extract/:id", wrap(async (req, res) => {
    const c = await extract.confirm(pool, req.params.id);
    if (!c) throw new Reject(404, "The register made no extract with that number.");
    res.json(c);
  }));
  const b64 = (v) => (typeof v === "string" && /^[A-Za-z0-9+/=_-]{16,}$/.test(v) ? v : (() => { throw new Reject(400, "A key or signature is missing."); })());
  app.post("/api/holder/canton/onboard/start", cantonCall((rec, b) => canton.onboardStart(pool, rec,
    { recoverySpki: b64(b.recoverySpki), deviceSpki: b64(b.deviceSpki), deviceLabel: String(b.deviceLabel || "").slice(0, 60) })));
  app.post("/api/holder/canton/onboard/allocate", cantonCall((rec, b) => canton.onboardAllocate(pool, rec, { recoverySignature: b64(b.recoverySignature) })));
  app.post("/api/holder/canton/onboard/finish", cantonCall((rec, b) => canton.onboardFinish(pool, rec, { signatures: b.signatures || [] })));
  app.post("/api/holder/canton/act/prepare", cantonCall((rec, b) => canton.prepareAct(pool, rec, { kind: String(b.kind || ""), child: b.child ? String(b.child) : null })));
  app.post("/api/holder/canton/act/execute", cantonCall((rec, b) => canton.executeAct(pool, rec, { signature: b64(b.signature), signedBy: String(b.signedBy || "") })));
  app.post("/api/holder/canton/keys/start", cantonCall((rec, b) => canton.keysStart(pool, rec,
    { mode: b.mode, newSpki: b64(b.newSpki), label: String(b.label || "").slice(0, 60) })));
  app.post("/api/holder/canton/keys/finish", cantonCall((rec, b) => canton.keysFinish(pool, rec, { signatures: b.signatures || [] })));
}

/* ======================= accounts (issuer and platform consoles) ======================= */

const escHtml = (v) => String(v).replace(/[&<>"']/g, (ch) => "&#" + ch.charCodeAt(0) + ";");
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || "");
const cleanEmail = (e) => String(e || "").trim().toLowerCase();
function checkPassword(pw) {
  if (String(pw || "").length < 10) throw new Reject(400, "Use a password of at least 10 characters.");
}
const newCode = () => crypto.randomBytes(12).toString("base64url").toUpperCase().replace(/[^A-Z0-9]/g, "")
  .slice(0, 12).padEnd(12, "7").match(/.{4}/g).join("-");
const stampNow = () => {
  const d = new Date();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) + " " +
    String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
};

async function createUser(c, { email, name, password, isAdmin = false, platformRole = null }) {
  if (!validEmail(email)) throw new Reject(400, "Enter a valid email address.");
  if (!String(name || "").trim()) throw new Reject(400, "Enter your name.");
  checkPassword(password);
  const taken = await c.query("select 1 from users where email = $1", [email]);
  if (taken.rows.length) throw new Reject(409, "An account with that email already exists. Sign in instead.");
  const id = newId("usr"), salt = crypto.randomBytes(16).toString("hex");
  await c.query(
    "insert into users (id, email, name, pw_salt, pw_hash, is_admin, platform_role) values ($1, $2, $3, $4, $5, $6, $7)",
    [id, email, String(name).trim(), salt, await hashPassword(password, salt), isAdmin, platformRole]);
  return id;
}

if (APP !== "holder") {
  const COOKIE = APP === "platform" ? "platform_session" : "registrar_session";

  // Cross-site POSTs are refused outright, on top of the SameSite cookie.
  app.use("/api", (req, res, next) => {
    if (req.method === "GET") return next();
    const origin = req.headers.origin;
    if (origin) {
      try { if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: "Cross-site request refused." }); }
      catch { return res.status(403).json({ error: "Cross-site request refused." }); }
    }
    next();
  });

  const readCookie = (req) => {
    const m = (req.headers.cookie || "").split(/;\s*/).find((p) => p.startsWith(COOKIE + "="));
    return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : null;
  };
  const setCookie = (req, res, token, maxAge) => {
    const secure = req.secure ? "; Secure" : "";
    res.set("Set-Cookie", `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  };

  var startSession = async (req, res, c, userId) => {
    const token = crypto.randomBytes(32).toString("base64url");
    await c.query("insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + $3::interval)",
      [sha256(token), userId, SESSION_DAYS + " days"]);
    setCookie(req, res, token, SESSION_DAYS * 86400);
  };

  var currentUser = async (req) => {
    const token = readCookie(req);
    if (!token) return null;
    const r = await pool.query(
      `select u.id, u.email, u.name, u.is_admin, u.platform_role from sessions s join users u on u.id = s.user_id
       where s.token_hash = $1 and s.expires_at > now()`, [sha256(token)]);
    return r.rows[0] || null;
  };

  var needUser = async (req) => {
    const u = await currentUser(req);
    if (!u) throw new Reject(401, "Please sign in.");
    return u;
  };

  app.post("/api/auth/login", wrap(async (req, res) => {
    if (limited("login:" + req.ip)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const email = cleanEmail(req.body?.email);
    const u = (await pool.query("select * from users where email = $1", [email])).rows[0];
    // Same work and same answer whether or not the account exists.
    const salt = u?.pw_salt || "0".repeat(32);
    const h = await hashPassword(req.body?.password || "", salt);
    if (!u || !sameHex(h, u.pw_hash)) throw new Reject(401, "That email and password don't match.");
    if (APP === "platform" && !u.is_admin) throw new Reject(403, "This account isn't platform staff. Issuers sign in on the issuer console.");
    await tx((c) => startSession(req, res, c, u.id));
    res.json({ ok: true });
  }));

  app.post("/api/auth/logout", wrap(async (req, res) => {
    const token = readCookie(req);
    if (token) await pool.query("delete from sessions where token_hash = $1", [sha256(token)]);
    setCookie(req, res, "", 0);
    res.json({ ok: true });
  }));

  // Forgot password. The answer is the same whether or not the account exists.
  app.post("/api/auth/forgot", wrap(async (req, res) => {
    if (limited("forgot:" + req.ip, 5)) throw new Reject(429, "Too many requests. Wait a minute and try again.");
    if (!RESEND_API_KEY) throw new Reject(503, "Password reset by email isn't set up yet. Contact the platform owner.");
    const email = cleanEmail(req.body?.email);
    if (!validEmail(email)) throw new Reject(400, "Enter a valid email address.");
    const u = (await pool.query("select id, email, name, is_admin from users where email = $1", [email])).rows[0];
    const eligible = u && (APP !== "platform" || u.is_admin);
    // One email a minute per account, so the form can't be used to flood an inbox.
    const recent = eligible && (await pool.query(
      "select 1 from password_resets where user_id = $1 and created_at > now() - interval '1 minute'", [u.id])).rows.length;
    if (eligible && !recent) {
      const token = crypto.randomBytes(32).toString("base64url");
      await tx(async (c) => {
        await c.query("delete from password_resets where user_id = $1 and used_at is null", [u.id]);
        await c.query("insert into password_resets (token_hash, user_id, app, expires_at) values ($1, $2, $3, now() + $4::interval)",
          [sha256(token), u.id, APP, RESET_MINUTES + " minutes"]);
      });
      const link = PUBLIC_URL + "/?reset=" + token;
      const where = APP === "platform" ? "the platform console" : "the issuer console";
      try {
        const r = await fetch(RESEND_URL, {
          method: "POST",
          headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: MAIL_FROM, to: [u.email], subject: "Reset your Bond Registry password",
            text: `Hello ${u.name},\n\nSomeone asked to reset the password for ${u.email} on ${where}. ` +
              `To choose a new one, open this link within ${RESET_MINUTES} minutes:\n\n${link}\n\n` +
              `If it wasn't you, ignore this email; your password stays the same.`,
            html: `<p>Hello ${escHtml(u.name)},</p><p>Someone asked to reset the password for ${escHtml(u.email)} on ${where}. ` +
              `To choose a new one, open this link within ${RESET_MINUTES} minutes:</p>` +
              `<p><a href="${escHtml(link)}">Reset your password</a></p>` +
              `<p>If it wasn't you, ignore this email; your password stays the same.</p>`,
          }),
        });
        if (!r.ok) console.error("Password reset email failed:", r.status, await r.text().catch(() => ""));
      } catch (e) { console.error("Password reset email failed:", e.message); }
    }
    res.json({ ok: true });
  }));

  app.post("/api/auth/reset", wrap(async (req, res) => {
    if (limited("reset:" + req.ip, 10)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const token = String(req.body?.token || "");
    checkPassword(req.body?.password);
    await tx(async (c) => {
      const r = (await c.query(
        "select user_id, app from password_resets where token_hash = $1 and used_at is null and expires_at > now() for update",
        [sha256(token)])).rows[0];
      if (!r || r.app !== APP) throw new Reject(400, "This reset link has expired or was already used. Ask for a new one.");
      const salt = crypto.randomBytes(16).toString("hex");
      await c.query("update users set pw_salt = $2, pw_hash = $3 where id = $1",
        [r.user_id, salt, await hashPassword(req.body.password, salt)]);
      await c.query("update password_resets set used_at = now() where token_hash = $1", [sha256(token)]);
      await c.query("delete from password_resets where user_id = $1 and used_at is null", [r.user_id]);
      // Every session on the old password ends, on both consoles.
      await c.query("delete from sessions where user_id = $1", [r.user_id]);
    });
    res.json({ ok: true });
  }));
}

/* ======================= issuer console ======================= */

if (APP === "issuer") {
  // The caller's membership in the issuer named by the request; refuses if there is none.
  async function membership(req, issuerId) {
    const u = await needUser(req);
    const r = await pool.query(
      `select m.role, i.id, i.code, i.legal_name, i.status, i.trusted, i.contact_email from memberships m join issuers i on i.id = m.issuer_id
       where m.user_id = $1 and m.issuer_id = $2`, [u.id, issuerId]);
    if (!r.rows[0]) throw new Reject(403, "You don't have access to this issuer.");
    return { user: u, ...r.rows[0] };
  }

  function checkIssuer(body) {
    const code = String(body?.issuerCode || "").trim().toUpperCase();
    const legalName = String(body?.legalName || "").trim();
    if (!/^[A-Z0-9]{3,6}$/.test(code)) throw new Reject(400, "Use 3 to 6 letters or digits for the issuer code.");
    if (RESERVED_CODES.includes(code)) throw new Reject(400, code + " is reserved. Choose another issuer code.");
    if (legalName.length < 2) throw new Reject(400, "Enter the issuer's legal name.");
    return { code, legalName };
  }
  async function codeFree(c, code) {
    if ((await c.query("select 1 from issuers where code = $1", [code])).rows.length)
      throw new Reject(409, "The issuer code " + code + " is taken. Choose another.");
  }
  // The platform owner's issuers are approved on creation and register live bonds; anyone else's wait for review.
  async function createIssuer(c, { code, legalName }, user) {
    const trusted = user.platform_role === "owner";
    const issuerId = newId("iss");
    await c.query(
      `insert into issuers (id, code, legal_name, status, trusted, reviewed_at, reviewed_by)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [issuerId, code, legalName, trusted ? "approved" : "pending", trusted, trusted ? new Date() : null, trusted ? user.id : null]);
    await c.query("insert into memberships (user_id, issuer_id, role) values ($1, $2, 'owner')", [user.id, issuerId]);
    await bump(c); // the platform's review queue should see a new application
    return { id: issuerId, trusted };
  }

  // A signed-in person starts another issuer without a new account.
  app.post("/api/issuers", wrap(async (req, res) => {
    const u = await needUser(req);
    const issuer = checkIssuer(req.body);
    const out = await tx(async (c) => {
      await codeFree(c, issuer.code);
      return createIssuer(c, issuer, u);
    });
    res.json(out);
  }));

  app.get("/api/auth/me", wrap(async (req, res) => {
    const u = await currentUser(req);
    if (!u) return res.json({ user: null, issuers: [], wallets: walletOptions() });
    const iss = await pool.query(
      `select i.id, i.code, i.legal_name, i.status, i.contact_email, m.role from memberships m join issuers i on i.id = m.issuer_id
       where m.user_id = $1 order by i.code`, [u.id]);
    res.json({
      wallets: walletOptions(),
      user: { id: u.id, email: u.email, name: u.name, platformOwner: u.platform_role === "owner" },
      issuers: iss.rows.map((i) => ({ id: i.id, code: i.code, legalName: i.legal_name, status: i.status, role: i.role, contactEmail: i.contact_email || null })),
    });
  }));

  // A new issuer applies (pending until the platform approves it), or a teammate joins with an invite code.
  app.post("/api/auth/signup", wrap(async (req, res) => {
    if (limited("signup:" + req.ip, 10)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const { name, password, inviteCode } = req.body || {};
    const email = cleanEmail(req.body?.email);
    await tx(async (c) => {
      if (inviteCode) {
        const inv = (await c.query(
          "select * from invites where code_hash = $1 and kind = 'issuer' for update", [sha256(normKey(inviteCode))])).rows[0];
        if (!inv || inv.used_by || new Date(inv.expires_at) < new Date())
          throw new Reject(400, "That invite code isn't valid. Ask your issuer's owner for a new one.");
        const id = await createUser(c, { email, name, password });
        await c.query("insert into memberships (user_id, issuer_id, role) values ($1, $2, 'member')", [id, inv.issuer_id]);
        await c.query("update invites set used_by = $1 where code_hash = $2", [id, inv.code_hash]);
        await startSession(req, res, c, id);
        return;
      }
      const issuer = checkIssuer(req.body);
      await codeFree(c, issuer.code);
      const id = await createUser(c, { email, name, password });
      await createIssuer(c, issuer, { id, platform_role: null });
      await startSession(req, res, c, id);
    });
    res.json({ ok: true });
  }));

  /* ---- wallet sign-in: Xaman (XRP), Stellar (XLM) and Hedera (HBAR) ---- */

  // An issuer user connects wallets while signed in; after that, any of them signs in instead of
  // the password. Xaman approves a SignIn request (scanned as a QR code); a Stellar or Hedera
  // wallet signs a one-time challenge written here (server/wallets.js). Each request is tied to
  // the browser that asked for it (by a cookie) and used once. One account per wallet.
  const XCOOKIE = "registrar_wallet";
  const WALLET_APPROVE_MINUTES = 5, WALLET_USE_MINUTES = 10;
  // Wallet requests started per IP per minute.
  const WALLET_RATE = Number(process.env.WALLET_REQUESTS_PER_MINUTE) || 20;
  const NETWORKS = ["xrpl", "stellar", "hedera"];
  const NETWORK_NAME = { xrpl: "Xaman", stellar: "Stellar wallet", hedera: "Hedera wallet" };
  const walletCookie = (req) => {
    const m = (req.headers.cookie || "").split(/;\s*/).find((p) => p.startsWith(XCOOKIE + "="));
    return m ? decodeURIComponent(m.slice(XCOOKIE.length + 1)) : null;
  };
  const setWalletCookie = (req, res, value, maxAge) =>
    res.append("Set-Cookie", `${XCOOKIE}=${encodeURIComponent(value)}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? "; Secure" : ""}`);
  const walletFail = (e) => {
    if (e instanceof xaman.XamanError || e instanceof wallets.WalletError) throw new Reject(502, e.message);
    throw e;
  };
  // What the browser needs to start a wallet: which networks are on, and Hedera's WalletConnect project.
  // Stellar and Hedera sign-in are set aside for now: on only when EXTRA_WALLETS names them ("stellar,hedera").
  const EXTRA_WALLETS = String(process.env.EXTRA_WALLETS || "").toLowerCase().split(",").map((x) => x.trim());
  const walletOptions = () => ({
    xaman: xaman.configured(),
    stellar: EXTRA_WALLETS.includes("stellar") ? { network: wallets.STELLAR.name, passphrase: wallets.STELLAR.passphrase } : null,
    hedera: EXTRA_WALLETS.includes("hedera") && process.env.WALLETCONNECT_PROJECT_ID ? { network: wallets.HEDERA.name, chain: wallets.HEDERA.chain, projectId: process.env.WALLETCONNECT_PROJECT_ID } : null,
  });

  // This browser's open request, unused and unexpired.
  async function ownWalletRequest(req, id) {
    if (!id || walletCookie(req) !== id) return null;
    return (await pool.query("select * from wallet_requests where id = $1 and used_at is null and expires_at > now()", [id])).rows[0] || null;
  }
  const EXPIRED = { state: "failed", error: "This request has expired. Start again." };

  // Where a Xaman request stands.
  async function readXamanRequest(req, id) {
    const r = await ownWalletRequest(req, id);
    if (!r || r.network !== "xrpl") return EXPIRED;
    let x;
    try { x = await xaman.readSignIn(r.xaman_uuid); } catch (e) {
      if (e instanceof xaman.XamanError) return { state: "failed", error: e.message };
      throw e;
    }
    if (x.state === "pending") return { state: "pending" };
    if (x.state !== "signed") return { state: "failed", error: x.state === "expired" ? "The request expired in Xaman. Start again." : "The request was declined in Xaman." };
    if (x.identifier !== r.id) return { state: "failed", error: "Xaman returned a different request. Start again." };
    return { state: "signed", address: x.account, request: r };
  }

  // A proven wallet: signs in with it, or connects it to the signed-in user. Uses the request once.
  async function completeWallet(req, res, request, address) {
    const network = request.network;
    const spend = (c) => c.query("update wallet_requests set used_at = now(), address = $2 where id = $1 and used_at is null returning id", [request.id, address])
      .then((r) => r.rows.length > 0);
    if (request.purpose === "sign_in") {
      const out = await tx(async (c) => {
        if (!(await spend(c))) throw new Reject(400, "This request was already used. Start again.");
        const u = (await c.query(
          "select u.id from user_wallets w join users u on u.id = w.user_id where w.network = $1 and w.address = $2 and w.removed_at is null",
          [network, address])).rows[0];
        if (!u) return null;
        await startSession(req, res, c, u.id);
        return u;
      });
      setWalletCookie(req, res, "", 0);
      if (!out) throw new Reject(403, "This " + NETWORK_NAME[network] + " isn't connected to a Registrar account. Sign in another way, then connect it in the Wallets tab.");
      console.log(`[wallet] ${out.id} signed in with ${network} ${address}`);
      return { ok: true };
    }
    const u = await needUser(req);
    if (request.user_id !== u.id) throw new Reject(400, EXPIRED.error);
    const kyc = network === "xrpl" ? await xaman.kycApproved(address) : null;
    await tx(async (c) => {
      const existing = (await c.query("select user_id from user_wallets where network = $1 and address = $2 and removed_at is null for update",
        [network, address])).rows[0];
      if (existing && existing.user_id !== u.id) throw new Reject(409, "This " + NETWORK_NAME[network] + " is already connected to another Registrar account.");
      if (!(await spend(c))) throw new Reject(400, "This request was already used. Start again.");
      if (!existing) await c.query("insert into user_wallets (id, user_id, network, address, kyc_approved) values ($1, $2, $3, $4, $5)",
        [newId("uwl"), u.id, network, address, kyc]);
    });
    setWalletCookie(req, res, "", 0);
    console.log(`[wallet] ${u.id} connected ${network} ${address}`);
    return { ok: true, address };
  }

  // Xaman: a SignIn request to scan, checked until approved.
  app.post("/api/auth/xaman/start", wrap(async (req, res) => {
    if (limited("wallet:" + req.ip, WALLET_RATE)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const purpose = req.body?.purpose === "connect" ? "connect" : "sign_in";
    const u = purpose === "connect" ? await needUser(req) : null;
    if (!xaman.configured()) throw new Reject(503, "Xaman isn't set up on this site yet.");
    const id = newId("xrq");
    const r = await xaman.createSignIn({
      identifier: id,
      instruction: purpose === "connect" ? "Connect this account to your Registrar sign-in." : "Sign in to the Registrar.",
      returnUrl: PUBLIC_URL + "/",
      expireMinutes: WALLET_APPROVE_MINUTES,
    }).catch(walletFail);
    await pool.query("insert into wallet_requests (id, network, xaman_uuid, purpose, user_id, expires_at) values ($1, 'xrpl', $2, $3, $4, now() + $5::interval)",
      [id, r.uuid, purpose, u?.id ?? null, WALLET_USE_MINUTES + " minutes"]);
    setWalletCookie(req, res, id, WALLET_USE_MINUTES * 60);
    res.json({ id, link: r.link, qr: r.qrPng });
  }));

  app.post("/api/auth/xaman/check", wrap(async (req, res) => {
    const r = await readXamanRequest(req, String(req.body?.id || ""));
    res.json(r.state === "signed" ? { state: "signed" } : r);
  }));

  app.post("/api/auth/xaman/finish", wrap(async (req, res) => {
    const r = await readXamanRequest(req, String(req.body?.id || ""));
    if (r.state === "pending") throw new Reject(409, "Approve the request in Xaman first.");
    if (r.state === "failed") throw new Reject(400, r.error);
    res.json(await completeWallet(req, res, r.request, r.address));
  }));

  // Stellar or Hedera: the challenge for this wallet to sign…
  app.post("/api/auth/wallet/challenge", wrap(async (req, res) => {
    if (limited("wallet:" + req.ip, WALLET_RATE)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const purpose = req.body?.purpose === "connect" ? "connect" : "sign_in";
    const network = String(req.body?.network || "");
    const address = String(req.body?.address || "").trim();
    if (!["stellar", "hedera"].includes(network)) throw new Reject(400, "Choose Stellar or Hedera.");
    if (!EXTRA_WALLETS.includes(network)) throw new Reject(404, "Sign-in with " + (network === "stellar" ? "Stellar" : "Hedera") + " wallets is off on this site. Use Xaman.");
    if (network === "hedera" && !process.env.WALLETCONNECT_PROJECT_ID) throw new Reject(503, "Hedera wallets aren't set up on this site yet.");
    const u = purpose === "connect" ? await needUser(req) : null;
    const id = newId("wrq");
    let message;
    try {
      message = network === "stellar"
        ? wallets.stellarChallenge(address, id, WALLET_APPROVE_MINUTES)
        : wallets.hederaChallenge(address, { site: new URL(PUBLIC_URL).host, nonce: id, minutes: WALLET_APPROVE_MINUTES });
    } catch (e) {
      if (e instanceof wallets.WalletError) throw new Reject(400, e.message);
      throw e;
    }
    await pool.query(
      `insert into wallet_requests (id, network, purpose, user_id, address, message, expires_at)
       values ($1, $2, $3, $4, $5, $6, now() + $7::interval)`,
      [id, network, purpose, u?.id ?? null, address, message, WALLET_APPROVE_MINUTES + " minutes"]);
    setWalletCookie(req, res, id, WALLET_APPROVE_MINUTES * 60);
    res.json({ id, sign: message });
  }));

  // …and its signature, checked against the wallet's own key.
  app.post("/api/auth/wallet/prove", wrap(async (req, res) => {
    if (limited("wallet-prove:" + req.ip, WALLET_RATE)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const r = await ownWalletRequest(req, String(req.body?.id || ""));
    if (!r || !["stellar", "hedera"].includes(r.network) || !r.message || !r.address) throw new Reject(400, EXPIRED.error);
    const signature = String(req.body?.signature || "");
    if (!signature || signature.length > 20_000) throw new Reject(400, "Your wallet didn't send a signature. Start again.");
    let ok;
    if (r.network === "stellar") ok = wallets.stellarSigned(r.address, r.message, signature);
    else ok = wallets.hederaSigned(await wallets.hederaKey(r.address).catch(walletFail), r.message, signature);
    if (!ok) throw new Reject(400, "That signature doesn't match the wallet. Start again, and sign with the wallet you chose.");
    res.json(await completeWallet(req, res, r, r.address));
  }));

  // The signed-in person's name, as it appears on mailing packets ("Sent by <name> for <issuer>") and in history.
  app.post("/api/auth/name", wrap(async (req, res) => {
    const u = await needUser(req);
    const name = String(req.body?.name || "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 120) throw new Reject(400, "Enter your name as it should appear on mailings (2 to 120 characters).");
    await pool.query("update users set name = $2 where id = $1", [u.id, name]);
    res.json({ ok: true, name });
  }));

  app.get("/api/auth/wallets", wrap(async (req, res) => {
    const u = await needUser(req);
    const w = await pool.query("select id, network, address, kyc_approved, added_at from user_wallets where user_id = $1 and removed_at is null order by added_at", [u.id]);
    res.json({ ...walletOptions(), wallets: w.rows.map((x) => ({ id: x.id, network: x.network, address: x.address, kycApproved: x.kyc_approved, addedAt: x.added_at })) });
  }));

  app.post("/api/auth/wallets/remove", wrap(async (req, res) => {
    const u = await needUser(req);
    const r = await pool.query("update user_wallets set removed_at = now() where id = $1 and user_id = $2 and removed_at is null returning network, address",
      [String(req.body?.id || ""), u.id]);
    if (!r.rows.length) throw new Reject(404, "That wallet isn't connected to your account.");
    console.log(`[wallet] ${u.id} disconnected ${r.rows[0].network} ${r.rows[0].address}`);
    res.json({ ok: true });
  }));

  /* ---- team ---- */

  app.get("/api/team", wrap(async (req, res) => {
    const m = await membership(req, req.query.issuer);
    const r = await pool.query(
      `select u.name, u.email, m.role, m.created_at from memberships m join users u on u.id = m.user_id
       where m.issuer_id = $1 order by m.created_at`, [m.id]);
    res.json({ members: r.rows.map((x) => ({ name: x.name, email: x.email, role: x.role })) });
  }));

  // The code is shown once; only its hash is kept.
  app.post("/api/team/invite", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.role !== "owner") throw new Reject(403, "Only the issuer's owner can invite teammates.");
    const code = newCode();
    await pool.query(
      "insert into invites (code_hash, issuer_id, created_by, expires_at, kind) values ($1, $2, $3, now() + $4::interval, 'issuer')",
      [sha256(normKey(code)), m.id, m.user.id, INVITE_DAYS + " days"]);
    res.json({ code, expiresInDays: INVITE_DAYS });
  }));

  // The issuer's legal name: by its owner. Shown on mailing packets, extracts and the token's details;
  // each of its bonds' history records the change.
  app.post("/api/issuer/legal-name", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.role !== "owner") throw new Reject(403, "Only the issuer's owner can change its legal name.");
    const name = String(req.body?.legalName || "").replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 200) throw new Reject(400, "Enter the issuer's legal name (2 to 200 characters).");
    if (name === m.legal_name) return res.json({ ok: true, legalName: name });
    await tx(async (c) => {
      await c.query("update issuers set legal_name = $2 where id = $1", [m.id, name]);
      const bonds = (await c.query("select id from bonds where issuer_id = $1", [m.id])).rows;
      for (const b of bonds)
        await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), b.id, null,
          { bond: b.id, id: "—", t: stampNow(), ev: "IssuerRenamed", actor: m.user.name, ref: m.legal_name + " → " + name }]);
      await bump(c);
    });
    res.json({ ok: true, legalName: name });
  }));

  // The issuer's contact email: by its owner. Printed on every mailing packet for questions, and
  // public with the issuer's name, so assignors print it on the packets for their assign-outs too.
  app.post("/api/issuer/contact-email", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.role !== "owner") throw new Reject(403, "Only the issuer's owner can change its contact email.");
    const email = String(req.body?.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new Reject(400, "Enter an email address, like questions@example.com.");
    await tx(async (c) => {
      await c.query("update issuers set contact_email = $2 where id = $1", [m.id, email]);
      await bump(c);
    });
    res.json({ ok: true, contactEmail: email });
  }));

  /* ---- the ledger, signed by the issuer in Xaman ---- */

  const ledgerTag = (what) => crypto.createHmac("sha256", sha256("issuer-ledger:" + PEPPER + process.env.DATABASE_URL)).update("ledger|" + what).digest("hex").slice(0, 24);
  const needUnitsByIssuer = () => {
    if (!tokens.enabled || tokens.signer !== "issuer") throw new Reject(404, "The issuer doesn't sign ledger transactions on this registry.");
    if (!xaman.configured()) throw new Reject(404, "Xaman isn't set up on this site yet.");
  };
  // The issuer's wallet, the transactions waiting for its approval, and its spare XRP.
  app.post("/api/issuer/ledger", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (!tokens.enabled || tokens.signer !== "issuer") return res.json({ signer: tokens.enabled ? tokens.signer : null });
    const account = (await pool.query("select xrpl_account from issuers where id = $1", [m.id])).rows[0]?.xrpl_account || null;
    res.json({ signer: "issuer", network: tokens.ledgers.includes("xrpl") ? (await tokens.info()).ledgers.xrpl?.network : null, account,
      funds: await tokens.issuerFunds(pool, account), waiting: await tokens.waitingFor(pool, m.id), canSet: m.role === "owner", xaman: xaman.configured() });
  }));
  // Choosing the issuing wallet: the owner signs in with it in Xaman, which proves it's theirs.
  app.post("/api/issuer/ledger/wallet/start", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.role !== "owner") throw new Reject(403, "Only the issuer's owner can choose its wallet.");
    needUnitsByIssuer();
    try {
      const r = await xaman.createSignIn({ identifier: ledgerTag(m.id) + "." + crypto.randomBytes(4).toString("hex"),
        instruction: "Bond Interest Registry: use this wallet to issue " + m.legal_name + "'s bond tokens. You'll approve each transaction in Xaman.", expireMinutes: 10 });
      res.json({ uuid: r.uuid, link: r.link, qrPng: r.qrPng });
    } catch (e) { throw new Reject(502, e.message); }
  }));
  app.post("/api/issuer/ledger/wallet/finish", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.role !== "owner") throw new Reject(403, "Only the issuer's owner can choose its wallet.");
    needUnitsByIssuer();
    let r;
    try { r = await xaman.readSignIn(String(req.body?.uuid || "")); } catch (e) { throw new Reject(502, e.message); }
    if (r.state === "pending") return res.json({ state: "pending" });
    if (r.state !== "signed") return res.json({ state: r.state });
    if (String(r.identifier || "").split(".")[0] !== ledgerTag(m.id)) throw new Reject(409, "That Xaman request was for something else. Start again.");
    const fresh = await pool.query("insert into holder_approvals (uuid) values ($1) on conflict do nothing", [String(req.body.uuid)]);
    if (!fresh.rowCount) throw new Reject(409, "That Xaman request has already been used. Start again.");
    const bondIds = await tx(async (c) => {
      await c.query("update issuers set xrpl_account = $2 where id = $1", [m.id, r.account]);
      const ids = (await c.query("select id from bonds where issuer_id = $1", [m.id])).rows.map((x) => x.id);
      for (const id of ids) {
        await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, null, $3)", [crypto.randomUUID(), id,
          { bond: id, id: null, t: stampNow(), ev: "IssuingWalletSet", actor: "ISSUER", ref: "XRP Ledger " + r.account }]);
        await tokens.requestSync(c, id);
      }
      await bump(c);
      return ids;
    });
    for (const id of bondIds) tokens.syncBond(id).catch((e) => console.error("Tokens: syncing", id, "-", e.message));
    res.json({ state: "signed", account: r.account });
  }));
  // One waiting transaction, sent to the issuer's Xaman; and whether it's been approved.
  app.post("/api/issuer/ledger/ask", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    if (m.status !== "approved") throw new Reject(403, "This issuer can't change anything right now.");
    needUnitsByIssuer();
    try { res.json(await tokens.askIssuer(pool, m.id, String(req.body?.id || ""))); }
    catch (e) { throw new Reject(e.status || 502, e.message); }
  }));
  app.post("/api/issuer/ledger/answer", wrap(async (req, res) => {
    const m = await membership(req, req.body?.issuer);
    needUnitsByIssuer();
    try { res.json(await tokens.issuerAnswer(pool, m.id, String(req.body?.id || ""))); }
    catch (e) { throw new Reject(e.status || 502, e.message); }
  }));

  /* ---- the register, scoped to one issuer ---- */

  app.get("/api/state", wrap(async (req, res) => {
    const m = await membership(req, req.query.issuer);
    const v = await version(pool);
    if (req.query.since && Number(req.query.since) === v) return res.json({ version: v, unchanged: true });
    const state = await readState("b.issuer_id = $1", [m.id]);
    res.json({ version: v, ...state, issuer: { id: m.id, code: m.code, legalName: m.legal_name, status: m.status, role: m.role, trusted: m.trusted, signedInAs: m.user.name, contactEmail: m.contact_email || null } });
  }));

  app.post("/api/commit", wrap(async (req, res) => {
    const { issuer, base, bonds = [], reg = [], events = [] } = req.body || {};
    const m = await membership(req, issuer);
    let newlyIssued = [];
    if (m.status === "suspended") throw new Reject(403, "This issuer is suspended. Contact the platform.");
    if (m.status !== "approved") throw new Reject(403, "You can register bonds once the platform approves your issuer account.");
    const nv = await tx(async (c) => {
      const review = new Map((await c.query("select id, review from bonds where issuer_id = $1", [m.id])).rows
        .map((r) => [r.id, r.review]));
      for (const b of bonds) {
        if (!String(b.id).startsWith(m.code + "-")) throw new Reject(403, "Bond IDs must start with " + m.code + "-.");
        const owner = (await c.query("select issuer_id, data, review from bonds where id = $1", [b.id])).rows[0];
        if (owner && owner.issuer_id !== m.id) throw new Reject(403, "That bond belongs to another issuer.");
        if (owner?.review === "rejected") throw new Reject(422, b.id + " was not approved by the platform and can't be changed.");
        if (!Number.isInteger(b.total) || b.total <= 0) throw new Reject(400, "A bond needs a whole number of units.");
        // What was anchored stays fixed: the total and the instrument's hash. The UCC-1 and master
        // agreement can be added or corrected until the bond is approved, then they are fixed too.
        if (owner && ["total", "instrumentHash"].some((k) => owner.data[k] !== b[k]))
          throw new Reject(422, b.id + " was registered with a fixed total and instrument hash; they can't change.");
        // An approved bond registered before UCC-1s were recorded may add one, once.
        if (owner?.review === "approved" && ucc1Complete(owner.data) && !sameUcc1(owner.data.ucc1, b.ucc1))
          throw new Reject(422, b.id + " is approved, so its UCC-1 is fixed.");
        if (owner?.review === "approved" && (owner.data.masterHash || null) !== (b.masterHash || null))
          throw new Reject(422, b.id + " is approved, so its master agreement is fixed.");
        if (b.ucc1 && !ucc1Complete(b)) throw new Reject(400, "Enter the UCC-1's filing number, office, date and filed copy.");
        checkPrior(b, owner?.data);
        if (m.trusted && ucc1Complete(b) && (!owner || owner.review === "pending")) review.set(b.id, "approved");
        else if (!owner) review.set(b.id, "pending");
      }
      const clean = [];
      for (const raw of reg) {
        const a = cleanRecord(raw);
        if (!review.has(a.bond)) throw new Reject(403, "That record belongs to another issuer.");
        if (review.get(a.bond) !== "approved") throw new Reject(403, "Assignments open once the platform approves " + a.bond + ".");
        const before = (await c.query("select bond, data from assignments where id = $1", [a.id])).rows[0];
        if (before && before.bond !== a.bond) throw new Reject(403, "A record can't move to another bond.");
        needsDocument(before, a);
        const b4 = before?.data;
        if (b4) {
          // Locks are the assignee's; a claimed pledge, its lender's. The issuer can't lift or change either.
          if (b4.status === "Locked" && (a.status !== "Locked" || LOCK_FIELDS.some((k) => (a[k] ?? null) !== (b4[k] ?? null))))
            throw new Reject(403, a.id + " is locked by its assignee; " + (claimed(b4) ? "only its lender can release the pledge." : "only they can unlock it."));
          if (b4.status !== "Locked" && a.status === "Locked") throw new Reject(403, "Only the assignee can lock " + a.id + ".");
          // An assignment in effect is replaced only with its assignee's consent: the issuer proposes.
          if (b4.status === "Accepted" && a.status === "Superseded")
            throw new Reject(403, a.id + " is in effect: propose the replacement, and it takes effect when its assignee consents.");
          // The assignee's answer is theirs.
          for (const k of ["replacementAnswer", "replacementAnsweredOn", "unlockedOn", "unlockedBy", "releasedOn", "pledgeTo", "pledgeContact"])
            if (b4[k] !== undefined) a[k] = b4[k]; else delete a[k];
          checkReplacement(a, b4);
        } else if (a.replacement) throw new Reject(400, "A new record can't carry a replacement proposal.");
        // A UCC-3 the issuer records comes with the filed copy (only its hash is kept).
        if (a.filingNumber && a.filingNumber !== before?.data?.filingNumber) {
          if (!records.isHash(a.filingDoc)) throw new Reject(400, "Attach the filed UCC-3 for " + a.id + ". Only its SHA-256 is kept.");
          a.filingNumber = String(a.filingNumber).trim();
        }
        // The issuer's first mailing of a record: the mail number, the date sent and the certified mail receipt.
        const firstMailing = !before?.data?.deliveryRef && (a.instrumentMail || a.passkeyMail);
        if (firstMailing) {
          const t = Date.parse(a.mailedOn || "");
          if (!t || t > Date.now()) throw new Reject(400, "Enter the date " + a.id + " was sent (not a future date).");
          // The certified mail receipt is optional; it can be attached later.
          if (a.mailingDoc != null && !records.isHash(a.mailingDoc)) throw new Reject(400, "The certified mail receipt for " + a.id + " didn't read as a file. Attach it again.");
        }
        // Attached later, once: a receipt already on record stays as it is.
        if (before?.data?.mailingDoc && a.mailingDoc !== before.data.mailingDoc)
          throw new Reject(409, "A certified mail receipt is already attached to " + a.id + ".");
        const n = records.normalizeRecord(a);
        // The response period runs from the date sent.
        n.deliveredAt = before?.data?.deliveredAt
          || (n.deliveryRef && firstMailing ? new Date(Date.parse(a.mailedOn)).toISOString() : null);
        n.noResponseAsOf = before?.data?.noResponseAsOf || null; // the server's record, never a page's
        n.returnedMailings = before?.data?.returnedMailings || []; // only the returned-mailing action adds to it
        n.cancelledBy = before?.data?.cancelledBy || (n.status === "Cancelled" && before?.data && before.data.status !== "Cancelled" ? "issuer" : null);
        // A receipt the assignee recorded first: check its tracking number against this mailing.
        if (before?.data?.receiptMail && (n.instrumentMail || n.passkeyMail)) n.receiptMatches = mailMatches(n, before.data.receiptMail);
        clean.push(n);
      }
      for (const e of events) if (!review.has(e.bond)) throw new Reject(403, "That event belongs to another issuer.");
      const revs = await applyCommit(c, { bonds, reg: clean, events, issuerId: m.id, autoApprove: m.trusted });
      newlyIssued = clean.filter((a) => a.origin === "Issuer" && revs.reg[a.id] != null && a.rev == null);
      return { version: await bump(c), revs };
    });
    // Canton (pilot): each new issuer-made assignment becomes an offer there. The register has saved
    // already; a failure here is logged and doesn't undo it.
    if (canton.enabled && newlyIssued.length)
      await canton.mirrorIssued(pool, newlyIssued).catch((e) => console.error("Canton: issuing", newlyIssued.map((a) => a.id).join(", "), "-", e.message));
    // Its other acts, likewise: mailings and UCC-3s for its own assignments, unlocks, redemptions
    // and cancelled assign-outs.
    const savedRecords = canton.enabled ? (await pool.query("select data from assignments where id = any($1)", [reg.map((a) => a.id)])).rows.map((r) => r.data) : [];
    if (savedRecords.length)
      await canton.syncIssuerFacts(pool, savedRecords).catch((e) => console.error("Canton: issuer acts", "-", e.message));
    // And a bond's prior instruments, when it's on Canton.
    if (canton.enabled) for (const b of bonds)
      await canton.syncBond(pool, b.id).catch((e) => console.error("Canton: prior instruments on", b.id, "-", e.message));
    // XRPL NFTs follow in the background: minting takes a few seconds per ledger transaction.
    if (nfts.enabled) for (const id of new Set([...bonds.map((b) => b.id), ...reg.map((a) => a.bond)]))
      nfts.syncBond(id).catch((e) => console.error("NFTs: syncing", id, "-", e.message));
    res.json(nv);
  }));

  // The caller must belong to the issuer whose approved bond holds this record.
  async function recordAccess(req) {
    const { issuer, id } = req.body || {};
    const m = await membership(req, issuer);
    if (m.status !== "approved") throw new Reject(403, "Credentials open once the platform approves this issuer.");
    // A pledge's lender gets their code from the assignee, never from the issuer.
    if (isLender(id)) throw new Reject(403, "A lender's code is the assignee's to give; the issuer can't set or see it.");
    const known = (await pool.query("select bond from assignments where id = $1", [id])).rows[0];
    // A brand-new record is saved just after its passkey, so its bond comes from its ID.
    const bondId = known?.bond || String(id || "").slice(0, String(id || "").lastIndexOf("-A"));
    const b = (await pool.query("select issuer_id, review from bonds where id = $1", [bondId])).rows[0];
    if (!b || b.issuer_id !== m.id) throw new Reject(403, "That record belongs to another issuer.");
    if (b.review !== "approved") throw new Reject(403, "Credentials open once the platform approves " + bondId + ".");
    return m;
  }

  // A record's own link for its assignee: the issuer can see it any time (it opens only the sign-in).
  app.post("/api/issuer/record-link", wrap(async (req, res) => {
    await recordAccess(req);
    const id = String(req.body?.id || "");
    if (!id) throw new Reject(400, "Which record?");
    res.json({ link: await linkOf(pool, id) });
  }));

  // The passkey is shown to the issuer once, for the passkey document; only its hash is kept.
  app.post("/api/issuer/passkey", wrap(async (req, res) => {
    await recordAccess(req);
    const { id, passkey } = req.body || {};
    if (!id || normKey(passkey).length < 16) throw new Reject(400, "A 16-character passkey is required.");
    await setPasskey(pool, id, passkey);
    // A transfer code: the issuer can review it until the holder uses it.
    await pool.query(`insert into sealed_codes (id, sealed) values ($1, $2)
      on conflict (id) do update set sealed = excluded.sealed, created_at = now(), revealed_at = null, revealed_by = null`, [id, seal(passkey)]);
    res.json({ ok: true });
  }));

  // A mailing that came back (returned to sender, or never delivered): it moves into the record's list of
  // returned mailings, the address can be corrected, and the record waits for a new mailing, whose date
  // restarts the response period. Only before the assignee has recorded a delivery receipt or answered.
  async function returnMailing(c, id, body, actor, check) {
    const row = (await c.query("select bond, data from assignments where id = $1 for update", [id])).rows[0];
    if (!row) throw new Reject(404, "No such record.");
    const a = row.data;
    if (check) check(a);
    if (!(a.instrumentMail || a.passkeyMail || a.deliveryRef)) throw new Reject(409, "No mailing of " + id + " is recorded, so there's nothing to mark as returned.");
    if (a.status !== "Issued") throw new Reject(409, id + " has already been answered; its mailing reached the assignee.");
    if (a.receiptRef || a.receivedOn) throw new Reject(409, "The assignee recorded a delivery receipt for " + id + ", so its mailing arrived.");
    const why = body.reason === "undelivered" ? "undelivered" : "returned";
    const t = Date.parse(body.returnedOn || "");
    if (!t || t > Date.now()) throw new Reject(400, "Enter the date it came back, or was reported undelivered (not a future date).");
    const address = String(body.address ?? a.address ?? "").trim();
    if (!address) throw new Reject(400, "Enter the address to mail it to next.");
    const contact = String(body.contact ?? a.contact ?? "").trim();
    const entry = { instrumentMail: a.instrumentMail || null, passkeyMail: a.passkeyMail || null, mailedOn: a.mailedOn || null,
      mailingDoc: a.mailingDoc || null, deliveryRef: a.deliveryRef || null, sentTo: a.address || null,
      reason: why, returnedOn: new Date(t).toISOString().slice(0, 10), note: String(body.note || "").trim().slice(0, 500) || null, recordedBy: actor };
    const next = { ...a, returnedMailings: [...(a.returnedMailings || []), entry], address, contact,
      instrumentMail: null, passkeyMail: null, mailedOn: null, mailingDoc: null, mailingFile: null, deliveryRef: null,
      deliveredAt: null, noResponseAsOf: null, receiptMatches: null };
    // An assign-out's instrument comes from its assignor: only the code's mailing is redone by them.
    await c.query("update assignments set rev = rev + 1, data = $2 where id = $1", [id, next]);
    const tracking = entry.instrumentMail || entry.passkeyMail;
    await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), row.bond, id,
      { bond: row.bond, id, t: stampNow(), ev: "MailingReturned", actor,
        ref: (tracking ? "tracking " + tracking + ", " : "") + "sent " + (entry.mailedOn || "?") + ", " + why + " " + entry.returnedOn
          + (address !== (a.address || "").trim() ? "; new address on record" : "") }]);
    if (nfts.enabled) await nfts.requestSync(c, row.bond);
    await bump(c);
    return row.bond;
  }
  app.post("/api/issuer/record/mailing-returned", wrap(async (req, res) => {
    const m = await recordAccess(req);
    if (m.status !== "approved") throw new Reject(403, "This issuer can't change anything right now.");
    const bond = await tx((c) => returnMailing(c, String(req.body?.id || ""), req.body || {}, "ISSUER"));
    if (nfts.enabled) nfts.syncBond(bond).catch((e) => console.error("NFTs: syncing", bond, "-", e.message));
    res.json({ ok: true });
  }));

  // Resetting a lost wallet: the assignee asks the issuer in writing (only its hash is kept), and the
  // issuer takes the connected wallet off the record. The access code alone opens it and confirms acts
  // again, until the assignee connects a new wallet; units in the old wallet are taken back into the
  // registry's custody by the next sync. The reset is on the record's public history.
  app.post("/api/issuer/record/wallet-reset", wrap(async (req, res) => {
    const m = await recordAccess(req);
    if (m.status !== "approved") throw new Reject(403, "This issuer can't change anything right now.");
    const id = String(req.body?.id || "");
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 20) throw new Reject(400, "Say why the wallet is being reset, in at least 20 characters.");
    if (!records.isHash(req.body?.docHash)) throw new Reject(400, "Attach the assignee's signed request to reset their wallet. Only its SHA-256 is kept.");
    const out = await tx(async (c) => {
      const row = (await c.query("select bond, data from assignments where id = $1 for update", [id])).rows[0];
      if (!row) throw new Reject(404, "No such record.");
      const a = row.data, cur = walletOf(a);
      if (!cur) throw new Reject(409, id + " has no wallet connected.");
      if (TERMINAL.includes(a.status)) throw new Reject(409, id + " is " + a.status + ".");
      const entry = { address: cur.address, network: cur.network || "xrpl", since: cur.since || null, resetOn: stampNow(), reason,
        docHash: req.body.docHash, docFile: String(req.body.docFile || "").slice(0, 200) || null, by: m.user?.email || "issuer" };
      const holder = { ...(a.holder || {}) }; delete holder.wallet;
      await c.query("update assignments set rev = rev + 1, data = $2 where id = $1", [id, { ...a, holder, walletResets: [...(a.walletResets || []), entry] }]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), row.bond, id,
        { bond: row.bond, id, t: stampNow(), ev: "WalletReset", actor: "ISSUER", ref: "XRP Ledger " + cur.address + " removed · request " + req.body.docHash }]);
      if (nfts.enabled) {
        await c.query("update xrpl_nft_refs set wallet = null, updated_at = now(), updated_by = 'issuer' where ref = $1 and wallet = $2 and (ledger is null or ledger = 'xrpl')", [id, cur.address]);
        await nfts.requestSync(c, row.bond);
      }
      await bump(c);
      return { bond: row.bond, was: cur.address };
    });
    res.json({ ok: true, was: out.was });
  }));

  // Deleting a partial assignment, while no delivery receipt is on record: the record and everything
  // kept for it go, and its amount goes back where it came from (the bond, or the assignor's record).
  // The bond's log keeps one line saying it was deleted. Units on a ledger are taken back by the next sync.
  const DELETABLE = ["Issued", "Cancelled", "Rejected"];
  app.post("/api/issuer/record/delete", wrap(async (req, res) => {
    const m = await recordAccess(req);
    if (m.status !== "approved") throw new Reject(403, "This issuer can't change anything right now.");
    const id = String(req.body?.id || "");
    const bond = await tx(async (c) => {
      const row = (await c.query("select bond, data from assignments where id = $1 for update", [id])).rows[0];
      if (!row) throw new Reject(404, "No such record.");
      const a = row.data;
      if (a.receiptRef || a.receivedOn || a.receiptDoc) throw new Reject(409, "The assignee has recorded their delivery receipt for " + id + ", so it can't be deleted. Cancel it instead.");
      if (!["Issuer", "AssignOut"].includes(a.origin)) throw new Reject(409, "Only an assignment the issuer made, or an assign-out, can be deleted; " + id + " came from " + (a.origin === "LedgerTransfer" ? "a transfer on the ledger." : "a replacement."));
      if (!DELETABLE.includes(a.status)) throw new Reject(409, id + " is " + a.status.toLowerCase() + "; only one that hasn't taken effect can be deleted.");
      const kids = (await c.query("select id from assignments where data->>'parent' = $1", [id])).rows.map((r) => r.id);
      if (kids.length) throw new Reject(409, id + " has assign-outs (" + kids.join(", ") + "); delete those first.");
      // A live record's amount goes back; a cancelled or rejected one's already has.
      const units = TERMINAL.includes(a.status) ? 0 : Number(a.units);
      if (units && a.origin === "AssignOut") {
        const p = (await c.query("select data from assignments where id = $1 for update", [a.parent])).rows[0];
        if (!p) throw new Reject(409, "The assignor's record " + a.parent + " isn't on the register.");
        await c.query("update assignments set rev = rev + 1, data = jsonb_set(data, '{units}', to_jsonb((data->>'units')::numeric + $2)) where id = $1", [a.parent, units]);
      } else if (units) {
        await c.query("update bonds set rev = rev + 1, data = jsonb_set(data, '{unassigned}', to_jsonb((data->>'unassigned')::numeric + $2)) where id = $1", [row.bond, units]);
      }
      const like = [id + "~%"];
      await c.query("alter table events disable trigger events_no_change");
      await c.query("delete from events where assignment = $1 or assignment like any($2)", [id, like]);
      await c.query("alter table events enable trigger events_no_change");
      await c.query("delete from holder_signatures where assignment = $1 or signer = $1 or signer like any($2)", [id, like]);
      await c.query("delete from credentials where id = $1 or id like any($2)", [id, like]);
      await c.query("delete from sealed_codes where id = $1 or id like any($2)", [id, like]);
      await c.query("delete from record_links where record = $1 or record like any($2)", [id, like]);
      await c.query("delete from extracts where record = $1", [id]);
      await c.query("delete from xrpl_nft_refs where ref = $1", [id]);
      await c.query("delete from canton_holders where record = $1 or record like any($2)", [id, like]);
      await c.query("delete from assignments where id = $1", [id]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, '—', $3)", [crypto.randomUUID(), row.bond,
        { bond: row.bond, id: "—", t: stampNow(), ev: "AssignmentDeleted", actor: m.user.name + " for " + m.legal_name,
          ref: id + (units ? ", " + (units / 100).toLocaleString("en-US", { style: "currency", currency: "USD" }) + " back to " + (a.origin === "AssignOut" ? a.parent : "the bond") : "") + "; no delivery receipt was recorded" }]);
      if (nfts.enabled) await nfts.requestSync(c, row.bond);
      await bump(c);
      return row.bond;
    });
    if (nfts.enabled) nfts.syncBond(bond).catch((e) => console.error("NFTs: syncing", bond, "-", e.message));
    res.json({ ok: true });
  }));

  // A certified extract of one of the issuer's records, to print.
  app.post("/api/issuer/extract", wrap(async (req, res) => {
    const m = await recordAccess(req);
    const id = String(req.body?.id || "");
    if (!(await pool.query("select 1 from assignments where id = $1", [id])).rowCount) throw new Reject(404, "No such record.");
    const ex = await extract.make(pool, id, { madeBy: m.user.name + " for " + m.legal_name + " (issuer)", nfts });
    res.type("html").send(extract.render(ex, { verifyAt: (process.env.ASSIGNEE_URL || process.env.VITE_ASSIGNEE_SITE || "https://registry.omni-stance.com").replace(/\/+$/, "") + "/assignee#verify" }));
  }));

  // An assignee's access code, for the issuer to review and reprint: any number of times.
  app.post("/api/issuer/access-code/reveal", wrap(async (req, res) => {
    await recordAccess(req);
    const { id } = req.body || {};
    const out = await tx(async (c) => {
      const row = (await c.query("select * from sealed_codes where id = $1 for update", [id])).rows[0];
      if (!row) throw new Reject(404, "There's no access code on file for " + id + ".");
      const code = unseal(row.sealed);
      await c.query("update sealed_codes set revealed_at = coalesce(revealed_at, now()), revealed_by = coalesce(revealed_by, $2) where id = $1",
        [id, (await currentUser(req))?.email || "issuer"]);
      return { code, link: await linkOf(c, id) };
    });
    res.json(out);
  }));

  // ---- XRPL NFTs: the issuer's choices for a record's NFT.
  async function nftAccess(req) {
    if (!nfts.enabled) throw new Reject(404, "NFTs aren't switched on for this registry.");
    const { issuer, ref } = req.body || {};
    const m = await membership(req, issuer);
    if (m.status !== "approved") throw new Reject(403, "This issuer can't change anything right now.");
    const rec = (await pool.query("select a.bond, a.data from assignments a join bonds b on b.id = a.bond where a.id = $1 and b.issuer_id = $2", [ref, m.id])).rows[0];
    if (!rec) throw new Reject(404, "No such record for this issuer.");
    return { m, rec };
  }

  // Whether the holder may send the NFT on themselves, and the assignee's XRP wallet it goes to.
  app.post("/api/issuer/nft/settings", wrap(async (req, res) => {
    const { m, rec } = await nftAccess(req);
    const { transferable, wallet } = req.body || {};
    const w = wallet == null || String(wallet).trim() === "" ? null : String(wallet).trim();
    const cur = (await pool.query("select ledger from xrpl_nft_refs where ref = $1", [rec.data.id])).rows[0];
    const ledger = req.body?.ledger ? String(req.body.ledger) : nfts.ledgerFor(cur?.ledger);
    if (!nfts.ledgers.includes(ledger)) throw new Reject(400, "Choose a ledger the registry issues on: " + nfts.ledgers.map((l) => nfts.LEDGER_NAME[l]).join(", ") + ".");
    const bad = await nfts.checkWallet(ledger, w);
    if (bad) throw new Reject(400, bad);
    await pool.query(`insert into xrpl_nft_refs (ref, transferable, wallet, ledger, updated_at, updated_by) values ($1, $2, $3, $4, now(), $5)
      on conflict (ref) do update set transferable = excluded.transferable, wallet = excluded.wallet, ledger = excluded.ledger, updated_at = now(), updated_by = excluded.updated_by,
        request_ledger = case when excluded.ledger is distinct from xrpl_nft_refs.ledger then null else xrpl_nft_refs.request_ledger end,
        request_wallet = case when excluded.ledger is distinct from xrpl_nft_refs.ledger then null else xrpl_nft_refs.request_wallet end`,
      [rec.data.id, !!transferable, w, ledger, m.user.email]);
    await bump(pool);
    nfts.syncBond(rec.bond).catch((e) => console.error("NFTs: syncing", rec.bond, "-", e.message));
    res.json({ ok: true });
  }));

  // Burns the record's NFT and issues a new one, to the wallet on record.
  // The issuer approves or declines an assignee's request to move their NFT to another ledger.
  app.post("/api/issuer/nft/ledger-request", wrap(async (req, res) => {
    const { m, rec } = await nftAccess(req);
    const approve = req.body?.approve === true;
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    let bondSync = false;
    await tx(async (c) => {
      const r = (await c.query("select request_ledger, request_wallet from xrpl_nft_refs where ref = $1 for update", [rec.data.id])).rows[0];
      if (!r?.request_ledger) throw new Reject(409, "There's no ledger change waiting on this record.");
      if (approve && !nfts.ledgers.includes(r.request_ledger)) throw new Reject(409, "The registry no longer issues on " + nfts.LEDGER_NAME[r.request_ledger] + ".");
      await c.query(approve
        ? "update xrpl_nft_refs set ledger = request_ledger, wallet = request_wallet, request_ledger = null, request_wallet = null, requested_at = null, updated_at = now(), updated_by = $2 where ref = $1"
        : "update xrpl_nft_refs set request_ledger = null, request_wallet = null, requested_at = null where ref = $1", approve ? [rec.data.id, m.user.email] : [rec.data.id]);
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), rec.bond, rec.data.id,
        { bond: rec.bond, id: rec.data.id, t: stampNow(), ev: approve ? "NFTLedgerChangeApproved" : "NFTLedgerChangeDeclined", actor: "ISSUER",
          ref: nfts.LEDGER_NAME[r.request_ledger] + (reason ? " — " + reason : "") }]);
      await bump(c);
      bondSync = approve;
    });
    if (bondSync) nfts.syncBond(rec.bond).catch((e) => console.error("NFTs: syncing", rec.bond, "-", e.message));
    res.json({ ok: true });
  }));
  app.post("/api/issuer/nft/reissue", wrap(async (req, res) => {
    const { rec } = await nftAccess(req);
    try { await nfts.reissue(rec.data.id); } catch (e) { throw new Reject(502, e.message); }
    nfts.syncBond(rec.bond).catch((e) => console.error("NFTs: syncing", rec.bond, "-", e.message));
    res.json({ ok: true });
  }));

  // A Xaman request the issuer sends the assignee, to accept the NFT offered to their wallet.
  app.post("/api/issuer/nft/accept-link", wrap(async (req, res) => {
    const { rec } = await nftAccess(req);
    if (!xaman.configured()) throw new Reject(404, "Xaman isn't set up on this site.");
    const row = (await nfts.listFor(pool, [rec.data.id])).find((x) => x.ledger === "xrpl");
    if (!row?.offerId) throw new Reject(409, "There's no open offer for this NFT on the XRP Ledger yet.");
    try {
      const p = await xaman.createPayload({ txjson: { TransactionType: "NFTokenAcceptOffer", NFTokenSellOffer: row.offerId, Account: row.offerTo },
        instruction: "Accept the NFT for assignment " + rec.data.id + " on the register.", expireMinutes: 60 * 24,
        network: nfts.xrpl.network === "mainnet" ? "MAINNET" : "TESTNET" });
      res.json(p);
    } catch (e) { throw new Reject(502, e.message); }
  }));

  app.post("/api/issuer/clear-lockout", wrap(async (req, res) => {
    await recordAccess(req);
    const v = await tx(async (c) => {
      await c.query("update credentials set attempts = 0, locked = false, updated_at = now() where id = $1", [req.body?.id]);
      return bump(c);
    });
    res.json({ version: v });
  }));
}

/* ======================= platform console ======================= */

if (APP === "platform") {
  const needStaff = async (req) => {
    const u = await needUser(req);
    if (!u.is_admin) throw new Reject(403, "Only platform staff can do this.");
    return u;
  };
  const isOwner = (u) => u.platform_role === "owner";

  app.get("/api/auth/me", wrap(async (req, res) => {
    const needsSetup = (await pool.query("select 1 from users where is_admin limit 1")).rows.length === 0;
    const u = await currentUser(req);
    if (!u || !u.is_admin) return res.json({ user: null, needsSetup });
    res.json({ user: { id: u.id, email: u.email, name: u.name, role: u.platform_role }, needsSetup });
  }));

  // One-time creation of the platform owner, with the setup code set on this service.
  app.post("/api/auth/setup", wrap(async (req, res) => {
    if (limited("setup:" + req.ip, 10)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const want = process.env.ADMIN_SETUP_CODE || "";
    const { setupCode, name, password } = req.body || {};
    const email = cleanEmail(req.body?.email);
    if (!want) throw new Reject(503, "ADMIN_SETUP_CODE is not set on this service.");
    if (!sameHex(sha256(String(setupCode || "")), sha256(want))) throw new Reject(403, "That setup code is not right.");
    await tx(async (c) => {
      await c.query("select pg_advisory_xact_lock(424243)");
      if ((await c.query("select 1 from users where is_admin limit 1")).rows.length)
        throw new Reject(409, "The platform owner account already exists. Sign in instead.");
      const id = await createUser(c, { email, name, password, isAdmin: true, platformRole: "owner" });
      // The owner takes over any issuer nobody belongs to yet, such as the sample register.
      await c.query(
        `insert into memberships (user_id, issuer_id, role)
         select $1, i.id, 'owner' from issuers i where not exists (select 1 from memberships m where m.issuer_id = i.id)`, [id]);
      await c.query(
        "update issuers set trusted = true, status = 'approved' where id in (select issuer_id from memberships where user_id = $1)", [id]);
      await startSession(req, res, c, id);
    });
    res.json({ ok: true });
  }));

  // Platform staff join with a one-time code from the owner.
  app.post("/api/auth/signup", wrap(async (req, res) => {
    if (limited("signup:" + req.ip, 10)) throw new Reject(429, "Too many attempts. Wait a minute and try again.");
    const { name, password, inviteCode } = req.body || {};
    const email = cleanEmail(req.body?.email);
    await tx(async (c) => {
      const inv = (await c.query(
        "select * from invites where code_hash = $1 and kind = 'platform' for update", [sha256(normKey(inviteCode))])).rows[0];
      if (!inv || inv.used_by || new Date(inv.expires_at) < new Date())
        throw new Reject(400, "That invite code isn't valid. Ask the platform owner for a new one.");
      const id = await createUser(c, { email, name, password, isAdmin: true, platformRole: "staff" });
      await c.query("update invites set used_by = $1 where code_hash = $2", [id, inv.code_hash]);
      await startSession(req, res, c, id);
    });
    res.json({ ok: true });
  }));

  app.get("/api/platform/summary", wrap(async (req, res) => {
    await needStaff(req);
    const r = await pool.query(`select
      (select count(*)::int from issuers where status = 'pending') as pending_issuers,
      (select count(*)::int from bonds b join issuers i on i.id = b.issuer_id where b.review = 'pending' and i.status = 'approved') as pending_bonds,
      (select version from meta where k = 'v') as version`);
    res.json({ pendingIssuers: r.rows[0].pending_issuers, pendingBonds: r.rows[0].pending_bonds, version: Number(r.rows[0].version) });
  }));

  app.get("/api/platform/issuers", wrap(async (req, res) => {
    await needStaff(req);
    const r = await pool.query(`
      select i.id, i.code, i.legal_name, i.status, i.trusted, i.created_at, i.reviewed_at,
        (select name from users where id = i.reviewed_by) as reviewer,
        (select count(*)::int from bonds b where b.issuer_id = i.id) as bonds,
        (select count(*)::int from bonds b where b.issuer_id = i.id and b.review = 'approved') as live_bonds,
        (select count(*)::int from memberships m where m.issuer_id = i.id) as members,
        (select u.email from memberships m join users u on u.id = m.user_id
          where m.issuer_id = i.id and m.role = 'owner' order by m.created_at limit 1) as owner_email,
        (select u.name from memberships m join users u on u.id = m.user_id
          where m.issuer_id = i.id and m.role = 'owner' order by m.created_at limit 1) as owner_name
      from issuers i order by (i.status = 'pending') desc, i.created_at desc`);
    res.json({ issuers: r.rows.map((i) => ({ id: i.id, code: i.code, legalName: i.legal_name, status: i.status, trusted: i.trusted,
      createdAt: i.created_at, reviewedAt: i.reviewed_at, reviewer: i.reviewer, bonds: i.bonds, liveBonds: i.live_bonds,
      members: i.members, ownerEmail: i.owner_email, ownerName: i.owner_name })) });
  }));

  app.post("/api/platform/issuers/:id/status", wrap(async (req, res) => {
    const u = await needStaff(req);
    const status = req.body?.status;
    if (!["approved", "suspended"].includes(status)) throw new Reject(400, "Unknown status.");
    const v = await tx(async (c) => {
      const r = await c.query("update issuers set status = $2, reviewed_at = now(), reviewed_by = $3 where id = $1 returning code",
        [req.params.id, status, u.id]);
      if (!r.rowCount) throw new Reject(404, "No such issuer.");
      return bump(c);
    });
    res.json({ version: v });
  }));

  // The directory: every bond's totals and documents, with no holder names or contact details.
  app.get("/api/platform/bonds", wrap(async (req, res) => {
    await needStaff(req);
    const r = await pool.query(`
      select b.id, b.data, b.review, b.review_note, b.reviewed_at,
        (select name from users where id = b.reviewed_by) as reviewer,
        i.id as issuer_id, i.code, i.legal_name, i.status as issuer_status,
        coalesce((select sum((a.data->>'units')::numeric) from assignments a
          where a.bond = b.id and a.data->>'status' not in ('Redeemed','Superseded','Cancelled','Rejected')), 0) as assigned,
        (select count(*)::int from assignments a
          where a.bond = b.id and a.data->>'status' not in ('Redeemed','Superseded','Cancelled','Rejected')) as live_records,
        (select count(*)::int from assignments a where a.bond = b.id) as all_records
      from bonds b join issuers i on i.id = b.issuer_id
      order by (b.review = 'pending' and i.status = 'approved') desc, b.id`);
    res.json({ bonds: r.rows.map((x) => {
      const prior = (x.data.prior || []).filter((p) => !p.reversed);
      return {
        id: x.id, title: x.data.title || null, registered: x.data.registered || null,
        issuer: { id: x.issuer_id, code: x.code, legalName: x.legal_name, status: x.issuer_status },
        review: x.review, reviewNote: x.review_note, reviewedAt: x.reviewed_at, reviewer: x.reviewer,
        total: x.data.total, unassigned: x.data.unassigned, redeemed: x.data.redeemed || 0,
        assigned: Number(x.assigned), priorUnits: prior.reduce((t, p) => t + p.units, 0), priorCount: prior.length,
        liveRecords: x.live_records, allRecords: x.all_records,
        instrumentHash: x.data.instrumentHash, instrumentFile: x.data.instrumentFile || null,
        ucc1: x.data.ucc1 || null, ucc1Complete: ucc1Complete(x.data),
        legacyHash: x.data.declarationHash || null, legacyFile: x.data.declarationFile || null,
        masterHash: x.data.masterHash || null, masterFile: x.data.masterFile || null,
      };
    }) });
  }));

  app.post("/api/platform/bonds/:id/review", wrap(async (req, res) => {
    const u = await needStaff(req);
    const decision = req.body?.decision;
    const note = String(req.body?.note || "").trim();
    if (!["approved", "rejected"].includes(decision)) throw new Reject(400, "Approve or reject the bond.");
    if (decision === "rejected" && !note) throw new Reject(400, "Give the issuer a reason for rejecting the bond.");
    const v = await tx(async (c) => {
      const b = (await c.query(
        "select b.review, b.data, i.status from bonds b join issuers i on i.id = b.issuer_id where b.id = $1 for update of b", [req.params.id])).rows[0];
      if (!b) throw new Reject(404, "No such bond.");
      if (b.review !== "pending") throw new Reject(409, "This bond has already been reviewed.");
      if (decision === "approved" && !ucc1Complete(b.data)) throw new Reject(409, "The issuer hasn't recorded this bond's UCC-1 yet.");
      if (b.status !== "approved") throw new Reject(409, "Approve the issuer before its bonds.");
      await c.query("update bonds set review = $2, review_note = $3, reviewed_by = $4, reviewed_at = now() where id = $1",
        [req.params.id, decision, note || null, u.id]);
      const ev = decision === "approved" ? "BondApproved" : "BondRejected";
      await c.query("insert into events (eid, bond, assignment, data) values ($1, $2, '—', $3)",
        [crypto.randomUUID(), req.params.id,
          { bond: req.params.id, id: "—", t: stampNow(), ev, actor: "PLATFORM", ref: note ? "0x" + sha256(note).slice(0, 6) + "…" + sha256(note).slice(-4) : "—" }]);
      if (decision === "approved" && nfts.enabled) await nfts.requestSync(c, req.params.id); // its NFT, now
      return bump(c);
    });
    res.json({ version: v });
  }));

  app.get("/api/platform/staff", wrap(async (req, res) => {
    await needStaff(req);
    const r = await pool.query("select name, email, platform_role, created_at from users where is_admin order by created_at");
    res.json({ staff: r.rows.map((x) => ({ name: x.name, email: x.email, role: x.platform_role })) });
  }));

  app.post("/api/platform/invite", wrap(async (req, res) => {
    const u = await needStaff(req);
    if (!isOwner(u)) throw new Reject(403, "Only the platform owner can invite staff.");
    const code = newCode();
    await pool.query(
      "insert into invites (code_hash, issuer_id, created_by, expires_at, kind) values ($1, null, $2, now() + $3::interval, 'platform')",
      [sha256(normKey(code)), u.id, INVITE_DAYS + " days"]);
    res.json({ code, expiresInDays: INVITE_DAYS });
  }));
}

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", APP);
// The holder site's front page: the public landing with the Holder and
// Issuer sign-in buttons. The assignee portal itself lives at /assignee (it was /holder; old links redirect).
if (APP === "holder") {
  const ISSUER_URL = process.env.ISSUER_URL || "https://issuer.omni-stance.com";
  // Omni-Stance's records directory, the third application.
  const RECORDS_URL = process.env.RECORDS_URL || "https://record.omni-stance.com";
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
  let home = null;
  const sendHome = async (req, res, next) => {
    try {
      if (home === null) {
        const raw = await fs.readFile(path.join(dir, "home.html"), "utf8");
        home = raw.replaceAll("__ISSUER_URL__", esc(ISSUER_URL)).replaceAll("__RECORDS_URL__", esc(RECORDS_URL));
      }
      res.type("html").send(home);
    } catch (e) { next(e); }
  };
  app.get("/", sendHome);
  app.get("/home.html", sendHome);
  // The portal was at /holder: old links and bookmarks land on /assignee (the browser keeps any #tab).
  app.get(["/holder", "/holder/*"], (req, res) => res.redirect(301, "/assignee" + req.originalUrl.slice("/holder".length)));
}
app.use(express.static(dir, { index: false }));
app.get("*", (req, res) => res.sendFile(path.join(dir, "index.html")));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Server error. Nothing was saved." });
});

migrate()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => console.log(`${APP} listening on ${PORT}`));
    if (APP === "issuer" && canton.enabled)
      // Bonds with assignments from before the Canton mirror was switched on: brought across once.
      canton.backfillAll(pool).then((r) => r.length && console.log("Canton: brought across", JSON.stringify(r)))
        .catch((e) => console.error("Canton: bringing existing assignments across -", e.message));
    if (APP === "issuer") {
      const run = () => recordNoResponseWhenDue()
        .then(() => (canton.enabled ? canton.catchUpNoResponse(pool) : null))
        .catch((e) => console.error("Recording no response:", e.message));
      setTimeout(run, 5000);
      setInterval(run, Number(process.env.RESPONSE_CHECK_MS || 10 * 60_000));
    }
    if (APP === "issuer") nfts.start();
  })
  .catch((e) => { console.error("Migration failed", e); process.exit(1); });
