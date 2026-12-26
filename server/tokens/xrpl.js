// A bond's units on the XRP Ledger: one Multi-Purpose Token (MPT) issuance per bond, issued by the
// registry's issuing account (the same account that mints NFTs). Whole units only (asset scale 0):
// one unit is one dollar of the bond. Holders opt in to the token in their wallet, then can hold it
// and send it to anyone who has opted in. The issuance can lock and claw back, so the registry can
// take units back (a lost wallet, a closed record); units the registry holds for a holder without a
// wallet sit in its vault account.
//   XRPL_NFTS          testnet | mainnet (the ledger's switch, shared with the NFTs)
//   XRPL_NFT_SEED      the issuing account's secret; XRPL_VAULT_SEED the vault's. Required on mainnet;
//                      on testnet both are made, funded by the faucet and kept sealed in the database.
//   XRPL_RPC_URL       a JSON-RPC node (default: XRPL Labs' testnet node, or xrplcluster.com)
import crypto from "node:crypto";
import xrpl from "xrpl";

const MODE = String(process.env.XRPL_NFTS || "").trim().toLowerCase();
export const enabled = MODE === "testnet" || MODE === "mainnet";
export const network = MODE === "mainnet" ? "mainnet" : "testnet";
const RPC = process.env.XRPL_RPC_URL || (network === "mainnet" ? "https://xrplcluster.com" : "https://testnet.xrpl-labs.com");
const FAUCET = process.env.XRPL_FAUCET_URL || "https://faucet.altnet.rippletest.net/accounts";
export const explorer = network === "mainnet" ? "https://livenet.xrpl.org" : "https://testnet.xrpl.org";
export const name = "XRP Ledger", coin = "XRP";
const LOW = Number(process.env.XRPL_LOW_XRP || 5);
const REGISTRY = (process.env.ASSIGNEE_URL || process.env.VITE_ASSIGNEE_SITE || "https://registry.omni-stance.com").replace(/\/+$/, "");
export const addressOk = (a) => xrpl.isValidClassicAddress(String(a || ""));
export const tokenUrl = (id) => explorer + "/mpt/" + id;
export const txUrl = (h) => explorer + "/transactions/" + h;
export const addressUrl = (a) => explorer + "/accounts/" + a;
// What a holder does in their wallet before the registry, or anyone, can send them units.
export const optIn = (id) => "Add the token " + id + " (an MPT) in your XRPL wallet. Xaman and other wallets call this opting in, or an MPTokenAuthorize transaction.";

export class LedgerError extends Error { constructor(m) { super(m); this.status = 502; } }
let deps = null; // { pool, seal, unseal }
export function init(d) { deps = d; }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const hex = (s) => Buffer.from(s, "utf8").toString("hex").toUpperCase();

async function rpc(method, params = {}) {
  let r;
  try {
    r = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params: [params] }), signal: AbortSignal.timeout(20_000) });
  } catch (e) { throw new LedgerError("The XRP Ledger didn't answer (" + (e.cause?.code || e.name) + ")."); }
  const j = await r.json().catch(() => null);
  if (!j?.result) throw new LedgerError("The XRP Ledger gave an unreadable answer (" + r.status + ").");
  return j.result;
}

/* ---------------- the registry's accounts ---------------- */

let keys = null;
export async function setup() {
  if (keys) return pub();
  keys = { issuer: await loadKey("testnet_seed", process.env.XRPL_NFT_SEED, "issuing"), vault: await loadKey("testnet_vault_seed", process.env.XRPL_VAULT_SEED, "vault") };
  return pub();
}
const pub = () => ({ issuer: keys.issuer.classicAddress, vault: keys.vault.classicAddress });
async function loadKey(k, seed, which) {
  if (seed) return xrpl.Wallet.fromSeed(seed.trim());
  if (network === "mainnet") throw new LedgerError("Set XRPL_NFT_SEED and XRPL_VAULT_SEED to issue units on the XRP Ledger's mainnet.");
  const { pool, seal, unseal } = deps;
  const row = (await pool.query("select v from xrpl_state where k = $1", [k])).rows[0];
  if (row) return xrpl.Wallet.fromSeed(unseal(row.v));
  const w = xrpl.Wallet.generate();
  const r = await fetch(FAUCET, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ destination: w.classicAddress, userAgent: "bond-registry" }), signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!r?.ok) throw new LedgerError("The XRPL testnet faucet didn't fund the registry's " + which + " account. The next sync tries again.");
  const saved = await pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do nothing returning v", [k, seal(w.seed)]);
  if (!saved.rowCount) return loadKey(k, seed, which);
  for (let i = 0; i < 20; i++) {
    if ((await rpc("account_info", { account: w.classicAddress, ledger_index: "validated" }).catch(() => null))?.account_data) break;
    await sleep(2000);
  }
  console.log("XRPL: testnet " + which + " account", w.classicAddress);
  return w;
}
export const isRegistry = (a) => !!keys && (a === keys.issuer.classicAddress || a === keys.vault.classicAddress);

/* ---------------- transactions ---------------- */

const chains = new Map(); // one submission at a time per account, so sequence numbers never clash
const serial = (acct, fn) => { const prev = chains.get(acct) || Promise.resolve(); const run = prev.then(fn, fn); chains.set(acct, run.catch(() => {})); return run; };

function submit(wallet, tx, onSigned) {
  return serial(wallet.classicAddress, async () => {
    const [acct, cur, fee] = await Promise.all([rpc("account_info", { account: wallet.classicAddress, ledger_index: "current" }), rpc("ledger_current"), rpc("fee")]);
    if (acct.error) throw new LedgerError("The account " + wallet.classicAddress + " isn't on the ledger yet (" + acct.error + ").");
    const drops = Math.min(Math.max(Number(fee.drops?.open_ledger_fee) || 12, 12), 5000);
    const lls = cur.ledger_current_index + 20;
    const { tx_blob, hash } = wallet.sign({ ...tx, Account: wallet.classicAddress, Sequence: acct.account_data.Sequence, Fee: String(drops), LastLedgerSequence: lls });
    if (onSigned) await onSigned(hash);
    const sub = await rpc("submit", { tx_blob });
    const er = sub.engine_result || sub.error || "unknown";
    if (!/^(tesSUCCESS|terQUEUED|terPRE_SEQ)$/.test(er) && !/^tec/.test(er))
      throw new LedgerError("The ledger refused the " + tx.TransactionType + ": " + er + (sub.engine_result_message ? " (" + sub.engine_result_message + ")" : ""));
    for (let i = 0; i < 90; i++) {
      await sleep(i < 5 ? 1500 : 3000);
      const t = await rpc("tx", { transaction: hash }).catch(() => null);
      if (t?.validated) {
        if (t.meta?.TransactionResult !== "tesSUCCESS") throw new LedgerError("The " + tx.TransactionType + " failed on the ledger: " + t.meta?.TransactionResult);
        return { hash, meta: t.meta };
      }
      const v = await rpc("ledger", { ledger_index: "validated" }).catch(() => null);
      if (Number(v?.ledger_index || v?.ledger?.ledger_index) > lls) throw new LedgerError("The " + tx.TransactionType + " expired before it got in.");
    }
    throw new LedgerError("The " + tx.TransactionType + " wasn't confirmed in time; the next sync checks it again.");
  });
}

export async function txState(hash) {
  const t = await rpc("tx", { transaction: hash }).catch(() => null);
  if (t?.validated) return t.meta?.TransactionResult === "tesSUCCESS" ? "ok" : "failed";
  if (t?.error === "txnNotFound" && t.searched_all !== false) return "gone";
  return "pending";
}

const memos = (memo) => (memo ? [{ Memo: { MemoType: hex("bond-registry/anchor/v1"), MemoFormat: hex("application/json"), MemoData: hex(memo) } }] : []);
const amount = (id, n) => ({ mpt_issuance_id: id, value: String(n) });

/** The transactions, unsigned: whoever holds the account's key signs them (the registry's own key,
    or the issuer in Xaman). */
export const txs = {
  /** A new MPT issuance for a bond: whole units, transferable, lockable and clawback-able by its issuer.
      Its metadata names the bond; its memo anchors the bond's fingerprints. */
  create({ bond, title, anchor, issuerName }) {
    const meta = JSON.stringify({ t: bond.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase(), n: (title || "Bond " + bond).slice(0, 80), d: "Units of bond " + bond + ", one per dollar.",
      i: REGISTRY + "/nft-bond.png", ac: "rwa", as: "other", in: issuerName || "Bond Interest Registry", us: [{ u: REGISTRY + "/assignee#verify", c: "website", t: "Verify on the register" }] });
    return { TransactionType: "MPTokenIssuanceCreate", AssetScale: 0,
      Flags: xrpl.MPTokenIssuanceCreateFlags.tfMPTCanLock | xrpl.MPTokenIssuanceCreateFlags.tfMPTCanTransfer | xrpl.MPTokenIssuanceCreateFlags.tfMPTCanTrade
        | xrpl.MPTokenIssuanceCreateFlags.tfMPTCanClawback,
      MPTokenMetadata: hex(meta).slice(0, 2048), Memos: memos(anchor) };
  },
  give: (id, to, n, memo) => ({ TransactionType: "Payment", Destination: to, Amount: amount(id, n), Memos: memos(memo) }),
  take: (id, from, n, memo) => ({ TransactionType: "Clawback", Amount: amount(id, n), Holder: from, Memos: memos(memo) }),
};

/** Whether a validated transaction is the one asked for: same account, type, token, amount and counterparty.
    Returns "ok", "failed" (it got in, but failed or differs), or "pending"/"gone". */
export async function txMatches(hash, account, want) {
  const t = await rpc("tx", { transaction: hash }).catch(() => null);
  if (!t?.validated) return t?.error === "txnNotFound" && t.searched_all !== false ? "gone" : "pending";
  const tx = t.tx_json || t;
  if (t.meta?.TransactionResult !== "tesSUCCESS" || tx.Account !== account || tx.TransactionType !== want.TransactionType) return "failed";
  if (want.Amount && (String(tx.Amount?.mpt_issuance_id).toUpperCase() !== String(want.Amount.mpt_issuance_id).toUpperCase()
    || String((t.meta.delivered_amount || tx.Amount)?.value) !== String(want.Amount.value))) return "failed";
  if (want.Destination && tx.Destination !== want.Destination) return "failed";
  if (want.Holder && tx.Holder !== want.Holder) return "failed";
  return "ok";
}

/** A new MPT issuance for a bond, signed with the registry's own key. Returns { tokenId, hash }. */
export async function createToken({ bond, title, anchor }, onSigned) {
  await setup();
  const r = await submit(keys.issuer, txs.create({ bond, title, anchor }), onSigned);
  return { tokenId: r.meta.mpt_issuance_id || idFrom(r.meta), hash: r.hash };
}
function idFrom(meta) {
  const n = (meta.AffectedNodes || []).map((x) => x.CreatedNode).find((x) => x?.LedgerEntryType === "MPTokenIssuance");
  const f = n?.NewFields || {};
  if (!f.Issuer) throw new LedgerError("The ledger made the token but didn't say its ID.");
  const seq = Buffer.alloc(4); seq.writeUInt32BE(Number(f.Sequence));
  return (seq.toString("hex") + Buffer.from(xrpl.decodeAccountID(f.Issuer)).toString("hex")).toUpperCase();
}
export async function tokenFromCreate(hash, _bond, account) {
  const t = await rpc("tx", { transaction: hash });
  if (account && (t.tx_json || t)?.Account !== account) return null;
  return t?.validated && t.meta?.TransactionResult === "tesSUCCESS" && (t.tx_json || t).TransactionType === "MPTokenIssuanceCreate" ? t.meta.mpt_issuance_id || idFrom(t.meta) : null;
}
/** An account's XRP: balance, and what's spare above its reserves. */
export async function fundsOf(address) {
  const [srv, a] = await Promise.all([rpc("server_info"), rpc("account_info", { account: address, ledger_index: "validated" })]);
  if (a.error) return { address, balance: 0, spare: 0, low: true, unit: coin, missing: true };
  const v = srv.info?.validated_ledger || {};
  const base = Number(v.reserve_base_xrp ?? 1), inc = Number(v.reserve_inc_xrp ?? 0.2);
  const bal = Number(a.account_data.Balance || 0) / 1e6, spare = bal - base - inc * Number(a.account_data.OwnerCount || 0);
  return { address, balance: bal, spare, low: spare < LOW, unit: coin };
}

/** The vault opts in to a token, so the registry can hold units for holders without a wallet. */
export async function vaultReady(id) {
  await setup();
  if (await canReceive(id, keys.vault.classicAddress)) return;
  await submit(keys.vault, { TransactionType: "MPTokenAuthorize", MPTokenIssuanceID: id });
}

async function holding(id, address) {
  const r = await rpc("account_objects", { account: address, type: "mptoken", ledger_index: "validated", limit: 400 });
  if (r.error) return null;
  return (r.account_objects || []).find((o) => String(o.MPTokenIssuanceID).toUpperCase() === String(id).toUpperCase()) || null;
}
export async function canReceive(id, address) { return !!(await holding(id, address)); }
export async function balanceOf(id, address) { const h = await holding(id, address); return h ? Number(h.MPTAmount || 0) : 0; }

/** Units from the issuing account to `to` (an issue creates them). */
export async function give(id, to, n, memo, onSigned) {
  await setup();
  return submit(keys.issuer, txs.give(id, to, n, memo), onSigned);
}
/** Units taken back from `from` (clawed back, which destroys them). */
export async function take(id, from, n, memo, onSigned) {
  await setup();
  return submit(keys.issuer, txs.take(id, from, n, memo), onSigned);
}

/** What `address` sent of this token since `cursor` (a ledger index), oldest first:
    [{ hash, to, amount, cursor }]. Only plain payments move MPTs between holders. */
export async function outflows(id, address, cursor) {
  const out = [];
  let marker;
  for (let page = 0; page < 10; page++) {
    const r = await rpc("account_tx", { account: address, ledger_index_min: cursor ? Number(cursor) : -1, ledger_index_max: -1, forward: true, limit: 200, ...(marker ? { marker } : {}) });
    if (r.error) throw new LedgerError("The XRP Ledger didn't list " + address + "'s transactions (" + r.error + ").");
    for (const t of r.transactions || []) {
      const tx = t.tx_json || t.tx || {};
      const amt = t.meta?.delivered_amount || tx.Amount;
      if (!t.validated || tx.TransactionType !== "Payment" || tx.Account !== address || t.meta?.TransactionResult !== "tesSUCCESS") continue;
      if (typeof amt !== "object" || String(amt.mpt_issuance_id).toUpperCase() !== String(id).toUpperCase()) continue;
      out.push({ hash: t.hash || tx.hash, to: tx.Destination, amount: Number(amt.value), cursor: String(t.ledger_index || tx.ledger_index) });
    }
    if (!r.marker) break;
    marker = r.marker;
  }
  return out;
}
/** Where an address starts being followed: the ledger its first units arrived in. */
export const cursorOf = (hashCursor) => hashCursor;

export async function funds() {
  await setup();
  const out = {};
  const [srv, ...accts] = await Promise.all([rpc("server_info"), ...["issuer", "vault"].map((k) => rpc("account_info", { account: keys[k].classicAddress, ledger_index: "validated" }))]);
  const v = srv.info?.validated_ledger || {};
  const base = Number(v.reserve_base_xrp ?? 1), inc = Number(v.reserve_inc_xrp ?? 0.2);
  ["issuer", "vault"].forEach((k, i) => {
    const d = accts[i].account_data;
    const bal = Number(d?.Balance || 0) / 1e6, spare = bal - base - inc * Number(d?.OwnerCount || 0);
    out[k] = { address: keys[k].classicAddress, balance: bal, spare };
  });
  const spare = Math.min(out.issuer.spare, out.vault.spare);
  return { ...out, spare, low: spare < LOW, unit: coin };
}

export const anchorShown = (memo) => memo; // the memo carries the fingerprints JSON itself
export const hashOf = (memo) => crypto.createHash("sha256").update(memo).digest("hex");
