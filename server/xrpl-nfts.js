// NFTs on the XRP Ledger: a public, checkable proof of each approved bond and each assignment in
// effect. The register stays the record; every NFT is a snapshot of it, and this module keeps the
// ledger in step:
//   - each approved bond gets one NFT, held by the registry's minting account;
//   - each assignment in effect gets one NFT for its amount. The registry holds it until the issuer
//     records the assignee's XRP wallet; it is then offered to that wallet, and the assignee accepts.
//   - every NFT is burnable by the registry (defeasible). An assignment's NFT is locked to its
//     holder unless the issuer makes it transferable; a transferable one can be sent on by its
//     holder, and the register still decides who holds the assignment.
//   - when the register changes (a new amount, an assign-out, a closed record), the old NFT is
//     burned and, if the record is still in effect, a new one is issued.
// Off unless XRPL_NFTS is "testnet" or "mainnet". Only the issuer service runs the sync; every
// service reads the results from Postgres. Talks to the ledger over JSON-RPC (HTTPS).
//   XRPL_NFTS        testnet | mainnet
//   XRPL_NFT_SEED    the minting account's secret (required on mainnet; on testnet one is made and
//                    funded from the faucet, sealed in the database, if it isn't set)
//   XRPL_RPC_URL     a rippled JSON-RPC endpoint (default: XRPL Labs' testnet, or xrplcluster.com)
//   ASSIGNEE_URL     the public registry, which each NFT's URI points to
import crypto from "node:crypto";
import xrpl from "xrpl";

const MODE = String(process.env.XRPL_NFTS || "").trim().toLowerCase();
export const enabled = MODE === "testnet" || MODE === "mainnet";
export const network = MODE === "mainnet" ? "mainnet" : "testnet";
const RPC = (process.env.XRPL_RPC_URL || (network === "mainnet" ? "https://xrplcluster.com" : "https://testnet.xrpl-labs.com")).replace(/\/+$/, "");
const FAUCET = process.env.XRPL_FAUCET_URL || "https://faucet.altnet.rippletest.net/accounts";
export const explorer = network === "mainnet" ? "https://livenet.xrpl.org" : "https://testnet.xrpl.org";
const REGISTRY = (process.env.ASSIGNEE_URL || process.env.VITE_ASSIGNEE_SITE || "https://registry.omni-stance.com").replace(/\/+$/, "");
const SYNC_MS = Number(process.env.XRPL_SYNC_MS || 2 * 60_000);

// NFToken flags
const BURNABLE = 0x1, TRANSFERABLE = 0x8, SELL = 0x1;
// Statuses of an assignment in effect. Offers (Issued, awaiting a credential) and closed records get no NFT.
const NOT_YET = ["AwaitingCredential", "CredentialRequested", "Issued"];
const CLOSED = ["Redeemed", "Superseded", "Cancelled", "Rejected"];
const R_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
export const addressOk = (a) => R_ADDRESS.test(String(a || "")) && xrpl.isValidClassicAddress(String(a));

export const SCHEMA = `
  -- One row per NFT minted for a bond (ref = bond ID) or an assignment (ref = record ID). The live
  -- one has burned_at null. A row with mint_tx and no nft_id is a mint still being confirmed.
  create table if not exists xrpl_nfts (
    id text primary key, ref text not null, kind text not null, bond text not null, network text not null,
    nft_id text, units bigint not null, transferable boolean not null default false, uri text not null,
    owner text, offer_id text, offer_to text, mint_tx text, minted_at timestamptz,
    burned_at timestamptz, burn_tx text, burn_reason text, created_at timestamptz not null default now());
  create unique index if not exists xrpl_nfts_live on xrpl_nfts (network, ref) where burned_at is null;
  -- The issuer's choices for a record's NFT, and the last thing that went wrong with it.
  create table if not exists xrpl_nft_refs (
    ref text primary key, transferable boolean not null default false, wallet text,
    last_error text, error_at timestamptz, updated_at timestamptz not null default now(), updated_by text);
  create table if not exists xrpl_state (k text primary key, v text not null);
  -- The fingerprints anchored in the mint transaction's memo (JSON), as minted.
  alter table xrpl_nfts add column if not exists anchor text;
`;

export class NftError extends Error { constructor(m, status = 502) { super(m); this.status = status; } }

let deps = null; // { pool, seal, unseal, bump, event }
export function init(d) { deps = d; }

/* ---------------- the ledger, over JSON-RPC ---------------- */

async function rpc(method, params = {}) {
  let r;
  try {
    r = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params: [params] }), signal: AbortSignal.timeout(20_000) });
  } catch (e) { throw new NftError("The XRP Ledger didn't answer (" + (e.cause?.code || e.name) + ")."); }
  const j = await r.json().catch(() => null);
  if (!j?.result) throw new NftError("The XRP Ledger gave an unreadable answer (" + r.status + ").");
  return j.result;
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const toHex = (s) => Buffer.from(s, "utf8").toString("hex").toUpperCase();
export const taxonOf = (bondId) => parseInt(crypto.createHash("sha256").update(String(bondId)).digest("hex").slice(0, 8), 16) >>> 0;

// One submission at a time from the minting account, so sequence numbers never clash.
let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

/** Signs and submits `tx` from the minting account and waits until it's validated. `onSigned`
    gets the hash before it's sent, so a mint can be found again if the server stops midway. */
function submit(wallet, tx, onSigned) {
  return serial(async () => {
    const [acct, cur, fee] = await Promise.all([
      rpc("account_info", { account: wallet.classicAddress, ledger_index: "current" }),
      rpc("ledger_current"), rpc("fee")]);
    if (acct.error) throw new NftError("The minting account " + wallet.classicAddress + " isn't on the ledger yet (" + acct.error + ").");
    const drops = Math.min(Math.max(Number(fee.drops?.open_ledger_fee) || 12, 12), 5000);
    const lls = cur.ledger_current_index + 20;
    const { tx_blob, hash } = wallet.sign({ ...tx, Account: wallet.classicAddress, Sequence: acct.account_data.Sequence,
      Fee: String(drops), LastLedgerSequence: lls });
    if (onSigned) await onSigned(hash);
    const sub = await rpc("submit", { tx_blob });
    const er = sub.engine_result || sub.error || "unknown";
    if (!/^(tesSUCCESS|terQUEUED|terPRE_SEQ)$/.test(er) && !/^tec/.test(er))
      throw new NftError("The ledger refused the " + tx.TransactionType + ": " + er + (sub.engine_result_message ? " (" + sub.engine_result_message + ")" : ""), 502);
    return waitFor(hash, lls, tx.TransactionType);
  });
}

async function waitFor(hash, lls, type) {
  for (let i = 0; i < 90; i++) {
    await sleep(i < 5 ? 1500 : 3000);
    const t = await rpc("tx", { transaction: hash }).catch(() => null);
    if (t?.validated) {
      const res = t.meta?.TransactionResult;
      if (res !== "tesSUCCESS") throw new NftError("The " + type + " failed on the ledger: " + res, 502);
      return { hash, meta: t.meta };
    }
    if (t?.error === "txnNotFound" || !t?.validated) {
      const v = await rpc("ledger", { ledger_index: "validated" }).catch(() => null);
      if (Number(v?.ledger_index || v?.ledger?.ledger_index) > lls) return { hash, expired: true };
    }
  }
  throw new NftError("The " + type + " wasn't confirmed in time; the next sync checks it again.");
}

/** Where a transaction stands: "ok" with its meta, "failed", "gone" (never got in), or "pending". */
async function txState(hash) {
  const t = await rpc("tx", { transaction: hash }).catch(() => null);
  if (t?.validated) return t.meta?.TransactionResult === "tesSUCCESS" ? { state: "ok", meta: t.meta } : { state: "failed" };
  if (t?.error === "txnNotFound" && t.searched_all !== false) return { state: "gone" };
  return { state: "pending" };
}

/** Every NFT an account holds, by ID. */
async function heldBy(account) {
  const out = new Set();
  let marker;
  do {
    const r = await rpc("account_nfts", { account, ledger_index: "validated", limit: 400, ...(marker ? { marker } : {}) });
    if (r.error === "actNotFound") return out;
    if (r.error) throw new NftError("Couldn't read the NFTs of " + account + ": " + r.error);
    for (const n of r.account_nfts || []) out.add(n.NFTokenID);
    marker = r.marker;
  } while (marker);
  return out;
}

/** After `nftId` left `from`, who has it now (null if it was burned), from `from`'s recent transactions. */
async function whereItWent(from, nftId) {
  const r = await rpc("account_tx", { account: from, ledger_index_min: -1, ledger_index_max: -1, limit: 200, forward: false });
  for (const t of r.transactions || []) {
    const tx = t.tx_json || t.tx || {}, meta = t.meta || {};
    if (meta.TransactionResult !== "tesSUCCESS") continue;
    if (tx.TransactionType === "NFTokenBurn" && tx.NFTokenID === nftId) return { owner: null, hash: tx.hash || t.hash };
    if (tx.TransactionType === "NFTokenAcceptOffer" && meta.nftoken_id === nftId) {
      // A buy offer names the new owner; a sell offer was taken by whoever sent the accept.
      const offers = (meta.AffectedNodes || []).map((n) => n.DeletedNode).filter((n) => n?.LedgerEntryType === "NFTokenOffer");
      const buy = offers.find((o) => !((o.FinalFields?.Flags || 0) & SELL));
      return { owner: buy ? buy.FinalFields.Owner : tx.Account, hash: tx.hash || t.hash };
    }
  }
  return { owner: undefined };
}

/* ---------------- the minting account ---------------- */

let walletCache = null;
async function minter() {
  if (walletCache) return walletCache;
  const w = await loadMinter();
  // Kept in the clear for the other services, which show it and never sign.
  await deps.pool.query(`insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v`,
    [network + "_minter", w.classicAddress]);
  return (walletCache = w);
}

async function loadMinter() {
  const { pool, seal, unseal } = deps;
  if (process.env.XRPL_NFT_SEED) return xrpl.Wallet.fromSeed(process.env.XRPL_NFT_SEED.trim());
  if (network === "mainnet") throw new NftError("Set XRPL_NFT_SEED to the minting account's secret to issue NFTs on mainnet.", 503);
  const row = (await pool.query("select v from xrpl_state where k = 'testnet_seed'")).rows[0];
  if (row) return xrpl.Wallet.fromSeed(unseal(row.v));
  // Testnet: a new account, funded by the faucet, its secret sealed in the database.
  const w = xrpl.Wallet.generate();
  const r = await fetch(FAUCET, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ destination: w.classicAddress, userAgent: "bond-registry" }), signal: AbortSignal.timeout(60_000) })
    .catch(() => null);
  if (!r?.ok) throw new NftError("The XRPL testnet faucet didn't fund the minting account. The next sync tries again.");
  const saved = await pool.query("insert into xrpl_state (k, v) values ('testnet_seed', $1) on conflict (k) do nothing returning v", [seal(w.seed)]);
  if (!saved.rowCount) return loadMinter(); // another process made one first
  for (let i = 0; i < 20; i++) { // the faucet's payment lands within a few ledgers
    const a = await rpc("account_info", { account: w.classicAddress, ledger_index: "validated" }).catch(() => null);
    if (a?.account_data) break;
    await sleep(2000);
  }
  console.log("XRPL: testnet minting account", w.classicAddress);
  return w;
}

export async function minterAddress() {
  if (walletCache) return walletCache.classicAddress;
  return (await deps.pool.query("select v from xrpl_state where k = $1", [network + "_minter"])).rows[0]?.v || null;
}

/* ---------------- what the register calls for ---------------- */

const usd = (cents) => (Number(cents) / 100).toFixed(2);
// Each NFT's URI is its metadata on the public registry (XLS-24 style JSON: name, image, attributes), which
// wallets and explorers show; the amount it was minted for is part of the URI, so it's fixed on the ledger.
export const uriFor = (ref, units) => REGISTRY + "/api/nft/" + encodeURIComponent(ref) + "?amount=" + usd(units);
export const verifyUrl = (ref) => REGISTRY + "/assignee?id=" + encodeURIComponent(ref) + "#verify";

// What each mint anchors on the ledger, in its transaction's memo: the SHA-256 fingerprints of the
// documents on record. Kept compact (a memo holds at most 1 KB); keys always in this order.
const MEMO_TYPE = "bond-registry/anchor/v1";
const compact = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "")));
const bondAnchor = (d) => compact({ bond: d.id, total: usd(d.total), instrument: d.instrumentHash || null,
  ucc1: d.ucc1?.number || null, ucc1File: d.ucc1?.hash || null, master: d.masterHash || null });
const recordAnchor = (a) => compact({ record: a.id, bond: a.bond, amount: usd(a.units), instrument: a.docHash || null,
  ucc3: a.filingNumber || null, ucc3File: a.filingDoc || null, mailing: a.mailingDoc || null, receipt: a.receiptDoc || null });

/** The NFTs one bond should have now: { ref: { kind, units, transferable, wallet, anchor } }. */
async function wanted(c, bondId) {
  const b = (await c.query(`select b.data, b.review, i.status from bonds b join issuers i on i.id = b.issuer_id where b.id = $1`, [bondId])).rows[0];
  const out = {};
  if (!b || b.review !== "approved" || !["approved", "suspended"].includes(b.status)) return out;
  out[bondId] = { kind: "bond", units: Number(b.data.total), transferable: false, wallet: null, anchor: bondAnchor({ ...b.data, id: bondId }) };
  const recs = (await c.query("select data from assignments where bond = $1", [bondId])).rows.map((r) => r.data);
  const prefs = new Map((await c.query("select ref, transferable, wallet from xrpl_nft_refs where ref = any($1)", [recs.map((a) => a.id)])).rows.map((r) => [r.ref, r]));
  for (const a of recs) {
    if (NOT_YET.includes(a.status) || CLOSED.includes(a.status) || !(Number(a.units) > 0)) continue;
    const p = prefs.get(a.id);
    out[a.id] = { kind: "record", units: Number(a.units), transferable: !!p?.transferable, wallet: p?.wallet || null, anchor: recordAnchor(a) };
  }
  return out;
}

/* ---------------- keeping the ledger in step ---------------- */

const live = (c, ref) => c.query("select * from xrpl_nfts where network = $1 and ref = $2 and burned_at is null", [network, ref]).then((r) => r.rows[0] || null);
const noteError = (ref, msg) => deps.pool.query(`insert into xrpl_nft_refs (ref, last_error, error_at) values ($1, $2, now())
  on conflict (ref) do update set last_error = excluded.last_error, error_at = now()`, [ref, String(msg).slice(0, 500)]).catch(() => {});
const clearError = (ref) => deps.pool.query("update xrpl_nft_refs set last_error = null, error_at = null where ref = $1 and last_error is not null", [ref]);

async function mint(w, bondId, ref, want) {
  const { pool } = deps;
  const id = "nft_" + crypto.randomBytes(9).toString("base64url");
  const uri = uriFor(ref, want.units);
  await pool.query(`insert into xrpl_nfts (id, ref, kind, bond, network, units, transferable, uri, anchor)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, ref, want.kind, bondId, network, want.units, want.transferable, uri, want.anchor]);
  try {
    const r = await submit(w, { TransactionType: "NFTokenMint", NFTokenTaxon: taxonOf(bondId),
      Flags: BURNABLE | (want.transferable ? TRANSFERABLE : 0), URI: toHex(uri),
      Memos: [{ Memo: { MemoType: toHex(MEMO_TYPE), MemoFormat: toHex("application/json"), MemoData: toHex(want.anchor) } }] },
    (hash) => pool.query("update xrpl_nfts set mint_tx = $2 where id = $1", [id, hash]));
    if (r.expired) { await pool.query("delete from xrpl_nfts where id = $1 and nft_id is null", [id]); throw new NftError("The mint expired before it got into a ledger; the next sync tries again."); }
    await minted(id, r.meta, w.classicAddress);
  } catch (e) {
    // Signed but never sent: nothing to wait for.
    await pool.query("delete from xrpl_nfts where id = $1 and mint_tx is null", [id]);
    throw e;
  }
}

async function minted(id, meta, owner) {
  const { pool } = deps;
  const nftId = meta.nftoken_id || xrpl.getNFTokenID(meta);
  const row = (await pool.query("update xrpl_nfts set nft_id = $2, owner = $3, minted_at = now() where id = $1 returning *", [id, nftId, owner])).rows[0];
  await deps.event(row.bond, row.kind === "bond" ? "—" : row.ref, "NFTMinted", nftId);
}

async function burn(w, row, reason) {
  const { pool } = deps;
  const tx = { TransactionType: "NFTokenBurn", NFTokenID: row.nft_id, ...(row.owner && row.owner !== w.classicAddress ? { Owner: row.owner } : {}) };
  let hash = null;
  try {
    const r = await submit(w, tx, (h) => { hash = h; });
    if (r.expired) throw new NftError("The burn expired before it got into a ledger; the next sync tries again.");
  } catch (e) {
    // Already gone from the ledger (its holder burned it): record it as burned.
    if (!/tecNO_ENTRY/.test(e.message)) throw e;
    reason = reason + "; it was already gone from the ledger";
  }
  await pool.query("update xrpl_nfts set burned_at = now(), burn_tx = $2, burn_reason = $3, offer_id = null where id = $1", [row.id, hash, reason]);
  await deps.event(row.bond, row.kind === "bond" ? "—" : row.ref, "NFTBurned", row.nft_id);
}

async function offer(w, row, to) {
  const { pool } = deps;
  if (row.offer_id) await cancelOffer(w, row);
  const r = await submit(w, { TransactionType: "NFTokenCreateOffer", NFTokenID: row.nft_id, Amount: "0", Flags: SELL, Destination: to });
  if (r.expired) throw new NftError("The offer expired before it got into a ledger; the next sync tries again.");
  const offerId = r.meta.offer_id || (r.meta.AffectedNodes || []).map((n) => n.CreatedNode).find((n) => n?.LedgerEntryType === "NFTokenOffer")?.LedgerIndex;
  await pool.query("update xrpl_nfts set offer_id = $2, offer_to = $3 where id = $1", [row.id, offerId, to]);
  await deps.event(row.bond, row.ref, "NFTOffered", offerId);
}

async function cancelOffer(w, row) {
  try {
    const r = await submit(w, { TransactionType: "NFTokenCancelOffer", NFTokenOffers: [row.offer_id] });
    if (r.expired) throw new NftError("Cancelling the offer expired; the next sync tries again.");
  } catch (e) { if (!/tecNO_ENTRY|tecOBJECT_NOT_FOUND/.test(e.message)) throw e; }
  await deps.pool.query("update xrpl_nfts set offer_id = null, offer_to = null where id = $1", [row.id]);
  row.offer_id = null; row.offer_to = null;
}

/** Brings one record's or bond's NFT in line with the register. */
async function syncRef(w, bondId, ref, want, held) {
  const { pool } = deps;
  let row = await live(pool, ref);
  // A mint still being confirmed.
  if (row && !row.nft_id) {
    if (!row.mint_tx) { await pool.query("delete from xrpl_nfts where id = $1", [row.id]); row = null; }
    else {
      const s = await txState(row.mint_tx);
      if (s.state === "ok") { await minted(row.id, s.meta, w.classicAddress); row = await live(pool, ref); held.get(w.classicAddress)?.add(row.nft_id); }
      // Not found yet may still get in until its last ledger (about a minute and a half).
      else if (s.state === "pending" || (s.state === "gone" && Date.now() - new Date(row.created_at).getTime() < 180_000)) return false;
      else { await pool.query("delete from xrpl_nfts where id = $1", [row.id]); row = null; }
    }
  }
  // Where it is now: still with the registry, taken up by the assignee, sent on, or burned by its holder.
  if (row) {
    const owner = row.owner || w.classicAddress;
    if (!held.has(owner)) held.set(owner, await heldBy(owner));
    if (!held.get(owner).has(row.nft_id)) {
      let next = row.offer_to && owner === w.classicAddress ? { owner: row.offer_to } : await whereItWent(owner, row.nft_id);
      if (next.owner && row.offer_to === next.owner && owner === w.classicAddress) {
        if (!held.has(next.owner)) held.set(next.owner, await heldBy(next.owner));
        if (!held.get(next.owner).has(row.nft_id)) next = await whereItWent(owner, row.nft_id);
      }
      if (next.owner === null) {
        await pool.query("update xrpl_nfts set burned_at = now(), burn_tx = $2, burn_reason = 'burned by its holder', offer_id = null where id = $1", [row.id, next.hash || null]);
        await deps.event(row.bond, row.kind === "bond" ? "—" : row.ref, "NFTBurned", row.nft_id);
        row = null;
      } else if (next.owner) {
        await pool.query("update xrpl_nfts set owner = $2, offer_id = null, offer_to = null where id = $1", [row.id, next.owner]);
        const moved = next.owner !== row.offer_to;
        await deps.event(row.bond, row.ref, moved ? "NFTTransferred" : "NFTAccepted", next.owner);
        // A transferable NFT sent on by its holder: the wallet on record follows it, so a re-issue
        // goes to whoever holds it now. (A locked NFT can't be sent on.)
        if (moved && row.transferable && next.owner !== w.classicAddress) {
          await pool.query(`insert into xrpl_nft_refs (ref, transferable, wallet, updated_at, updated_by) values ($1, true, $2, now(), 'ledger')
            on conflict (ref) do update set wallet = excluded.wallet, updated_at = now(), updated_by = 'ledger'`, [row.ref, next.owner]);
          if (want) want.wallet = next.owner;
        }
        row = { ...row, owner: next.owner, offer_id: null, offer_to: null };
      }
    }
  }
  if (!want) {
    if (row) await burn(w, row, "the record is no longer in effect");
    return true;
  }
  if (row && (Number(row.units) !== want.units || row.transferable !== want.transferable || (row.anchor || null) !== want.anchor || row.uri !== uriFor(ref, want.units))) {
    await burn(w, row, Number(row.units) !== want.units ? "the amount changed" : row.transferable !== want.transferable ? "transferability changed"
      : (row.anchor || null) !== want.anchor ? (row.anchor ? "the documents on record changed" : "re-issued to anchor its document fingerprints")
      : "re-issued with metadata wallets can show");
    row = null;
  }
  // A locked NFT follows the register: a different wallet on record means a new NFT.
  if (row && !row.transferable && row.owner !== w.classicAddress && row.owner !== want.wallet) {
    await burn(w, row, "the assignee's wallet changed");
    row = null;
  }
  if (!row) { await mint(w, bondId, ref, want); row = await live(pool, ref); }
  if (row.owner === w.classicAddress) {
    if (want.wallet && row.offer_to !== want.wallet) await offer(w, row, want.wallet);
    else if (!want.wallet && row.offer_id) await cancelOffer(w, row);
  }
  return true;
}

const running = new Map();
/** Brings every NFT of one bond in line with the register. Safe to call often. */
export function syncBond(bondId) {
  if (!enabled || !deps) return Promise.resolve();
  if (running.has(bondId)) { running.get(bondId).again = true; return running.get(bondId).p; }
  const job = { again: false };
  job.p = (async () => {
    do {
      job.again = false;
      await syncBondNow(bondId);
    } while (job.again);
  })().finally(() => running.delete(bondId));
  running.set(bondId, job);
  return job.p;
}

async function syncBondNow(bondId) {
  const { pool } = deps;
  const c = await pool.connect();
  let changed = false;
  try {
    // One process at a time per bond, across every running copy of the issuer service.
    const key = parseInt(crypto.createHash("sha256").update("xrpl:" + bondId).digest("hex").slice(0, 8), 16) | 0;
    if (!(await c.query("select pg_try_advisory_lock($1) as ok", [key])).rows[0].ok) return;
    try {
      const w = await minter();
      const want = await wanted(c, bondId);
      const have = (await c.query("select ref from xrpl_nfts where network = $1 and bond = $2 and burned_at is null", [network, bondId])).rows.map((r) => r.ref);
      const refs = [...new Set([...Object.keys(want), ...have])];
      const held = new Map();
      // The bond first, then its records.
      refs.sort((a, b) => (a === bondId ? -1 : b === bondId ? 1 : a.localeCompare(b)));
      for (const ref of refs) {
        const before = JSON.stringify(await live(pool, ref));
        try {
          await syncRef(w, bondId, ref, want[ref] || null, held);
          await clearError(ref);
        } catch (e) {
          console.error("XRPL:", ref, "-", e.message);
          await noteError(ref, e.message);
        }
        if (JSON.stringify(await live(pool, ref)) !== before) changed = true;
      }
    } finally { await c.query("select pg_advisory_unlock($1)", [key]).catch(() => {}); }
  } finally { c.release(); }
  if (changed) { await checkFunds().catch(() => {}); await deps.bump(); }
}

// The minting account's XRP: what it holds, what the ledger locks as reserve, and what's left to spend.
const LOW_XRP = Number(process.env.XRPL_LOW_XRP || 5);
async function checkFunds() {
  const w = await minter();
  const [a, si] = await Promise.all([rpc("account_info", { account: w.classicAddress, ledger_index: "validated" }), rpc("server_info")]);
  if (!a.account_data) return;
  const vl = si.info?.validated_ledger || {};
  const balance = Number(a.account_data.Balance) / 1e6;
  const reserve = Number(vl.reserve_base_xrp ?? 1) + Number(vl.reserve_inc_xrp ?? 0.2) * Number(a.account_data.OwnerCount || 0);
  const spare = Math.round((balance - reserve) * 1e6) / 1e6;
  await deps.pool.query(`insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v`,
    [network + "_funds", JSON.stringify({ balance, reserve, spare, low: spare < LOW_XRP, lowAt: LOW_XRP, at: new Date().toISOString() })]);
  if (spare < LOW_XRP) console.error("XRPL: the minting account", w.classicAddress, "has", spare, "XRP to spare; add XRP to keep issuing NFTs");
}
export async function funds() {
  const v = (await deps.pool.query("select v from xrpl_state where k = $1", [network + "_funds"])).rows[0]?.v;
  return v ? JSON.parse(v) : null;
}

/** Every bond with something to do: approved bonds, and bonds with a live NFT. */
export async function syncAll() {
  if (!enabled || !deps) return;
  await checkFunds().catch((e) => console.error("XRPL: checking the minting account -", e.message));
  const { rows } = await deps.pool.query(`select id from bonds where review = 'approved'
    union select distinct bond from xrpl_nfts where network = $1 and burned_at is null`, [network]);
  for (const r of rows) await syncBond(r.id).catch((e) => console.error("XRPL: syncing", r.id, "-", e.message));
}

export function start() {
  if (!enabled || !deps) return;
  console.log("XRPL NFTs on", network, "via", RPC);
  const run = () => syncAll().catch((e) => console.error("XRPL sync:", e.message));
  setTimeout(run, 3000);
  setInterval(run, SYNC_MS);
  listen();
}

// Another service (the assignee portal) asks for a bond's sync through Postgres: NOTIFY xrpl_sync.
/** Asks the issuer service to sync a bond now; inside a transaction, it's sent on commit. */
export const requestSync = (c, bondId) => c.query("select pg_notify('xrpl_sync', $1)", [String(bondId)]);
async function listen() {
  try {
    const c = await deps.pool.connect();
    c.on("notification", (m) => { if (m.channel === "xrpl_sync" && m.payload) syncBond(m.payload).catch((e) => console.error("XRPL: syncing", m.payload, "-", e.message)); });
    c.on("error", () => { c.release(true); setTimeout(listen, 5000); });
    await c.query("listen xrpl_sync");
  } catch (e) { console.error("XRPL: listening for sync requests -", e.message); setTimeout(listen, 5000); }
}

/** Re-issues a record's NFT now (to the wallet on record, or to the registry). */
export async function reissue(ref) {
  const row = await live(deps.pool, ref);
  if (row?.nft_id) {
    const w = await minter();
    await burn(w, row, "re-issued by the issuer");
    await deps.bump();
  }
}

/** What the apps show: the live NFT of each ref, and the last error (for the issuer only). */
export async function listFor(q, refs, { withErrors = false } = {}) {
  if (!enabled || !refs.length) return [];
  const [rows, prefs] = await Promise.all([
    q.query(`select ref, kind, nft_id, units, transferable, owner, offer_id, offer_to, mint_tx, minted_at, anchor
      from xrpl_nfts where network = $1 and burned_at is null and ref = any($2)`, [network, refs]),
    q.query("select ref, transferable, wallet, last_error, error_at from xrpl_nft_refs where ref = any($1)", [refs]),
  ]);
  const p = new Map(prefs.rows.map((r) => [r.ref, r]));
  const out = new Map(rows.rows.map((r) => [r.ref, {
    ref: r.ref, kind: r.kind, nftId: r.nft_id, units: Number(r.units), transferable: r.transferable,
    owner: r.owner, offerTo: r.offer_to, offerId: r.offer_id, mintTx: r.mint_tx, mintedAt: r.minted_at, anchor: r.anchor ? JSON.parse(r.anchor) : null }]));
  if (withErrors) for (const [ref, x] of p) out.set(ref, { ref, ...(out.get(ref) || {}),
    setting: { transferable: x.transferable, wallet: x.wallet }, error: x.last_error, errorAt: x.error_at });
  return [...out.values()];
}

/** Every NFT ever minted for these refs on this network, live and burned, oldest first: for the certified extract. */
export async function historyFor(q, refs) {
  if (!enabled || !refs.length) return [];
  const { rows } = await q.query(`select ref, kind, nft_id, units, transferable, owner, offer_to, mint_tx, minted_at, burned_at, burn_tx, burn_reason, anchor
    from xrpl_nfts where network = $1 and ref = any($2) and nft_id is not null order by created_at`, [network, refs]);
  return rows.map((r) => ({ ref: r.ref, kind: r.kind, nftId: r.nft_id, units: Number(r.units), transferable: r.transferable, owner: r.owner,
    offerTo: r.offer_to, mintTx: r.mint_tx, mintedAt: r.minted_at?.toISOString() || null, burnedAt: r.burned_at?.toISOString() || null,
    burnTx: r.burn_tx, burnReason: r.burn_reason, anchor: r.anchor ? JSON.parse(r.anchor) : null }));
}

/** The metadata an NFT's URI points to: what wallets and explorers show for it. Null if no NFT was ever minted for it. */
export async function metadata(q, ref, amount, { bond, record, issuer } = {}) {
  const rows = (await q.query(`select kind, nft_id, units, burned_at, mint_tx, anchor from xrpl_nfts
    where network = $1 and ref = $2 and uri = $3 and nft_id is not null order by created_at desc`, [network, ref, uriFor(ref, Math.round(Number(amount) * 100))])).rows;
  if (!rows.length) return null;
  const n = rows[0], isBond = n.kind === "bond", current = rows.some((r) => !r.burned_at);
  const dollars = "$" + (Number(n.units) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const anchor = n.anchor ? JSON.parse(n.anchor) : {};
  return {
    nftType: "bond-registry.v1",
    name: isBond ? "Bond " + ref + (bond?.title ? " · " + bond.title : "") : "Assignment " + ref + " · " + dollars,
    description: (isBond
      ? "Registered bond " + ref + ", " + dollars + " total, on the Bond Interest Registry."
      : "Assignment of " + dollars + " of bond " + (record?.bond || anchor.bond || "") + ", record " + ref + " on the Bond Interest Registry.")
      + " The register is the record; this NFT is public proof of it and carries no rights. "
      + (current ? "It matches the register now." : "It has since been replaced on the register; see the current record."),
    image: REGISTRY + (isBond ? "/nft-bond.png" : "/nft-assignment.png"),
    external_url: verifyUrl(ref),
    collection: { name: "Bond " + (isBond ? ref : record?.bond || anchor.bond || ""), family: "Bond Interest Registry" },
    attributes: [
      { trait_type: "Kind", value: isBond ? "Bond" : "Assignment" },
      { trait_type: isBond ? "Bond" : "Record", value: ref },
      !isBond && { trait_type: "Bond", value: record?.bond || anchor.bond },
      { trait_type: isBond ? "Total" : "Amount", value: dollars },
      issuer && { trait_type: "Issuer", value: issuer },
      { trait_type: "On the register", value: current ? "Current" : "Replaced" },
      anchor.instrument && { trait_type: "Instrument SHA-256", value: anchor.instrument },
      anchor.ucc1 && { trait_type: "UCC-1", value: anchor.ucc1 },
      anchor.ucc3 && { trait_type: "UCC-3", value: anchor.ucc3 },
    ].filter((a) => a && a.value),
  };
}
