import React, { useEffect, useState } from "react";
import { nextIssuedId } from "../src/registry.jsx";
import { printPacket, assigneeLink, ASSIGNEE_SITE, packetToken } from "../src/print-packet.js";
import { openExtract } from "../src/registry.jsx";
import { useRegistry, api, today, stamp, newEid, generatePasskey, Loading, parseUnits, dollars, shortHash, responseDeadline } from "../src/registry.jsx";

/* ================================================================
   Bond Interest Registry — issuer console
   Assignees never wait on the issuer: an assignment, or an assign-out,
   is theirs to act on as soon as it's tendered, within the register's limits.
   ================================================================ */

export const T = {
  paper: "#FBFAF7",
  band: "#E6EDE4",
  ink: "#1A2233",
  inkSoft: "#5C6472",
  rule: "#C9CDD4",
  red: "#A32F2B",
  amber: "#8A6A1F",
  wash: "#F1F3F0",
  white: "#FFFFFF",
};

export const serif = "'Spectral', Georgia, serif";
export const sans = "'IBM Plex Sans', system-ui, sans-serif";

// What an amount box will record, or why it can't, as the issuer types.
const unitsHint = (text, total) => {
  if (!text) return null;
  const { units, error } = parseUnits(text);
  return error || usd(units) + " · " + pct(units, total) + " of the bond";
};
const pct = (u, total) => ((u / total) * 100).toFixed(6) + "%";
// Every amount is stored in cents and shown in dollars.
const usd = dollars;


const TERMINAL = ["Cancelled", "Superseded", "Redeemed", "Rejected"];
// Children created by assignOut that are neither Accepted nor Cancelled.
const PENDING = ["AwaitingCredential", "CredentialRequested", "Issued"];


const LABEL = {
  AwaitingCredential: "Awaiting credential",
  CredentialRequested: "Credential requested",
  Issued: "Offered",
  Accepted: "In effect",
  Locked: "Locked",
  PendingRedemption: "Pending redemption",
  Redeemed: "Redeemed",
  Superseded: "Superseded",
  Cancelled: "Cancelled",
  Rejected: "Rejected",
};

const tone = (s) => {
  if (s === "Accepted" || s === "Redeemed") return [T.ink, "#E4E7EB"];
  if (s === "Issued" || s === "AwaitingCredential" || s === "CredentialRequested") return [T.amber, "#F2EAD3"];
  if (s === "Locked" || s === "PendingRedemption") return [T.red, "#F0E0DF"];
  return [T.inkSoft, T.wash];
};

/* ---------------- pieces ---------------- */

export function Label({ children }) {
  return <div className="mb-1" style={{ fontSize: 12, color: T.inkSoft, fontFamily: sans }}>{children}</div>;
}

export function Chip({ s, text }) {
  const [fg, bg] = tone(s);
  return (
    <span className="inline-block px-2 py-0.5"
      style={{ fontSize: 12, color: fg, background: bg, fontFamily: sans, borderRadius: 2, whiteSpace: "nowrap" }}>
      {text || LABEL[s] || s}
    </span>
  );
}

export function Button({ children, onClick, variant = "solid", disabled, danger }) {
  const skin = variant === "solid"
    ? { background: danger ? T.red : T.ink, color: T.paper, border: "1px solid " + (danger ? T.red : T.ink) }
    : { background: "transparent", color: danger ? T.red : T.ink, border: "1px solid " + (danger ? T.red : T.rule) };
  return (
    <button onClick={disabled ? undefined : onClick}
      style={{ fontFamily: sans, fontWeight: 500, fontSize: 14, borderRadius: 2, padding: "10px 16px",
        width: "100%", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.4 : 1, ...skin }}>
      {children}
    </button>
  );
}

export function Field({ label, value, onChange, placeholder, mono, hint, type, autoComplete }) {
  return (
    <div className="mb-4">
      <Label>{label}</Label>
      <input value={value} type={type || "text"} autoComplete={autoComplete} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        style={{ width: "100%", fontFamily: sans, fontSize: 16,
          fontVariantNumeric: mono ? "tabular-nums" : "normal", color: T.ink, background: T.white,
          border: "1px solid " + T.rule, borderRadius: 2, padding: "10px 12px", outline: "none" }} />
      {hint && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>{hint}</div>}
    </div>
  );
}

export function Area({ label, value, onChange, placeholder, rows = 4 }) {
  return (
    <div className="mb-4">
      <Label>{label}</Label>
      <textarea value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} rows={rows}
        style={{ width: "100%", fontFamily: sans, fontSize: 16, color: T.ink, background: T.white,
          border: "1px solid " + T.rule, borderRadius: 2, padding: "10px 12px", outline: "none",
          resize: "vertical", lineHeight: 1.5 }} />
    </div>
  );
}

export function Rows({ data }) {
  return (
    <div style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
      {data.filter(Boolean).map(([k, v], i) => (
        <div key={k} className="flex justify-between gap-4 px-3 py-2"
          style={{ background: i % 2 ? T.band : T.white, fontSize: 14, fontFamily: sans }}>
          <span style={{ color: T.inkSoft, flexShrink: 0 }}>{k}</span>
          <span style={{ color: T.ink, textAlign: "right", fontVariantNumeric: "tabular-nums", wordBreak: "break-word" }}>{v}</span>
        </div>
      ))}
    </div>
  );
}

// A small inline text action, for use inside rows.
function TextBtn({ children, onClick }) {
  return (
    <button onClick={onClick} style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", cursor: "pointer",
      textDecoration: "underline", textUnderlineOffset: 2, fontFamily: sans, padding: 0 }}>{children}</button>
  );
}

export function Note({ children, kind = "quiet" }) {
  const skin = kind === "warn" ? { background: "#F7E9E8", borderLeft: "3px solid " + T.red }
    : kind === "caution" ? { background: "#F2EAD3", borderLeft: "3px solid " + T.amber }
    : { background: T.wash };
  return <div className="px-3 py-3" style={{ ...skin, borderRadius: 2, fontSize: 13, color: T.ink, lineHeight: 1.6 }}>{children}</div>;
}

/* ---------------- XRPL NFT of a record or bond ---------------- */

const shortAddr = (a) => (a && a.length > 14 ? a.slice(0, 6) + "…" + a.slice(-4) : a || "");
const NFT_NOT_YET = ["AwaitingCredential", "CredentialRequested", "Issued"];
const NFT_CLOSED = ["Redeemed", "Superseded", "Cancelled", "Rejected"];

/** Where an NFT is, in words: with the registry, offered to a wallet, or held by one. */
export function nftWhere(n) {
  if (!n?.nftId) return null;
  if (n.heldByRegistry) return n.offerTo ? "Offered to " + shortAddr(n.offerTo) + ", waiting for them to accept" : "Held by the registry";
  return "Held by " + shortAddr(n.owner) + (n.locked ? " (frozen there: it can't be sent on)" : "");
}
const LEDGER_LONG = { xrpl: "the XRP Ledger", stellar: "Stellar", hedera: "Hedera" };
const netName = (info, l) => (LEDGER_LONG[l] || l) + (info?.ledgers?.[l]?.network === "mainnet" ? "" : " testnet");
const nftLabel = (n) => (n.ledger === "stellar" ? n.code : shortHash(n.nftId));
const WALLET_FIELD = { xrpl: ["Assignee's XRP wallet (optional)", "r…"], stellar: ["Assignee's Stellar wallet (optional)", "G…"] };
const linkCss = { color: T.ink, textDecoration: "underline" };

function NftPanel({ issuerId, a, nfts, ledger, flash }) {
  const mine = (nfts || []).filter((x) => x.ref === a.id);
  const setting = mine.find((x) => x.setting)?.setting;
  const at = setting?.ledger || mine.find((x) => x.nftId)?.ledger || ledger.default || "xrpl";
  const nft = mine.find((x) => x.ledger === at && x.nftId) || mine.find((x) => x.nftId) || mine.find((x) => x.ledger === at) || mine[0];
  const error = mine.find((x) => x.error)?.error;
  const on = Object.keys(ledger.ledgers || { xrpl: 1 });
  const [wallet, setWallet] = useState(setting?.wallet || "");
  const [transferable, setTransferable] = useState(!!setting?.transferable);
  const [pick, setPick] = useState(at);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState(null);
  const savedWallet = setting?.wallet || "", savedTransferable = !!setting?.transferable;
  useEffect(() => { setWallet(savedWallet); setTransferable(savedTransferable); setPick(at); }, [savedWallet, savedTransferable, at]);
  const status = a.status;
  const due = !NFT_NOT_YET.includes(status) && !NFT_CLOSED.includes(status) && Number(a.units) > 0;
  const ref = a.id;
  const funds = ledger.ledgers?.[at]?.funds;
  const run = async (fn, done) => {
    setBusy(true);
    try { await fn(); if (done) flash(done); } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  const changed = wallet.trim() !== savedWallet || transferable !== savedTransferable || pick !== at;
  const [wLabel, wPh] = WALLET_FIELD[pick] || WALLET_FIELD.xrpl;
  return (
    <div className="mt-5 mb-4" data-testid="nft-panel">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>NFT on {netName(ledger, at)}</div>
      <Rows data={[
        ["NFT", nft?.nftId ? <a href={nft.url} target="_blank" rel="noreferrer" style={linkCss}>{nftLabel(nft)}</a>
          : nft?.mintTx ? "Being minted…"
          : due ? "Waiting to be minted" : NFT_CLOSED.includes(status) ? "None: the record is closed" : "Minted once the assignment takes effect"],
        nft?.nftId && nft.ledger !== at && ["Moving", "To " + netName(ledger, at) + "; this one is burned once the new one is minted"],
        nft?.nftId && ["Minted for", usd(nft.units)],
        nft?.nftId && ["Where it is", nftWhere(nft)],
        nft?.nftId && nft.txUrl && ["Fingerprints on the ledger", <a href={nft.txUrl} target="_blank" rel="noreferrer" style={linkCss}>
          {nft.anchor ? Object.keys(nft.anchor).filter((k) => /instrument|File|master|mailing|receipt/.test(k)).length + " in the mint transaction" + (nft.ledger === "stellar" ? " (its memo is their SHA-256)" : "'s memo") : "In the mint transaction"}</a>],
        nft?.nftId && ["Transfers", nft.transferable ? "The holder can send it on; the register still decides who holds the assignment" : "Locked to its holder; the registry moves it"],
      ]} />
      {setting?.request && (
        <div className="mt-3" data-testid="nft-ledger-request">
          <Note kind="caution">The assignee asks to move this NFT to {netName(ledger, setting.request.ledger)}
            {setting.request.wallet ? ", to wallet " + shortAddr(setting.request.wallet) : ", held by the registry"}.
            Approving burns the NFT on {netName(ledger, at)} and mints a new one there.</Note>
          <div className="mt-2 flex gap-3">
            <Button disabled={busy} onClick={() => run(() => api.nftLedgerRequest(issuerId, ref, true), "Approved. The NFT moves in a few seconds.")}>Approve the move</Button>
            <Button variant="quiet" disabled={busy} onClick={() => run(() => api.nftLedgerRequest(issuerId, ref, false), "Declined. The NFT stays where it is.")}>Decline</Button>
          </div>
        </div>
      )}
      {funds?.low && <div className="mt-2"><Note kind="warn">The registry's account on {netName(ledger, at)} has {Number(funds.spare).toFixed(2)} {funds.unit} to spare.
        Add {funds.unit} to {ledger.ledgers[at].account} to keep issuing and moving NFTs.</Note></div>}
      {error && <div className="mt-2"><Note kind="caution">The last attempt on the ledger didn't go through: {error} It's tried again automatically.</Note></div>}
      <div className="mt-3">
        {on.length > 1 && (
          <div className="mb-3">
            <div style={{ fontSize: 13, color: T.ink, marginBottom: 4 }}>Ledger for this record's NFT</div>
            <select value={pick} onChange={(e) => { setPick(e.target.value); if (e.target.value !== at) setWallet(""); }} data-testid="nft-ledger"
              style={{ fontFamily: sans, fontSize: 14, padding: "6px 8px", border: "1px solid " + T.rule, borderRadius: 2, background: T.white, color: T.ink }}>
              {on.map((l) => <option key={l} value={l}>{netName(ledger, l)}</option>)}
            </select>
            {pick !== at && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4 }}>The NFT on {netName(ledger, at)} is burned and a new one is issued on {netName(ledger, pick)}.</div>}
          </div>
        )}
        <Field label={wLabel} value={wallet} onChange={setWallet} placeholder={wPh} mono
          hint={(pick === "stellar" ? "The token is sent to this wallet as a claimable balance, and the assignee claims it there."
            : "The NFT is offered to this wallet and the assignee accepts it there.") + " Without one, the registry holds it for them."
            + (transferable ? " When the holder sends it on, this follows it to the new wallet." : "")} />
        <label className="flex items-start gap-2 mb-3" style={{ fontSize: 14, color: T.ink, fontFamily: sans, cursor: "pointer" }}>
          <input type="checkbox" checked={transferable} onChange={(e) => setTransferable(e.target.checked)} style={{ marginTop: 3 }} />
          <span>Let the holder send it on themselves
            <span style={{ display: "block", fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>
              Off: only the registry moves it. Changing this burns the NFT and issues a new one.</span></span>
        </label>
        {changed && <Button disabled={busy} onClick={() => run(() => api.nftSettings(issuerId, ref, { wallet: wallet.trim(), transferable, ledger: pick }), "Saved. The ledger catches up in a few seconds.")}>
          {busy ? "Saving…" : "Save NFT settings"}</Button>}
        <div className="mt-2 flex gap-4 flex-wrap">
          {nft?.offerId && nft.ledger === "xrpl" && ledger.xaman && <TextBtn onClick={() => run(async () => setLink((await api.nftAcceptLink(issuerId, ref)).link))}>Xaman link for the assignee to accept it</TextBtn>}
          {nft?.nftId && <TextBtn onClick={() => run(() => api.nftReissue(issuerId, ref), "The old NFT is burned; a new one follows in a few seconds.")}>Burn and re-issue</TextBtn>}
        </div>
        {nft?.offerId && nft.ledger === "stellar" && <div className="mt-2" style={{ fontSize: 12, color: T.inkSoft, wordBreak: "break-all" }}>
          Waiting for the assignee to claim it in their Stellar wallet: claimable balance {nft.offerId}</div>}
        {link && <div className="mt-2"><Note>Send this to the assignee. It opens Xaman to accept the NFT (good for 24 hours):<br />
          <a href={link} target="_blank" rel="noreferrer" style={{ color: T.ink, wordBreak: "break-all" }}>{link}</a></Note></div>}
      </div>
    </div>
  );
}

/** The mailing came back, or was never delivered: roll it back, correct the address, then mail it again. */
function MailingReturned({ a, issuerId, reload, flash }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("returned");
  const [on, setOn] = useState(new Date().toISOString().slice(0, 10));
  const [address, setAddress] = useState(a.address || "");
  const [contact, setContact] = useState(a.contact || "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return (
    <div className="mt-5" data-testid="mailing-returned">
      <TextBtn onClick={() => { setAddress(a.address || ""); setContact(a.contact || ""); setOpen(true); }}>The mailing came back or wasn't delivered</TextBtn>
    </div>
  );
  return (
    <div className="mt-5" data-testid="mailing-returned">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Mailing came back</div>
      <Note>
        The mailing{a.instrumentMail || a.passkeyMail ? " (tracking " + (a.instrumentMail || a.passkeyMail) + ")" : ""} is kept on the record as returned, and
        {" " + a.id} waits for a new one. Correct the address if needed, print the packet again and record the new mailing; the
        response period starts over from its date. The access code and link stay the same.
      </Note>
      <div className="mt-3 flex gap-5 flex-wrap" style={{ fontSize: 14, color: T.ink }}>
        {[["returned", "Returned to sender"], ["undelivered", "Not delivered (lost, refused or unclaimed)"]].map(([k, l]) => (
          <label key={k} className="flex items-center gap-2" style={{ cursor: "pointer" }}>
            <input type="radio" name={"mr-" + a.id} checked={reason === k} onChange={() => setReason(k)} />{l}
          </label>))}
      </div>
      <div className="mt-3">
        <Field label="Date it came back, or was reported undelivered" type="date" value={on} onChange={setOn} />
        <Field label="Attention of" value={contact} onChange={setContact} />
        <Area label="Mailing address for the next mailing" value={address} onChange={setAddress} rows={3} />
        <Field label="Note (optional)" value={note} onChange={setNote} placeholder="e.g. Moved, left no forwarding address" />
        <div className="flex gap-3">
          <Button disabled={busy || !on || !address.trim()} onClick={async () => {
            setBusy(true);
            try { await api.mailingReturned(issuerId, a.id, { reason, returnedOn: on, address: address.trim(), contact: contact.trim(), note: note.trim() }); await reload(); }
            catch (e) { setBusy(false); return flash(e.message); }
            setBusy(false); setOpen(false);
            flash("Mailing rolled back. Print the packet again and record the new mailing.");
          }}>{busy ? "Saving…" : "Roll back the mailing"}</Button>
          <Button variant="quiet" onClick={() => setOpen(false)}>Cancel</Button>
        </div>
      </div>
    </div>
  );
}

/** Resetting a lost wallet, at the assignee's signed request: the connected wallet comes off the record,
 *  the access code alone opens it again, and units in the old wallet go back to the registry's custody. */
function WalletReset({ a, issuerId, reload, flash }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [doc, setDoc] = useState(null);
  const [busy, setBusy] = useState(false);
  if (!a.wallet || TERMINAL.includes(a.status)) return null;
  if (!open) return (
    <div className="mt-5" data-testid="wallet-reset">
      <TextBtn onClick={() => setOpen(true)}>The assignee lost their wallet</TextBtn>
    </div>
  );
  return (
    <div className="mt-5" data-testid="wallet-reset">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Reset the assignee's wallet</div>
      <Note kind="caution">
        Only on the assignee's signed request. The wallet {a.wallet} comes off {a.id}: the access code on their letter alone
        opens it and confirms their acts again, until they connect a new wallet. Anything held in the old wallet is taken back
        into the registry's custody and goes to the new wallet once it's connected. The reset is shown on the record's public history.
      </Note>
      <div className="mt-3">
        <FileHash label="The assignee's signed request" value={doc} onChange={setDoc}
          hint="Their letter or affidavit asking for the reset. Hashed here; only the hash is kept." />
        <Field label="Why it's being reset" value={reason} onChange={setReason} placeholder="e.g. Phone lost; the Xaman account can't be recovered" />
        <div className="flex gap-3">
          <Button danger disabled={busy || !doc || reason.trim().length < 20} onClick={async () => {
            setBusy(true);
            try { await api.walletReset(issuerId, a.id, { reason: reason.trim(), docHash: doc.hash, docFile: doc.name }); await reload(); }
            catch (e) { setBusy(false); return flash(e.message); }
            setBusy(false); setOpen(false); setReason(""); setDoc(null);
            flash("Wallet reset. The assignee's access code opens " + a.id + " again; they can connect a new wallet.");
          }}>{busy ? "Saving…" : "Reset the wallet"}</Button>
          <Button variant="quiet" onClick={() => setOpen(false)}>Cancel</Button>
        </div>
        {reason.trim().length > 0 && reason.trim().length < 20 && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6 }}>At least 20 characters.</div>}
      </div>
    </div>
  );
}

/** A request open in Xaman: its QR code and link, checked every couple of seconds until it's answered. */
function XamanAsk({ req, title, children, check, onDone, onClose }) {
  const [state, setState] = useState("pending");
  useEffect(() => {
    let stop = false, t;
    const tick = async () => {
      if (stop) return;
      const r = await check().catch(() => ({ state: "pending" }));
      if (stop) return;
      if (r.state === "signed") { stop = true; return onDone(r); }
      if (r.state !== "pending") { stop = true; return setState(r.state); }
      t = setTimeout(tick, 2000);
    };
    t = setTimeout(tick, 1500);
    return () => { stop = true; clearTimeout(t); };
  }, [req.uuid]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div role="dialog" aria-modal="true" aria-label={title} data-testid="xaman-ask" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(20,24,30,0.55)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: T.white, borderRadius: 3, maxWidth: 420, width: "100%", padding: "20px 20px 16px", fontFamily: sans, boxShadow: "0 8px 30px rgba(0,0,0,0.25)" }}>
        <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, marginBottom: 6 }}>{title}</div>
        <div style={{ fontSize: 14, color: T.inkSoft, lineHeight: 1.55, marginBottom: 12 }}>{children}</div>
        {state === "pending" ? (
          <div className="flex gap-4 items-center flex-wrap">
            <img src={req.qrPng || req.qr} alt="Scan with Xaman" width={160} height={160} />
            <div style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>Scan this with Xaman, or <a href={req.link} target="_blank" rel="noreferrer" style={linkCss}>open the request</a> on this device.<br />This closes once it's approved.</div>
          </div>
        ) : <Note kind="caution">The request was {state} in Xaman. Nothing was changed.</Note>}
        <div className="mt-4"><Button variant="quiet" onClick={onClose}>{state === "pending" ? "Close" : "OK"}</Button></div>
      </div>
    </div>
  );
}

/** The ledger, signed by the issuer: its own XRP wallet issues its bonds' tokens, and every
 *  transaction (creating a token, sending units, taking them back) waits here for its approval in Xaman. */
function LedgerTab({ issuerId, flash, reload, onCount }) {
  const [led, setLed] = useState(null);
  const [ask, setAsk] = useState(null); // { req, op } or { req, wallet: true }
  const [busy, setBusy] = useState("");
  const load = () => api.issuerLedger(issuerId).then((r) => { setLed(r); onCount?.(r.waiting?.filter((o) => o.state !== "failed").length || 0); }).catch(() => {});
  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [issuerId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!led) return <div style={{ color: T.inkSoft, fontSize: 14 }}>Loading…</div>;
  const open = (led.waiting || []).filter((o) => o.state !== "failed"), failed = (led.waiting || []).filter((o) => o.state === "failed");
  const approve = async (op) => {
    setBusy(op.id);
    try { setAsk({ req: await api.issuerLedgerAsk(issuerId, op.id), op }); } catch (e) { flash(e.message); } finally { setBusy(""); }
  };
  const chooseWallet = async () => {
    setBusy("wallet");
    try { setAsk({ req: await api.issuerLedgerWalletStart(issuerId), wallet: true }); } catch (e) { flash(e.message); } finally { setBusy(""); }
  };
  const net = led.network === "mainnet" ? "XRP Ledger" : "XRP Ledger testnet";
  return (
    <div data-testid="ledger-tab">
      <div style={{ fontFamily: serif, fontSize: 24, color: T.ink, marginBottom: 6 }}>Ledger</div>
      <p style={{ fontSize: 14, color: T.inkSoft, lineHeight: 1.6, marginBottom: 14, maxWidth: 640 }}>
        Your bonds' tokens are issued from your own wallet on the {net}, and you approve every transaction in Xaman.
        The registry holds no key: nothing reaches the ledger until you approve it. Assignees' own transfers between
        wallets need no approval; the register follows them.
      </p>
      <Rows data={[
        ["Issuing wallet", led.account ? <span data-testid="issuing-wallet" style={{ fontFamily: "ui-monospace, monospace", fontSize: 13 }}>{led.account}</span> : "Not chosen yet"],
        led.account && ["XRP to spare", led.funds ? <span style={{ color: led.funds.low ? T.red : T.ink }}>
          {led.funds.missing ? "The wallet isn't on the ledger yet: send it some XRP." : Number(led.funds.spare).toFixed(2) + " XRP" + (led.funds.low ? ". Add XRP to it to keep issuing." : "")}</span> : "Checking…"],
      ].filter(Boolean)} />
      {led.canSet && (
        <div className="mt-3">
          <Button variant={led.account ? "quiet" : undefined} disabled={busy === "wallet" || !led.xaman} onClick={chooseWallet}>
            {busy === "wallet" ? "Opening Xaman…" : led.account ? "Use a different wallet" : "Choose your wallet with Xaman"}</Button>
          <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6, lineHeight: 1.5 }}>
            Sign in with the wallet in Xaman to prove it's yours. It needs a little XRP for the ledger's reserves (about 0.2 XRP for each token) and fees.
            {led.account ? " Tokens already made stay with the wallet that issued them." : ""}</div>
        </div>
      )}

      <div style={{ fontFamily: serif, fontSize: 18, color: T.ink, margin: "24px 0 10px" }}>Waiting for your approval</div>
      {!open.length && <div className="px-3 py-4" style={{ border: "1px solid " + T.rule, borderRadius: 2, fontSize: 14, color: T.inkSoft }}>
        {led.account ? "Nothing is waiting." : "Choose your wallet first: the bonds' tokens are made from it."}</div>}
      {open.map((o) => (
        <div key={o.id} className="px-3 py-3 mb-2" data-testid="ledger-op" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
          <div style={{ fontSize: 14, color: T.ink, lineHeight: 1.5, wordBreak: "break-word" }}>{o.says}</div>
          <div className="flex justify-between items-center gap-3 mt-2 flex-wrap">
            <span style={{ fontSize: 12, color: T.inkSoft }}>
              {o.state === "pending" ? "Approved. Waiting for the ledger to confirm it…" : o.state === "requested" ? "Sent to Xaman, not approved yet" : "Waiting for you"}</span>
            {o.state !== "pending" && <Button disabled={busy === o.id || !led.xaman} onClick={() => approve(o)}>{busy === o.id ? "Opening Xaman…" : "Approve in Xaman"}</Button>}
          </div>
        </div>
      ))}
      {failed.length > 0 && (
        <div className="mt-4">
          <div style={{ fontSize: 13, color: T.inkSoft, marginBottom: 6 }}>Didn't go through (the last 7 days). Each is asked for again if it's still needed.</div>
          {failed.map((o) => <div key={o.id} style={{ fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>{o.says}: {o.error}</div>)}
        </div>
      )}

      {ask && (
        <XamanAsk req={ask.req} title={ask.wallet ? "Choose your wallet in Xaman" : "Approve in Xaman"}
          check={() => (ask.wallet ? api.issuerLedgerWalletFinish(issuerId, ask.req.uuid) : api.issuerLedgerAnswer(issuerId, ask.op.id))}
          onDone={(r) => { setAsk(null); load(); reload?.();
            flash(ask.wallet ? "Your wallet " + r.account + " now issues your bonds' tokens." : "Approved. The ledger confirms it in a few seconds."); }}
          onClose={() => { setAsk(null); load(); }}>
          {ask.wallet ? "Sign in with the wallet you'll issue tokens from. It only proves the wallet is yours; nothing is sent."
            : <>{ask.op.says}. Approve it from your issuing wallet {ask.op.account}.</>}
        </XamanAsk>
      )}
    </div>
  );
}

/** A record's own link on the assignee portal: random, so nobody reaches its sign-in by guessing a record number. */
function RecordLink({ issuerId, id, links, setLinks, flash }) {
  const link = links[id];
  useEffect(() => {
    if (link) return;
    api.recordLink(issuerId, id).then((r) => setLinks((m) => ({ ...m, [id]: r.link }))).catch(() => {});
  }, [id, link]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!link) return null;
  const url = assigneeLink(ASSIGNEE_SITE, link);
  return (
    <div className="mt-5" data-testid="assignee-link">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>The assignee's link</div>
      <div className="flex gap-2 items-center">
        <input readOnly value={url} onFocus={(e) => e.target.select()}
          style={{ flex: 1, minWidth: 0, fontFamily: "ui-monospace, monospace", fontSize: 12, padding: "6px 8px", border: "1px solid " + T.rule, borderRadius: 2, color: T.ink, background: T.white }} />
        <Button variant="quiet" onClick={() => navigator.clipboard.writeText(url).then(() => flash("Link copied."), () => flash("Select the link and copy it."))}>Copy</Button>
      </div>
      <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>
        This assignment's own page. It opens only its sign-in, with the access code on the letter.
        The mailing packet prints it, with a QR code, on the letter.
      </div>
    </div>
  );
}

/** A record's units on the ledger chosen for it, the wallet they go to, and the ledger moves waiting for approval. */
function UnitsPanel({ issuerId, a, nfts, ledger, flash }) {
  const mine = (nfts || []).filter((x) => x.ref === a.id && x.kind === "record");
  const setting = mine.find((x) => x.setting)?.setting;
  const at = setting?.ledger || mine.find((x) => x.units)?.ledger || ledger.default || "xrpl";
  const held = mine.filter((x) => x.units > 0);
  const error = mine.find((x) => x.error)?.error;
  const bondToken = (nfts || []).find((x) => x.ref === a.bond && x.kind === "bond" && x.ledger === at);
  const on = Object.keys(ledger.ledgers || {});
  const [wallet, setWallet] = useState(setting?.wallet || "");
  const [pick, setPick] = useState(at);
  const [busy, setBusy] = useState(false);
  const saved = setting?.wallet || "";
  useEffect(() => { setWallet(saved); setPick(at); }, [saved, at]);
  const ref = a.id;
  const run = async (fn, done) => { setBusy(true); try { await fn(); if (done) flash(done); } catch (e) { flash(e.message); } finally { setBusy(false); } };
  const waitingOptIn = a.status === "Accepted" && saved && held.length && held.every((h) => h.heldByRegistry);
  const [wLabel, wPh] = { xrpl: ["Holder's XRP wallet", "r…"], stellar: ["Holder's Stellar wallet", "G…"], hedera: ["Holder's Hedera account", "0.0.…"] }[pick] || ["Holder's wallet", ""];
  return (
    <div className="mt-5 mb-4" data-testid="units-panel">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>Units on {netName(ledger, at)}</div>
      <Rows data={[
        ...(held.length ? held.map((h) => ["Units", <span>{Number(h.units).toLocaleString("en-US")}{" · "}
          {h.heldByRegistry ? "held by the registry for the holder" : <>in <a href={h.url} target="_blank" rel="noreferrer" style={linkCss}>{shortAddr(h.address)}</a></>}</span>])
          : [["Units", NFT_CLOSED.includes(a.status) ? "None: the record is closed" : NFT_NOT_YET.includes(a.status) ? "Issued once the assignment takes effect" : "Being issued…"]]),
        a.origin === "LedgerTransfer" && a.ledgerTransfer && ["Made by", "A transfer of " + Number(a.ledgerTransfer.units).toLocaleString("en-US") + " units from " + shortAddr(a.ledgerTransfer.from) + " on " + netName(ledger, a.ledgerTransfer.ledger)],
        bondToken && ["Token", <a href={bondToken.url} target="_blank" rel="noreferrer" style={linkCss}>{shortHash(bondToken.tokenId)}</a>],
      ]} />
      {waitingOptIn && <div className="mt-2"><Note>Waiting for {shortAddr(saved)} to add the token. {bondToken?.optIn}</Note></div>}
      {error && <div className="mt-2"><Note kind="caution">The last attempt on the ledger didn't go through: {error} It's tried again automatically.</Note></div>}
      {setting?.request && (
        <div className="mt-3" data-testid="nft-ledger-request">
          <Note kind="caution">The holder asks to move these units to {netName(ledger, setting.request.ledger)}
            {setting.request.wallet ? ", to " + shortAddr(setting.request.wallet) : ", held by the registry"}. Approving takes them back on {netName(ledger, at)} and issues them there.</Note>
          <div className="mt-2 flex gap-3">
            <Button disabled={busy} onClick={() => run(() => api.nftLedgerRequest(issuerId, ref, true), "Approved. The units move in a few seconds.")}>Approve the move</Button>
            <Button variant="quiet" disabled={busy} onClick={() => run(() => api.nftLedgerRequest(issuerId, ref, false), "Declined. The units stay where they are.")}>Decline</Button>
          </div>
        </div>
      )}
      <div className="mt-3">
        {on.length > 1 && (
          <div className="mb-3">
            <div style={{ fontSize: 13, color: T.ink, marginBottom: 4 }}>Ledger for this record's units</div>
            <select value={pick} onChange={(e) => { setPick(e.target.value); if (e.target.value !== at) setWallet(""); }} data-testid="units-ledger"
              style={{ fontFamily: sans, fontSize: 14, padding: "6px 8px", border: "1px solid " + T.rule, borderRadius: 2, background: T.white, color: T.ink }}>
              {on.map((l) => <option key={l} value={l}>{netName(ledger, l)}</option>)}
            </select>
          </div>
        )}
        <Field label={wLabel + " (optional)"} value={wallet} onChange={setWallet} placeholder={wPh} mono
          hint="Once the wallet has added the token, the units go there and the holder can send them to anyone. Without one, the registry holds them. A new wallet here takes the units back from the old one." />
        {(wallet.trim() !== saved || pick !== at) && <Button disabled={busy} onClick={() => run(() => api.nftSettings(issuerId, ref, { wallet: wallet.trim(), transferable: true, ledger: pick }), "Saved. The ledger catches up in a few seconds.")}>
          {busy ? "Saving…" : "Save"}</Button>}
      </div>
    </div>
  );
}

async function sha256File(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return "0x" + Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Picks or takes a dropped file and keeps only its name and SHA-256 hash. Nothing is uploaded.
export function FileHash({ label, value, onChange, hint }) {
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const take = async (f) => {
    if (!f) return;
    setBusy(true);
    try { onChange({ name: f.name, hash: await sha256File(f) }); } finally { setBusy(false); }
  };
  return (
    <div className="mb-4">
      <Label>{label}</Label>
      <label className="block px-3 py-4"
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files?.[0]); }}
        style={{ border: (over ? "2px solid " + T.ink : "1px dashed " + T.rule), borderRadius: 2, cursor: "pointer",
          background: over ? T.band : T.white, fontSize: 14, color: T.ink, wordBreak: "break-all", textAlign: "center" }}>
        {busy ? "Hashing…" : value ? value.name : over ? "Drop to hash it" : "Drop the PDF here, or choose it"}
        {value && <span style={{ display: "block", fontSize: 12, color: T.inkSoft, marginTop: 2 }}>
          {value.hash.slice(0, 10) + "…" + value.hash.slice(-6)} · drop another file to replace it</span>}
        <input type="file" style={{ display: "none" }} onChange={(e) => take(e.target.files?.[0])} />
      </label>
      {hint && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>{hint}</div>}
    </div>
  );
}

// The UCC-1 that perfects the collateral interest in a bond: filing details plus the filed copy's hash.
const ucc1Done = (u) => !!(u && u.number && u.office && u.date && u.hash);

function Ucc1Fields({ v, set }) {
  return (
    <>
      <Field label="UCC-1 filing number" value={v.number} onChange={(x) => set({ ...v, number: x })} placeholder="2026-1031847" mono />
      <Field label="Filing office" value={v.office} onChange={(x) => set({ ...v, office: x })} placeholder="Delaware Department of State" />
      <Field label="Filing date" value={v.date} onChange={(x) => set({ ...v, date: x })} placeholder="Nov 7, 2026" />
      <FileHash label="Filed UCC-1 or acknowledgment" value={v.file} onChange={(x) => set({ ...v, file: x })} />
    </>
  );
}
const blankUcc1 = { number: "", office: "", date: "", file: null };
const ucc1From = (v) => ({ number: v.number.trim(), office: v.office.trim(), date: v.date.trim(),
  hash: v.file?.hash || "", file: v.file?.name || "" });
const ucc1Started = (v) => !!(v.number.trim() || v.office.trim() || v.date.trim() || v.file);

export function Sheet({ title, children, onClose }) {
  return (
    <div className="fixed inset-0 flex items-end justify-center"
      style={{ background: "rgba(26,34,51,0.35)", zIndex: 50 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="w-full"
        style={{ maxWidth: 560, background: T.paper, borderTop: "2px solid " + T.ink,
          maxHeight: "88%", overflowY: "auto", padding: "20px 18px 28px" }}>
        <div className="flex justify-between items-start mb-4 gap-4">
          <div style={{ fontFamily: serif, fontSize: 20, color: T.ink, lineHeight: 1.25, wordBreak: "break-all" }}>{title}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", color: T.inkSoft,
            fontSize: 14, cursor: "pointer", fontFamily: sans, flexShrink: 0 }}>Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ---------------- console ---------------- */

export default function IssuerConsole({ issuerId, header, extraTabs = [], onIssuerStatus }) {
  const { reg, setReg, bonds, setBonds, events, setEvents, ready, error, reload, issuerInfo, responseDays, stale, nfts, nftLedger } =
    useRegistry({ issuer: issuerId, onNotice: (m) => flash(m) });
  const [pickedBond, setActiveBond] = useState(null);
  const activeBond = bonds.some((b) => b.id === pickedBond) ? pickedBond : bonds[0]?.id || null;
  const [tab, setTab] = useState("bonds");
  const [ledgerWaiting, setLedgerWaiting] = useState(0);
  // How many ledger transactions wait for the issuer's approval, for the tab and the banner.
  useEffect(() => {
    if (nftLedger?.signer !== "issuer") return;
    const get = () => api.issuerLedger(issuerId).then((r) => setLedgerWaiting(r.waiting?.filter((o) => o.state !== "failed").length || 0)).catch(() => {});
    get(); const t = setInterval(get, 30000); return () => clearInterval(t);
  }, [issuerId, nftLedger?.signer]); // eslint-disable-line react-hooks/exhaustive-deps
  const [sheet, setSheet] = useState(null);
  const [toast, setToast] = useState("");

  const [reason, setReason] = useState("");
  const [filing, setFiling] = useState("");
  const [filedBy, setFiledBy] = useState("assignor");
  const [docRef, setDocRef] = useState("");
  const [iMail, setIMail] = useState("");
  const [iMailOn, setIMailOn] = useState(new Date().toISOString().slice(0, 10)); // the date sent
  const [iMailDoc, setIMailDoc] = useState(null); // the certified mail receipt
  const [rpParty, setRpParty] = useState("");
  const [rpContact, setRpContact] = useState("");
  const [rpAddress, setRpAddress] = useState("");
  const [rpDoc, setRpDoc] = useState(null); // the supporting document (court order, certificate…)
  const [rpInstr, setRpInstr] = useState(null); // the signed replacement instrument
  const [nDoc, setNDoc] = useState(null); // the signed assignment instrument
  const [nUcc, setNUcc] = useState(""); // the UCC-3 filing number, if filed already
  const [nUccDoc, setNUccDoc] = useState(null); // the filed UCC-3 (acknowledgment copy)
  const [uccDoc, setUccDoc] = useState(null); // the same, recorded later from the record

  const [nUnits, setNUnits] = useState("");
  const [nParty, setNParty] = useState("");
  const [nAssignor, setNAssignor] = useState(""); // who this assignment is from; the bond's assignor if blank
  const [nContact, setNContact] = useState("");
  const [nPosition, setNPosition] = useState("");
  const [nAddress, setNAddress] = useState("");
  const [nErr, setNErr] = useState("");

  const [pRef, setPRef] = useState("");
  const [pUnits, setPUnits] = useState("");
  const [pHolder, setPHolder] = useState("");
  const [prMail, setPrMail] = useState("");
  const [pErr, setPErr] = useState("");

  const [rbTitle, setRbTitle] = useState("");
  const [rbAssignor, setRbAssignor] = useState(""); // the party assigning interests in the bond
  const [asEdit, setAsEdit] = useState(null); // the bond's assignor, while being changed
  const [rbUnits, setRbUnits] = useState("");
  const [rbInstr, setRbInstr] = useState(null);
  const [rbUcc, setRbUcc] = useState(blankUcc1);
  const [rbMaster, setRbMaster] = useState(null);
  const [ucEdit, setUcEdit] = useState(blankUcc1);
  const [ucOpen, setUcOpen] = useState(false);
  const [ucErr, setUcErr] = useState("");
  const [rbErr, setRbErr] = useState("");
  const [rbOpen, setRbOpen] = useState(false);

  const status = issuerInfo?.status;
  // Lets the account header follow an approval or suspension without a reload.
  useEffect(() => { if (status) onIssuerStatus?.(status); }, [status]);
  const approved = status === "approved";
  const issuerName = issuerInfo?.legalName || "Issuer of record";
  // Every packet prints the issuer's contact email for questions; the owner adds it on the account page.
  const needContact = () => { if (!issuerInfo?.contactEmail) throw new Error("Add the issuer's contact email on the account page first (Questions to: add). Every mailing packet prints it."); };
  // The packet's "Sent by": the person signed in, administering for the issuer.
  const sentByFor = (isChild) => isChild ? undefined : issuerInfo?.signedInAs ? issuerInfo.signedInAs + " for " + issuerName : issuerName;
  const REVIEW_LABEL = { pending: "Waiting for platform review", rejected: "Not approved by the platform" };

  const bond = bonds.find((b) => b.id === activeBond);
  const scoped = reg.filter((a) => a.bond === activeBond);
  const bondLive = bond?.review === "approved";
  const scopedEvents = events.filter((e) => e.bond === activeBond);

  const pendingOf = (id) =>
    reg.filter((c) => c.parent === id && c.origin === "AssignOut" && PENDING.includes(c.status));

  // One certified mailing carries the instrument and the access code together. An assign-out's is
  // sent and recorded by its assignor at Holder access, so it's never the issuer's to record.
  const mailingMissing = (a) =>
    a.origin !== "AssignOut" && !TERMINAL.includes(a.status) && !["AwaitingCredential", "CredentialRequested"].includes(a.status) &&
    (!a.passkeyMail || !a.instrumentMail);

  const liveUnits = (bid) =>
    reg.filter((a) => a.bond === bid && !TERMINAL.includes(a.status))
      .reduce((s, a) => s + a.units, 0);

  // Units carried by instruments issued before the registry (reversed entries excluded).
  const priorUnits = (b) => b.prior.filter((p) => !p.reversed).reduce((t, p) => t + p.units, 0);

  // Units invariant: prior + live + unassigned + redeemed = total.
  const reconciled = (bid) => {
    const b = bonds.find((x) => x.id === bid);
    return priorUnits(b) + liveUnits(bid) + b.unassigned + b.redeemed === b.total;
  };

  const flash = (m) => { setToast(m); setTimeout(() => setToast(""), 2800); };
  const emit = (bid, id, ev, actor, ref) =>
    setEvents((e) => [{ eid: newEid(), bond: bid, id, t: stamp(), ev, actor, ref: ref || "—" }, ...e]);

  const patch = (id, fields) => setReg((r) => r.map((a) => (a.id === id ? { ...a, ...fields } : a)));

  const clearForms = () => {
    setReason(""); setFiling(""); setFiledBy("assignor"); setDocRef("");
    setIMail(""); setRpParty(""); setRpContact(""); setRpAddress(""); setRpDoc(null); setRpInstr(null);
  };
  const done = (m) => { clearForms(); setSheet(null); flash(m); };

  /* --- issuer actions (multisig) ---
     No paper, no record: every action below carries the hash of the document
     that authorizes it. Mail numbers are shown only to the assignee. */

  // The passkey is generated here and shown once for the passkey document.
  // Only its hash is stored, on the server.
  async function newPasskey(id) {
    const passkey = generatePasskey();
    await api.setPasskey(issuerId, id, passkey);
    return passkey;
  }
  const showPasskey = (id, passkey, why, rec) => setSheet({ k: "passkey", id, passkey, why, rec });

  // Clearing a lockout touches the credential store only.
  // An assignee's passkey can't be reset by anyone: control of the record is theirs alone.
  const [shownCodes, setShownCodes] = useState({}); // access codes the issuer opened on this page
  const [links, setLinks] = useState({}); // each record's own link token, once asked for
  // A new record's packet needs its link: fetched as soon as its code is on screen.
  useEffect(() => {
    if (sheet?.k !== "passkey" || !sheet.id || links[sheet.id]) return;
    api.recordLink(issuerId, sheet.id).then((r) => setLinks((m) => ({ ...m, [sheet.id]: r.link }))).catch(() => {});
  }, [sheet?.k, sheet?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function unlockCredential(a) {
    try { await api.clearLockout(issuerId, a.id); await reload(); } catch (e) { return flash(e.message); }
    done("Credential lockout cleared.");
  }

  // Redemption is the issuer's act: pay the holder through the channel the paperwork sets out,
  // then record it here with the payment confirmation. Terminal: the amount is retired for good.
  const [rdDoc, setRdDoc] = useState(null);
  function redeem(a) {
    if (!rdDoc || a.status !== "Accepted" || pendingOf(a.id).length > 0 || a.units <= 0) return;
    patch(a.id, { status: "Redeemed", redeemedOn: today(), redemptionDoc: rdDoc.name, redemptionHash: rdDoc.hash });
    // Retired for good: redeemed units never return to the issuable pool.
    setBonds((bs) => bs.map((b) => (b.id === a.bond ? { ...b, redeemed: b.redeemed + a.units } : b)));
    emit(a.bond, a.id, "Redeemed", "ISSUER", rdDoc.hash);
    setRdDoc(null);
    done("Redeemed. " + usd(a.units) + " is retired and this record can never be acted on again.");
  }


  // The UCC-3 for an assignment the issuer made: its number and the filed copy (only its hash is kept).
  function setFilingRef(a) {
    if (!filing.trim() || !uccDoc) return;
    patch(a.id, { filingNumber: filing.trim(), filingDoc: uccDoc.hash, filingFile: uccDoc.name, filedOn: today(), filedBy: issuerName });
    emit(a.bond, a.id, "FilingRecorded", "ISSUER", filing.trim());
    setUccDoc(null);
    done("UCC-3 " + filing.trim() + " recorded. Only its hash and the filed copy's are kept.");
  }

  function recordMailing(a) {
    const needInstrument = a.origin !== "AssignOut" && !a.instrumentMail;
    const needPasskey = !a.passkeyMail;
    const mail = iMail.trim();
    if (!mail || !iMailOn || (!needInstrument && !needPasskey)) return;
    const deliveryRef = "pending"; // the server sets the real hash from the number and the receipt
    patch(a.id, {
      instrumentMail: needInstrument ? mail : a.instrumentMail,
      passkeyMail: needPasskey ? mail : a.passkeyMail,
      mailedOn: iMailOn, mailingDoc: iMailDoc?.hash || null, mailingFile: iMailDoc?.name || null,
      deliveryRef,
    });
    emit(a.bond, a.id, "DeliveryRecorded", "ISSUER", "sent " + iMailOn);
    setIMail(""); setIMailDoc(null);
    done("Mailing recorded: sent " + iMailOn + ". The 30 days run from the date sent."
      + (iMailDoc ? "" : " Attach the certified mail receipt whenever you have it."));
  }

  // The certified mail receipt, attached after the mailing was recorded. Its fingerprint joins the
  // record's, so the record's NFT is re-issued to carry it.
  function attachMailReceipt(a) {
    if (!iMailDoc || a.mailingDoc) return;
    patch(a.id, { mailingDoc: iMailDoc.hash, mailingFile: iMailDoc.name, deliveryRef: "pending" });
    emit(a.bond, a.id, "MailReceiptAttached", "ISSUER", iMailDoc.hash);
    setIMailDoc(null);
    done("Certified mail receipt attached to " + a.id + "." + (nftLedger?.network ? " Its NFT is re-issued with the receipt's fingerprint." : ""));
  }

  async function replaceAssignment(a) {
    if (!["Accepted", "Issued"].includes(a.status) || pendingOf(a.id).length > 0) return;
    if (!rpParty.trim() || !rpContact.trim() || !rpAddress.trim() || !rpDoc || !rpInstr) return;
    const newId = nextIssuedId(reg, a.bond);
    // In effect: the assignee controls it, so this is a proposal; it takes effect when they consent.
    if (a.status === "Accepted") {
      try { await newPasskey(newId); } catch (e) { return flash(e.message); }
      patch(a.id, { replacement: { newId, party: rpParty.trim(), contact: rpContact.trim(), address: rpAddress.trim(),
        docHash: rpInstr.hash, docFile: rpInstr.name, reasonDoc: rpDoc.hash, proposedOn: today(),
        assignor: (bonds.find((b) => b.id === a.bond)?.assignor || issuerName) + " (replacement)" }, replacementAnswer: null });
      emit(a.bond, a.id, "ReplacementProposed", "ISSUER", newId + " · " + rpDoc.hash);
      return done("Proposed. " + a.id + " is replaced by " + newId + " only when " + a.party + " consents.");
    }
    const rec = {
      bond: a.bond, id: newId, parent: a.id, origin: "Replacement",
      assignor: (bonds.find((b) => b.id === a.bond)?.assignor || issuerName) + " (replacement)",
      party: rpParty.trim(), contact: rpContact.trim(), position: "", address: rpAddress.trim(),
      units: a.units, issuedUnits: a.units, status: "Issued", created: today(), accepted: null,
      docHash: rpInstr.hash, docFile: rpInstr.name, filingRef: null, deliveryRef: null,
      instrumentMail: null, passkeyMail: null,
    };
    let passkey;
    try { passkey = await newPasskey(rec.id); } catch (e) { return flash(e.message); }
    setReg((r) => [rec, ...r.map((x) => (x.id === a.id ? { ...x, status: "Superseded", supersededDoc: rpDoc.hash } : x))]);
    emit(a.bond, a.id, "AssignmentReplaced", "ISSUER", rpDoc.hash);
    emit(a.bond, rec.id, "AssignmentIssued", "ISSUER", rec.docHash);
    done(a.id + " replaced by " + rec.id + ". Mail the new instrument and its packet with the access code, then file the UCC-3.");
    showPasskey(rec.id, passkey, rec.id + " issued to " + rec.party + ", replacing " + a.id + ".");
  }

  /* --- prior instruments ---
     Promissory notes and other instruments issued before the registry. Each is
     an identifier, who holds it, how it was mailed and the amount taken off the
     bond. A note only: no passkey and no workflow. */

  function recordPrior() {
    const ref = pRef.trim();
    const pu = parseUnits(pUnits), u = pu.units;
    const holder = pHolder.trim(), mail = prMail.trim();
    if (!ref) return setPErr("Enter the instrument's identifier.");
    if (!holder) return setPErr("Enter who holds " + ref + ".");
    if (bond.prior.some((p) => !p.reversed && p.ref.toUpperCase() === ref.toUpperCase()))
      return setPErr(ref + " is already recorded against " + activeBond + ".");
    if (pu.error) return setPErr(pu.error);
    if (u > bond.unassigned) return setPErr("Unassigned balance is " + usd(bond.unassigned) + ".");
    setPErr("");
    const entry = { id: "P" + String(bond.prior.length + 1).padStart(3, "0"), ref, holder, mail: mail || null, units: u,
      recordedOn: today(), reversed: false };
    setBonds((bs) => bs.map((b) => (b.id === activeBond
      ? { ...b, unassigned: b.unassigned - u, prior: [...b.prior, entry] } : b)));
    emit(activeBond, ref, "PriorInstrumentRecorded", "ISSUER", "—");
    setPRef(""); setPUnits(""); setPHolder(""); setPrMail("");
    flash(ref + " recorded. " + usd(u) + " taken off " + activeBond + ".");
  }

  // Append-only: a reversal is a new entry; the original line stays, marked reversed.
  function reversePrior(bid, entry) {
    if (!reason.trim()) return;
    setBonds((bs) => bs.map((b) => (b.id === bid
      ? { ...b, unassigned: b.unassigned + entry.units,
          prior: b.prior.map((p) => (p.id === entry.id ? { ...p, reversed: true, reversedReason: reason.trim() } : p)) }
      : b)));
    emit(bid, entry.ref, "PriorInstrumentReversed", "ISSUER", "—");
    done(entry.ref + " reversed. " + usd(entry.units) + " returned to unassigned.");
  }

  async function issueAssignment() {
    const nu = parseUnits(nUnits), u = nu.units;
    if (nu.error) return setNErr(nu.error);
    if (u > bond.unassigned) return setNErr("Unassigned balance is " + usd(bond.unassigned) + ".");
    if (!nParty.trim()) return setNErr("Enter the assignee's legal name.");
    if (!nContact.trim()) return setNErr("Name the person the instrument is addressed to.");
    if (!nAddress.trim()) return setNErr("Add a mailing address — both documents go by certified post.");
    if (!nDoc) return setNErr("Add the signed assignment instrument. Only its SHA-256 hash is kept.");
    if (nUcc.trim() && !nUccDoc) return setNErr("Add the filed UCC-3 too, or leave the UCC-3 blank and record it later.");
    if (!nUcc.trim() && nUccDoc) return setNErr("Enter the UCC-3 filing number.");
    if (nUccDoc && nUccDoc.hash === nDoc.hash) return setNErr("The instrument and the UCC-3 are the same file. Choose each document.");
    setNErr("");
    const newId = nextIssuedId(reg, activeBond);
    const rec = {
      bond: activeBond, id: newId, parent: null, origin: "Issuer", assignor: nAssignor.trim() || bond.assignor || issuerName,
      party: nParty.trim(), contact: nContact.trim(), position: nPosition.trim(), address: nAddress.trim(),
      units: u, issuedUnits: u, status: "Issued", created: today(), accepted: null,
      docHash: nDoc.hash, docFile: nDoc.name,
      filingRef: null, deliveryRef: null, instrumentMail: null, passkeyMail: null,
      ...(nUcc.trim() ? { filingNumber: nUcc.trim(), filingDoc: nUccDoc.hash, filingFile: nUccDoc.name, filedOn: today(), filedBy: issuerName } : {}),
    };
    let passkey;
    try { passkey = await newPasskey(rec.id); } catch (e) { return setNErr(e.message); }
    setReg((r) => [rec, ...r]);
    setBonds((bs) => bs.map((b) => (b.id === activeBond ? { ...b, unassigned: b.unassigned - u } : b)));
    emit(activeBond, rec.id, "AssignmentIssued", "ISSUER", rec.docHash);
    if (rec.filingNumber) emit(activeBond, rec.id, "FilingRecorded", "ISSUER", rec.filingNumber);
    setNUnits(""); setNAssignor(""); setNParty(""); setNContact(""); setNPosition(""); setNAddress(""); setNDoc(null); setNUcc(""); setNUccDoc(null);
    setTab("records");
    flash(rec.id + " issued. Mail the instrument and the printed packet with its access code together by certified post, then record the tracking number.");
    showPasskey(rec.id, passkey, rec.id + " issued to " + rec.party + ".", rec);
  }

  // A new bond: its documents are hashed in this browser and only the hashes are kept.
  function registerBond() {
    const ru = parseUnits(rbUnits), u = ru.units;
    if (!rbTitle.trim()) return setRbErr("Give the bond a name, such as Series A Note.");
    if (ru.error) return setRbErr(ru.error);
    if (!rbInstr) return setRbErr("Choose the signed bond instrument so its hash can be recorded.");
    const ucc1 = ucc1Started(rbUcc) ? ucc1From(rbUcc) : null;
    if (ucc1 && !ucc1Done(ucc1)) return setRbErr("Complete the UCC-1: filing number, office, date and the filed copy. Or leave it all blank and add it later.");
    if (ucc1 && ucc1.hash === rbInstr.hash) return setRbErr("The instrument and the UCC-1 are the same file. Choose each document.");
    setRbErr("");
    const live = issuerInfo?.trusted && !!ucc1;
    const id = issuerInfo.code + "-" + String(bonds.length + 1).padStart(4, "0") + "-BD";
    const b = { id, title: rbTitle.trim(), assignor: rbAssignor.trim() || issuerName, face: u, total: u, unassigned: u, redeemed: 0, prior: [],
      registered: today(), instrumentHash: rbInstr.hash, instrumentFile: rbInstr.name,
      ...(ucc1 ? { ucc1 } : {}),
      ...(rbMaster ? { masterHash: rbMaster.hash, masterFile: rbMaster.name } : {}),
      // The server decides; this mirrors it until the next load: the owner's own bonds go live with their UCC-1.
      review: live ? "approved" : "pending" };
    setBonds((bs) => [...bs, b]);
    emit(id, "—", "BondAnchored", "ISSUER", rbInstr.hash);
    setActiveBond(id);
    setRbTitle(""); setRbAssignor(""); setRbUnits(""); setRbInstr(null); setRbUcc(blankUcc1); setRbMaster(null); setRbOpen(false);
    flash(live ? id + " registered and live. Your own issuers skip platform review."
      : !ucc1 ? id + " registered. Add its UCC-1 on the Records tab" + (issuerInfo?.trusted ? " and it goes live." : " so the platform can review it.")
      : id + " registered. The platform reviews it before you can issue against it.");
  }

  // The bond's assignor is register text: it isn't fingerprinted, and the signed instruments are what
  // count. Changing it corrects the name on the bond and on records issued from it, and is logged.
  function saveAssignor() {
    const name = (asEdit || "").trim();
    if (!name) return;
    const was = bond.assignor || issuerName;
    if (name === was) return setAsEdit(null);
    setBonds((bs) => bs.map((b) => (b.id === bond.id ? { ...b, assignor: name } : b)));
    setReg((r) => r.map((a) => (a.bond === bond.id && a.origin !== "AssignOut" && a.assignor === was ? { ...a, assignor: name }
      : a.bond === bond.id && a.origin === "Replacement" && a.assignor === was + " (replacement)" ? { ...a, assignor: name + " (replacement)" } : a)));
    emit(bond.id, "—", "AssignorUpdated", "ISSUER", was + " → " + name);
    setAsEdit(null);
    flash("Assignor set to " + name + ".");
  }

  // Adds or corrects a bond's UCC-1 before approval. The owner's own bond goes live with it.
  function saveUcc1() {
    const ucc1 = ucc1From(ucEdit);
    if (!ucc1Done(ucc1)) return setUcErr("Enter the filing number, office, date and the filed copy.");
    if (ucc1.hash === bond.instrumentHash) return setUcErr("That's the bond instrument. Choose the filed UCC-1 or its acknowledgment.");
    setUcErr("");
    const live = issuerInfo?.trusted && bond.review === "pending";
    setBonds((bs) => bs.map((b) => (b.id === bond.id ? { ...b, ucc1, ...(live ? { review: "approved" } : {}) } : b)));
    emit(bond.id, "—", "UCC1Recorded", "ISSUER", ucc1.hash);
    setUcEdit(blankUcc1); setUcOpen(false);
    flash(live ? bond.id + " is live. UCC-1 " + ucc1.number + " recorded." : "UCC-1 " + ucc1.number + " recorded on " + bond.id + ".");
  }

  if (!ready) return <Loading error={error} />;

  const byIssuer = nftLedger?.signer === "issuer";
  const tabs = [["bonds", "Bonds"], ["records", "Records"], ["log", "Log"],
    ...(byIssuer ? [["ledger", ledgerWaiting ? "Ledger (" + ledgerWaiting + ")" : "Ledger"]] : []),
    ...extraTabs.map(([k, l]) => [k, l])];
  const extra = extraTabs.find(([k]) => k === tab);
  const needsBond = ["issue", "records", "log"].includes(tab) && !bond;

  return (
    <div style={{ background: T.paper, minHeight: "100%", fontFamily: sans }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Spectral:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap');
        * { box-sizing: border-box; }
        button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid ${T.ink}; outline-offset: 1px; }
        input:focus, textarea:focus { border-color: ${T.ink} !important; }`}</style>

      {stale && (
        <div style={{ background: T.ink, color: T.paper, fontSize: 14, fontFamily: sans }}>
          <div className="mx-auto flex items-center justify-between gap-3" style={{ maxWidth: 560, padding: "10px 18px" }}>
            <span>A newer version of the console is live.</span>
            <button onClick={() => window.location.reload()} style={{ fontFamily: sans, fontSize: 14, color: T.ink, background: T.paper,
              border: "none", borderRadius: 2, padding: "6px 12px", cursor: "pointer", whiteSpace: "nowrap" }}>Reload</button>
          </div>
        </div>
      )}
      <div className="mx-auto" style={{ maxWidth: 560, padding: "20px 18px 56px" }}>
        <div className="flex items-baseline justify-between">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, fontWeight: 500 }}>Registrar</div>
            {header}
          </div>
          <div className="text-right" style={{ flexShrink: 0 }}>
            <button onClick={() => bonds.length ? setSheet({ k: "switch" }) : setTab("bonds")}
              style={{ fontFamily: sans, fontSize: 12, background: "none", border: "none", padding: 0,
                cursor: "pointer", textAlign: "right", color: T.inkSoft, fontVariantNumeric: "tabular-nums" }}>
              <span style={{ color: T.ink }}>{activeBond || "No bonds yet"}</span>
              <span style={{ display: "block", marginTop: 2 }}>{issuerInfo?.code}</span>
            </button>
          </div>
        </div>

        {status === "pending" && (
          <div className="mt-4">
            <Note kind="caution">
              <strong style={{ fontWeight: 600 }}>Waiting for approval.</strong> The platform reviews
              every new issuer. Once {issuerName} is approved you can register bonds; each bond is then
              reviewed too before you can issue against it or it appears on the public registry.
            </Note>
          </div>
        )}
        {status === "suspended" && (
          <div className="mt-4">
            <Note kind="warn">
              <strong style={{ fontWeight: 600 }}>Suspended.</strong> The platform has suspended
              {" "}{issuerName}. Its records stay publicly verifiable, but nothing can be changed.
            </Note>
          </div>
        )}

        <div className="flex gap-4 mt-4 mb-5" style={{ borderBottom: "1px solid " + T.rule }}>
          {tabs.map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)}
              style={{ fontFamily: sans, fontSize: 14, color: tab === k ? T.ink : T.inkSoft, padding: "0 0 8px",
                borderBottom: "2px solid " + (tab === k ? T.ink : "transparent"), background: "none", cursor: "pointer" }}>
              {l}
            </button>
          ))}
        </div>

        {needsBond && (
          <div className="px-3 py-5 text-center" style={{ border: "1px solid " + T.rule, borderRadius: 2,
            fontSize: 14, color: T.inkSoft, lineHeight: 1.6 }}>
            Register your first bond to see its records here.
            <div className="mt-3" style={{ maxWidth: 260, margin: "12px auto 0" }}>
              <Button onClick={() => { setTab("bonds"); setRbOpen(true); }}>Register a bond</Button>
            </div>
          </div>
        )}

        {extra && extra[2]()}

        {byIssuer && tab === "ledger" && <LedgerTab issuerId={issuerId} flash={flash} reload={reload} onCount={setLedgerWaiting} />}
        {byIssuer && tab !== "ledger" && ledgerWaiting > 0 && (
          <div className="mb-5" data-testid="ledger-waiting"><Note kind="caution">
            {ledgerWaiting} ledger {ledgerWaiting === 1 ? "transaction is" : "transactions are"} waiting for your approval in Xaman.{" "}
            <TextBtn onClick={() => setTab("ledger")}>Open the Ledger tab</TextBtn></Note></div>
        )}

        {/* ============ bonds ============ */}
        {tab === "bonds" && (
          <div>
            <Label>Anchored bonds</Label>
            <div style={{ fontFamily: serif, fontSize: 34, color: T.ink, lineHeight: 1.1, fontVariantNumeric: "tabular-nums" }}>
              {usd(bonds.reduce((t, b) => t + b.face, 0))}
            </div>
            <div style={{ color: T.inkSoft, fontSize: 14, marginTop: 4 }}>
              {bonds.length} bonds · {usd(bonds.reduce((t, b) => t + liveUnits(b.id), 0))} assigned out
            </div>

            <div className="mt-5">
              {bonds.map((b) => {
                const ok = reconciled(b.id);
                const items = reg.filter((a) => a.bond === b.id);
                return (
                  <button key={b.id} onClick={() => { setActiveBond(b.id); setTab("records"); }}
                    className="w-full text-left px-3 py-3 mb-2"
                    style={{ background: b.id === activeBond ? T.band : T.white,
                      border: "1px solid " + (!ok ? T.red : b.id === activeBond ? T.ink : T.rule),
                      borderRadius: 2, cursor: "pointer" }}>
                    <div className="flex justify-between items-baseline gap-3">
                      <span style={{ minWidth: 0 }}>
                        <span style={{ fontSize: 15, color: T.ink, fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>{b.id}</span>
                        {b.title && <span style={{ display: "block", fontSize: 13, color: T.inkSoft }}>{b.title}</span>}
                      </span>
                      <span style={{ fontSize: 14, color: T.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {usd(b.unassigned)}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
                      unassigned · {priorUnits(b) > 0 ? usd(priorUnits(b)) + " prior instruments · " : ""}{b.redeemed > 0 ? usd(b.redeemed) + " retired · " : ""}{items.length} {items.length === 1 ? "record" : "records"} · anchored {b.registered}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {b.review !== "approved" && (
                        <Chip s={b.review === "pending" ? "Issued" : "Locked"} text={REVIEW_LABEL[b.review]} />
                      )}
                      <Chip s={ok ? "Accepted" : "Locked"} text={ok ? "Reconciled" : "Mismatch — activity frozen"} />
                    </div>
                    {b.review === "rejected" && b.reviewNote && (
                      <div style={{ fontSize: 12, color: T.red, marginTop: 6, lineHeight: 1.5 }}>Reason: {b.reviewNote}</div>
                    )}
                  </button>
                );
              })}
            </div>

            {bonds.length === 0 && (
              <div className="px-3 py-5 mt-5 text-center" style={{ border: "1px solid " + T.rule, borderRadius: 2,
                fontSize: 14, color: T.inkSoft, lineHeight: 1.6 }}>
                {approved
                  ? "No bonds yet. Register one with its face amount and the hashes of its signed documents."
                  : "Bonds can be registered once the platform approves your issuer account."}
              </div>
            )}

            {bond && (
              <div className="mt-4">
                <Button disabled={!approved || !bondLive} onClick={() => setTab("issue")}>Issue an assignment from {activeBond}</Button>
                {approved && !bondLive && (
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6, lineHeight: 1.5 }}>
                    {bond.review === "pending"
                      ? "Issuing opens once the platform approves this bond. You can record prior instruments meanwhile."
                      : "This bond was not approved, so nothing can be issued against it."}
                  </div>
                )}
              </div>
            )}

            <div className="mt-4">
              {!rbOpen ? (
                <Button variant="quiet" disabled={!approved} onClick={() => setRbOpen(true)}>Register a bond</Button>
              ) : (
                <div className="px-3 pt-3 pb-1" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
                  <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 10 }}>Register a bond</div>
                  <Field label="Bond name" value={rbTitle} onChange={(v) => { setRbTitle(v); setRbErr(""); }}
                    placeholder="Series A Secured Note" />
                  <Field label="Assignor" value={rbAssignor} onChange={setRbAssignor} placeholder={issuerName}
                    hint="The party assigning interests in this bond, exactly as it appears on the assignments. Leave blank to use the issuer's legal name." />
                  <Field label="Face amount" value={rbUnits} onChange={(v) => { setRbUnits(v); setRbErr(""); }}
                    placeholder="10,000,000" mono
                    hint={(rbUnits ? (parseUnits(rbUnits).error || usd(parseUnits(rbUnits).units)) + " · " : "") +
                      "In dollars and cents. Fixed once registered."} />
                  <FileHash label="Signed bond instrument" value={rbInstr} onChange={(v) => { setRbInstr(v); setRbErr(""); }} />
                  <div style={{ fontFamily: serif, fontSize: 16, color: T.ink, margin: "6px 0 4px" }}>UCC-1 financing statement</div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginBottom: 10, lineHeight: 1.5 }}>
                    The filing that perfects the collateral interest in this bond. You can add it now or later;
                    {issuerInfo?.trusted ? " the bond goes live once it's in." : " the platform can't approve the bond without it."}
                  </div>
                  <Ucc1Fields v={rbUcc} set={(v) => { setRbUcc(v); setRbErr(""); }} />
                  <FileHash label="Master collateral assignment agreement (optional)" value={rbMaster}
                    onChange={(v) => { setRbMaster(v); setRbErr(""); }}
                    hint="If assignments incorporate a master agreement. Each assignment instrument is hashed on its own record." />
                  <div style={{ fontSize: 12, color: T.inkSoft, margin: "-4px 0 14px", lineHeight: 1.5 }}>
                    Files are hashed in this browser. Only the SHA-256 hashes are kept; the documents are never uploaded.
                  </div>
                  {rbErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 12 }}>{rbErr}</p>}
                  <div className="mb-3 space-y-3">
                    <Button onClick={registerBond}>
                      Register {issuerInfo?.code}-{String(bonds.length + 1).padStart(4, "0")}-BD
                    </Button>
                    <Button variant="quiet" onClick={() => { setRbOpen(false); setRbErr(""); }}>Cancel</Button>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4">
              <Note>
                Every save is checked against the rule prior + live + unassigned + redeemed = total
                per bond, and refused if it wouldn't add up. Each record keeps the SHA-256 of its signed
                instrument, so any copy can be checked against it.
              </Note>
            </div>
          </div>
        )}

        {/* ============ issue ============ */}
        {tab === "issue" && bond && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 25, color: T.ink }}>Issue an assignment</h1>
            <p style={{ color: T.inkSoft, fontSize: 14, lineHeight: 1.6, margin: "8px 0 18px", maxWidth: "62ch" }}>
              From {activeBond}. Unassigned balance {usd(bond.unassigned)}.
            </p>

            <Field label="Amount" value={nUnits} onChange={setNUnits} placeholder="30,000.00" mono
              hint={unitsHint(nUnits, bond.total)} />

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>Assignor</div>
            <Field label="Legal name" value={nAssignor} onChange={setNAssignor} placeholder={bond.assignor || issuerName}
              hint={"Who this assignment is from, as the signed instrument names it. Leave blank for " + (bond.assignor || issuerName) + "."} />

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>Assignee</div>
            <Field label="Legal name" value={nParty} onChange={setNParty} placeholder="Company F, LLC" />
            <Field label="Attention of" value={nContact} onChange={setNContact} placeholder="Full name" />
            <Field label="Position" value={nPosition} onChange={setNPosition} placeholder="Managing Member" />
            <Area label="Mailing address" value={nAddress} onChange={setNAddress}
              placeholder={"Company F, LLC\nAttn: name, position\nStreet\nCity, State ZIP"} />

            <FileHash label="Signed assignment instrument" value={nDoc} onChange={(v) => { setNDoc(v); setNErr(""); }}
              hint="No paper, no record: the instrument is hashed in this browser and only its SHA-256 is kept." />

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>UCC-3</div>
            <Field label="UCC-3 filing number" value={nUcc} onChange={(v) => { setNUcc(v); setNErr(""); }} placeholder="e.g. 2026 4417 0091" mono
              hint="If it's filed already. Otherwise leave it blank and record it on the assignment once it is." />
            <FileHash label="Filed UCC-3 (acknowledgment copy)" value={nUccDoc} onChange={(v) => { setNUccDoc(v); setNErr(""); }}
              hint="Hashed in this browser; only its SHA-256 is kept, with the filing number." />

            {nErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 14 }}>{nErr}</p>}

            <Button disabled={!approved || !bondLive} onClick={issueAssignment}>Issue</Button>
            <div className="mt-3">
              <Button variant="quiet" onClick={() => setTab("bonds")}>Cancel</Button>
            </div>

            <div className="mt-4">
              <Note kind="caution">
                After issuing: mail the signed instrument and the printed packet (with the access code) together
                in one certified mailing and record its tracking number. If the UCC-3 isn't filed yet,
                record it on the assignment once it is.
              </Note>
            </div>
          </div>
        )}

        {/* ============ records ============ */}
        {tab === "records" && bond && (
          <div>
            <div className="flex justify-between items-baseline mb-1">
              <div style={{ fontFamily: serif, fontSize: 21, color: T.ink }}>{activeBond}</div>
              <button onClick={() => setTab("issue")} style={{ fontSize: 14, color: T.ink, background: "none",
                border: "none", cursor: "pointer", fontFamily: sans, textDecoration: "underline", textUnderlineOffset: 2 }}>
                Issue
              </button>
            </div>
            {!bondLive && (
              <div className="mt-3">
                <Note kind={bond.review === "rejected" ? "warn" : "caution"}>
                  {bond.review === "pending"
                    ? (!ucc1Done(bond.ucc1)
                      ? (issuerInfo?.trusted ? "Add this bond's UCC-1 below and it goes live." : "Add this bond's UCC-1 below so the platform can review it.") + " You can record prior instruments meanwhile."
                      : "Waiting for platform review. You can record prior instruments now; issuing opens once the bond is approved, and it isn't on the public registry yet.")
                    : "Not approved by the platform" + (bond.reviewNote ? ": " + bond.reviewNote : ".") + " Nothing can be changed or issued on this bond."}
                </Note>
              </div>
            )}

            <div className="mt-4">
              <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>UCC-1</div>
              {ucc1Done(bond.ucc1) && !ucOpen && (
                <Rows data={[
                  ["Filing number", bond.ucc1.number],
                  ["Filing office", bond.ucc1.office],
                  ["Filed", bond.ucc1.date],
                  ["Filed copy", (bond.ucc1.file ? bond.ucc1.file + " · " : "") + bond.ucc1.hash.slice(0, 10) + "…" + bond.ucc1.hash.slice(-6)],
                ]} />
              )}
              {(bond.review === "pending" || (bond.review === "approved" && !ucc1Done(bond.ucc1))) && !ucOpen && (
                <div className="mt-2">
                  <Button variant="quiet" onClick={() => { setUcEdit(bond.ucc1 ? { number: bond.ucc1.number, office: bond.ucc1.office,
                    date: bond.ucc1.date, file: bond.ucc1.hash ? { name: bond.ucc1.file || "Recorded copy", hash: bond.ucc1.hash } : null } : blankUcc1);
                    setUcErr(""); setUcOpen(true); }}>
                    {ucc1Done(bond.ucc1) ? "Correct the UCC-1" : "Add the UCC-1"}
                  </Button>
                </div>
              )}
              {ucOpen && (
                <div className="px-3 pt-3 pb-1" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
                  <Ucc1Fields v={ucEdit} set={(v) => { setUcEdit(v); setUcErr(""); }} />
                  {ucErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 12 }}>{ucErr}</p>}
                  <div className="mb-3 space-y-3">
                    <Button onClick={saveUcc1}>Record UCC-1</Button>
                    <Button variant="quiet" onClick={() => { setUcOpen(false); setUcErr(""); }}>Cancel</Button>
                  </div>
                </div>
              )}
              {!ucc1Done(bond.ucc1) && bond.review === "approved" && !ucOpen && (
                <div className="mt-2" style={{ fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>
                  This bond was registered before UCC-1s were recorded. You can add it once; after that it's fixed.
                </div>
              )}
              {!ucc1Done(bond.ucc1) && bond.review === "rejected" && <Note>No UCC-1 recorded.</Note>}
              {bond.declarationHash && (
                <div className="mt-2" style={{ fontSize: 12, color: T.inkSoft }}>
                  Earlier second document: {bond.declarationFile ? bond.declarationFile + " · " : ""}{bond.declarationHash.slice(0, 10)}…{bond.declarationHash.slice(-6)}
                </div>
              )}
              {bond.masterHash && (
                <div className="mt-2" style={{ fontSize: 12, color: T.inkSoft }}>
                  Master collateral assignment agreement: {bond.masterFile ? bond.masterFile + " · " : ""}{bond.masterHash.slice(0, 10)}…{bond.masterHash.slice(-6)}
                </div>
              )}
            </div>

            <div className="mt-3 mb-5">
              <Rows data={[
                ["Assignor", asEdit === null
                  ? <span>{bond.assignor || issuerName}{" · "}<TextBtn onClick={() => setAsEdit(bond.assignor || issuerName)}>Change</TextBtn></span>
                  : <span className="flex gap-2 items-center justify-end">
                      <input value={asEdit} onChange={(e) => setAsEdit(e.target.value)} aria-label="Assignor"
                        style={{ fontFamily: sans, fontSize: 14, border: "1px solid " + T.rule, borderRadius: 2, padding: "4px 8px", minWidth: 0, width: 220 }} />
                      <TextBtn onClick={saveAssignor}>Save</TextBtn>
                      <TextBtn onClick={() => setAsEdit(null)}>Cancel</TextBtn>
                    </span>],
                ["Bond total", usd(bond.total)],
                ["Prior instruments", usd(priorUnits(bond))],
                ["Assigned in live records", usd(liveUnits(activeBond))],
                ["Redeemed and retired", usd(bond.redeemed)],
                ["Unassigned", usd(bond.unassigned)],
                ["Check", reconciled(activeBond) ? "Reconciled — the lines add up to the total" : "Mismatch — activity frozen"],
                ...Object.entries(nftLedger?.ledgers || {}).filter(([, i]) => i.funds?.low).map(([l, i]) => [netName(nftLedger, l) + " account",
                  <span data-testid={l === "xrpl" ? "nft-funds-low" : "nft-funds-low-" + l} style={{ color: T.red }}>
                    {Number(i.funds.spare).toFixed(2)} {i.funds.unit} to spare. Add {i.funds.unit} to {i.account} to keep issuing NFTs.</span>]),
                (() => {
                  const waiting = new Set(nfts.filter((x) => x.setting?.request && x.ref.startsWith(bond.id + "-")).map((x) => x.ref));
                  return waiting.size > 0 && ["NFT ledger changes", <span data-testid="nft-requests" style={{ color: T.red }}>
                    {waiting.size} waiting for your approval: {[...waiting].join(", ")}</span>];
                })(),
                ...(nftLedger?.model === "units" && bond.review === "approved" ? Object.keys(nftLedger.ledgers || {}).map((l) => {
                  const n = nfts.find((x) => x.ref === bond.id && x.kind === "bond" && x.ledger === l);
                  return [netName(nftLedger, l) + " token", n?.tokenId
                    ? <span data-testid={"bond-token-" + l}><a href={n.url} target="_blank" rel="noreferrer" style={linkCss}>{shortHash(n.tokenId)}</a>
                      {" · " + Number(n.outstanding || 0).toLocaleString("en-US") + " units outstanding"}
                      {n.txUrl && <> · <a href={n.txUrl} target="_blank" rel="noreferrer" style={linkCss}>fingerprints anchored</a></>}
                      {n.error && <span style={{ display: "block", color: T.red, fontSize: 12 }}>{n.error}</span>}</span>
                    : nftLedger.signer === "issuer" ? "Not made yet: waiting for your approval in Xaman (Ledger tab)"
                    : !nftLedger.ledgers[l].ready ? "Not issued: the registry's key for " + LEDGER_LONG[l] + " isn't set" : n?.error ? "Not made yet: " + n.error : "Being made…"];
                }) : []),
                ...(nftLedger && nftLedger.model !== "units" && bond.review === "approved" ? Object.keys(nftLedger.ledgers || { xrpl: 1 }).map((l) => {
                  const n = nfts.find((x) => x.ref === bond.id && (x.ledger || "xrpl") === l);
                  return [l === "stellar" ? "Stellar token" : "XRPL NFT", n?.nftId
                    ? <span data-testid={l === "xrpl" ? "bond-nft" : "bond-nft-" + l}><a href={n.url} target="_blank" rel="noreferrer" style={linkCss}>{nftLabel(n)}</a> · {nftWhere(n)}
                      {n.anchor && n.txUrl && <> · <a href={n.txUrl} target="_blank" rel="noreferrer" style={linkCss}>fingerprints anchored</a></>}</span>
                    : n?.error ? "Not minted yet: " + n.error : "Being minted…"];
                }) : []),
              ]} />
            </div>

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 4 }}>Prior instruments</div>
            <p style={{ color: T.inkSoft, fontSize: 13, lineHeight: 1.6, marginBottom: 10, maxWidth: "62ch" }}>
              Promissory notes and other instruments issued before this registry. Note who holds each one
              and its mailing receipt or tracking number. It takes its amount off the bond; there is no
              passkey or approval. Assignee names stay in this console and never reach the public registry.
            </p>
            {bond.prior.length > 0 && (
              <div className="mb-3" style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
                {bond.prior.map((p, i) => (
                  <div key={p.id} className="flex justify-between items-center gap-3 px-3 py-2"
                    style={{ background: i % 2 ? T.band : T.white, borderTop: i ? "1px solid " + T.rule : "none", fontSize: 14 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ color: p.reversed ? T.inkSoft : T.ink, textDecoration: p.reversed ? "line-through" : "none",
                        wordBreak: "break-word" }}>{p.ref}</div>
                      {(p.holder || p.mail) && (
                        <div style={{ fontSize: 13, color: T.inkSoft, marginTop: 2, wordBreak: "break-word" }}>
                          {p.holder ? "Held by " + p.holder : ""}{p.holder && p.mail ? " · " : ""}{p.mail ? "Mailed " + p.mail : ""}
                        </div>
                      )}
                      <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 2 }}>
                        Recorded {p.recordedOn}{p.reversed ? " · reversed: " + p.reversedReason : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-3" style={{ flexShrink: 0 }}>
                      <span style={{ color: p.reversed ? T.inkSoft : T.ink, fontVariantNumeric: "tabular-nums",
                        textDecoration: p.reversed ? "line-through" : "none" }}>{usd(p.units)}</span>
                      {p.reversed ? <Chip s="Cancelled" text="Reversed" /> : (
                        <button onClick={() => setSheet({ k: "prior", bond: activeBond, entry: p })}
                          style={{ fontSize: 12, color: T.inkSoft, background: "none", border: "none", cursor: "pointer",
                            textDecoration: "underline", textUnderlineOffset: 2, fontFamily: sans }}>
                          Reverse
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="px-3 pt-3 pb-1 mb-6" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
              <Field label="Instrument identifier" value={pRef} onChange={(v) => { setPRef(v); setPErr(""); }}
                placeholder="PN-2024-007" />
              <Field label="Assignee" value={pHolder} onChange={(v) => { setPHolder(v); setPErr(""); }}
                placeholder="Company or person who holds it" />
              <Field label="Mailing receipt or tracking number (optional)" value={prMail} onChange={(v) => { setPrMail(v); setPErr(""); }}
                placeholder="9407 1000 0000 0000 0000 00" mono />
              <Field label="Amount taken off the bond" value={pUnits} onChange={(v) => { setPUnits(v); setPErr(""); }}
                placeholder="250,000" mono
                hint={unitsHint(pUnits, bond.total)} />
              {pErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 12 }}>{pErr}</p>}
              <div className="mb-3">
                <Button variant="quiet" onClick={recordPrior}>Record prior instrument</Button>
              </div>
            </div>

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 10 }}>Assignments</div>

            {scoped.length === 0 && (
              <div className="px-3 py-5 text-center" style={{ border: "1px solid " + T.rule, borderRadius: 2,
                fontSize: 14, color: T.inkSoft }}>
                No assignments issued from this bond yet.
              </div>
            )}

            {scoped.map((a) => (
              <button key={a.id} onClick={() => setSheet({ k: "item", a })}
                className="w-full text-left px-3 py-3 mb-2"
                style={{ background: T.white, border: "1px solid " + T.rule, borderRadius: 2, cursor: "pointer" }}>
                <div className="flex justify-between items-baseline gap-3">
                  <span style={{ fontSize: 14, color: T.ink }}>{a.party}</span>
                  <span style={{ fontSize: 14, color: T.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {usd(a.units)}
                  </span>
                </div>
                <div className="flex justify-between items-center gap-3 mt-2">
                  <span style={{ fontSize: 12, color: T.inkSoft, fontVariantNumeric: "tabular-nums" }}>
                    {a.id.replace(activeBond + "-", "")} · {a.origin === "Replacement" ? "replaces " + a.parent.replace(activeBond + "-", "")
                      : a.parent ? "from " + a.assignor : "issuer-originated"}
                  </span>
                  <Chip s={a.status} />
                </div>
              </button>
            ))}
          </div>
        )}

        {/* ============ log ============ */}
        {tab === "log" && bond && (
          <div>
            <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, marginBottom: 4 }}>Event log</div>
            <p style={{ color: T.inkSoft, fontSize: 14, lineHeight: 1.6, marginBottom: 16, maxWidth: "62ch" }}>
              {activeBond}. Every action writes an audit entry and a register entry, linked by
              assignment ID. Append only.
            </p>
            <div style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
              {scopedEvents.map((e, i) => (
                <div key={i} className="px-3 py-3"
                  style={{ background: i % 2 ? T.band : T.white, borderTop: i ? "1px solid " + T.rule : "none" }}>
                  <div className="flex justify-between gap-3">
                    <span style={{ fontSize: 14, color: T.ink }}>{e.ev}</span>
                    <Chip s={e.actor === "ISSUER" ? "Accepted" : "Issued"} text={e.actor} />
                  </div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, fontVariantNumeric: "tabular-nums", wordBreak: "break-all" }}>
                    {e.id} · {e.t}
                  </div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 2, wordBreak: "break-all" }}>{e.ref}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ============ switch bond ============ */}
      {sheet?.k === "passkey" && (
        <Sheet title="Access code" onClose={() => setSheet(null)}>
          <p style={{ color: T.inkSoft, fontSize: 14, lineHeight: 1.6, marginBottom: 14 }}>{sheet.why}</p>
          <Label>Assignment</Label>
          <div style={{ fontSize: 15, color: T.ink, marginBottom: 14, fontVariantNumeric: "tabular-nums" }}>{sheet.id}</div>
          <Label>Access code</Label>
          <div className="px-3 py-4 mb-4 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white,
            fontSize: 24, letterSpacing: "0.08em", color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>
            {sheet.passkey}
          </div>
          <Note kind="warn">
            Print the mailing packet: one letter with this assignment's entries, its link and QR code, this access code
            and how to take its units on the ledger. Send it in the same certified mailing as the signed instrument. You can
            show the code and print the packet again from the record at any time.
          </Note>
          <div className="mt-4 space-y-3">
            <Button onClick={() => {
              const rec = sheet.rec || reg.find((x) => x.id === sheet.id);
              if (!rec) return flash("Open the record to print its packet.");
              if (!links[sheet.id]) return flash("Getting the assignee's link; try again in a moment.");
              try { needContact(); printPacket({ rec, code: sheet.passkey, link: links[sheet.id], token: packetToken(nfts, nftLedger, rec.bond), bond: bonds.find((b) => b.id === rec.bond),
                from: rec.origin === "AssignOut" ? rec.assignor : issuerName, sentBy: rec.origin === "AssignOut" ? rec.sentBy || undefined : sentByFor(false), issuer: issuerName, contact: (rec.origin === "AssignOut" && rec.questionsTo) || issuerInfo?.contactEmail, days: responseDays }); } catch (e) { flash(e.message); }
            }}>Print mailing packet</Button>
            <Button variant="quiet" onClick={() => setSheet(null)}>Done</Button>
          </div>
        </Sheet>
      )}

      {sheet?.k === "prior" && (
        <Sheet title={"Reverse " + sheet.entry.ref} onClose={() => { setSheet(null); clearForms(); }}>
          <Rows data={[
            ["Bond", sheet.bond],
            ["Instrument", sheet.entry.ref],
            ["Assignee", sheet.entry.holder || "—"],
            ["Mailing", sheet.entry.mail || "—"],
            ["Amount", usd(sheet.entry.units)],
            ["Recorded", sheet.entry.recordedOn],
          ]} />
          <div className="mt-4">
            <Note kind="caution">
              For an entry made in error. The original line stays on the record, marked reversed,
              and {usd(sheet.entry.units)} returns to the unassigned balance.
            </Note>
          </div>
          <div className="mt-4">
            <Field label="Reason" value={reason} onChange={setReason} placeholder="Amount entered incorrectly" />
            <Button variant="quiet" danger disabled={!reason.trim()} onClick={() => reversePrior(sheet.bond, sheet.entry)}>
              Reverse entry
            </Button>
          </div>
        </Sheet>
      )}

      {sheet?.k === "switch" && (
        <Sheet title="Switch bond" onClose={() => setSheet(null)}>
          {bonds.map((b) => (
            <button key={b.id} onClick={() => { setActiveBond(b.id); setSheet(null); flash("Now showing " + b.id + "."); }}
              className="w-full text-left px-3 py-3 mb-2"
              style={{ background: b.id === activeBond ? T.band : T.white,
                border: "1px solid " + (b.id === activeBond ? T.ink : T.rule), borderRadius: 2, cursor: "pointer" }}>
              <div className="flex justify-between items-baseline gap-3">
                <span style={{ fontSize: 15, color: T.ink, fontVariantNumeric: "tabular-nums" }}>{b.id}</span>
                <span style={{ fontSize: 13, color: T.inkSoft, fontVariantNumeric: "tabular-nums" }}>
                  {usd(b.unassigned)} unassigned
                </span>
              </div>
            </button>
          ))}
        </Sheet>
      )}

      {/* ============ record sheet ============ */}
      {sheet?.k === "item" && (() => {
        const a = reg.find((x) => x.id === sheet.a.id) || sheet.a;
        const parent = a.parent ? reg.find((x) => x.id === a.parent) : null;
        const pending = pendingOf(a.id);
        const isChild = a.origin === "AssignOut";
        const needInstrument = a.origin !== "AssignOut" && !a.instrumentMail;
        const needPasskey = !a.passkeyMail;
        return (
          <Sheet title={a.id} onClose={() => { setSheet(null); clearForms(); }}>
            <div className="mb-4"><Chip s={a.status} /></div>

            <Rows data={[
              ["Assignee", a.party],
              ["Attention of", a.contact],
              ["Position", a.position || "—"],
              ["Assignor", a.assignor],
              ["Parent", a.parent ? a.parent + (a.origin === "Replacement" ? " (replaced)" : "") : "Issuer-originated"],
              ["Amount", usd(a.units)],
              a.issuedUnits !== a.units && ["Issued at", usd(a.issuedUnits)],
              ...(a.returnedMailings || []).map((r, i) => ["Mailing " + (i + 1) + " came back",
                (r.instrumentMail || r.passkeyMail ? "Tracking " + (r.instrumentMail || r.passkeyMail) + " · " : "") + "sent " + (r.mailedOn || "—") + " · "
                + (r.reason === "undelivered" ? "not delivered" : "returned to sender") + " " + r.returnedOn + (r.note ? " · " + r.note : "")]),
              pending.length > 0 && ["Pending transfers", pending.length + " · " + usd(pending.reduce((t, c) => t + c.units, 0))],
              ["Created", a.created],
              a.status === "Issued" && !a.noResponseAsOf && ["Response due", responseDeadline(a, responseDays)
                ? responseDeadline(a, responseDays) + " (if none, the register records only that)"
                : responseDays + " days after the mailing is recorded"],
              a.status === "Issued" && a.noResponseAsOf && ["Response", "Offered; no authenticated response within " + responseDays + " days (recorded " + a.noResponseAsOf + ")"],
              a.status === "Rejected" && ["Rejected", (a.rejectedOn ? a.rejectedOn + ": " : "") + (a.rejectionReason || "")],
              a.status !== "Issued" && a.status !== "Rejected" && ["In effect since", a.effectiveOn || a.accepted || "—"],
              ["Document hash", (a.docFile ? a.docFile + " · " : "") + shortHash(a.docHash)],
              ["UCC-3 filing", a.filingNumber ? a.filingNumber + (a.filedBy ? " · filed by " + a.filedBy : "") : a.filingRef ? shortHash(a.filingRef) : "Not yet filed"],
              ["Delivery ref", a.deliveryRef ? shortHash(a.deliveryRef) : "—"],
              ["Opened by the assignee", a.opened ? "Yes" : "Not yet"],
              ["Assignee's wallet", a.wallet || "Not connected"],
              ...(a.instrumentMail && a.passkeyMail && a.instrumentMail !== a.passkeyMail
                ? [["Instrument mail", a.instrumentMail], ["Access code mail", a.passkeyMail]]
                : [["Certified mailing", (a.passkeyMail || a.instrumentMail)
                    ? (a.passkeyMail || a.instrumentMail) + (isChild ? " · access code (instrument from the assignor)" : " · instrument and access code")
                    : "Not yet mailed"]]),
            ]} />
            {nftLedger && (nftLedger.model === "units" ? <UnitsPanel issuerId={issuerId} a={a} nfts={nfts} ledger={nftLedger} flash={flash} />
              : <NftPanel issuerId={issuerId} a={a} nfts={nfts} ledger={nftLedger} flash={flash} />)}
            <div className="mt-2 mb-4" data-testid="print-extract">
              <TextBtn onClick={() => openExtract("/api/issuer/extract", { issuer: issuerId, id: a.id }).catch((e) => flash(e.message))}>
                Print a certified extract of {a.id}
              </TextBtn>
              <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 3 }}>The full record, its chain of title, history and signatures, with a records custodian's certification to sign.</div>
            </div>

            {a.credLocked && (
              <div className="mt-4">
                <Note kind="warn">
                  The access code is locked after 5 wrong tries. It opens again by itself within
                  an hour, so the assignee doesn't need you. If you've heard from them and it's
                  them, you can clear it sooner.
                </Note>
                <div className="mt-3">
                  <Button variant="quiet" danger onClick={() => unlockCredential(a)}>
                    Clear it now
                  </Button>
                </div>
              </div>
            )}

            {!TERMINAL.includes(a.status) && <RecordLink issuerId={issuerId} id={a.id} links={links} setLinks={setLinks} flash={flash} />}

            {a.accessCode === "unused" && !TERMINAL.includes(a.status) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Access code and mailing packet</div>
                <Note>
                  {a.party} opens this assignment at its own link (below) with this access code, and can connect their wallet
                  there to receive the units. It stays available here, so you can show it and reprint the packet at any time. The mailing packet is one letter with everything they need:
                  this assignment's entries, its link and QR code, the access code, and how to take its units.
                  {isChild ? " " + a.assignor + " mails it with the signed instrument." : " Mail it with the signed instrument."}
                </Note>
                <div className="mt-3">
                  {shownCodes[a.id] ? (
                    <>
                      <div className="px-3 py-3 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white,
                        fontSize: 22, letterSpacing: "0.08em", color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>{shownCodes[a.id]}</div>
                      <div className="mt-3">
                        <Button onClick={() => { try { needContact(); printPacket({ rec: a, code: shownCodes[a.id], link: links[a.id], token: packetToken(nfts, nftLedger, a.bond), bond: bonds.find((b) => b.id === a.bond),
                          from: isChild ? a.assignor : issuerName, sentBy: isChild ? a.sentBy || undefined : sentByFor(false), issuer: issuerName, contact: (isChild && a.questionsTo) || issuerInfo?.contactEmail, days: responseDays }); } catch (e) { flash(e.message); } }}>
                          Print mailing packet
                        </Button>
                      </div>
                    </>
                  ) : (
                    <Button variant="quiet" onClick={() => api.revealAccessCode(issuerId, a.id)
                      .then((r) => { setShownCodes((m) => ({ ...m, [a.id]: r.code })); setLinks((m) => ({ ...m, [a.id]: r.link })); }).catch((e) => flash(e.message))}>Show access code</Button>
                  )}
                </div>
              </div>
            )}


            {["Issuer", "AssignOut"].includes(a.origin) && ["Issued", "Cancelled", "Rejected"].includes(a.status) && !a.receiptRef && !a.receivedOn
              && !reg.some((x) => x.parent === a.id) && (
              <div className="mt-5" data-testid="delete-record">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Delete this assignment</div>
                <Note>
                  No delivery receipt is on record, so {a.id} can still be deleted: the record, its access code, link and history go,
                  {TERMINAL.includes(a.status) ? " (its amount already went back)" : " and " + usd(a.units) + " goes back to " + (a.origin === "AssignOut" ? a.parent : "the bond")}.
                  The bond's log keeps a line saying it was deleted. This can't be undone.
                </Note>
                <div className="mt-3">
                  <Button variant="quiet" danger onClick={async () => {
                    if (!window.confirm("Delete " + a.id + " for good? It can't be undone.")) return;
                    try { await api.deleteRecord(issuerId, a.id); await reload(); } catch (e) { return flash(e.message); }
                    done(a.id + " is deleted.");
                  }}>Delete {a.id}</Button>
                </div>
              </div>
            )}

            {a.status === "Accepted" && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Record redemption</div>
                {pending.length > 0 || a.units <= 0 ? (
                  <Note>Redemption opens once this record's pending transfers take effect, are rejected or are cancelled.</Note>
                ) : (
                  <>
                    <Note kind="warn">
                      Once paid through the channel the paperwork sets out. Recording it is terminal:
                      the contract refuses every later action on this record, and the {usd(a.units)} is
                      retired for good.
                    </Note>
                    <div className="mt-4">
                      <FileHash label="Payment confirmation" value={rdDoc} onChange={setRdDoc}
                        hint="Only its SHA-256 is kept, with the redemption." />
                      <Button danger disabled={!rdDoc} onClick={() => redeem(a)}>
                        Record redemption · {usd(a.units)}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}

            {a.status === "Locked" && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Locked record</div>
                <Rows data={[
                  ["Reason given", a.lockReason || "—"],
                  ["Locked on", a.lockedOn || "—"],
                  ...(a.lockKind === "pledge" ? [["Pledged to", (a.pledgeTo || "—") + (a.pledgeClaimed ? " · claimed" : " · not yet claimed")]] : []),
                ]} />
                <div className="mt-3" style={{ fontSize: 13, color: T.inkSoft, lineHeight: 1.55 }}>
                  {a.lockKind === "pledge" && a.pledgeClaimed
                    ? "Only " + a.pledgeTo + " can release this pledge. The issuer can't unlock it."
                    : "Only the assignee can unlock it. The issuer can't."}
                </div>
              </div>
            )}

            {a.status === "Issued" && (a.deliveryRef || a.instrumentMail || a.passkeyMail) && !a.receiptRef && !a.receivedOn && (
              <MailingReturned a={a} issuerId={issuerId} reload={reload} flash={flash} />
            )}
            <WalletReset a={a} issuerId={issuerId} reload={reload} flash={flash} />

            {mailingMissing(a) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Delivery receipt</div>
                <Field label="Certified mail number" value={iMail} onChange={setIMail}
                  placeholder="9407 1000 0000 0000 0000 00" mono
                  hint="One mailing: the signed instrument and the printed packet with the access code." />
                <Field label="Date sent" type="date" value={iMailOn} onChange={setIMailOn}
                  hint={a.party + " has 30 days from this date to accept or reject. If no authenticated response comes, the register records only that."} />
                <FileHash label="Certified mail receipt (optional)" value={iMailDoc} onChange={setIMailDoc}
                  hint="Hashed in this browser; only its SHA-256 is kept. You can attach it later instead." />
                <Button variant="quiet" disabled={!iMail.trim() || !iMailOn} onClick={() => recordMailing(a)}>
                  Record mailing
                </Button>
              </div>
            )}

            {!isChild && a.deliveryRef && !a.mailingDoc && !mailingMissing(a) && (
              <div className="mt-5" data-testid="attach-mail-receipt">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Certified mail receipt</div>
                <Note>
                  Mailed {a.mailedOn || ""}{a.instrumentMail ? " · tracking " + a.instrumentMail : ""}. The receipt isn't attached yet.
                  When you attach it, its fingerprint is added to the record{nftLedger?.network ? " and the record's NFT is re-issued to carry it" : ""}.
                </Note>
                <div className="mt-3">
                  <FileHash label="Certified mail receipt" value={iMailDoc} onChange={setIMailDoc}
                    hint="Hashed in this browser; only its SHA-256 is kept." />
                  <Button variant="quiet" disabled={!iMailDoc} onClick={() => attachMailReceipt(a)}>Attach receipt</Button>
                </div>
              </div>
            )}

            {isChild && !a.deliveryRef && a.status === "Issued" && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Certified mailing</div>
                <Note>
                  Not recorded yet. {a.assignor} mails the instrument and the access code to {a.party} and records the
                  mail number and date at Assignee access. The 30 days run from that date.
                  Nothing for you to do here.
                </Note>
              </div>
            )}

            {!a.filingRef && !a.filingNumber && !TERMINAL.includes(a.status) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>UCC-3 filing</div>
                {isChild ? (
                  <Note>
                    Not recorded yet. An assign-out's UCC-3 is its assignor's: {a.assignor} records it at Assignee access,
                    with the filing number and the filed copy. Nothing for you to do here.
                  </Note>
                ) : (
                  <>
                    <Field label="UCC-3 filing number" value={filing} onChange={setFiling} placeholder="e.g. 2026 4417 0091" mono />
                    <FileHash label="Filed UCC-3 (acknowledgment copy)" value={uccDoc} onChange={setUccDoc}
                      hint="Hashed in this browser; only its SHA-256 is kept, with the filing number." />
                    <Button variant="quiet" disabled={!filing.trim() || !uccDoc} onClick={() => setFilingRef(a)}>Record UCC-3</Button>
                  </>
                )}
              </div>
            )}

            {["Accepted", "Issued"].includes(a.status) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Replace this assignment</div>
                {pending.length > 0 ? (
                  <Note>
                    This record has {pending.length} pending {pending.length === 1 ? "transfer" : "transfers"}.
                    Each must take effect, be rejected or be cancelled before it can be replaced.
                  </Note>
                ) : a.replacement && !a.replacement.withdrawnOn && !a.replacementAnswer ? (
                  <div>
                    <Note>
                      Proposed {a.replacement.proposedOn}: replace with {a.replacement.newId} to {a.replacement.party}.
                      Waiting for {a.party} to consent or decline. Nothing changes until they consent.
                    </Note>
                    <div className="mt-3">
                      <Button variant="quiet" onClick={() => {
                        patch(a.id, { replacement: { ...a.replacement, withdrawnOn: today() } });
                        emit(a.bond, a.id, "ReplacementWithdrawn", "ISSUER", a.replacement.newId);
                        done("Replacement proposal withdrawn.");
                      }}>Withdraw the proposal</Button>
                    </div>
                  </div>
                ) : (
                  <div>
                    {a.replacementAnswer === "declined" && !a.replacement?.withdrawnOn && (
                      <div className="mb-3"><Note kind="caution">{a.party} declined replacing it with {a.replacement.newId} on {a.replacementAnsweredOn}.</Note></div>
                    )}
                    <Note kind="caution">
                      For a court order, death, bankruptcy, lost instrument or legal successor.{" "}
                      {a.status === "Accepted"
                        ? "It's in effect, so this is a proposal: " + a.party + " must consent before it becomes Superseded and a new record is issued for the same " + usd(a.units) + "."
                        : "This record becomes Superseded and a new record is issued for the same " + usd(a.units) + "."}{" "}
                      The amount can't change.
                    </Note>
                    <div className="mt-4">
                      <FileHash label="Supporting document" value={rpDoc} onChange={setRpDoc}
                        hint="The court order, certificate or other paper behind the replacement. Hashed here; not uploaded." />
                      <FileHash label="Signed replacement instrument" value={rpInstr} onChange={setRpInstr}
                        hint="Its SHA-256 is kept as the new record's document." />
                      <Field label="Rightful assignee's legal name" value={rpParty} onChange={setRpParty} placeholder="Estate of …" />
                      <Field label="Attention of" value={rpContact} onChange={setRpContact} placeholder="Full name" />
                      <Area label="Mailing address" value={rpAddress} onChange={setRpAddress}
                        placeholder={"Legal name\nAttn: name, position\nStreet\nCity, State ZIP"} />
                      <Button variant="quiet" danger
                        disabled={!rpDoc || !rpInstr || !rpParty.trim() || !rpContact.trim() || !rpAddress.trim()}
                        onClick={() => replaceAssignment(a)}>
                        {a.status === "Accepted" ? "Propose the replacement" : "Replace"}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {a.status === "Locked" && (
              <div className="mt-3" style={{ fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>
                A locked record can't be replaced. {a.lockKind === "pledge" && a.pledgeClaimed
                  ? "Its lender must release the pledge first." : "Its assignee must unlock it first."}
              </div>
            )}

            {TERMINAL.includes(a.status) && (
              <div className="mt-5">
                <Note>
                  This record is terminal. No action can change it — it stays on the
                  register as history and as the parent of anything that came after it.
                </Note>
              </div>
            )}
          </Sheet>
        );
      })()}

      {toast && (
        <div className="fixed left-0 right-0 flex justify-center px-4" style={{ bottom: 18, zIndex: 60 }}>
          <div className="px-4 py-3" style={{ background: T.ink, color: T.paper, borderRadius: 2,
            fontSize: 14, maxWidth: 520, fontFamily: sans, lineHeight: 1.5 }}>
            {toast}
          </div>
        </div>
      )}
    </div>
  );
}
