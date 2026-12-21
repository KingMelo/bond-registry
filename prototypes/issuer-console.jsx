import React, { useEffect, useState } from "react";
import { nextIssuedId } from "../src/registry.jsx";
import { printPacket } from "../src/print-packet.js";
import { openExtract } from "../src/registry.jsx";
import { useRegistry, api, today, stamp, newEid, generatePasskey, Loading, parseUnits, dollars, shortHash, responseDeadline } from "../src/registry.jsx";

/* ================================================================
   Bond Interest Registry — issuer console
   ISSUER actions are multisig; the approvals queue is where signing
   happens. RELAYER handles holder-initiated transitions elsewhere.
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
export function nftWhere(n, ledger) {
  if (!n?.nftId) return null;
  if (n.owner === ledger?.minter) return n.offerTo ? "Offered to " + shortAddr(n.offerTo) + ", waiting for them to accept" : "Held by the registry";
  return "Held by " + shortAddr(n.owner);
}

function NftPanel({ issuerId, a, bond, nft, ledger, flash }) {
  const isBond = !!bond;
  const [wallet, setWallet] = useState(nft?.setting?.wallet || "");
  const [transferable, setTransferable] = useState(!!nft?.setting?.transferable);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState(null);
  const savedWallet = nft?.setting?.wallet || "", savedTransferable = !!nft?.setting?.transferable;
  useEffect(() => { setWallet(savedWallet); setTransferable(savedTransferable); }, [savedWallet, savedTransferable]);
  const status = isBond ? null : a.status;
  const due = isBond || (!NFT_NOT_YET.includes(status) && !NFT_CLOSED.includes(status) && Number(a.units) > 0);
  const ref = isBond ? bond.id : a.id;
  const net = ledger.network === "mainnet" ? "XRP Ledger" : "XRP Ledger testnet";
  const run = async (fn, done) => {
    setBusy(true);
    try { await fn(); if (done) flash(done); } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  const changed = wallet.trim() !== savedWallet || transferable !== savedTransferable;
  return (
    <div className="mt-5 mb-4" data-testid="nft-panel">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>NFT on the {net}</div>
      <Rows data={[
        ["NFT", nft?.nftId ? <a href={ledger.explorer + "/nft/" + nft.nftId} target="_blank" rel="noreferrer" style={{ color: T.ink, textDecoration: "underline" }}>{shortHash(nft.nftId)}</a>
          : nft?.mintTx ? "Being minted…"
          : due ? "Waiting to be minted" : NFT_CLOSED.includes(status) ? "None: the record is closed" : "Minted once the assignment takes effect"],
        nft?.nftId && ["Minted for", usd(nft.units)],
        nft?.nftId && ["Where it is", nftWhere(nft, ledger)],
        nft?.nftId && nft.mintTx && ["Fingerprints on the ledger", <a href={ledger.explorer + "/transactions/" + nft.mintTx} target="_blank" rel="noreferrer" style={{ color: T.ink, textDecoration: "underline" }}>
          {nft.anchor ? Object.keys(nft.anchor).filter((k) => /instrument|File|master/.test(k)).length + " in the mint transaction's memo" : "In the mint transaction"}</a>],
        nft?.nftId && !isBond && ["Transfers", nft.transferable ? "The holder can send it on; the register still decides who holds the assignment" : "Locked to its holder; the registry moves it"],
      ]} />
      {ledger.funds?.low && <div className="mt-2"><Note kind="warn">The registry's minting account has {ledger.funds.spare.toFixed(2)} XRP to spare.
        Add XRP to {ledger.minter} to keep issuing and moving NFTs.</Note></div>}
      {nft?.error && <div className="mt-2"><Note kind="caution">The last attempt on the ledger didn't go through: {nft.error} It's tried again automatically.</Note></div>}
      {!isBond && (
        <div className="mt-3">
          <Field label="Assignee's XRP wallet (optional)" value={wallet} onChange={setWallet} placeholder="r…" mono
            hint={"The NFT is offered to this wallet and the assignee accepts it there. Without one, the registry holds it for them."
              + (transferable ? " When the holder sends it on, this follows it to the new wallet." : "")} />
          <label className="flex items-start gap-2 mb-3" style={{ fontSize: 14, color: T.ink, fontFamily: sans, cursor: "pointer" }}>
            <input type="checkbox" checked={transferable} onChange={(e) => setTransferable(e.target.checked)} style={{ marginTop: 3 }} />
            <span>Let the holder send it on themselves
              <span style={{ display: "block", fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>
                Off: only the registry moves it. Changing this burns the NFT and issues a new one.</span></span>
          </label>
          {changed && <Button disabled={busy} onClick={() => run(() => api.nftSettings(issuerId, ref, { wallet: wallet.trim(), transferable }), "Saved. The ledger catches up in a few seconds.")}>
            {busy ? "Saving…" : "Save NFT settings"}</Button>}
          <div className="mt-2 flex gap-4 flex-wrap">
            {nft?.offerId && ledger.xaman && <TextBtn onClick={() => run(async () => setLink((await api.nftAcceptLink(issuerId, ref)).link))}>Xaman link for the assignee to accept it</TextBtn>}
            {nft?.nftId && <TextBtn onClick={() => run(() => api.nftReissue(issuerId, ref), "The old NFT is burned; a new one follows in a few seconds.")}>Burn and re-issue</TextBtn>}
          </div>
          {link && <div className="mt-2"><Note>Send this to the assignee. It opens Xaman to accept the NFT (good for 24 hours):<br />
            <a href={link} target="_blank" rel="noreferrer" style={{ color: T.ink, wordBreak: "break-all" }}>{link}</a></Note></div>}
        </div>
      )}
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
  const [tab, setTab] = useState("queue");
  const [sheet, setSheet] = useState(null);
  const [toast, setToast] = useState("");

  const [mail, setMail] = useState("");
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
  const REVIEW_LABEL = { pending: "Waiting for platform review", rejected: "Not approved by the platform" };

  const bond = bonds.find((b) => b.id === activeBond);
  const scoped = reg.filter((a) => a.bond === activeBond);
  const bondLive = bond?.review === "approved";
  const scopedEvents = events.filter((e) => e.bond === activeBond);

  const pendingOf = (id) =>
    reg.filter((c) => c.parent === id && c.origin === "AssignOut" && PENDING.includes(c.status));

  // One certified mailing carries the instrument and the transfer code together. An assign-out's is
  // sent and recorded by its assignor at Holder access, so it's never the issuer's to record.
  const mailingMissing = (a) =>
    a.origin !== "AssignOut" && !TERMINAL.includes(a.status) && !["AwaitingCredential", "CredentialRequested"].includes(a.status) &&
    (!a.passkeyMail || !a.instrumentMail);

  const queueItems = (a) => {
    const out = [];
    if (a.credLocked) out.push(["Credential lockout", "Assignee failed 5 passkey attempts. Verify identity before clearing."]);
    if (a.status === "CredentialRequested") out.push(a.filingRef
      ? ["Credential request", "Verify the requester is the named assignee, then mail the passkey."]
      : ["Credential request · UCC-3 pending", "Waiting on the assignor's UCC-3. Verify the requester meanwhile; after 30 days you may file it yourself."]);
    if (a.replacement && !a.replacement.withdrawnOn && a.replacementAnswer === "declined")
      out.push(["Replacement declined", a.party + " declined replacing it with " + a.replacement.newId + ". Withdraw it or propose again."]);
    if (mailingMissing(a)) out.push(["Mailing not recorded", "Record the certified mailing's tracking number."]);
    return out;
  };

  const queue = reg.flatMap((a) => queueItems(a).map(([kind, why]) => ({ a, kind, why })));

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
    setMail(""); setReason(""); setFiling(""); setFiledBy("assignor"); setDocRef("");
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

  async function issueCredential(a) {
    if (!mail.trim() || !a.filingRef) return;
    // The code was made when the assignor's device signed the assign-out, sealed for the issuer.
    // Older assign-outs have none, so one is made now.
    // The assignor normally received the code at assign-out and delivered it with the instrument;
    // then activation only records that mailing. If they never opened it, the issuer opens it now;
    // assign-outs from before codes were made at assign-out get one made here.
    let passkey = null;
    try {
      if (a.accessCode === "sealed") passkey = (await api.revealAccessCode(issuerId, a.id)).code;
      else if (a.accessCode !== "assignor") passkey = await newPasskey(a.id);
    } catch (e) { return flash(e.message); }
    const deliveryRef = "pending"; // the server sets the real hash from the mailing numbers
    patch(a.id, { status: "Issued", passkeyMail: mail.trim(), deliveryRef });
    emit(a.bond, a.id, "CredentialIssued", "ISSUER", deliveryRef);
    emit(a.bond, a.id, "DeliveryRecorded", "ISSUER", deliveryRef);
    done("Credential issued and mailing recorded.");
    if (passkey) showPasskey(a.id, passkey, "Credential issued to " + a.party + ".");
  }

  function rejectCredentialRequest(a) {
    if (!reason.trim()) return;
    patch(a.id, { status: "AwaitingCredential", requestedParty: null, requestedBy: null,
      requestedContact: null, requestedOn: null });
    emit(a.bond, a.id, "CredentialRequestRejected", "ISSUER", "—");
    done("Request rejected. The assignment is back to awaiting a credential.");
  }

  // Issuer-side cancellation of a disputed or timed-out child.
  function cancelChild(a) {
    const parent = reg.find((x) => x.id === a.parent);
    if (!reason.trim() || !parent || parent.status === "PendingRedemption") return;
    setReg((r) => r.map((x) => {
      if (x.id === a.id) return { ...x, status: "Cancelled", cancelReason: reason.trim() };
      if (x.id === parent.id) return { ...x, units: x.units + a.units };
      return x;
    }));
    emit(a.bond, a.id, "AssignOutCancelled", "ISSUER", "—");
    done("Cancelled. " + usd(a.units) + " returned to " + parent.id + ".");
  }


  // Clearing a lockout touches the credential store only.
  // An assignee's passkey can't be reset by anyone: control of the record is theirs alone.
  const [shownCodes, setShownCodes] = useState({}); // transfer codes the issuer opened on this page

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
    if (!mail || !iMailDoc || !iMailOn || (!needInstrument && !needPasskey)) return;
    const deliveryRef = "pending"; // the server sets the real hash from the number and the receipt
    patch(a.id, {
      instrumentMail: needInstrument ? mail : a.instrumentMail,
      passkeyMail: needPasskey ? mail : a.passkeyMail,
      mailedOn: iMailOn, mailingDoc: iMailDoc.hash, mailingFile: iMailDoc.name,
      deliveryRef,
    });
    emit(a.bond, a.id, "DeliveryRecorded", "ISSUER", "sent " + iMailOn);
    setIMail(""); setIMailDoc(null);
    done("Delivery receipt recorded: sent " + iMailOn + ". Only hashes are kept; the 30 days run from the date sent.");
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
      return done("Proposed. " + a.id + " is replaced by " + newId + " only when " + a.party + " consents with their passkey.");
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
    done(a.id + " replaced by " + rec.id + ". Mail the new instrument and passkey, then file the UCC-3.");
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
    flash(rec.id + " issued. Mail the instrument and passkey document together by certified post, then record the tracking number.");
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

  const tabs = [["queue", "Approvals"], ["bonds", "Bonds"], ["records", "Records"], ["log", "Log"],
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
              {k === "queue" && queue.length > 0 && <span style={{ color: T.red }}> · {queue.length}</span>}
            </button>
          ))}
        </div>

        {/* ============ approvals queue ============ */}
        {tab === "queue" && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 25, color: T.ink, lineHeight: 1.25 }}>Awaiting your signature</h1>
            <p style={{ color: T.inkSoft, fontSize: 14, lineHeight: 1.6, margin: "8px 0 18px", maxWidth: "62ch" }}>
              Across every bond. Only you can activate an assignee, unlock a record, or end an interest.
            </p>

            {queue.length === 0 && (
              <div className="px-3 py-5 text-center" style={{ border: "1px solid " + T.rule, borderRadius: 2,
                fontSize: 14, color: T.inkSoft }}>
                Nothing waiting.
              </div>
            )}

            {queue.map(({ a, kind, why }) => {
              return (
                <button key={a.id + kind} onClick={() => setSheet({ k: "item", a })}
                  className="w-full text-left px-3 py-3 mb-2"
                  style={{ background: T.white, border: "1px solid " + T.red, borderRadius: 2, cursor: "pointer" }}>
                  <div className="flex justify-between items-baseline gap-3">
                    <span style={{ fontSize: 14, color: T.ink, fontWeight: 500 }}>{kind}</span>
                    <span style={{ fontSize: 14, color: T.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                      {usd(a.units)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>{why}</div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6, fontVariantNumeric: "tabular-nums" }}>
                    {a.id} · {a.party}
                  </div>
                </button>
              );
            })}
          </div>
        )}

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
                After issuing: mail the signed instrument and the sealed transfer code together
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
                nftLedger?.funds?.low && ["Minting account", <span data-testid="nft-funds-low" style={{ color: T.red }}>
                  {nftLedger.funds.spare.toFixed(2)} XRP to spare. Add XRP to {nftLedger.minter} to keep issuing NFTs.</span>],
                nftLedger && bond.review === "approved" && (() => {
                  const n = nfts.find((x) => x.ref === bond.id);
                  return ["XRPL NFT", n?.nftId
                    ? <span data-testid="bond-nft"><a href={nftLedger.explorer + "/nft/" + n.nftId} target="_blank" rel="noreferrer" style={{ color: T.ink, textDecoration: "underline" }}>{shortHash(n.nftId)}</a> · {nftWhere(n, nftLedger)}
                      {n.anchor && n.mintTx && <> · <a href={nftLedger.explorer + "/transactions/" + n.mintTx} target="_blank" rel="noreferrer" style={{ color: T.ink, textDecoration: "underline" }}>fingerprints anchored</a></>}</span>
                    : n?.error ? "Not minted yet: " + n.error : "Being minted…"];
                })(),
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
        <Sheet title="Transfer code" onClose={() => setSheet(null)}>
          <p style={{ color: T.inkSoft, fontSize: 14, lineHeight: 1.6, marginBottom: 14 }}>{sheet.why}</p>
          <Label>Assignment</Label>
          <div style={{ fontSize: 15, color: T.ink, marginBottom: 14, fontVariantNumeric: "tabular-nums" }}>{sheet.id}</div>
          <Label>Transfer code</Label>
          <div className="px-3 py-4 mb-4 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white,
            fontSize: 24, letterSpacing: "0.08em", color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>
            {sheet.passkey}
          </div>
          <Note kind="warn">
            Print the mailing packet: the instruction letter with this assignment's entries, and this code on its own
            page to seal in its own envelope. Send both in the same certified mailing as the signed instrument. You can
            show the code and print the packet again from the record until the assignee uses it.
          </Note>
          <div className="mt-4 space-y-3">
            <Button onClick={() => {
              const rec = sheet.rec || reg.find((x) => x.id === sheet.id);
              if (!rec) return flash("Open the record to print its packet.");
              try { printPacket({ rec, code: sheet.passkey, bond: bonds.find((b) => b.id === rec.bond),
                from: rec.origin === "AssignOut" ? rec.assignor : issuerName, issuer: issuerName, days: responseDays }); } catch (e) { flash(e.message); }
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
              ["Assignee's device key", a.deviceKey?.fingerprint ? a.deviceKey.fingerprint + (a.deviceKey.since ? " · since " + a.deviceKey.since : "")
                : a.deviceKey?.cleared ? "Reset " + a.deviceKey.cleared + " · waiting for the assignee's new device" : "Not set up yet"],
              ...(a.instrumentMail && a.passkeyMail && a.instrumentMail !== a.passkeyMail
                ? [["Instrument mail", a.instrumentMail], ["Passkey mail", a.passkeyMail]]
                : [["Certified mailing", (a.passkeyMail || a.instrumentMail)
                    ? (a.passkeyMail || a.instrumentMail) + (isChild ? " · passkey (instrument from the assignor)" : " · instrument and passkey")
                    : "Not yet mailed"]]),
            ]} />
            {nftLedger && <NftPanel issuerId={issuerId} a={a} nft={nfts.find((x) => x.ref === a.id)} ledger={nftLedger} flash={flash} />}
            <div className="mt-2 mb-4" data-testid="print-extract">
              <TextBtn onClick={() => openExtract("/api/issuer/extract", { issuer: issuerId, id: a.id }).catch((e) => flash(e.message))}>
                Print a certified extract of {a.id}
              </TextBtn>
              <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 3 }}>The full record, its chain of title, history and signatures, with a records custodian's certification to sign.</div>
            </div>

            {a.credLocked && (
              <div className="mt-4">
                <Note kind="warn">
                  Credential locked after 5 failed passkey attempts. Verify the assignee's identity
                  before clearing it — a lockout can be a assignee who mistyped, or someone guessing.
                  Clearing is recorded in the register only.
                </Note>
                <div className="mt-3">
                  <Button variant="quiet" danger onClick={() => unlockCredential(a)}>
                    Clear lockout — identity verified
                  </Button>
                </div>
              </div>
            )}

            {a.accessCode === "unused" && !TERMINAL.includes(a.status) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Transfer code and mailing packet</div>
                <Note>
                  {a.party} opens this assignment at Assignee access with the assignment ID and this
                  transfer code, then accepts or rejects it with their passkey. The code works once;
                  it's available here until they use it. The mailing packet is the instruction letter, with this
                  assignment's entries filled in, and the code on its own page to seal in its own envelope.
                  {isChild ? " " + a.assignor + " mails it with the signed instrument." : " Mail it with the signed instrument."}
                </Note>
                <div className="mt-3">
                  {shownCodes[a.id] ? (
                    <>
                      <div className="px-3 py-3 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white,
                        fontSize: 22, letterSpacing: "0.08em", color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>{shownCodes[a.id]}</div>
                      <div className="mt-3">
                        <Button onClick={() => { try { printPacket({ rec: a, code: shownCodes[a.id], bond: bonds.find((b) => b.id === a.bond),
                          from: isChild ? a.assignor : issuerName, issuer: issuerName, days: responseDays }); } catch (e) { flash(e.message); } }}>
                          Print mailing packet
                        </Button>
                      </div>
                    </>
                  ) : (
                    <Button variant="quiet" onClick={() => api.revealAccessCode(issuerId, a.id)
                      .then((r) => setShownCodes((m) => ({ ...m, [a.id]: r.code }))).catch((e) => flash(e.message))}>Show transfer code</Button>
                  )}
                </div>
              </div>
            )}


            {a.status === "CredentialRequested" && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Credential request</div>
                <Rows data={[
                  ["Assignee named by requester", a.requestedParty || "—"],
                  ["Requested by", a.requestedBy || "—"],
                  ["Contact given", a.requestedContact || "—"],
                  ["Requested on", a.requestedOn || "—"],
                  ["Named assignee", a.party + " · " + a.contact],
                ]} />
                <div className="mt-3">
                  <Note kind="caution">
                    Check the requester against the named assignee — ID, contact match, and a call —
                    before issuing. {a.assignor} never sees this passkey, which is what keeps the
                    transferred portion out of their control.
                  </Note>
                </div>
                {!a.filingRef && (
                  <div className="mt-3">
                    <Note kind="warn">
                      The child's UCC-3 is not recorded yet. {a.assignor} files it; record the
                      acknowledgment below. If they haven't filed within 30 days of the request,
                      you may file it yourself. No credential is issued until it is recorded.
                    </Note>
                  </div>
                )}
                <div className="mt-4">
                  <Field label={a.accessCode === "assignor" ? "Tracking number of the assignor's mailing (instrument and access code)" : "Certified mail number for the access code"}
                    value={mail} onChange={setMail} placeholder="9407 1000 0000 0000 0000 00" mono
                    hint={a.accessCode === "assignor" ? a.assignor + " received this assignee's access code at assign-out and mailed it with the instrument. Ask them for the tracking number." : undefined} />
                  <Button disabled={!mail.trim() || !a.filingRef} onClick={() => issueCredential(a)}>
                    Issue credential
                  </Button>
                </div>
              </div>
            )}

            {isChild && ["AwaitingCredential", "CredentialRequested"].includes(a.status) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>
                  {a.status === "CredentialRequested" ? "Reject or cancel" : "Cancel"}
                </div>
                <Field label="Reason" value={reason} onChange={setReason}
                  placeholder={a.status === "CredentialRequested" ? "Requester doesn't match the named assignee" : "Unclaimed after 30 days plus notice"}
                  hint="A hash of the signed reason memo is kept with the event." />
                <div className="space-y-3">
                  {a.status === "CredentialRequested" && (
                    <Button variant="quiet" disabled={!reason.trim()} onClick={() => rejectCredentialRequest(a)}>
                      Reject request — back to awaiting credential
                    </Button>
                  )}
                  <Button variant="quiet" danger
                    disabled={!reason.trim() || !parent || parent.status === "PendingRedemption"}
                    onClick={() => cancelChild(a)}>
                    Cancel transfer — return {usd(a.units)} to {a.assignor}
                  </Button>
                </div>
                <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6, lineHeight: 1.5 }}>
                  {a.status === "CredentialRequested"
                    ? "The assignee has come forward, so only you can cancel. Hear both sides first."
                    : "For a dispute or a timeout. The assignor can also cancel this themselves until the assignee requests access."}
                  {" "}Cancelling never changes the parent's status.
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
                    ? "Only " + a.pledgeTo + " can release this pledge, with their own passkey. The issuer can't unlock it."
                    : "Only the assignee can unlock it, with their passkey. The issuer can't."}
                </div>
              </div>
            )}

            {mailingMissing(a) && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Delivery receipt</div>
                <Field label="Certified mail number" value={iMail} onChange={setIMail}
                  placeholder="9407 1000 0000 0000 0000 00" mono
                  hint="One mailing: the signed instrument and the sealed transfer code." />
                <Field label="Date sent" type="date" value={iMailOn} onChange={setIMailOn}
                  hint={a.party + " has 30 days from this date to accept or reject. If no authenticated response comes, the register records only that."} />
                <FileHash label="Certified mail receipt" value={iMailDoc} onChange={setIMailDoc}
                  hint="Hashed in this browser; only its SHA-256 is kept, with the number." />
                <Button variant="quiet" disabled={!iMail.trim() || !iMailOn || !iMailDoc} onClick={() => recordMailing(a)}>
                  Record delivery receipt
                </Button>
              </div>
            )}

            {isChild && !a.deliveryRef && a.status === "Issued" && (
              <div className="mt-5">
                <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>Certified mailing</div>
                <Note>
                  Not recorded yet. {a.assignor} mails the instrument and the transfer code to {a.party} and records the
                  mail number and date at Assignee access, signed with their passkey. The 30 days run from that date.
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
                    with the filing number and the filed copy, signed with their passkey. Nothing for you to do here.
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
                      Waiting for {a.party} to consent or decline with their passkey. Nothing changes until they consent.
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
                        ? "It's in effect, so this is a proposal: " + a.party + " must consent with their passkey before it becomes Superseded and a new record is issued for the same " + usd(a.units) + "."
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
