// A bond's units on Hedera: one fungible HTS token per bond (0 decimals, one unit per dollar), with
// the registry's operator account as its treasury and holding its admin, supply, wipe and freeze keys.
// Holders associate the token (or have automatic associations on), then can hold units and send them
// to anyone; no approval is needed. The registry mints units to the treasury and sends them on, and
// wipes units back (which destroys them). Its vault account (made by the operator) holds units for
// holders without a wallet.
//   HEDERA_NFTS            testnet | mainnet (the ledger's switch)
//   HEDERA_OPERATOR_ID     the registry's account (0.0.N), which pays fees and is the treasury
//   HEDERA_OPERATOR_KEY    its private key (ECDSA or ED25519, hex or DER). Only on the issuer service.
//   HEDERA_MIRROR_URL      a mirror node (default: Hedera's public testnet or mainnet mirror)
import crypto from "node:crypto";
import { AccountCreateTransaction, AccountId, Client, Hbar, PrivateKey, TokenCreateTransaction, TokenMintTransaction,
  TokenSupplyType, TokenType, TokenWipeTransaction, TransferTransaction } from "@hashgraph/sdk";

const MODE = String(process.env.HEDERA_NFTS || "").trim().toLowerCase();
export const network = MODE === "mainnet" ? "mainnet" : "testnet";
const OPERATOR = String(process.env.HEDERA_OPERATOR_ID || "").trim();
const OPERATOR_KEY = String(process.env.HEDERA_OPERATOR_KEY || "").trim();
// On for reading wherever the switch is set; only a service with the key can issue.
export const enabled = MODE === "testnet" || MODE === "mainnet";
export const canSign = enabled && !!OPERATOR && !!OPERATOR_KEY;
const MIRROR = (process.env.HEDERA_MIRROR_URL || (network === "mainnet" ? "https://mainnet.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com")).replace(/\/+$/, "");
export const explorer = "https://hashscan.io/" + network;
export const name = "Hedera", coin = "HBAR";
const LOW = Number(process.env.HEDERA_LOW_HBAR || 20);
export const addressOk = (a) => /^0\.0\.\d{1,12}$/.test(String(a || ""));
export const tokenUrl = (id) => explorer + "/token/" + id;
export const txUrl = (h) => explorer + "/transaction/" + h;
export const addressUrl = (a) => explorer + "/account/" + a;
export const optIn = (id) => "Associate the token " + id + " with your Hedera account (HashPack: add token). Accounts with automatic token associations on can receive it without this.";

export class LedgerError extends Error { constructor(m) { super(m); this.status = 502; } }
let deps = null;
export function init(d) { deps = d; }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
export const hashOf = (memo) => crypto.createHash("sha256").update(memo).digest("hex");
const keyOf = (s) => (/^30[0-9a-f]+$/i.test(s) && s.length > 90 ? PrivateKey.fromStringDer(s) : (() => {
  try { return PrivateKey.fromStringECDSA(s); } catch { return PrivateKey.fromString(s); }
})());

async function mirror(path) {
  let r;
  try { r = await fetch(MIRROR + path, { signal: AbortSignal.timeout(20_000) }); }
  catch (e) { throw new LedgerError("Hedera's mirror node didn't answer (" + (e.cause?.code || e.name) + ")."); }
  if (r.status === 404) return null;
  if (!r.ok) throw new LedgerError("Hedera's mirror node answered " + r.status + " for " + path.split("?")[0] + ".");
  return r.json();
}

/* ---------------- the registry's accounts ---------------- */

let keys = null, client = null;
export async function setup() {
  if (keys) return pub();
  if (!canSign) throw new LedgerError("Set HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY on the issuer service to issue units on Hedera.");
  const opKey = keyOf(OPERATOR_KEY);
  client = (network === "mainnet" ? Client.forMainnet() : Client.forTestnet()).setOperator(AccountId.fromString(OPERATOR), opKey);
  client.setDefaultMaxTransactionFee(new Hbar(100)); // a ceiling: a token creation costs about $1 in HBAR
  keys = { issuer: OPERATOR, opKey, vault: await loadVault(opKey) };
  for (const [k, v] of [["issuer", OPERATOR], ["vault", keys.vault]])
    await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v", ["hedera_" + network + "_" + k, v]);
  return pub();
}
const pub = () => ({ issuer: keys.issuer, vault: keys.vault });
async function loadVault(opKey) {
  const k = "hedera_" + network + "_vault_account";
  const row = (await deps.pool.query("select v from xrpl_state where k = $1", [k])).rows[0];
  if (row) return row.v;
  // The vault's own key is never needed: units arrive by transfer and leave by wipe. It's kept sealed anyway.
  const vk = PrivateKey.generateECDSA();
  const tx = await new AccountCreateTransaction().setKeyWithoutAlias(vk.publicKey).setInitialBalance(new Hbar(2))
    .setMaxAutomaticTokenAssociations(-1).setAccountMemo("Bond Interest Registry vault").execute(client);
  const id = (await tx.getReceipt(client)).accountId.toString();
  const saved = await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do nothing returning v", [k, id]);
  await deps.pool.query("insert into xrpl_state (k, v) values ($1, $2) on conflict (k) do nothing", [k + "_key", deps.seal(vk.toStringDer())]);
  if (!saved.rowCount) return (await deps.pool.query("select v from xrpl_state where k = $1", [k])).rows[0].v;
  console.log("Hedera:", network, "vault account", id);
  return id;
}
export const isRegistry = (a) => !!keys && (a === keys.issuer || a === keys.vault);

/* ---------------- transactions ---------------- */

let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };
// The mirror node writes transaction IDs as 0.0.N-seconds-nanos.
const mirrorId = (txId) => String(txId).replace("@", "-").replace(/\.(\d+)$/, "-$1");

async function run(t, onSigned) {
  t.freezeWith(client);
  const id = t.transactionId.toString();
  if (onSigned) await onSigned(mirrorId(id));
  let resp;
  try { resp = await t.execute(client); }
  catch (e) { throw new LedgerError("Hedera refused the transaction: " + (e.status?.toString() || e.message)); }
  try { const receipt = await resp.getReceipt(client); return { hash: mirrorId(id), receipt }; }
  catch (e) { throw new LedgerError("The transaction failed on Hedera: " + (e.status?.toString() || e.message)); }
}
export async function txState(hash) {
  const r = await mirror("/api/v1/transactions/" + hash).catch(() => undefined);
  if (r === undefined) return "pending";
  if (!r) return "gone";
  const t = r.transactions?.[0];
  return !t ? "pending" : t.result === "SUCCESS" ? "ok" : "failed";
}

const memoOf = (memo) => (memo ? "bond-registry anchor " + hashOf(memo) : "");
/** The bond's token: fungible, 0 decimals, infinite supply, the registry holding every key. */
export async function createToken({ bond, title, anchor }, onSigned) {
  await setup();
  return serial(async () => {
    const k = keys.opKey.publicKey;
    const t = new TokenCreateTransaction().setTokenName(("Bond " + bond).slice(0, 100)).setTokenSymbol(bond.replace(/[^A-Z0-9]/gi, "").slice(-8).toUpperCase())
      .setDecimals(0).setInitialSupply(0).setTokenType(TokenType.FungibleCommon).setSupplyType(TokenSupplyType.Infinite)
      .setTreasuryAccountId(keys.issuer).setAdminKey(k).setSupplyKey(k).setWipeKey(k).setFreezeKey(k)
      .setTokenMemo(memoOf(anchor).slice(0, 100)).setTransactionMemo(memoOf(anchor).slice(0, 100));
    const r = await run(t, onSigned);
    return { tokenId: r.receipt.tokenId.toString(), hash: r.hash };
  });
}
export async function tokenFromCreate(hash) {
  const r = await mirror("/api/v1/transactions/" + hash);
  const t = r?.transactions?.[0];
  return t?.result === "SUCCESS" ? t.entity_id : null;
}
export async function vaultReady() { await setup(); } // the vault associates automatically

export async function canReceive(id, address) {
  const rel = await mirror("/api/v1/accounts/" + address + "/tokens?token.id=" + id).catch(() => null);
  if (rel?.tokens?.length) return rel.tokens[0].freeze_status !== "FROZEN";
  const a = await mirror("/api/v1/accounts/" + address).catch(() => null);
  return !!a && Number(a.max_automatic_token_associations) === -1;
}
export async function balanceOf(id, address) {
  const rel = await mirror("/api/v1/accounts/" + address + "/tokens?token.id=" + id);
  return Number(rel?.tokens?.[0]?.balance || 0);
}

/** Mints what the treasury doesn't already have, then sends it on. The transfer is the one recorded. */
export async function give(id, to, n, memo, onSigned) {
  await setup();
  return serial(async () => {
    const inTreasury = await balanceOf(id, keys.issuer).catch(() => 0);
    if (inTreasury < n) await run(new TokenMintTransaction().setTokenId(id).setAmount(n - inTreasury));
    return run(new TransferTransaction().addTokenTransfer(id, keys.issuer, -n).addTokenTransfer(id, to, n).setTransactionMemo(memoOf(memo).slice(0, 100)), onSigned);
  });
}
export async function take(id, from, n, memo, onSigned) {
  await setup();
  return serial(() => run(new TokenWipeTransaction().setTokenId(id).setAccountId(from).setAmount(n).setTransactionMemo(memoOf(memo).slice(0, 100)), onSigned));
}

/** What `address` sent of this token since `cursor` (a consensus timestamp), oldest first. */
export async function outflows(id, address, cursor) {
  const out = [];
  let path = "/api/v1/transactions?account.id=" + address + "&transactiontype=CRYPTOTRANSFER&result=success&order=asc&limit=100"
    + (cursor ? "&timestamp=gte:" + cursor : "");
  for (let i = 0; i < 10 && path; i++) {
    const r = await mirror(path);
    for (const t of r?.transactions || []) {
      const tt = (t.token_transfers || []).filter((x) => x.token_id === id);
      const sent = -tt.filter((x) => x.account === address && x.amount < 0).reduce((s, x) => s + x.amount, 0);
      if (!sent) continue;
      const to = tt.filter((x) => x.amount > 0 && x.account !== address);
      for (const x of to) out.push({ hash: t.transaction_id, to: x.account, amount: Number(x.amount), cursor: t.consensus_timestamp });
    }
    path = r?.links?.next || null;
  }
  return out;
}

export async function funds() {
  await setup();
  const out = {};
  for (const k of ["issuer", "vault"]) {
    const a = await mirror("/api/v1/accounts/" + keys[k]);
    const bal = Number(a?.balance?.balance || 0) / 1e8;
    out[k] = { address: keys[k], balance: bal, spare: bal };
  }
  return { ...out, spare: out.issuer.spare, low: out.issuer.spare < LOW, unit: coin };
}
