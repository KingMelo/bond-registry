// Bond units on public ledgers: the token is what holders own and trade, and the register follows it.
//   - Each approved bond gets one fungible token on every ledger that's on (XRP Ledger MPT, Stellar
//     asset, Hedera HTS token). One unit is one dollar of the bond. Creating it anchors the bond's
//     document fingerprints on that ledger.
//   - Each assignment in effect holds floor(amount) units on the ledger chosen for it: in its
//     holder's wallet once one is on record and has opted in to the token, else in the registry's
//     vault. Cents stay on the register only.
//   - A holder sends units from their wallet to anyone: the register follows. Each transfer it sees
//     on the ledger becomes a new record (a partial assignment, "LedgerTransfer") for the receiving
//     wallet, taken out of the sender's records, oldest first. Units sent back to the registry go
//     back to the bond's unassigned amount.
//   - What the register changes, the ledger follows: a new assignment issues units; a closed or
//     locked record, a new wallet (recovery: the holder, signed in with their passkey, names a new
//     wallet), or a move to another ledger takes units back (clawback or wipe) and issues them where
//     they now belong.
//   - Positions (token_positions) are what the registry believes each record holds where; ops
//     (token_ops) are its own transactions, written down before they're sent so a restart never
//     sends one twice. The sync compares wallets' balances with the positions and flags differences.
// On when TOKEN_MODEL=units; the ledgers are the ones switched on with XRPL_NFTS, STELLAR_NFTS and
// HEDERA_NFTS. Only the issuer service runs the sync.
import crypto from "node:crypto";
import * as xrpl from "./tokens/xrpl.js";
import * as stellar from "./tokens/stellar.js";
import * as hedera from "./tokens/hedera.js";
import * as xaman from "./xaman.js";
import { LEDGERS, LEDGER_NAME, NOT_YET, CLOSED, bondAnchor, recordAnchor } from "./nft-common.js";

export { LEDGER_NAME };
export const model = "units";
const MODS = { xrpl, stellar, hedera };
export const ledgers = LEDGERS.filter((l) => MODS[l].enabled);
export const enabled = String(process.env.TOKEN_MODEL || "").trim().toLowerCase() === "units" && ledgers.length > 0;
export const DEFAULT = ledgers.includes(process.env.TOKEN_DEFAULT_LEDGER || process.env.NFT_DEFAULT_LEDGER) ? (process.env.TOKEN_DEFAULT_LEDGER || process.env.NFT_DEFAULT_LEDGER) : ledgers[0] || "xrpl";
export const ledgerFor = (chosen) => (ledgers.includes(chosen) ? chosen : DEFAULT);
// Who signs the ledger's transactions: the issuer, in Xaman, from its own wallet (the default: the
// registry holds no key and every transaction waits for the issuer's approval), or the registry,
// with its own accounts (TOKEN_SIGNER=registry; testnet tooling).
export const signer = String(process.env.TOKEN_SIGNER || "issuer").trim().toLowerCase() === "registry" ? "registry" : "issuer";
const BY_ISSUER = signer === "issuer";
const SYNC_MS = Number(process.env.TOKEN_SYNC_MS || process.env.XRPL_SYNC_MS || 60_000);
const net = (l) => MODS[l].network;
const dollars = (cents) => Math.floor(Number(cents || 0) / 100);
const RETURNED = "~returned"; // units sent to the vault by a holder, waiting to be destroyed

export const SCHEMA = `
  create table if not exists token_assets (
    bond text not null, ledger text not null, network text not null, token_id text, create_tx text, anchor text,
    ready boolean not null default false, last_error text, error_at timestamptz, created_at timestamptz not null default now(),
    primary key (bond, ledger, network));
  create table if not exists token_positions (
    record text not null, bond text not null, ledger text not null, network text not null, address text not null,
    units numeric not null, primary key (record, ledger, network, address));
  create table if not exists token_ops (
    id text primary key, bond text not null, ledger text not null, network text not null, record text not null,
    kind text not null, address text not null, amount numeric not null, memo text, tx text,
    state text not null default 'pending', error text, created_at timestamptz not null default now(), done_at timestamptz);
  create index if not exists token_ops_record on token_ops (record);
  create table if not exists token_follow (
    ledger text not null, network text not null, token_id text not null, address text not null, cursor text,
    primary key (ledger, network, token_id, address));
  create table if not exists token_seen (
    ledger text not null, network text not null, hash text not null, receiver text not null, primary key (ledger, network, hash, receiver));
  -- Signed by the issuer: the account a bond's token is issued from, and each transaction waiting for
  -- its approval in Xaman (awaiting → requested → pending → done).
  alter table token_assets add column if not exists account text;
  alter table token_ops add column if not exists account text;
  alter table token_ops add column if not exists txjson text;
  alter table token_ops add column if not exists payload text;
  alter table token_ops add column if not exists link text;
  alter table token_ops add column if not exists qr text;
  alter table token_ops add column if not exists requested_at timestamptz;
`;

export class TokenError extends Error { constructor(m, status = 502) { super(m); this.status = status; } }
let deps = null; // { pool, seal, unseal, bump, event, dayLabel, openAccess }
export function init(d) { deps = d; for (const l of ledgers) MODS[l].init(d); }
const canIssue = (l) => (BY_ISSUER ? l === "xrpl" : l !== "hedera" || hedera.canSign);

/* ---------------- notes the console shows ---------------- */

const noteToken = (bond, l, msg) => deps.pool.query(`update token_assets set last_error = $4, error_at = case when $4::text is null then null else now() end
  where bond = $1 and ledger = $2 and network = $3`, [bond, l, net(l), msg ? String(msg).slice(0, 500) : null]).catch(() => {});
const noteRecord = (ref, msg) => deps.pool.query(`insert into xrpl_nft_refs (ref, last_error, error_at) values ($1, $2, now())
  on conflict (ref) do update set last_error = excluded.last_error, error_at = now()`, [ref, String(msg).slice(0, 500)]).catch(() => {});
const clearRecord = (ref) => deps.pool.query("update xrpl_nft_refs set last_error = null, error_at = null where ref = $1 and last_error is not null", [ref]).catch(() => {});

/* ---------------- each bond's token ---------------- */

async function bondRow(c, bondId) {
  return (await c.query(`select b.data, b.review, b.issuer_id, i.status, i.legal_name, i.xrpl_account from bonds b join issuers i on i.id = b.issuer_id where b.id = $1`, [bondId])).rows[0] || null;
}
const live = (b) => b && b.review === "approved" && ["approved", "suspended"].includes(b.status);

async function tokenFor(bondId, l, b) {
  const L = MODS[l];
  let row = (await deps.pool.query("select * from token_assets where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l)])).rows[0];
  if (row?.token_id) {
    if (!row.ready) { await L.vaultReady(row.token_id); await deps.pool.query("update token_assets set ready = true where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l)]); }
    return row.token_id;
  }
  if (row?.create_tx) {
    // Made before a restart: find it from its transaction.
    const id = await L.tokenFromCreate(row.create_tx, bondId).catch(() => null);
    if (id) {
      await deps.pool.query("update token_assets set token_id = $4 where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l), id]);
      return tokenFor(bondId, l, b);
    }
    const s = await L.txState(row.create_tx);
    if (s === "pending") return null;
    await deps.pool.query("delete from token_assets where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l)]);
  }
  const anchor = bondAnchor({ ...b.data, id: bondId });
  await deps.pool.query("insert into token_assets (bond, ledger, network, anchor) values ($1, $2, $3, $4) on conflict do nothing", [bondId, l, net(l), anchor]);
  const r = await L.createToken({ bond: bondId, title: b.data.title, anchor },
    (h) => deps.pool.query("update token_assets set create_tx = $4 where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l), h]));
  await deps.pool.query("update token_assets set token_id = $4, create_tx = $5 where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l), r.tokenId, r.hash]);
  await deps.event(bondId, null, "TokenCreated", LEDGER_NAME[l] + " " + r.tokenId);
  console.log("Tokens:", bondId, "on", LEDGER_NAME[l], r.tokenId);
  return tokenFor(bondId, l, b);
}

/* ---------------- what each record should hold, and where ---------------- */

async function wanted(c, bondId, l, tokenId, vault, held) {
  const recs = (await c.query("select data from assignments where bond = $1", [bondId])).rows.map((r) => r.data);
  const prefs = new Map((await c.query("select ref, wallet, ledger from xrpl_nft_refs where ref = any($1)", [recs.map((a) => a.id)])).rows.map((r) => [r.ref, r]));
  const out = {};
  for (const a of recs) {
    const n = dollars(a.units);
    if (NOT_YET.includes(a.status) || CLOSED.includes(a.status) || n <= 0) continue;
    const p = prefs.get(a.id);
    if (ledgerFor(p?.ledger) !== l) continue;
    let address = vault;
    // Only an accepted record's units go to its holder's wallet; a locked or redeeming one's wait with the registry.
    if (a.status === "Accepted" && p?.wallet) {
      const there = (held.get(a.id) || []).some((x) => x.address === p.wallet);
      if (there || await MODS[l].canReceive(tokenId, p.wallet).catch(() => false)) address = p.wallet;
    }
    if (!address) continue; // signed by the issuer: no vault, so units wait off the ledger until the wallet can take them
    out[a.id] = { address, units: n, anchor: recordAnchor(a), wallet: p?.wallet || null };
  }
  return out;
}

/* ---------------- the registry's own transactions ---------------- */

async function applyOp(c, op) {
  const delta = op.kind === "give" ? Number(op.amount) : -Number(op.amount);
  await c.query(`insert into token_positions (record, bond, ledger, network, address, units) values ($1, $2, $3, $4, $5, $6)
    on conflict (record, ledger, network, address) do update set units = token_positions.units + excluded.units`,
    [op.record, op.bond, op.ledger, op.network, op.address, delta]);
  await c.query("delete from token_positions where record = $1 and ledger = $2 and network = $3 and address = $4 and units <= 0", [op.record, op.ledger, op.network, op.address]);
  await c.query("update token_ops set state = 'done', done_at = now() where id = $1", [op.id]);
}

async function settlePending(l) {
  const rows = (await deps.pool.query("select * from token_ops where ledger = $1 and network = $2 and state = 'pending' order by created_at", [l, net(l)])).rows;
  for (const op of rows) {
    if (!op.tx) { await deps.pool.query("update token_ops set state = 'failed', error = 'never sent' where id = $1", [op.id]); continue; }
    const s = await MODS[l].txState(op.tx);
    if (s === "pending") return false;
    if (s === "ok") await tx((c) => applyOp(c, op));
    else await deps.pool.query("update token_ops set state = 'failed', error = $2 where id = $1", [op.id, s === "gone" ? "never got in" : "failed on the ledger"]);
  }
  return true;
}

async function runOp(l, tokenId, op) {
  const L = MODS[l];
  const row = { id: "top_" + crypto.randomBytes(9).toString("base64url"), ledger: l, network: net(l), ...op };
  await deps.pool.query(`insert into token_ops (id, bond, ledger, network, record, kind, address, amount, memo) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [row.id, row.bond, l, row.network, row.record, row.kind, row.address, row.amount, row.memo || null]);
  const onSigned = (h) => deps.pool.query("update token_ops set tx = $2 where id = $1", [row.id, h]);
  try {
    const r = await (op.kind === "give" ? L.give : L.take)(tokenId, op.address, Number(op.amount), op.memo, onSigned);
    await tx((c) => applyOp(c, { ...row, tx: r.hash }));
    if (!op.record.endsWith(RETURNED))
      await deps.event(op.bond, op.record, op.kind === "give" ? "UnitsIssued" : "UnitsTakenBack", LEDGER_NAME[l] + " " + op.amount + " " + (op.kind === "give" ? "to " : "from ") + op.address + " · " + r.hash);
    return true;
  } catch (e) {
    // Sent but not confirmed: the next sync settles it from the ledger. Never sent, or refused: failed.
    const sent = (await deps.pool.query("select tx from token_ops where id = $1", [row.id])).rows[0]?.tx;
    const s = sent ? await L.txState(sent).catch(() => "pending") : "gone";
    if (s !== "pending" && s !== "ok") await deps.pool.query("update token_ops set state = 'failed', error = $2 where id = $1", [row.id, String(e.message).slice(0, 300)]);
    if (!op.record.endsWith(RETURNED)) await noteRecord(op.record, LEDGER_NAME[l] + ": " + e.message);
    throw e;
  }
}

async function reconcile(bondId, l, tokenId, vault) {
  const pos = (await deps.pool.query("select record, address, units from token_positions where bond = $1 and ledger = $2 and network = $3", [bondId, l, net(l)])).rows;
  const held = new Map();
  for (const p of pos) { if (!held.has(p.record)) held.set(p.record, []); held.get(p.record).push({ address: p.address, units: Number(p.units) }); }
  const want = await wanted(deps.pool, bondId, l, tokenId, vault, held);
  const takes = [], gives = [];
  for (const record of new Set([...held.keys(), ...Object.keys(want)])) {
    const d = want[record], cur = held.get(record) || [];
    for (const p of cur) {
      if (!d || p.address !== d.address) takes.push({ bond: bondId, record, kind: "take", address: p.address, amount: p.units, memo: d?.anchor });
      else if (p.units > d.units) takes.push({ bond: bondId, record, kind: "take", address: p.address, amount: p.units - d.units, memo: d.anchor });
    }
    const have = cur.find((p) => d && p.address === d.address)?.units || 0;
    if (d && d.units > have) gives.push({ bond: bondId, record, kind: "give", address: d.address, amount: d.units - have, memo: d.anchor });
  }
  let failed = false;
  for (const op of [...takes, ...gives]) {
    try { await runOp(l, tokenId, op); } catch (e) { failed = true; console.error("Tokens:", LEDGER_NAME[l], op.kind, op.record, "-", e.message); }
  }
  for (const record of Object.keys(want)) if (!failed) await clearRecord(record);
  if (takes.length || gives.length) await deps.bump();
}

/* ---------------- following the ledger ---------------- */

const tx = async (fn) => {
  const c = await deps.pool.connect();
  try { await c.query("begin"); const r = await fn(c); await c.query("commit"); return r; }
  catch (e) { await c.query("rollback").catch(() => {}); throw e; }
  finally { c.release(); }
};

async function nextId(c, bondId) {
  const ids = (await c.query("select id from assignments where bond = $1", [bondId])).rows.map((r) => Number(String(r.id).match(/-A(\d+)$/)?.[1] || 0));
  return bondId + "-A" + String(Math.max(0, ...ids) + 1).padStart(5, "0");
}

/** One transfer seen on the ledger: `from` sent `it.amount` units to `it.to`. */
async function ingest(bondId, l, tokenId, from, it, accts) {
  const L = MODS[l];
  return tx(async (c) => {
    if (it.to === from) return false;
    if ((await c.query("insert into token_seen (ledger, network, hash, receiver) values ($1, $2, $3, $4) on conflict do nothing", [l, net(l), it.hash, it.to])).rowCount === 0) return false;
    await c.query("select id from bonds where id = $1 for update", [bondId]);
    const src = (await c.query(`select p.record, p.units, a.data from token_positions p join assignments a on a.id = p.record
      where p.bond = $1 and p.ledger = $2 and p.network = $3 and p.address = $4 and p.units > 0 order by a.created_at, a.id`, [bondId, l, net(l), from])).rows;
    const toRegistry = it.to === accts.issuer || it.to === accts.vault;
    let left = it.amount;
    const day = deps.dayLabel(), stamp = LEDGER_NAME[l] + " · " + it.hash;
    for (const p of src) {
      if (left <= 1e-9) break;
      const k = Math.min(Number(p.units), left), cents = Math.round(k * 100);
      left -= k;
      await c.query("update token_positions set units = units - $5 where record = $1 and ledger = $2 and network = $3 and address = $4", [p.record, l, net(l), from, k]);
      await c.query("delete from token_positions where record = $1 and ledger = $2 and network = $3 and address = $4 and units <= 0", [p.record, l, net(l), from]);
      await c.query("update assignments set data = jsonb_set(data, '{units}', to_jsonb(((data->>'units')::numeric - $2)::bigint)), rev = rev + 1 where id = $1", [p.record, cents]);
      const ev = (id, e, ref) => c.query("insert into events (eid, bond, assignment, data) values ($1, $2, $3, $4)", [crypto.randomUUID(), bondId, id,
        { bond: bondId, id, t: deps.stampNow(), ev: e, actor: "LEDGER", ref }]);
      if (toRegistry) {
        await c.query("update bonds set data = jsonb_set(data, '{unassigned}', to_jsonb(((data->>'unassigned')::numeric + $2)::bigint)), rev = rev + 1 where id = $1", [bondId, cents]);
        if (it.to === accts.vault) await c.query(`insert into token_positions (record, bond, ledger, network, address, units) values ($1, $2, $3, $4, $5, $6)
          on conflict (record, ledger, network, address) do update set units = token_positions.units + excluded.units`, [bondId + RETURNED, bondId, l, net(l), it.to, k]);
        await ev(p.record, "UnitsReturned", k + " units sent back to the registry · " + stamp);
        continue;
      }
      const id = await nextId(c, bondId);
      const child = { bond: bondId, id, parent: p.record, origin: "LedgerTransfer", assignor: p.data.party, party: "Wallet " + it.to,
        contact: null, position: null, address: null, units: cents, issuedUnits: cents, status: "Accepted", created: day, accepted: day,
        credLocked: false, lockKind: null, lockReason: null, lockedOn: null, unlockRequested: false, docHash: null, filingRef: null, deliveryRef: null,
        ledgerTransfer: { ledger: l, network: net(l), tx: it.hash, from, to: it.to, units: k } };
      await c.query("insert into assignments (id, bond, data) values ($1, $2, $3)", [id, bondId, child]);
      await c.query(`insert into token_positions (record, bond, ledger, network, address, units) values ($1, $2, $3, $4, $5, $6)`, [id, bondId, l, net(l), it.to, k]);
      await c.query(`insert into xrpl_nft_refs (ref, wallet, ledger, updated_at, updated_by) values ($1, $2, $3, now(), 'ledger')
        on conflict (ref) do update set wallet = excluded.wallet, ledger = excluded.ledger, updated_at = now(), updated_by = 'ledger'`, [id, it.to, l]);
      await c.query("insert into token_follow (ledger, network, token_id, address, cursor) values ($1, $2, $3, $4, $5) on conflict do nothing", [l, net(l), tokenId, it.to, it.cursor]);
      await deps.openAccess(c, id);
      await ev(p.record, "UnitsSent", k + " units to " + it.to + " (record " + id + ") · " + stamp);
      await ev(id, "AssignedOnLedger", k + " units from " + from + " (record " + p.record + ") · " + stamp);
    }
    if (left > 1e-9) await c.query(`update token_assets set last_error = $4, error_at = now() where bond = $1 and ledger = $2 and network = $3`,
      [bondId, l, net(l), from + " sent " + it.amount + " units, " + left + " more than the register knew it held (" + it.hash + ")."]);
    await c.query("update token_follow set cursor = $5 where ledger = $1 and network = $2 and token_id = $3 and address = $4", [l, net(l), tokenId, from, it.cursor]);
    await c.query("update meta set version = version + 1 where k = 'v'");
    return true;
  });
}

async function follow(bondId, l, tokenId, accts) {
  const L = MODS[l];
  for (let pass = 0; pass < 5; pass++) {
    // Every wallet the registry believes holds units is followed, from where it first got them.
    await deps.pool.query(`insert into token_follow (ledger, network, token_id, address, cursor)
      select distinct ledger, network, $4, address, null from token_positions where bond = $1 and ledger = $2 and network = $3 and units > 0 and address <> all($5)
      on conflict do nothing`, [bondId, l, net(l), tokenId, [accts.issuer, accts.vault].filter(Boolean)]);
    const fs = (await deps.pool.query("select address, cursor from token_follow where ledger = $1 and network = $2 and token_id = $3", [l, net(l), tokenId])).rows;
    let any = false;
    for (const f of fs) {
      const items = await L.outflows(tokenId, f.address, f.cursor);
      for (const it of items) if (await ingest(bondId, l, tokenId, f.address, it, accts)) any = true;
    }
    if (!any) return;
  }
}

/** Wallets whose balance on the ledger differs from what the register says they hold. */
async function check(bondId, l, tokenId, accts) {
  const rows = (await deps.pool.query(`select address, sum(units) as units from token_positions where bond = $1 and ledger = $2 and network = $3
    and address <> all($4) group by address`, [bondId, l, net(l), [accts.issuer, accts.vault].filter(Boolean)])).rows;
  const off = [];
  for (const r of rows) {
    const b = await MODS[l].balanceOf(tokenId, r.address).catch(() => null);
    if (b != null && Math.abs(b - Number(r.units)) > 1e-7) off.push(r.address + " holds " + b + ", the register says " + Number(r.units));
  }
  await noteToken(bondId, l, off.length ? "Balances differ from the register: " + off.join("; ") + "." : null);
}

/* ---------------- the sync ---------------- */

let running = Promise.resolve();
export function syncBond(bondId) {
  if (!enabled) return Promise.resolve();
  const run = running.then(() => syncBondNow(bondId), () => syncBondNow(bondId));
  running = run.catch(() => {});
  return run;
}
async function syncBondNow(bondId) {
  const b = await bondRow(deps.pool, bondId);
  if (BY_ISSUER) return syncByIssuer(bondId, b).catch(async (e) => { console.error("Tokens:", bondId, "-", e.message); await noteToken(bondId, "xrpl", e.message); });
  for (const l of ledgers) {
    if (!canIssue(l)) continue;
    try {
      const accts = await MODS[l].setup();
      await publish(l, accts);
      if (!(await settlePending(l))) continue;
      if (!live(b)) continue;
      const tokenId = await tokenFor(bondId, l, b);
      if (!tokenId) continue;
      await follow(bondId, l, tokenId, accts);
      await reconcile(bondId, l, tokenId, accts.vault);
      await check(bondId, l, tokenId, accts);
    } catch (e) {
      console.error("Tokens:", bondId, "on", LEDGER_NAME[l], "-", e.message);
      await noteToken(bondId, l, e.message);
    }
  }
}
export async function syncAll() {
  const ids = (await deps.pool.query("select id from bonds where review = 'approved' order by id")).rows.map((r) => r.id);
  for (const id of ids) await syncBond(id);
  if (BY_ISSUER) {
    // Each issuer's own wallet: its spare XRP, for the console.
    for (const { xrpl_account: a } of (await deps.pool.query("select distinct xrpl_account from issuers where xrpl_account is not null")).rows) {
      const f = await xrpl.fundsOf(a).catch(() => null);
      if (f) await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v", ["issuer_funds_" + net("xrpl") + "_" + a, JSON.stringify(f)]);
    }
    return;
  }
  for (const l of ledgers) if (canIssue(l)) {
    await MODS[l].setup().then((a) => publish(l, a)).catch((e) => console.error("Tokens:", LEDGER_NAME[l], "accounts -", e.message));
    const f = await MODS[l].funds().catch(() => null);
    if (f) {
      await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v", ["tokens_" + l + "_" + net(l) + "_funds", JSON.stringify(f)]);
      if (f.low) console.error("Tokens:", LEDGER_NAME[l], "accounts have", Number(f.spare).toFixed(2), f.unit, "to spare; add", f.unit, "to keep issuing");
    }
  }
}
export function start() {
  if (!enabled || !deps) return;
  console.log("Bond units on", ledgers.map((l) => LEDGER_NAME[l] + " " + net(l) + (canIssue(l) ? "" : " (no key)")).join(", "));
  const run = () => syncAll().catch((e) => console.error("Tokens sync:", e.message));
  setTimeout(run, 3000);
  setInterval(run, SYNC_MS);
  listen();
}
async function listen() {
  try {
    const c = await deps.pool.connect();
    c.on("notification", (m) => { if (m.channel === "xrpl_sync" && m.payload) syncBond(m.payload).catch((e) => console.error("Tokens: syncing", m.payload, "-", e.message)); });
    c.on("error", () => { c.release(true); setTimeout(listen, 5000); });
    await c.query("listen xrpl_sync");
  } catch (e) { console.error("Tokens: listening -", e.message); setTimeout(listen, 5000); }
}
export async function requestSync(c, bondId) { if (enabled) await c.query("select pg_notify('xrpl_sync', $1)", [String(bondId)]); }

/* ---------------- signed by the issuer, in Xaman ---------------- */

const OPEN = ["awaiting", "requested", "pending"];
const X = "xrpl";

/** Whether each transaction the issuer was asked for has been signed, and what the ledger made of it. */
async function settleByIssuer(bondId) {
  const ops = (await deps.pool.query("select * from token_ops where bond = $1 and ledger = $2 and network = $3 and state = any($4) order by created_at",
    [bondId, X, net(X), ["requested", "pending"]])).rows;
  let changed = false;
  for (const op of ops) {
    if (op.state === "requested") {
      const r = await xaman.readPayload(op.payload).catch(() => null);
      if (!r || r.state === "pending") continue;
      if (r.state === "signed" && r.txid) {
        await deps.pool.query("update token_ops set state = 'pending', tx = $2 where id = $1 and state = 'requested'", [op.id, r.txid]);
        op.state = "pending"; op.tx = r.txid;
      } else {
        // Declined, expired or cancelled in Xaman: it waits to be asked for again.
        await deps.pool.query("update token_ops set state = 'awaiting', payload = null, link = null, qr = null, requested_at = null where id = $1 and state = 'requested'", [op.id]);
        changed = true; continue;
      }
    }
    const s = await xrpl.txMatches(op.tx, op.account, JSON.parse(op.txjson));
    if (s === "pending") continue;
    changed = true;
    if (s === "gone") { await deps.pool.query("update token_ops set state = 'awaiting', tx = null, payload = null, link = null, qr = null, requested_at = null where id = $1", [op.id]); continue; }
    if (s === "failed") { await deps.pool.query("update token_ops set state = 'failed', error = 'The transaction failed on the ledger, or wasn''t the one asked for.' where id = $1", [op.id]); continue; }
    if (op.kind === "create") {
      const id = await xrpl.tokenFromCreate(op.tx, bondId, op.account);
      if (!id) { await deps.pool.query("update token_ops set state = 'failed', error = 'No token was made.' where id = $1", [op.id]); continue; }
      await deps.pool.query(`insert into token_assets (bond, ledger, network, token_id, create_tx, anchor, account, ready) values ($1, $2, $3, $4, $5, $6, $7, true)
        on conflict (bond, ledger, network) do update set token_id = excluded.token_id, create_tx = excluded.create_tx, account = excluded.account, ready = true`,
        [bondId, X, net(X), id, op.tx, op.memo, op.account]);
      await deps.pool.query("update token_ops set state = 'done', done_at = now() where id = $1", [op.id]);
      await deps.event(bondId, null, "TokenCreated", LEDGER_NAME[X] + " " + id + " · issued from " + op.account + ", approved in Xaman · " + op.tx);
      continue;
    }
    await tx((c) => applyOp(c, op));
    await deps.event(op.bond, op.record, op.kind === "give" ? "UnitsIssued" : "UnitsTakenBack",
      LEDGER_NAME[X] + " " + op.amount + " " + (op.kind === "give" ? "to " : "from ") + op.address + ", approved by the issuer in Xaman · " + op.tx);
  }
  if (changed) await deps.bump();
}

/** Keeps one waiting transaction per need: updated when the need changes, removed when it's gone.
    Ones already sent to Xaman stay as they are (the issuer may still sign them; the next sync corrects). */
async function want(bondId, needs) {
  const open = (await deps.pool.query("select * from token_ops where bond = $1 and ledger = $2 and network = $3 and state = any($4)", [bondId, X, net(X), OPEN])).rows;
  const key = (o) => o.kind + "|" + o.record + "|" + o.address;
  const have = new Map(open.map((o) => [key(o), o]));
  let changed = false;
  for (const n of needs) {
    const o = have.get(key(n));
    have.delete(key(n));
    const txjson = JSON.stringify(n.txjson);
    if (o && o.state !== "awaiting") continue;
    if (o && o.txjson === txjson) continue;
    if (o) await deps.pool.query("update token_ops set amount = $2, memo = $3, txjson = $4, account = $5 where id = $1 and state = 'awaiting'", [o.id, n.amount, n.memo || null, txjson, n.account]);
    else await deps.pool.query(`insert into token_ops (id, bond, ledger, network, record, kind, address, amount, memo, account, txjson, state) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'awaiting')`,
      ["top_" + crypto.randomBytes(9).toString("base64url"), bondId, X, net(X), n.record, n.kind, n.address, n.amount, n.memo || null, n.account, txjson]);
    changed = true;
  }
  for (const o of have.values()) if (o.state === "awaiting") { await deps.pool.query("delete from token_ops where id = $1 and state = 'awaiting'", [o.id]); changed = true; }
  if (changed) await deps.bump();
}

async function syncByIssuer(bondId, b) {
  await settleByIssuer(bondId);
  if (!live(b)) return;
  const asset = (await deps.pool.query("select * from token_assets where bond = $1 and ledger = $2 and network = $3", [bondId, X, net(X)])).rows[0];
  if (!asset?.token_id) {
    // The bond's token comes first, from the issuer's own wallet.
    if (!b.xrpl_account) { await noteToken(bondId, X, null); return want(bondId, []); }
    const anchor = bondAnchor({ ...b.data, id: bondId });
    return want(bondId, [{ kind: "create", record: bondId, address: b.xrpl_account, account: b.xrpl_account, amount: 0, memo: anchor,
      txjson: { ...xrpl.txs.create({ bond: bondId, title: b.data.title, anchor, issuerName: b.legal_name }), Account: b.xrpl_account } }]);
  }
  // A token the registry made with its own key, before the issuer signed: left as it is.
  if (!asset.account) { await noteToken(bondId, X, "Made with the registry's own key before the issuer signed; it isn't changed any more."); return want(bondId, []); }
  const tokenId = asset.token_id, account = asset.account;
  const accts = { issuer: account, vault: null };
  await follow(bondId, X, tokenId, accts);
  // What's on the ledger, plus what the issuer has already approved or been asked for.
  const pos = (await deps.pool.query("select record, address, units from token_positions where bond = $1 and ledger = $2 and network = $3", [bondId, X, net(X)])).rows;
  const flying = (await deps.pool.query("select record, kind, address, amount from token_ops where bond = $1 and ledger = $2 and network = $3 and state = any($4)",
    [bondId, X, net(X), ["requested", "pending"]])).rows;
  const held = new Map();
  const add = (record, address, n) => {
    if (!held.has(record)) held.set(record, []);
    const l = held.get(record), x = l.find((p) => p.address === address);
    if (x) x.units += n; else l.push({ address, units: n });
  };
  for (const p of pos) add(p.record, p.address, Number(p.units));
  for (const f of flying) if (f.kind !== "create") add(f.record, f.address, f.kind === "give" ? Number(f.amount) : -Number(f.amount));
  for (const [r, l] of held) held.set(r, l.filter((p) => p.units > 0));
  const wantNow = await wanted(deps.pool, bondId, X, tokenId, null, held);
  const needs = [];
  for (const record of new Set([...held.keys(), ...Object.keys(wantNow)])) {
    const d = wantNow[record], cur = held.get(record) || [];
    for (const p of cur) {
      const n = !d || p.address !== d.address ? p.units : p.units > d.units ? p.units - d.units : 0;
      if (n > 0) needs.push({ kind: "take", record, address: p.address, amount: n, memo: d?.anchor, account, txjson: { ...xrpl.txs.take(tokenId, p.address, n, d?.anchor), Account: account } });
    }
    const have = cur.find((p) => d && p.address === d.address)?.units || 0;
    if (d && d.units > have) needs.push({ kind: "give", record, address: d.address, amount: d.units - have, memo: d.anchor, account,
      txjson: { ...xrpl.txs.give(tokenId, d.address, d.units - have, d.anchor), Account: account } });
  }
  await want(bondId, needs);
  await check(bondId, X, tokenId, accts);
}

const opSays = (o) => o.kind === "create" ? "Create the token for " + o.bond + " on the XRP Ledger"
  : o.kind === "give" ? "Send " + Number(o.amount).toLocaleString("en-US") + " units of " + o.bond + " to " + o.address + " (" + o.record + ")"
  : "Take back " + Number(o.amount).toLocaleString("en-US") + " units of " + o.bond + " from " + o.address + " (" + o.record + ")";

/** The issuer's transactions waiting for it, for the console. */
export async function waitingFor(q, issuerId) {
  if (!enabled || !BY_ISSUER) return [];
  const rows = (await q.query(`select o.* from token_ops o join bonds b on b.id = o.bond where b.issuer_id = $1 and o.ledger = $2 and o.network = $3
    and (o.state = any($4) or (o.state = 'failed' and o.created_at > now() - interval '7 days')) order by o.created_at`, [issuerId, X, net(X), OPEN])).rows;
  return rows.map((o) => ({ id: o.id, bond: o.bond, record: o.record, kind: o.kind, units: Number(o.amount), address: o.address, account: o.account,
    state: o.state, says: opSays(o), error: o.error || null, tx: o.tx, txUrl: o.tx ? xrpl.txUrl(o.tx) : null,
    request: o.state === "requested" ? { uuid: o.payload, link: o.link, qrPng: o.qr } : null }));
}

/** Sends one waiting transaction to the issuer's Xaman. */
export async function askIssuer(q, issuerId, opId) {
  const o = (await q.query(`select o.* from token_ops o join bonds b on b.id = o.bond where o.id = $1 and b.issuer_id = $2`, [opId, issuerId])).rows[0];
  if (!o) throw new TokenError("No such transaction.", 404);
  if (o.state === "requested" && o.payload) {
    const r = await xaman.readPayload(o.payload).catch(() => null);
    if (r?.state === "pending") return { uuid: o.payload, link: o.link, qrPng: o.qr };
  }
  if (!["awaiting", "requested"].includes(o.state)) throw new TokenError("That transaction isn't waiting for approval any more.", 409);
  const p = await xaman.createPayload({ txjson: JSON.parse(o.txjson), instruction: opSays(o) + ".", expireMinutes: 24 * 60,
    network: net(X) === "mainnet" ? "MAINNET" : "TESTNET" });
  await q.query("update token_ops set state = 'requested', payload = $2, link = $3, qr = $4, requested_at = now() where id = $1", [o.id, p.uuid, p.link, p.qrPng]);
  return p;
}

/** Where the issuer's approval of one transaction stands; once signed, the sync takes it from there. */
export async function issuerAnswer(q, issuerId, opId) {
  const o = (await q.query(`select o.* from token_ops o join bonds b on b.id = o.bond where o.id = $1 and b.issuer_id = $2`, [opId, issuerId])).rows[0];
  if (!o) throw new TokenError("No such transaction.", 404);
  if (o.state !== "requested") return { state: o.state === "awaiting" ? "expired" : o.state === "pending" ? "signed" : o.state };
  const r = await xaman.readPayload(o.payload);
  if (r.state === "signed") syncBond(o.bond).catch((e) => console.error("Tokens: syncing", o.bond, "-", e.message));
  else if (r.state !== "pending") await settleByIssuer(o.bond);
  return { state: r.state };
}

/** The issuer's own wallet's XRP, as the last sync saw it. */
export async function issuerFunds(q, account) {
  if (!account) return null;
  const v = (await q.query("select v from xrpl_state where k = $1", ["issuer_funds_" + net(X) + "_" + account])).rows[0]?.v;
  return v ? JSON.parse(v) : null;
}

/* ---------------- what the apps show ---------------- */

export async function checkWallet(l, w) {
  if (!w) return null;
  if (!MODS[l]?.addressOk(w)) return "That isn't a " + LEDGER_NAME[l] + " address.";
  const a = await accounts(l);
  if (w === a.issuer || w === a.vault) return "That's one of the registry's own accounts. Enter your wallet's address.";
  return null;
}
// Each ledger's accounts, kept in the clear for the other services, which show them and never sign.
const acctKey = (l, k) => "tokens_" + l + "_" + net(l) + "_" + k;
async function publish(l, a) {
  await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2), ($3, $4) on conflict (k) do update set v = excluded.v",
    [acctKey(l, "issuer"), a.issuer, acctKey(l, "vault"), a.vault]);
}
async function accounts(l) {
  const rows = (await deps.pool.query("select k, v from xrpl_state where k = any($1)", [[acctKey(l, "issuer"), acctKey(l, "vault")]])).rows;
  const m = Object.fromEntries(rows.map((r) => [r.k.endsWith("vault") ? "vault" : "issuer", r.v]));
  return { issuer: m.issuer || null, vault: m.vault || null };
}

export async function info({ issuer = false } = {}) {
  const out = { model, signer, default: DEFAULT, ledgers: {} };
  for (const l of ledgers) {
    if (BY_ISSUER && l !== X) continue;
    const a = await accounts(l);
    const f = issuer ? (await deps.pool.query("select v from xrpl_state where k = $1", ["tokens_" + l + "_" + net(l) + "_funds"])).rows[0]?.v : null;
    out.ledgers[l] = { name: LEDGER_NAME[l], network: net(l), explorer: MODS[l].explorer, account: BY_ISSUER ? null : a.issuer, vault: BY_ISSUER ? null : a.vault, coin: MODS[l].coin, signer,
      ready: canIssue(l), ...(f ? { funds: JSON.parse(f) } : {}) };
  }
  return out;
}

/** The apps' entries: each bond's token on each ledger, and each record's units (with the issuer's settings and notes). */
export async function listFor(q, refs, { withErrors = false } = {}) {
  if (!enabled || !refs.length) return [];
  const out = [];
  const assets = (await q.query("select * from token_assets where bond = any($1) and token_id is not null", [refs])).rows.filter((r) => ledgers.includes(r.ledger) && r.network === net(r.ledger));
  const tokenOf = new Map(assets.map((r) => [r.bond + "|" + r.ledger, r.token_id]));
  const pos = (await q.query("select record, bond, ledger, network, address, units from token_positions where record = any($1) or bond = any($1)", [refs])).rows
    .filter((r) => ledgers.includes(r.ledger) && r.network === net(r.ledger));
  const accts = Object.fromEntries(await Promise.all(ledgers.map(async (l) => [l, await accounts(l)])));
  for (const a of assets) {
    const L = MODS[a.ledger];
    const outstanding = pos.filter((p) => p.bond === a.bond && p.ledger === a.ledger && !p.record.endsWith(RETURNED)).reduce((s, p) => s + Number(p.units), 0);
    out.push({ ref: a.bond, kind: "bond", ledger: a.ledger, tokenId: a.token_id, url: L.tokenUrl(a.token_id), txUrl: a.create_tx ? L.txUrl(a.create_tx) : null,
      anchor: a.anchor ? JSON.parse(a.anchor) : null, outstanding, optIn: L.optIn(a.token_id), ...(withErrors ? { error: a.last_error } : {}) });
  }
  for (const p of pos) {
    if (!refs.includes(p.record)) continue;
    const L = MODS[p.ledger], vault = accts[p.ledger].vault;
    const tokenId = tokenOf.get(p.bond + "|" + p.ledger) || null;
    out.push({ ref: p.record, kind: "record", ledger: p.ledger, tokenId, units: Number(p.units), address: p.address, heldByRegistry: p.address === vault,
      url: L.addressUrl(p.address), tokenUrl: tokenId ? L.tokenUrl(tokenId) : null, optIn: tokenId ? L.optIn(tokenId) : null });
  }
  // Signed by the issuer: units on their way, waiting for its approval.
  if (BY_ISSUER) {
    const w = (await q.query("select record, kind, address, amount, state from token_ops where record = any($1) and ledger = $2 and network = $3 and state = any($4) and kind <> 'create'",
      [refs, X, net(X), OPEN])).rows;
    for (const o of w) {
      const entry = out.find((x) => x.ref === o.record && x.kind === "record") || (() => { const e = { ref: o.record, kind: "record", ledger: X, waiting: [] }; out.push(e); return e; })();
      (entry.waiting ||= []).push({ kind: o.kind, units: Number(o.amount), address: o.address, state: o.state });
    }
  }
  if (withErrors) {
    const prefs = (await q.query("select ref, wallet, ledger, request_ledger, request_wallet, requested_at, last_error, error_at from xrpl_nft_refs where ref = any($1)", [refs])).rows;
    for (const p of prefs) {
      const setting = { wallet: p.wallet, ledger: ledgerFor(p.ledger), request: p.request_ledger ? { ledger: p.request_ledger, wallet: p.request_wallet, at: p.requested_at } : null };
      const mine = out.filter((x) => x.ref === p.ref && x.kind === "record");
      for (const x of mine) Object.assign(x, { setting, error: p.last_error });
      if (!mine.length) out.push({ ref: p.ref, kind: "record", ledger: setting.ledger, setting, error: p.last_error });
    }
  }
  return out;
}

/** The registry's transactions for these records, oldest first, with links. */
export async function historyFor(q, refs) {
  const rows = (await q.query("select * from token_ops where record = any($1) and state = 'done' order by done_at", [refs])).rows;
  return rows.filter((r) => MODS[r.ledger]).map((r) => ({ ref: r.record, ledger: r.ledger, kind: r.kind, address: r.address, units: Number(r.amount),
    at: r.done_at, tx: r.tx, txUrl: MODS[r.ledger].txUrl(r.tx), anchor: r.memo ? JSON.parse(r.memo) : null, anchorHash: r.memo ? MODS[r.ledger].hashOf(r.memo) : null }));
}

/** The register's assets, for stellar.toml. */
export async function tomlCurrencies(q) {
  if (!ledgers.includes("stellar")) return "";
  const rows = (await q.query("select bond, token_id from token_assets where ledger = 'stellar' and network = $1 and token_id is not null order by bond", [net("stellar")])).rows;
  return stellar.tomlCurrencies(rows);
}
export async function stellarAccounts() { return ledgers.includes("stellar") ? accounts("stellar") : null; }

// The NFT-era calls the apps still make: there are no offers to accept or NFTs to re-issue.
export async function reissue() { throw new TokenError("Units aren't re-issued; the registry keeps them in step with the register.", 409); }
export async function metadata() { return null; }
