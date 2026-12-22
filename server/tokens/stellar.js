// A bond's units on Stellar: one asset per bond (code "BU" + 10 letters and digits), issued by the
// registry's issuing account (the same account that issues its Stellar NFTs, with clawback on).
// One unit is one dollar of the bond. Holders add a trustline in their wallet, then can hold units
// and send them to anyone with a trustline; no approval is needed. The registry can claw units back,
// and its vault account holds units for holders without a wallet.
//   STELLAR_NFTS            testnet | mainnet (the ledger's switch, shared with the NFTs)
//   STELLAR_NFT_SECRET      the issuing account's secret (S…); STELLAR_VAULT_SECRET the vault's.
//                           Required on mainnet; on testnet both are made with Friendbot and kept sealed.
import crypto from "node:crypto";
import { Asset, Horizon, Keypair, Memo, Networks, Operation, StrKey, TransactionBuilder,
  AuthRevocableFlag, AuthClawbackEnabledFlag } from "@stellar/stellar-sdk";

const MODE = String(process.env.STELLAR_NFTS || "").trim().toLowerCase();
export const enabled = MODE === "testnet" || MODE === "mainnet";
export const network = MODE === "mainnet" ? "mainnet" : "testnet";
const PASSPHRASE = network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
const HORIZON = (process.env.STELLAR_HORIZON_URL || (network === "mainnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org")).replace(/\/+$/, "");
const FRIENDBOT = process.env.STELLAR_FRIENDBOT_URL || "https://friendbot.stellar.org";
export const explorer = "https://stellar.expert/explorer/" + (network === "mainnet" ? "public" : "testnet");
export const name = "Stellar", coin = "XLM";
const LOW = Number(process.env.STELLAR_LOW_XLM || 5);
const REGISTRY = (process.env.ASSIGNEE_URL || process.env.VITE_ASSIGNEE_SITE || "https://registry.omni-stance.com").replace(/\/+$/, "");
const HOME_DOMAIN = new URL(REGISTRY).host;
export const addressOk = (a) => StrKey.isValidEd25519PublicKey(String(a || ""));
const split = (id) => { const [code, issuer] = String(id).split(":"); return new Asset(code, issuer); };
export const tokenUrl = (id) => explorer + "/asset/" + String(id).replace(":", "-");
export const txUrl = (h) => explorer + "/tx/" + h;
export const addressUrl = (a) => explorer + "/account/" + a;
export const optIn = (id) => "Add the asset " + id.split(":")[0] + " issued by " + id.split(":")[1] + " in your Stellar wallet (a trustline). LOBSTR and Freighter call it adding an asset.";

export class LedgerError extends Error { constructor(m) { super(m); this.status = 502; } }
let deps = null;
export function init(d) { deps = d; }
const horizon = new Horizon.Server(HORIZON);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const why = (e) => {
  const rc = e?.response?.data?.extras?.result_codes;
  return rc ? [rc.transaction, ...(rc.operations || [])].filter(Boolean).join(", ") : e?.response?.data?.title || e?.message || String(e);
};
export const hashOf = (memo) => crypto.createHash("sha256").update(memo).digest("hex");
export const codeOf = (bond) => {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const h = crypto.createHash("sha256").update("units:" + bond).digest();
  return "BU" + Array.from(h.subarray(0, 10), (x) => A[x % A.length]).join("");
};

/* ---------------- the registry's accounts ---------------- */

let keys = null;
export async function setup() {
  if (keys) return pub();
  const issuer = await loadKey("issuer", process.env.STELLAR_NFT_SECRET), vault = await loadKey("vault", process.env.STELLAR_VAULT_SECRET);
  const acct = await horizon.loadAccount(issuer.publicKey());
  if (!acct.flags.auth_clawback_enabled || acct.home_domain !== HOME_DOMAIN)
    await submit(issuer, [Operation.setOptions({ ...(acct.flags.auth_clawback_enabled ? {} : { setFlags: AuthRevocableFlag | AuthClawbackEnabledFlag }), homeDomain: HOME_DOMAIN })], [issuer]);
  for (const [k, v] of [["issuer", issuer.publicKey()], ["vault", vault.publicKey()]])
    await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v", ["stellar_" + network + "_" + k, v]);
  keys = { issuer, vault };
  return pub();
}
const pub = () => ({ issuer: keys.issuer.publicKey(), vault: keys.vault.publicKey() });
async function loadKey(which, secret) {
  if (secret) return Keypair.fromSecret(secret.trim());
  if (network === "mainnet") throw new LedgerError("Set STELLAR_NFT_SECRET and STELLAR_VAULT_SECRET to issue units on Stellar's mainnet.");
  const { pool, seal, unseal } = deps;
  const k = "stellar_testnet_" + which + "_seed";
  const row = (await pool.query("select v from xrpl_state where k = $1", [k])).rows[0];
  if (row) return Keypair.fromSecret(unseal(row.v));
  const kp = Keypair.random();
  const r = await fetch(FRIENDBOT + "/?addr=" + kp.publicKey(), { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!r?.ok) throw new LedgerError("Stellar's testnet Friendbot didn't fund the registry's " + which + " account. The next sync tries again.");
  const saved = await pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do nothing returning v", [k, seal(kp.secret())]);
  if (!saved.rowCount) return loadKey(which, secret);
  console.log("Stellar: testnet " + which + " account", kp.publicKey());
  return kp;
}
export const isRegistry = (a) => !!keys && (a === keys.issuer.publicKey() || a === keys.vault.publicKey());

/* ---------------- transactions ---------------- */

let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };
function submit(source, ops, signers, { memo, onSigned } = {}) {
  return serial(async () => {
    let acct;
    try { acct = await horizon.loadAccount(source.publicKey()); } catch (e) { throw new LedgerError("Stellar's Horizon didn't answer for " + source.publicKey() + ": " + why(e)); }
    let b = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: PASSPHRASE }).setTimeout(90);
    for (const o of ops) b = b.addOperation(o);
    if (memo) b = b.addMemo(Memo.hash(Buffer.from(hashOf(memo), "hex")));
    const tx = b.build();
    for (const k of signers) tx.sign(k);
    const hash = Buffer.from(tx.hash()).toString("hex");
    if (onSigned) await onSigned(hash);
    try { await horizon.submitTransaction(tx); return { hash }; }
    catch (e) {
      if (e?.response?.status === 504 || !e?.response) {
        for (let i = 0; i < 40; i++) { await sleep(3000); const s = await txState(hash); if (s === "ok") return { hash }; if (s === "failed") break; }
      }
      throw new LedgerError("Stellar refused the transaction: " + why(e));
    }
  });
}
export async function txState(hash) {
  try { const t = await horizon.transactions().transaction(hash).call(); return t.successful ? "ok" : "failed"; }
  catch (e) { return e?.response?.status === 404 ? "gone" : "pending"; }
}

/** The bond's asset: the vault adds a trustline in a transaction whose memo hashes the bond's fingerprints. */
export async function createToken({ bond, anchor }, onSigned) {
  await setup();
  const asset = new Asset(codeOf(bond), keys.issuer.publicKey());
  const r = await submit(keys.issuer, [Operation.changeTrust({ asset, source: keys.vault.publicKey() })], [keys.issuer, keys.vault], { memo: anchor, onSigned });
  return { tokenId: asset.getCode() + ":" + asset.getIssuer(), hash: r.hash };
}
export async function tokenFromCreate(hash, bond) { return (await txState(hash)) === "ok" ? codeOf(bond) + ":" + keys.issuer.publicKey() : null; }
export async function vaultReady(id) {
  await setup();
  if (!(await canReceive(id, keys.vault.publicKey()))) await submit(keys.vault, [Operation.changeTrust({ asset: split(id) })], [keys.vault]);
}

async function line(id, address) {
  const [code, issuer] = id.split(":");
  try { return (await horizon.loadAccount(address)).balances.find((b) => b.asset_code === code && b.asset_issuer === issuer) || null; }
  catch { return null; }
}
export async function canReceive(id, address) { const l = await line(id, address); return !!l && l.is_authorized !== false; }
export async function balanceOf(id, address) { const l = await line(id, address); return l ? Number(l.balance) : 0; }

const units = (n) => Number(n).toFixed(7).replace(/\.?0+$/, "");
export async function give(id, to, n, memo, onSigned) {
  await setup();
  return submit(keys.issuer, [Operation.payment({ destination: to, asset: split(id), amount: units(n) })], [keys.issuer], { memo, onSigned });
}
export async function take(id, from, n, memo, onSigned) {
  await setup();
  return submit(keys.issuer, [Operation.clawback({ asset: split(id), from, amount: units(n) })], [keys.issuer], { memo, onSigned });
}

/** What `address` sent of this asset since `cursor` (a paging token), oldest first. Plain payments,
    and path payments that deliver the same asset, are transfers; units sold on Stellar's exchange or
    put in a claimable balance aren't followed (the sync flags the difference). */
export async function outflows(id, address, cursor) {
  const [code, issuer] = id.split(":");
  const out = [];
  let page;
  try { page = await horizon.payments().forAccount(address).cursor(cursor || "0").order("asc").limit(200).call(); }
  catch (e) { if (e?.response?.status === 404) return out; throw new LedgerError("Stellar's Horizon didn't list " + address + "'s payments: " + why(e)); }
  for (let i = 0; i < 10 && page.records.length; i++) {
    for (const p of page.records) {
      const ours = p.asset_code === code && p.asset_issuer === issuer;
      const from = p.from;
      if (p.transaction_successful === false || from !== address) continue;
      if (p.type === "payment" && ours) out.push({ hash: p.transaction_hash, to: p.to, amount: Number(p.amount), cursor: p.paging_token });
      else if (/^path_payment/.test(p.type) && ours && p.source_asset_code === code && p.source_asset_issuer === issuer)
        out.push({ hash: p.transaction_hash, to: p.to, amount: Number(p.source_amount), cursor: p.paging_token });
    }
    page = await page.next();
  }
  return out;
}

export async function funds() {
  await setup();
  const out = {};
  for (const k of ["issuer", "vault"]) {
    const a = await horizon.loadAccount(keys[k].publicKey());
    const bal = Number(a.balances.find((b) => b.asset_type === "native")?.balance || 0);
    const spare = bal - 0.5 * (2 + a.subentry_count + (a.num_sponsoring || 0) - (a.num_sponsored || 0)) - Number(a.balances.find((b) => b.asset_type === "native")?.selling_liabilities || 0);
    out[k] = { address: keys[k].publicKey(), balance: bal, spare };
  }
  const spare = Math.min(out.issuer.spare, out.vault.spare);
  return { ...out, spare, low: spare < LOW, unit: coin };
}

/** stellar.toml lines for the bonds' assets, so wallets show a name for each. */
export function tomlCurrencies(rows) {
  const q = (s) => '"' + String(s).replace(/["\\]/g, "") + '"';
  return rows.map((r) => `[[CURRENCIES]]\ncode=${q(r.token_id.split(":")[0])}\nissuer=${q(r.token_id.split(":")[1])}\ndisplay_decimals=0\nname=${q("Bond " + r.bond)}\n`
    + `desc=${q("Units of bond " + r.bond + " on the Bond Interest Registry, one per dollar. The register at " + REGISTRY + " records who holds them.")}\n`
    + `is_asset_anchored=false\nimage=${q(REGISTRY + "/nft-bond.png")}\n`).join("\n");
}
