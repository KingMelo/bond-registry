// Every ledger's NFTs, as one: what the server and the apps use. Each ledger has its own module
// (xrpl-nfts.js, stellar-nfts.js); this file switches them on, merges what they report and checks
// the settings the issuer and the assignee make.
import * as xrplNfts from "./xrpl-nfts.js";
import * as stellarNfts from "./stellar-nfts.js";
import { enabledLedgers, DEFAULT_LEDGER, LEDGER_NAME, ledgerFor, verifyUrl, uriFor, REGISTRY } from "./nft-common.js";

const MODS = { xrpl: xrplNfts, stellar: stellarNfts };
const on = () => enabledLedgers.filter((l) => MODS[l]).map((l) => MODS[l]);
export const enabled = enabledLedgers.some((l) => MODS[l]);
export { DEFAULT_LEDGER, LEDGER_NAME, ledgerFor };
export const ledgers = enabledLedgers.filter((l) => MODS[l]);
export const xrpl = xrplNfts, stellar = stellarNfts;
export const SCHEMA = xrplNfts.SCHEMA + stellarNfts.SCHEMA;

export function init(deps) { for (const m of Object.values(MODS)) m.init(deps); }
export function start() { for (const m of on()) m.start(); }
/** Every ledger's NFTs for one bond, in step with the register. */
export const syncBond = (bondId) => Promise.all(on().map((m) => m.syncBond(bondId).catch((e) => console.error("NFTs: syncing", bondId, "-", e.message))));
/** Asks the issuer service to sync a bond now; inside a transaction, it's sent on commit. */
export const requestSync = (c, bondId) => c.query("select pg_notify('xrpl_sync', $1)", [String(bondId)]);

const WALLET_HINT = { xrpl: "That isn't an XRP Ledger address (it starts with r).", stellar: "That isn't a Stellar address (it starts with G)." };
/** Checks a wallet for `ledger`: its format, and that it isn't one of the registry's own accounts. */
export async function checkWallet(ledger, w) {
  if (!w) return null;
  if (!MODS[ledger].addressOk(w)) return WALLET_HINT[ledger];
  const own = ledger === "xrpl" ? [await xrplNfts.minterAddress()] : Object.values(await stellarNfts.accountsPublic());
  if (own.includes(w)) return "That's one of the registry's own accounts. Enter the assignee's wallet.";
  return null;
}

/** The live NFTs for these refs on every ledger; for the issuer, each record's settings and last error too. */
export async function listFor(q, refs, { withErrors = false } = {}) {
  if (!enabled || !refs.length) return [];
  const out = (await Promise.all(on().map((m) => m.listFor(q, refs)))).flat();
  if (!withErrors) return out;
  const prefs = (await q.query("select ref, transferable, wallet, ledger, request_ledger, request_wallet, requested_at, last_error, error_at from xrpl_nft_refs where ref = any($1)", [refs])).rows;
  for (const p of prefs) {
    const setting = { transferable: p.transferable, wallet: p.wallet, ledger: ledgerFor(p.ledger),
      request: p.request_ledger ? { ledger: p.request_ledger, wallet: p.request_wallet, at: p.requested_at } : null };
    const mine = out.filter((x) => x.ref === p.ref);
    for (const x of mine) Object.assign(x, { setting, error: p.last_error, errorAt: p.error_at });
    if (!mine.some((x) => x.ledger === setting.ledger)) out.push({ ref: p.ref, ledger: setting.ledger, setting, error: p.last_error, errorAt: p.error_at });
  }
  return out;
}

/** Every NFT ever minted for these refs, on every ledger, oldest first. */
export async function historyFor(q, refs) {
  if (!enabled || !refs.length) return [];
  return (await Promise.all(on().map((m) => m.historyFor(q, refs)))).flat()
    .sort((a, b) => String(a.mintedAt || "").localeCompare(String(b.mintedAt || "")));
}

/** What the apps need to know about each ledger that's on. */
export async function info({ issuer = false, xaman = false } = {}) {
  if (!enabled) return null;
  const out = { default: DEFAULT_LEDGER, ledgers: {} };
  if (MODS.xrpl && enabledLedgers.includes("xrpl")) {
    const x = { name: LEDGER_NAME.xrpl, network: xrplNfts.network, explorer: xrplNfts.explorer, account: await xrplNfts.minterAddress(), xaman,
      ...(issuer ? { funds: await xrplNfts.funds(), unit: "XRP" } : {}) };
    out.ledgers.xrpl = x;
    // The XRP Ledger's details at the top level too, as the apps first read them.
    Object.assign(out, { network: x.network, explorer: x.explorer, minter: x.account, xaman, ...(issuer ? { funds: x.funds } : {}) });
  }
  if (enabledLedgers.includes("stellar")) {
    const a = await stellarNfts.accountsPublic();
    const f = issuer ? await stellarNfts.funds() : null;
    out.ledgers.stellar = { name: LEDGER_NAME.stellar, network: stellarNfts.network, explorer: stellarNfts.explorer, account: a.issuer, vault: a.vault,
      ...(issuer ? { funds: f && { ...f, unit: "XLM" } } : {}) };
  }
  return out;
}

/** Burns a record's NFT wherever it is, so it's issued again. */
export async function reissue(ref) { for (const m of on()) await m.reissue(ref); }

/** The metadata an NFT's URI points to, whichever ledger it's on. Null if none was minted for it. */
export async function metadata(q, ref, amount, { bond, record, issuer } = {}) {
  const uri = uriFor(ref, Math.round(Number(amount) * 100));
  const rows = (await q.query(`select kind, units, burned_at, anchor, created_at from xrpl_nfts where network = $1 and ref = $2 and uri = $3 and nft_id is not null
    union all select kind, units, burned_at, anchor, created_at from stellar_tokens where network = $4 and ref = $2 and uri = $3 and minted_at is not null
    order by created_at desc`, [xrplNfts.network, ref, uri, stellarNfts.network])).rows;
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
