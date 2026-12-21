// One-of-one tokens on Stellar: the same proof as the XRP Ledger's NFTs, in Stellar's terms.
//   - Each token is its own asset (code "BR" + 10 letters and digits, issued by the registry's issuing
//     account), with a supply of one indivisible unit (0.0000001). The issuing account has clawback
//     on, so the registry can always take a token back and burn it (defeasible).
//   - The registry's vault account holds a token until a wallet is on record. It's then sent as a
//     claimable balance the wallet claims (the vault can take it back if the wallet changes).
//   - Locked (the default): once a wallet holds it, its trustline is set to "maintain liabilities
//     only", so the token can't be sent on. Transferable: left authorized; the wallet on record
//     follows it.
//   - Each mint's memo is the SHA-256 of the fingerprints it anchors (compact JSON, kept on the
//     register, shown on the certified extract), and the issuing account's home domain serves a
//     stellar.toml that names each token for wallets.
// Off unless STELLAR_NFTS is "testnet" or "mainnet". Only the issuer service runs the sync.
//   STELLAR_NFTS            testnet | mainnet
//   STELLAR_NFT_SECRET      the issuing account's secret (S…); STELLAR_VAULT_SECRET the vault's.
//                           Required on mainnet; on testnet both are made, funded by Friendbot and
//                           kept sealed in the database.
//   STELLAR_HORIZON_URL     a Horizon server (default: SDF's testnet or mainnet Horizon)
import crypto from "node:crypto";
import { Asset, Claimant, Horizon, Keypair, Memo, Networks, Operation, StrKey, TransactionBuilder,
  AuthRevocableFlag, AuthClawbackEnabledFlag } from "@stellar/stellar-sdk";
import { REGISTRY, uriFor, wanted, goneReason } from "./nft-common.js";

const MODE = String(process.env.STELLAR_NFTS || "").trim().toLowerCase();
export const enabled = MODE === "testnet" || MODE === "mainnet";
export const network = MODE === "mainnet" ? "mainnet" : "testnet";
const PASSPHRASE = network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
const HORIZON = (process.env.STELLAR_HORIZON_URL || (network === "mainnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org")).replace(/\/+$/, "");
const FRIENDBOT = process.env.STELLAR_FRIENDBOT_URL || "https://friendbot.stellar.org";
export const explorer = "https://stellar.expert/explorer/" + (network === "mainnet" ? "public" : "testnet");
const SYNC_MS = Number(process.env.STELLAR_SYNC_MS || process.env.XRPL_SYNC_MS || 2 * 60_000);
const ONE = "0.0000001"; // one indivisible unit
const HOME_DOMAIN = new URL(REGISTRY).host;
export const addressOk = (a) => StrKey.isValidEd25519PublicKey(String(a || ""));

export const SCHEMA = `
  -- One row per token minted on Stellar for a bond (ref = bond ID) or an assignment. The live one has
  -- burned_at null; a row with mint_tx and no minted_at is a mint still being confirmed.
  create table if not exists stellar_tokens (
    id text primary key, ref text not null, kind text not null, bond text not null, network text not null,
    code text not null, units bigint not null, transferable boolean not null default false, uri text not null,
    anchor text, owner text, balance_id text, offer_to text, locked boolean not null default false,
    mint_tx text, minted_at timestamptz, burned_at timestamptz, burn_tx text, burn_reason text,
    created_at timestamptz not null default now());
  create unique index if not exists stellar_tokens_live on stellar_tokens (network, ref) where burned_at is null;
`;

export class NftError extends Error { constructor(m, status = 502) { super(m); this.status = status; } }
let deps = null; // { pool, seal, unseal, bump, event }
export function init(d) { deps = d; }
const horizon = new Horizon.Server(HORIZON);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const why = (e) => {
  const rc = e?.response?.data?.extras?.result_codes;
  return rc ? [rc.transaction, ...(rc.operations || [])].filter(Boolean).join(", ") : e?.response?.data?.title || e?.message || String(e);
};
const memoHash = (anchor) => crypto.createHash("sha256").update(anchor).digest();
export const anchorHash = (anchor) => memoHash(anchor).toString("hex");

/* ---------------- the registry's two accounts ---------------- */

let keys = null;
async function accounts() {
  if (keys) return keys;
  const issuer = await loadKey("issuer", process.env.STELLAR_NFT_SECRET);
  const vault = await loadKey("vault", process.env.STELLAR_VAULT_SECRET);
  // Clawback and a home domain on the issuing account, once.
  const acct = await horizon.loadAccount(issuer.publicKey());
  if (!acct.flags.auth_clawback_enabled || acct.home_domain !== HOME_DOMAIN) {
    const ops = [Operation.setOptions({ ...(acct.flags.auth_clawback_enabled ? {} : { setFlags: AuthRevocableFlag | AuthClawbackEnabledFlag }), homeDomain: HOME_DOMAIN })];
    await submit(issuer, ops, [issuer]);
  }
  for (const [k, v] of [["issuer", issuer.publicKey()], ["vault", vault.publicKey()]])
    await deps.pool.query(`insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v`, ["stellar_" + network + "_" + k, v]);
  return (keys = { issuer, vault });
}

async function loadKey(which, secret) {
  if (secret) return Keypair.fromSecret(secret.trim());
  if (network === "mainnet") throw new NftError("Set STELLAR_NFT_SECRET and STELLAR_VAULT_SECRET to issue tokens on Stellar's mainnet.", 503);
  const { pool, seal, unseal } = deps;
  const k = "stellar_testnet_" + which + "_seed";
  const row = (await pool.query("select v from xrpl_state where k = $1", [k])).rows[0];
  if (row) return Keypair.fromSecret(unseal(row.v));
  const kp = Keypair.random();
  const r = await fetch(FRIENDBOT + "/?addr=" + kp.publicKey(), { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!r?.ok) throw new NftError("Stellar's testnet Friendbot didn't fund the registry's " + which + " account. The next sync tries again.");
  const saved = await pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do nothing returning v", [k, seal(kp.secret())]);
  if (!saved.rowCount) return loadKey(which, secret); // another process made one first
  console.log("Stellar: testnet " + which + " account", kp.publicKey());
  return kp;
}

export async function accountsPublic() {
  if (keys) return { issuer: keys.issuer.publicKey(), vault: keys.vault.publicKey() };
  const rows = (await deps.pool.query("select k, v from xrpl_state where k = any($1)", [["stellar_" + network + "_issuer", "stellar_" + network + "_vault"]])).rows;
  const m = Object.fromEntries(rows.map((r) => [r.k.split("_").pop(), r.v]));
  return { issuer: m.issuer || null, vault: m.vault || null };
}

/* ---------------- transactions ---------------- */

// One submission at a time, so sequence numbers never clash.
let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

/** Builds, signs and submits `ops` from `source`; `onSigned` gets the hash before it's sent. */
function submit(source, ops, signers, { memo, onSigned } = {}) {
  return serial(async () => {
    let acct;
    try { acct = await horizon.loadAccount(source.publicKey()); } catch (e) { throw new NftError("Stellar's Horizon didn't answer for " + source.publicKey() + ": " + why(e)); }
    let b = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: PASSPHRASE }).setTimeout(90);
    for (const o of ops) b = b.addOperation(o);
    if (memo) b = b.addMemo(memo);
    const tx = b.build();
    for (const k of signers) tx.sign(k);
    const hash = Buffer.from(tx.hash()).toString("hex");
    if (onSigned) await onSigned(hash);
    try { await horizon.submitTransaction(tx); }
    catch (e) {
      if (e?.response?.status === 504 || !e?.response) return waitFor(hash); // timed out: it may still get in
      throw new NftError("Stellar refused the transaction: " + why(e));
    }
    return { hash };
  });
}

async function waitFor(hash) {
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    const s = await txState(hash);
    if (s === "ok") return { hash };
    if (s === "failed") throw new NftError("The transaction failed on Stellar.");
  }
  throw new NftError("The transaction wasn't confirmed in time; the next sync checks it again.");
}

/** "ok", "failed", or "unknown" (not in a ledger yet, or never will be). */
async function txState(hash) {
  try { const t = await horizon.transactions().transaction(hash).call(); return t.successful ? "ok" : "failed"; }
  catch (e) { if (e?.response?.status === 404) return "unknown"; throw new NftError("Stellar's Horizon didn't answer: " + why(e)); }
}

/** Who holds the token now (an account with a balance), or null. */
async function holderOf(asset) {
  const r = await horizon.accounts().forAsset(asset).limit(50).call();
  for (const a of r.records) {
    const b = a.balances.find((x) => x.asset_code === asset.code && x.asset_issuer === asset.issuer);
    if (b && Number(b.balance) > 0) return { id: a.id, authorized: !!b.is_authorized };
  }
  return null;
}

async function balanceExists(id) {
  try { await horizon.claimableBalances().claimableBalance(id).call(); return true; }
  catch (e) { if (e?.response?.status === 404) return false; throw new NftError("Stellar's Horizon didn't answer: " + why(e)); }
}

/** The vault's trustline to `asset`, if it has one. */
async function vaultLine(vault, asset) {
  const a = await horizon.loadAccount(vault.publicKey());
  return a.balances.find((x) => x.asset_code === asset.code && x.asset_issuer === asset.issuer) || null;
}

/* ---------------- keeping the ledger in step ---------------- */

const assetOf = (row, issuer) => new Asset(row.code, issuer);
const newCode = () => "BR" + [...crypto.randomBytes(10)].map((b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");
const live = (q, ref) => q.query("select * from stellar_tokens where network = $1 and ref = $2 and burned_at is null", [network, ref]).then((r) => r.rows[0] || null);
const refOf = (row) => (row.kind === "bond" ? "—" : row.ref);
const noteError = (ref, msg) => deps.pool.query(`insert into xrpl_nft_refs (ref, last_error, error_at) values ($1, $2, now())
  on conflict (ref) do update set last_error = excluded.last_error, error_at = now()`, [ref, ("Stellar: " + msg).slice(0, 500)]).catch(() => {});

async function mint(k, bondId, ref, want) {
  const { pool } = deps;
  const id = "stt_" + crypto.randomBytes(9).toString("base64url"), code = newCode();
  const asset = new Asset(code, k.issuer.publicKey());
  await pool.query(`insert into stellar_tokens (id, ref, kind, bond, network, code, units, transferable, uri, anchor, owner)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
  [id, ref, want.kind, bondId, network, code, want.units, want.transferable, uriFor(ref, want.units), want.anchor, k.vault.publicKey()]);
  try {
    // The vault trusts the new asset for exactly one unit, and the issuing account sends it that unit.
    await submit(k.issuer, [
      Operation.changeTrust({ asset, limit: ONE, source: k.vault.publicKey() }),
      Operation.payment({ destination: k.vault.publicKey(), asset, amount: ONE }),
    ], [k.issuer, k.vault], { memo: Memo.hash(memoHash(want.anchor)), onSigned: (h) => pool.query("update stellar_tokens set mint_tx = $2 where id = $1", [id, h]) });
  } catch (e) {
    await pool.query("delete from stellar_tokens where id = $1 and (mint_tx is null or $2)", [id, /refused/.test(e.message)]);
    throw e;
  }
  await minted(id);
}

async function minted(id) {
  const row = (await deps.pool.query("update stellar_tokens set minted_at = now() where id = $1 returning *", [id])).rows[0];
  await deps.event(row.bond, refOf(row), "NFTMinted", "Stellar " + row.code);
}

async function reclaim(k, row) {
  if (!row.balance_id) return;
  if (await balanceExists(row.balance_id))
    await submit(k.vault, [Operation.claimClaimableBalance({ balanceId: row.balance_id })], [k.vault]);
  await deps.pool.query("update stellar_tokens set balance_id = null, offer_to = null where id = $1", [row.id]);
  row.balance_id = null; row.offer_to = null;
}

async function burn(k, row, reason) {
  const asset = assetOf(row, k.issuer.publicKey());
  let hash = null;
  await reclaim(k, row);
  const h = await holderOf(asset);
  if (h && h.id === k.vault.publicKey()) {
    // Back to the issuing account (which burns it), and the vault's trustline closed.
    hash = (await submit(k.vault, [Operation.payment({ destination: k.issuer.publicKey(), asset, amount: ONE }),
      Operation.changeTrust({ asset, limit: "0" })], [k.vault])).hash;
  } else if (h) {
    hash = (await submit(k.issuer, [Operation.clawback({ asset, from: h.id, amount: ONE })], [k.issuer])).hash;
  } else reason += "; it was already gone from the ledger";
  await deps.pool.query("update stellar_tokens set burned_at = now(), burn_tx = $2, burn_reason = $3, balance_id = null where id = $1", [row.id, hash, reason]);
  await deps.event(row.bond, refOf(row), "NFTBurned", "Stellar " + row.code);
}

async function offer(k, row, to) {
  await reclaim(k, row);
  const asset = assetOf(row, k.issuer.publicKey());
  const r = await submit(k.vault, [Operation.createClaimableBalance({ asset, amount: ONE,
    claimants: [new Claimant(to, Claimant.predicateUnconditional()), new Claimant(k.vault.publicKey(), Claimant.predicateUnconditional())] })], [k.vault]);
  let id = null;
  for (let i = 0; i < 5 && !id; i++) {
    const cbs = await horizon.claimableBalances().claimant(to).asset(asset).call().catch(() => ({ records: [] }));
    id = cbs.records[0]?.id || null;
    if (!id) await sleep(2000);
  }
  await deps.pool.query("update stellar_tokens set balance_id = $2, offer_to = $3 where id = $1", [row.id, id, to]);
  await deps.event(row.bond, row.ref, "NFTOffered", "Stellar " + (id || r.hash));
}

/** Brings one record's or bond's token in line with the register. */
async function syncRef(k, bondId, ref, want) {
  const { pool } = deps;
  let row = await live(pool, ref);
  const vault = k.vault.publicKey();
  if (row && !row.minted_at) {
    const s = row.mint_tx ? await txState(row.mint_tx) : "unknown";
    if (s === "ok") { await minted(row.id); row = await live(pool, ref); }
    else if (s === "unknown" && Date.now() - new Date(row.created_at).getTime() < 180_000) return;
    else { await pool.query("delete from stellar_tokens where id = $1", [row.id]); row = null; }
  }
  // Where it is now: with the vault (or waiting to be claimed), claimed, sent on, or paid back to the issuer.
  if (row) {
    const asset = assetOf(row, k.issuer.publicKey());
    const h = await holderOf(asset);
    const escrowed = !h && row.balance_id && await balanceExists(row.balance_id);
    if (!h && !escrowed) {
      await pool.query("update stellar_tokens set burned_at = now(), burn_reason = 'burned by its holder', balance_id = null where id = $1", [row.id]);
      await deps.event(row.bond, refOf(row), "NFTBurned", "Stellar " + row.code);
      row = null;
    } else if (h && h.id !== row.owner) {
      const accepted = row.owner === vault && h.id === row.offer_to;
      await pool.query("update stellar_tokens set owner = $2, balance_id = null, offer_to = null, locked = false where id = $1", [row.id, h.id]);
      await deps.event(row.bond, row.ref, accepted ? "NFTAccepted" : "NFTTransferred", h.id);
      if (!accepted && row.transferable && h.id !== vault) {
        await pool.query(`insert into xrpl_nft_refs (ref, transferable, wallet, updated_at, updated_by) values ($1, true, $2, now(), 'ledger')
          on conflict (ref) do update set wallet = excluded.wallet, updated_at = now(), updated_by = 'ledger'`, [row.ref, h.id]);
        if (want) want.wallet = h.id;
      }
      row = { ...row, owner: h.id, balance_id: null, offer_to: null, locked: false };
      // Claimed out of the vault: its trustline goes, so its reserve comes back.
      if (h.id !== vault && await vaultLine(k.vault, asset)) await submit(k.vault, [Operation.changeTrust({ asset, limit: "0" })], [k.vault]).catch(() => {});
    }
    // Locked: a wallet holding it can keep it but not send it on.
    if (row && h && h.id !== vault && !row.transferable && h.authorized) {
      await submit(k.issuer, [Operation.setTrustLineFlags({ trustor: h.id, asset, flags: { authorized: false, authorizedToMaintainLiabilities: true } })], [k.issuer]);
      await pool.query("update stellar_tokens set locked = true where id = $1", [row.id]);
    }
  }
  if (!want) { if (row) await burn(k, row, await goneReason(pool, row, "stellar")); return; }
  if (row && (Number(row.units) !== want.units || row.transferable !== want.transferable || (row.anchor || null) !== want.anchor)) {
    await burn(k, row, Number(row.units) !== want.units ? "the amount changed" : row.transferable !== want.transferable ? "transferability changed" : "the documents on record changed");
    row = null;
  }
  if (row && !row.transferable && row.owner !== vault && row.owner !== want.wallet) { await burn(k, row, "the assignee's wallet changed"); row = null; }
  if (!row) { await mint(k, bondId, ref, want); row = await live(pool, ref); }
  if (row.owner === vault) {
    if (want.wallet && row.offer_to !== want.wallet) await offer(k, row, want.wallet);
    else if (!want.wallet && row.balance_id) await reclaim(k, row);
  }
}

const running = new Map();
export function syncBond(bondId) {
  if (!enabled || !deps) return Promise.resolve();
  if (running.has(bondId)) { running.get(bondId).again = true; return running.get(bondId).p; }
  const job = { again: false };
  job.p = (async () => { do { job.again = false; await syncBondNow(bondId); } while (job.again); })().finally(() => running.delete(bondId));
  running.set(bondId, job);
  return job.p;
}

async function syncBondNow(bondId) {
  const { pool } = deps;
  const c = await pool.connect();
  let changed = false;
  try {
    const key = parseInt(crypto.createHash("sha256").update("stellar:" + bondId).digest("hex").slice(0, 8), 16) | 0;
    if (!(await c.query("select pg_try_advisory_lock($1) as ok", [key])).rows[0].ok) return;
    try {
      const k = await accounts();
      const want = await wanted(c, bondId, "stellar");
      const have = (await c.query("select ref from stellar_tokens where network = $1 and bond = $2 and burned_at is null", [network, bondId])).rows.map((r) => r.ref);
      const refs = [...new Set([...Object.keys(want), ...have])].sort((a, b) => (a === bondId ? -1 : b === bondId ? 1 : a.localeCompare(b)));
      for (const ref of refs) {
        const before = JSON.stringify(await live(pool, ref));
        try { await syncRef(k, bondId, ref, want[ref] || null); }
        catch (e) { console.error("Stellar:", ref, "-", e.message); await noteError(ref, e.message); }
        if (JSON.stringify(await live(pool, ref)) !== before) changed = true;
      }
    } finally { await c.query("select pg_advisory_unlock($1)", [key]).catch(() => {}); }
  } finally { c.release(); }
  if (changed) { await checkFunds().catch(() => {}); await deps.bump(); }
}

// The two accounts' XLM: what each holds, what Stellar locks as reserve (0.5 XLM per entry), and what's left.
const LOW_XLM = Number(process.env.STELLAR_LOW_XLM || 5);
async function checkFunds() {
  const k = await accounts();
  const one = async (kp) => {
    const a = await horizon.loadAccount(kp.publicKey());
    const balance = Number(a.balances.find((b) => b.asset_type === "native")?.balance || 0);
    const entries = 2 + a.subentry_count + (a.num_sponsoring || 0) - (a.num_sponsored || 0);
    return Math.round((balance - entries * 0.5) * 1e7) / 1e7;
  };
  const [issuer, vault] = await Promise.all([one(k.issuer), one(k.vault)]);
  const spare = Math.min(issuer, vault);
  await deps.pool.query(`insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v`,
    ["stellar_" + network + "_funds", JSON.stringify({ issuer, vault, spare, low: spare < LOW_XLM, lowAt: LOW_XLM, at: new Date().toISOString() })]);
  if (spare < LOW_XLM) console.error("Stellar: the registry's accounts have", issuer, "and", vault, "XLM to spare; add XLM to keep issuing tokens");
}
export async function funds() {
  const v = (await deps.pool.query("select v from xrpl_state where k = $1", ["stellar_" + network + "_funds"])).rows[0]?.v;
  return v ? JSON.parse(v) : null;
}

export async function syncAll() {
  if (!enabled || !deps) return;
  await checkFunds().catch((e) => console.error("Stellar: checking the registry's accounts -", e.message));
  const { rows } = await deps.pool.query(`select id from bonds where review = 'approved'
    union select distinct bond from stellar_tokens where network = $1 and burned_at is null`, [network]);
  for (const r of rows) await syncBond(r.id).catch((e) => console.error("Stellar: syncing", r.id, "-", e.message));
}

export function start() {
  if (!enabled || !deps) return;
  console.log("Stellar tokens on", network, "via", HORIZON);
  const run = () => syncAll().catch((e) => console.error("Stellar sync:", e.message));
  setTimeout(run, 4000);
  setInterval(run, SYNC_MS);
  listen();
}
async function listen() {
  try {
    const c = await deps.pool.connect();
    c.on("notification", (m) => { if (m.channel === "xrpl_sync" && m.payload) syncBond(m.payload).catch((e) => console.error("Stellar: syncing", m.payload, "-", e.message)); });
    c.on("error", () => { c.release(true); setTimeout(listen, 5000); });
    await c.query("listen xrpl_sync");
  } catch (e) { console.error("Stellar: listening for sync requests -", e.message); setTimeout(listen, 5000); }
}

export async function reissue(ref) {
  const row = await live(deps.pool, ref);
  if (row?.minted_at) { await burn(await accounts(), row, "re-issued by the issuer"); await deps.bump(); }
}

const entry = (r, issuer, vault) => ({
  ledger: "stellar", ref: r.ref, kind: r.kind, nftId: r.minted_at && issuer ? r.code + ":" + issuer : null, code: r.code, units: Number(r.units),
  transferable: r.transferable, owner: r.owner, offerTo: r.offer_to, offerId: r.balance_id, locked: r.locked, heldByRegistry: !r.owner || r.owner === vault,
  mintTx: r.mint_tx, mintedAt: r.minted_at, anchor: r.anchor ? JSON.parse(r.anchor) : null, anchorHash: r.anchor ? anchorHash(r.anchor) : null,
  url: issuer ? explorer + "/asset/" + r.code + "-" + issuer : null, txUrl: r.mint_tx ? explorer + "/tx/" + r.mint_tx : null });

export async function listFor(q, refs) {
  if (!enabled || !refs.length) return [];
  const { issuer, vault } = await accountsPublic();
  const { rows } = await q.query(`select * from stellar_tokens where network = $1 and burned_at is null and ref = any($2)`, [network, refs]);
  return rows.map((r) => entry(r, issuer, vault));
}

export async function historyFor(q, refs) {
  if (!enabled || !refs.length) return [];
  const { issuer, vault } = await accountsPublic();
  const { rows } = await q.query(`select * from stellar_tokens where network = $1 and ref = any($2) and minted_at is not null order by created_at`, [network, refs]);
  return rows.map((r) => ({ ...entry(r, issuer, vault), mintedAt: r.minted_at?.toISOString() || null, burnedAt: r.burned_at?.toISOString() || null,
    burnTx: r.burn_tx, burnTxUrl: r.burn_tx ? explorer + "/tx/" + r.burn_tx : null, burnReason: r.burn_reason }));
}

/** stellar.toml for the registry's home domain: the issuing account and each live token, for wallets. */
export async function toml(q) {
  const { issuer } = await accountsPublic();
  if (!enabled || !issuer) return null;
  const { rows } = await q.query("select ref, kind, code, units from stellar_tokens where network = $1 and burned_at is null and minted_at is not null order by created_at", [network]);
  const s = (v) => JSON.stringify(String(v));
  const money = (u) => "$" + (Number(u) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return [
    "# Bond Interest Registry: one-of-one tokens that prove what's on the register. They carry no rights of their own.",
    `NETWORK_PASSPHRASE=${s(PASSPHRASE)}`, `ACCOUNTS=[${s(issuer)}]`, "",
    "[DOCUMENTATION]", `ORG_NAME="Bond Interest Registry"`, `ORG_URL=${s(REGISTRY)}`, "",
    ...rows.flatMap((r) => ["[[CURRENCIES]]", `code=${s(r.code)}`, `issuer=${s(issuer)}`,
      `name=${s((r.kind === "bond" ? "Bond " : "Assignment ") + r.ref)}`,
      `desc=${s((r.kind === "bond" ? "Registered bond " + r.ref + ", " + money(r.units) + " total" : "Assignment of " + money(r.units) + ", record " + r.ref)
        + ", on the Bond Interest Registry. The register is the record; this token is public proof of it.")}`,
      `image=${s(REGISTRY + (r.kind === "bond" ? "/nft-bond.png" : "/nft-assignment.png"))}`,
      "display_decimals=7", "is_asset_anchored=false", "is_unlimited=false", ""]),
  ].join("\n");
}
