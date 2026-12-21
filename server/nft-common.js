// What every ledger's NFTs share: which bonds and records should have one, what each anchors, and
// which ledger a record's NFT lives on. A bond is anchored on every ledger that's switched on; an
// assignment's NFT lives on one ledger, the one chosen for that record (the default one otherwise).
//   XRPL_NFTS, STELLAR_NFTS, HEDERA_NFTS   testnet | mainnet: switches each ledger on
//   NFT_DEFAULT_LEDGER                     xrpl | stellar | hedera (default: the first one on)
//   ASSIGNEE_URL                           the public registry, where each NFT's metadata lives

export const LEDGERS = ["xrpl", "stellar", "hedera"];
export const LEDGER_NAME = { xrpl: "XRP Ledger", stellar: "Stellar", hedera: "Hedera" };
const modeOf = (l) => String(process.env[l.toUpperCase() + "_NFTS"] || "").trim().toLowerCase();
export const enabledLedgers = LEDGERS.filter((l) => ["testnet", "mainnet"].includes(modeOf(l)));
export const DEFAULT_LEDGER = enabledLedgers.includes(process.env.NFT_DEFAULT_LEDGER) ? process.env.NFT_DEFAULT_LEDGER : enabledLedgers[0] || "xrpl";
/** The ledger a record's NFT lives on: the one chosen for it if that ledger is on, else the default. */
export const ledgerFor = (chosen) => (enabledLedgers.includes(chosen) ? chosen : DEFAULT_LEDGER);

export const REGISTRY = (process.env.ASSIGNEE_URL || process.env.VITE_ASSIGNEE_SITE || "https://registry.omni-stance.com").replace(/\/+$/, "");
export const usd = (cents) => (Number(cents) / 100).toFixed(2);
// Each NFT's metadata on the public registry; the amount it was minted for is part of the address.
export const uriFor = (ref, units) => REGISTRY + "/api/nft/" + encodeURIComponent(ref) + "?amount=" + usd(units);
export const verifyUrl = (ref) => REGISTRY + "/assignee?id=" + encodeURIComponent(ref) + "#verify";

// Statuses of an assignment in effect. Offers (Issued, awaiting a credential) and closed records get no NFT.
export const NOT_YET = ["AwaitingCredential", "CredentialRequested", "Issued"];
export const CLOSED = ["Redeemed", "Superseded", "Cancelled", "Rejected"];

// What each mint anchors: the SHA-256 fingerprints of the documents on record, as compact JSON with
// its keys always in this order.
export const compact = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "")));
export const bondAnchor = (d) => compact({ bond: d.id, total: usd(d.total), instrument: d.instrumentHash || null,
  ucc1: d.ucc1?.number || null, ucc1File: d.ucc1?.hash || null, master: d.masterHash || null });
export const recordAnchor = (a) => compact({ record: a.id, bond: a.bond, amount: usd(a.units), instrument: a.docHash || null,
  ucc3: a.filingNumber || null, ucc3File: a.filingDoc || null, mailing: a.mailingDoc || null, receipt: a.receiptDoc || null });

/** The NFTs one bond should have on `ledger` now: { ref: { kind, units, transferable, wallet, anchor } }. */
export async function wanted(c, bondId, ledger) {
  const b = (await c.query(`select b.data, b.review, i.status from bonds b join issuers i on i.id = b.issuer_id where b.id = $1`, [bondId])).rows[0];
  const out = {};
  if (!b || b.review !== "approved" || !["approved", "suspended"].includes(b.status)) return out;
  out[bondId] = { kind: "bond", units: Number(b.data.total), transferable: false, wallet: null, anchor: bondAnchor({ ...b.data, id: bondId }) };
  const recs = (await c.query("select data from assignments where bond = $1", [bondId])).rows.map((r) => r.data);
  const prefs = new Map((await c.query("select ref, transferable, wallet, ledger from xrpl_nft_refs where ref = any($1)", [recs.map((a) => a.id)])).rows.map((r) => [r.ref, r]));
  for (const a of recs) {
    if (NOT_YET.includes(a.status) || CLOSED.includes(a.status) || !(Number(a.units) > 0)) continue;
    const p = prefs.get(a.id);
    if (ledgerFor(p?.ledger) !== ledger) continue;
    out[a.id] = { kind: "record", units: Number(a.units), transferable: !!p?.transferable, wallet: p?.wallet || null, anchor: recordAnchor(a) };
  }
  return out;
}

/** Why a live NFT on `ledger` is no longer wanted there: its record moved to another ledger, or closed. */
export async function goneReason(q, row, ledger) {
  if (row.kind === "record") {
    const a = (await q.query("select data from assignments where id = $1", [row.ref])).rows[0]?.data;
    const p = (await q.query("select ledger from xrpl_nft_refs where ref = $1", [row.ref])).rows[0];
    const to = ledgerFor(p?.ledger);
    if (a && !NOT_YET.includes(a.status) && !CLOSED.includes(a.status) && Number(a.units) > 0 && to !== ledger)
      return "the record's NFT moved to " + LEDGER_NAME[to];
  }
  return "the record is no longer in effect";
}
