import React, { useState, useEffect, useRef } from "react";
import { signWithDevice } from "../src/passkey.js";
import { nextChildId } from "../src/registry.jsx";
import { CantonSetup, CantonKeys, CantonAsk, CantonRecord, signWaiting } from "./canton-keys-ui.jsx";
import { printPacket, packetToken } from "../src/print-packet.js";
import { openExtract } from "../src/registry.jsx";
import { useRegistry, api, today, stamp, newEid, Loading, parseUnits, dollars, shortHash } from "../src/registry.jsx";

/* ================================================================
   Bond Interest Registry — holder portal
   Statuses and transitions follow the workflow spec state machine.
   Holder-initiated transitions are relayer-signed; anything that
   activates a holder, unlocks, or ends an interest needs the issuer.
   ================================================================ */

const T = {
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

const serif = "'Spectral', Georgia, serif";
const sans = "'IBM Plex Sans', system-ui, sans-serif";
const mono = "'IBM Plex Mono', ui-monospace, monospace";

// Every amount is stored in cents and shown in dollars.
const usd = dollars;

const MAX_ATTEMPTS = 5;
// A locked access code opens again by itself; nobody has to clear it.
const lockedSay = (wait) => "This access code is locked after " + MAX_ATTEMPTS + " wrong tries. It opens again by itself in "
  + (wait > 1 ? "about " + wait + " minutes" : "a minute") + "; check the code in your mailing and try then.";
const REJECTION_MIN = 255; // characters: a rejection explains itself

// Children created by assignOut that are neither Accepted nor Cancelled.
const PENDING = ["AwaitingCredential", "CredentialRequested", "Issued"];
const TERMINAL = ["Redeemed", "Superseded", "Cancelled", "Rejected"];

const LOCK_KINDS = [
  ["pledge", "Pledged to a lender"],
  ["sale", "Pending sale"],
  ["compromise", "Access code or device may be compromised"],
  ["other", "Other"],
];

// No paper, no record: every record carries the hash of the signed
// document behind it. The demo stands in a random hash for that document.
async function sha256File(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return "0x" + Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const pendingOf = (reg, id) =>
  reg.filter((c) => c.parent === id && c.origin === "AssignOut" && PENDING.includes(c.status));

// A parent closes as Superseded only once it has no units and no pending children.
const settleParent = (reg, parentId) => {
  const p = reg.find((a) => a.id === parentId);
  if (!p || p.units > 0 || pendingOf(reg, p.id).length > 0) return reg;
  if (!["Accepted", "Locked"].includes(p.status)) return reg;
  return reg.map((a) => (a.id === p.id ? { ...a, status: "Superseded" } : a));
};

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
  if (s === "Issued" || s === "AwaitingCredential" || s === "CredentialRequested")
    return [T.amber, "#F2EAD3"];
  if (s === "Locked" || s === "PendingRedemption") return [T.red, "#F0E0DF"];
  return [T.inkSoft, T.wash];
};

/* ---------------- pieces ---------------- */

function Label({ children }) {
  return <div className="mb-1" style={{ fontSize: 12, color: T.inkSoft, fontFamily: sans }}>{children}</div>;
}

function Chip({ s }) {
  const [fg, bg] = tone(s);
  return (
    <span className="inline-block px-2 py-0.5"
      style={{ fontSize: 12, color: fg, background: bg, fontFamily: sans, borderRadius: 2, whiteSpace: "nowrap" }}>
      {LABEL[s] || s}
    </span>
  );
}

function Button({ children, onClick, variant = "solid", disabled, danger }) {
  const skin = variant === "solid"
    ? { background: danger ? T.red : T.ink, color: T.paper, border: "1px solid " + (danger ? T.red : T.ink) }
    : { background: "transparent", color: danger ? T.red : T.ink, border: "1px solid " + (danger ? T.red : T.rule) };
  return (
    <button onClick={disabled ? undefined : onClick} disabled={disabled}
      style={{ fontFamily: sans, fontWeight: 500, fontSize: 15, borderRadius: 2, padding: "11px 18px",
        width: "100%", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.4 : 1, ...skin }}>
      {children}
    </button>
  );
}

/**
 * An access code as it's typed or pasted: capitals, the dashes put in for them, and only the characters a
 * code can hold (no I, L, O, 0 or 1, so nothing to mix up). Spaces, dashes and other stray characters fall away.
 */
export function formatAccessCode(v) {
  const chars = String(v || "").toUpperCase().replace(/[^ABCDEFGHJKMNPQRSTUVWXYZ2-9]/g, "").slice(0, 16);
  return (chars.match(/.{1,4}/g) || []).join("-");
}

function Field({ label, value, onChange, placeholder, mono, hint, type, code }) {
  return (
    <label className="mb-4" style={{ display: "block" }}>
      <Label>{label}</Label>
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} type={type || "text"}
        {...(code ? { autoCapitalize: "characters", autoComplete: "off", autoCorrect: "off", spellCheck: false, "data-testid": "transfer-code" } : {})}
        style={{ width: "100%", fontFamily: sans, fontSize: 16,
          fontVariantNumeric: mono ? "tabular-nums" : "normal", letterSpacing: mono ? "0.04em" : "normal",
          color: T.ink, background: T.white, border: "1px solid " + T.rule, borderRadius: 2,
          padding: "10px 12px", outline: "none" }} />
      {hint && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>{hint}</div>}
    </label>
  );
}

function Area({ label, value, onChange, placeholder, rows = 4 }) {
  return (
    <label className="mb-4" style={{ display: "block" }}>
      <Label>{label}</Label>
      <textarea value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} rows={rows}
        style={{ width: "100%", fontFamily: sans, fontSize: 16, color: T.ink, background: T.white,
          border: "1px solid " + T.rule, borderRadius: 2, padding: "10px 12px", outline: "none",
          resize: "vertical", lineHeight: 1.5 }} />
    </label>
  );
}

function Rows({ data }) {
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

// Picks or takes a dropped file and keeps only its name and SHA-256. Nothing is uploaded.
/** The holder records the UCC-3 they filed: its number and the filed copy (only its SHA-256 is kept). */
function UccForm({ forWhom, onSave }) {
  const [num, setNum] = useState("");
  const [doc, setDoc] = useState(null);
  const [err, setErr] = useState("");
  return (
    <div className="mt-3 px-3 py-3" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
      <div style={{ fontFamily: serif, fontSize: 16, color: T.ink, marginBottom: 8 }}>Record your UCC-3{forWhom ? " for " + forWhom : ""}</div>
      <Field label="Filing number" value={num} onChange={(v) => { setNum(v); setErr(""); }} placeholder="e.g. 2026 4417 0091" mono />
      <DocDrop label="Filed UCC-3 (acknowledgment copy)" value={doc} onChange={(v) => { setDoc(v); setErr(""); }}
        hint="Hashed on this device; only the hash is kept, with the filing number." />
      {err && <p style={{ color: T.red, fontSize: 14, margin: "0 0 10px" }}>{err}</p>}
      <Button onClick={() => {
        if (!num.trim()) return setErr("Enter the filing number.");
        if (!doc) return setErr("Attach the filed UCC-3.");
        onSave({ filingNumber: num.trim(), filingDoc: doc.hash, filingFile: doc.name, filedOn: today() });
      }}>Record UCC-3</Button>
    </div>
  );
}

/** Replacing an assign-out, by its assignor, as the issuer replaces its own: directly while it's an
 *  offer; once it's in effect, a proposal its assignee consents to or declines. The amount can't change. */
function ReplaceOut({ c, onReplace, onPropose, onWithdraw, defaultSentBy }) {
  const [openForm, setOpenForm] = useState(false);
  const [doc, setDoc] = useState(null);
  const [instr, setInstr] = useState(null);
  const [party, setParty] = useState("");
  const [contact, setContact] = useState("");
  const [address, setAddress] = useState("");
  const [sentBy, setSentBy] = useState("");
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const p = c.replacement;
  if (p && !p.withdrawnOn && !c.replacementAnswer) return (
    <div className="mt-3" data-testid="replace-out-pending">
      <div style={{ fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>
        Replacement proposed {p.proposedOn}: {p.newId} to {p.party}. Waiting for {c.party} to agree or decline; nothing changes until they agree.
      </div>
      <div className="mt-2"><Button variant="quiet" onClick={() => onWithdraw(c)}>Withdraw the proposal</Button></div>
    </div>
  );
  const direct = c.status === "Issued";
  if (!openForm) return (
    <div className="mt-3">
      {c.replacementAnswer === "declined" && p && !p.withdrawnOn && (
        <div style={{ fontSize: 12, color: T.inkSoft, marginBottom: 6 }}>{c.party} declined replacing it with {p.newId}.</div>
      )}
      <Button variant="quiet" onClick={() => setOpenForm(true)}>Replace this assignment</Button>
    </div>
  );
  const go = () => {
    if (!doc) return setErr("Attach the supporting document (court order, certificate or other paper).");
    if (!instr) return setErr("Attach the signed replacement instrument.");
    if (!party.trim() || !contact.trim() || !address.trim()) return setErr("Enter the rightful assignee, who it's addressed to, and the mailing address.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setErr("Enter the email address the new assignee can write to with questions.");
    setErr("");
    const f = { doc, instr, party: party.trim(), contact: contact.trim(), address: address.trim(), sentBy: sentBy.trim(), email: email.trim() };
    (direct ? onReplace : onPropose)(c, f);
    setOpenForm(false);
  };
  return (
    <div className="mt-3 px-3 py-3" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }} data-testid="replace-out">
      <div style={{ fontFamily: serif, fontSize: 16, color: T.ink, marginBottom: 8 }}>Replace {c.id}</div>
      <Note kind="caution">
        For a court order, death, bankruptcy, lost instrument or legal successor.{" "}
        {direct ? "It becomes Superseded and a new assignment is made for the same " + usd(c.units) + ", with its own access code and packet."
          : "It's in effect, so this is a proposal: " + c.party + " must agree before it becomes Superseded and a new assignment is made for the same " + usd(c.units) + "."}{" "}
        The amount can't change.
      </Note>
      <div className="mt-3">
        <DocDrop label="Supporting document" value={doc} onChange={(v) => { setDoc(v); setErr(""); }}
          hint="The court order, certificate or other paper behind the replacement. Hashed on this device; only the hash is kept." />
        <DocDrop label="Signed replacement instrument" value={instr} onChange={(v) => { setInstr(v); setErr(""); }}
          hint="Its SHA-256 is kept as the new assignment's document." />
        <Field label="Rightful assignee's legal name" value={party} onChange={setParty} placeholder="Estate of …" />
        <Field label="Attention of" value={contact} onChange={setContact} placeholder="Full name" />
        <Area label="Mailing address" value={address} onChange={setAddress} placeholder={"Legal name\nAttn: name, position\nStreet\nCity, State ZIP"} />
        <Field label="Sent by" value={sentBy} onChange={setSentBy} placeholder={defaultSentBy || "Your name"} />
        <Field label="Email for questions" value={email} onChange={(v) => { setEmail(v); setErr(""); }} placeholder="questions@example.com"
          hint="Printed on the new packet. It isn't shown on the public register." />
        {err && <p style={{ color: T.red, fontSize: 14, margin: "0 0 10px" }}>{err}</p>}
        <div className="space-y-3">
          <Button danger onClick={go}>{direct ? "Replace" : "Propose the replacement"}</Button>
          <Button variant="quiet" onClick={() => { setOpenForm(false); setErr(""); }}>Cancel</Button>
        </div>
      </div>
    </div>
  );
}

// A date recorded as a calendar day (midnight UTC), shown as that same day anywhere.
const isoToday = () => new Date().toISOString().slice(0, 10);

/**
 * One line of the record you can fill in place: it shows what's recorded; Edit opens its fields right
 * there; Confirm records it. Once recorded it can't be edited again.
 */
function EditRow({ label, value, canEdit, children, onConfirm, onCancel, editing, setEditing, err }) {
  return (
    <div className="mt-3 px-3 py-3" style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
      <div className="flex justify-between items-baseline gap-3">
        <span style={{ fontSize: 14, color: T.inkSoft }}>{label}</span>
        <span className="flex items-baseline gap-3" style={{ fontSize: 14, color: T.ink, textAlign: "right" }}>
          <span>{value}</span>
          {canEdit && !editing && (
            <button onClick={() => setEditing(true)} style={{ ...linkStyle, fontSize: 14, background: "none", border: "none", padding: 0, cursor: "pointer" }}>Edit</button>
          )}
        </span>
      </div>
      {editing && (
        <div className="mt-3">
          {children}
          {err && <p style={{ color: T.red, fontSize: 14, margin: "0 0 10px" }}>{err}</p>}
          <div className="flex gap-3">
            <Button onClick={onConfirm}>Confirm</Button>
            <Button variant="quiet" onClick={() => { setEditing(false); onCancel?.(); }}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The certified mailing of an assign-out, recorded by its assignor: mail number and date sent, with the
 *  certified mail receipt now or later. A receipt attached later is added to the record's fingerprints. */
function MailingRow({ rec, onSave, onAttach }) {
  const [editing, setEditing] = useState(false);
  const [num, setNum] = useState("");
  const [on, setOn] = useState(isoToday());
  const [doc, setDoc] = useState(null);
  const [err, setErr] = useState("");
  const attach = !!rec.deliveryRef && !rec.mailingDoc;
  const value = !rec.deliveryRef ? "Not recorded"
    : "Sent " + (rec.mailedOn || "") + (rec.mailingDoc ? " · receipt attached" : " · receipt not attached yet");
  return (
    <EditRow label="Certified mailing" value={value} canEdit={attach || (!rec.deliveryRef && rec.status === "Issued")}
      editing={editing} setEditing={(v) => { setEditing(v); setErr(""); }} err={err}
      onConfirm={() => {
        if (attach) {
          if (!doc) return setErr("Attach the certified mail receipt.");
          onAttach({ mailingDoc: doc.hash, mailingFile: doc.name }); setEditing(false); return;
        }
        if (!num.trim()) return setErr("Enter the certified mail number.");
        if (!on || on > isoToday()) return setErr("Enter the date it was sent (not a future date).");
        onSave({ instrumentMail: num.trim(), mailedOn: on, mailingDoc: doc?.hash || null, mailingFile: doc?.name || null }); setEditing(false);
      }}>
      {!attach && (
        <>
          <Field label="Certified mail number" value={num} onChange={(v) => { setNum(v); setErr(""); }} placeholder="9407 1000 0000 0000 0000 00" mono
            hint="The one mailing with the signed instrument and the printed packet." />
          <Field label="Date sent" type="date" value={on} onChange={(v) => { setOn(v); setErr(""); }}
            hint={rec.party + " has 30 days from this date to accept or reject. If no authenticated response comes, the register records only that."} />
        </>
      )}
      <DocDrop label={attach ? "Certified mail receipt" : "Certified mail receipt (optional)"} value={doc} onChange={(v) => { setDoc(v); setErr(""); }}
        hint={attach ? "Hashed on this device; only the hash is kept. It's added to the record's fingerprints."
          : "Hashed on this device; only the hash is kept. You can attach it later instead."} />
    </EditRow>
  );
}

/** The assignee's delivery receipt: the tracking number on it, the date received and the receipt (only its SHA-256 is kept). */
function ReceiptRow({ rec, knownMail, onSave }) {
  const [editing, setEditing] = useState(false);
  const [num, setNum] = useState("");
  const [on, setOn] = useState(isoToday());
  const [doc, setDoc] = useState(null);
  const [err, setErr] = useState("");
  const value = !rec.receiptRef ? "Not recorded"
    : "Received " + (rec.receivedOn || "") + (rec.receiptMatches === true ? " · tracking number matches the mailing ✓"
      : rec.receiptMatches === false ? " · tracking number differs from the recorded mailing" : "");
  return (
    <EditRow label="Delivery receipt" value={value} canEdit={!rec.receiptRef && !TERMINAL.includes(rec.status)}
      editing={editing} setEditing={(v) => { setEditing(v); setErr(""); if (v && !num && knownMail) setNum(knownMail); }} err={err}
      onConfirm={() => {
        if (!num.trim()) return setErr("Enter the certified mail number on the receipt.");
        if (!on || on > isoToday()) return setErr("Enter the date you received it (not a future date).");
        if (!doc) return setErr("Attach the delivery receipt.");
        onSave({ receiptMail: num.trim(), receivedOn: on, receiptDoc: doc.hash, receiptFile: doc.name }); setEditing(false);
      }}>
      <Field label="Certified mail number on the receipt" value={num} onChange={(v) => { setNum(v); setErr(""); }} placeholder="9407 1000 0000 0000 0000 00" mono />
      <Field label="Date received" type="date" value={on} onChange={(v) => { setOn(v); setErr(""); }} />
      <DocDrop label="Delivery receipt (USPS confirmation or signed return receipt)" value={doc} onChange={(v) => { setDoc(v); setErr(""); }}
        hint="Hashed on this device; only the hash is kept, with the tracking number and date." />
    </EditRow>
  );
}

// ---------------------------------------------------------------- the first-time tour
// A short guided tour of the review screen for a new assignee, offered right after they set up their
// access code. Each tip spotlights one part of the screen ([data-tour="…"]); Esc or "Skip tour" ends it.
const TOUR_SEEN = "assignee-tour-seen";
const tourSeen = () => { try { return localStorage.getItem(TOUR_SEEN) === "1"; } catch { return false; } };
const markTourSeen = () => { try { localStorage.setItem(TOUR_SEEN, "1"); } catch { /* fine without it */ } };

function TourOffer({ onStart, onSkip }) {
  const seen = tourSeen();
  return (
    <div role="dialog" aria-modal="true" aria-label="Tour" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(20,24,30,0.55)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: T.white, borderRadius: 3, maxWidth: 380, width: "100%", padding: "20px 20px 16px", fontFamily: sans, boxShadow: "0 8px 30px rgba(0,0,0,0.25)" }}>
        <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, marginBottom: 6 }}>Your assignment is open</div>
        <p style={{ fontSize: 14, color: T.inkSoft, lineHeight: 1.55, margin: "0 0 16px" }}>
          {seen ? "You've taken the tour on this device before. Skip it, or take it again:"
            : "First assignment here? A quick tour shows what to check, how to record your delivery receipt, and how to accept or reject. It takes about a minute."}
        </p>
        <div className="space-y-3">
          {seen ? <Button onClick={onSkip}>Skip, I've done this before</Button> : <Button onClick={onStart}>Show me around</Button>}
          {seen ? <Button variant="quiet" onClick={onStart}>Show me around</Button> : <Button variant="quiet" onClick={onSkip}>Skip, I've done this before</Button>}
        </div>
      </div>
    </div>
  );
}

function Tour({ steps, onClose }) {
  const [i, setI] = useState(0);
  const [rect, setRect] = useState(null);
  const [tipH, setTipH] = useState(200);
  const tipRef = useRef(null);
  useEffect(() => { if (tipRef.current) setTipH(tipRef.current.offsetHeight); });
  const step = steps[i], last = i === steps.length - 1;
  const next = () => (last ? onClose() : setI(i + 1));
  useEffect(() => {
    const el = step.target ? document.querySelector('[data-tour="' + step.target + '"]') : null;
    if (!el) { setRect(null); return undefined; }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    const update = () => setRect(el.getBoundingClientRect());
    update();
    const t1 = setTimeout(update, 250), t2 = setTimeout(update, 600);
    window.addEventListener("resize", update); window.addEventListener("scroll", update, true);
    return () => { clearTimeout(t1); clearTimeout(t2); window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
  }, [i]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); else if (e.key === "ArrowRight") next(); else if (e.key === "ArrowLeft" && i) setI(i - 1); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const vw = typeof window !== "undefined" ? window.innerWidth : 400, vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const width = Math.min(340, vw - 32), pad = 6;
  let tip;
  if (rect) {
    // Below the spotlight if it fits, else above it; never off screen.
    const room = tipH + pad + 20;
    const top = rect.bottom + room < vh ? rect.bottom + pad + 10 : rect.top - room > 0 ? rect.top - pad - 10 - tipH : vh - tipH - 16;
    tip = { left: Math.max(16, Math.min(rect.left + rect.width / 2 - width / 2, vw - width - 16)), top: Math.max(16, Math.min(top, vh - tipH - 16)) };
  } else tip = { left: (vw - width) / 2, top: Math.max(16, vh / 2 - tipH / 2) };
  return (
    <div role="dialog" aria-modal="true" aria-label={"Tour, step " + (i + 1) + " of " + steps.length} style={{ position: "fixed", inset: 0, zIndex: 1000 }}>
      {rect ? (
        <div style={{ position: "fixed", left: rect.left - pad, top: rect.top - pad, width: rect.width + pad * 2, height: rect.height + pad * 2,
          borderRadius: 4, boxShadow: "0 0 0 9999px rgba(20,24,30,0.55)", outline: "2px solid " + T.paper, transition: "all 0.2s ease", pointerEvents: "none" }} />
      ) : <div style={{ position: "fixed", inset: 0, background: "rgba(20,24,30,0.55)" }} />}
      <div ref={tipRef} style={{ position: "fixed", width, ...tip, background: T.white, borderRadius: 3, padding: "14px 16px 12px", fontFamily: sans,
        boxShadow: "0 8px 30px rgba(0,0,0,0.28)" }}>
        <div style={{ fontSize: 12, color: T.inkSoft, marginBottom: 4 }}>{i + 1} of {steps.length}</div>
        <div style={{ fontFamily: serif, fontSize: 18, color: T.ink, marginBottom: 6 }}>{step.title}</div>
        <div style={{ fontSize: 14, color: T.ink, lineHeight: 1.55 }}>{step.body}</div>
        <div className="flex items-center justify-between mt-3" style={{ gap: 10 }}>
          <button onClick={onClose} style={{ ...linkStyle, background: "none", border: "none", padding: 0, fontSize: 13, color: T.inkSoft, cursor: "pointer" }}>Skip tour</button>
          <div className="flex" style={{ gap: 8 }}>
            {i > 0 && <button onClick={() => setI(i - 1)} style={{ fontFamily: sans, fontSize: 14, padding: "7px 12px", borderRadius: 2, border: "1px solid " + T.rule, background: T.white, color: T.ink, cursor: "pointer" }}>Back</button>}
            <button onClick={next} style={{ fontFamily: sans, fontSize: 14, padding: "7px 14px", borderRadius: 2, border: "1px solid " + T.ink, background: T.ink, color: T.paper, cursor: "pointer" }}>{last ? "Done" : "Next"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DocDrop({ label, value, onChange, hint }) {
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const take = async (f) => {
    if (!f) return;
    setBusy(true);
    try { onChange({ name: f.name, hash: await sha256File(f) }); } finally { setBusy(false); }
  };
  return (
    <div className="mb-4">
      <div style={{ fontSize: 13, color: T.inkSoft, marginBottom: 6, fontFamily: sans }}>{label}</div>
      <label className="block px-3 py-4"
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files?.[0]); }}
        style={{ border: over ? "2px solid " + T.ink : "1px dashed " + T.rule, borderRadius: 2, cursor: "pointer",
          background: over ? T.band : T.white, fontSize: 14, color: T.ink, textAlign: "center", wordBreak: "break-all" }}>
        {busy ? "Hashing…" : value ? value.name : over ? "Drop to hash it" : "Drop the PDF here, or choose it"}
        {value && <span style={{ display: "block", fontSize: 12, color: T.inkSoft, marginTop: 2 }}>
          {shortHash(value.hash)} · drop another file to replace it</span>}
        <input type="file" style={{ display: "none" }} onChange={(e) => take(e.target.files?.[0])} />
      </label>
      {hint && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4, lineHeight: 1.5 }}>{hint}</div>}
    </div>
  );
}

function Note({ children, kind = "quiet" }) {
  const skin = kind === "warn"
    ? { background: "#F7E9E8", borderLeft: "3px solid " + T.red }
    : kind === "caution"
    ? { background: "#F2EAD3", borderLeft: "3px solid " + T.amber }
    : { background: T.wash };
  return (
    <div className="px-3 py-3" style={{ ...skin, borderRadius: 2, fontSize: 13, color: T.ink, lineHeight: 1.6 }}>
      {children}
    </div>
  );
}

/* ---------------- verify, read from the register ---------------- */

const ORIGIN_SAY = { Issuer: "Issued directly by the issuer", AssignOut: "Assigned out from an earlier record",
  Replacement: "Replaces an earlier record", LedgerTransfer: "Units sent on a public ledger from an earlier record's wallet" };
const linkStyle = { color: T.ink, textDecoration: "underline", textUnderlineOffset: 2 };
// "DeliveryReceiptRecorded" → "Delivery receipt recorded"
const NFT_SAY = { NFTMinted: "NFT minted on ", NFTBurned: "NFT burned on ", NFTOffered: "NFT offered to the assignee's wallet on ",
  NFTAccepted: "NFT accepted into the assignee's wallet on ", NFTTransferred: "NFT sent on by its holder on " };
// NFT events name their ledger in the reference ("Stellar …"); older ones were all on the XRP Ledger.
const UNITS_SAY = { UnitsIssued: "Units issued on the ledger", UnitsTakenBack: "Units taken back on the ledger", UnitsSent: "Units sent from the holder's wallet",
  AssignedOnLedger: "Received as units on the ledger", UnitsReturned: "Units sent back to the registry", TokenCreated: "The bond's token was made" };
const NFT_LEDGER_SAY = { NFTLedgerChangeRequested: "Asked to move the NFT to another ledger", NFTLedgerChangeApproved: "The issuer approved moving the NFT",
  NFTLedgerChangeDeclined: "The issuer declined moving the NFT", NFTLedgerChangeWithdrawn: "Withdrew the request to move the NFT" };
const sayEvent = (ev, ref) => UNITS_SAY[ev] ? UNITS_SAY[ev] : NFT_LEDGER_SAY[ev] ? NFT_LEDGER_SAY[ev] + (ref && ref !== "—" ? " (" + ref.replace(/ —$/, "") + ")" : "") : NFT_SAY[ev] ? NFT_SAY[ev] + (/^Stellar /.test(ref || "") ? "Stellar" : "the XRP Ledger") : String(ev || "").replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase())
  .replace(/ (\w)/g, (m) => m.toLowerCase()).replace(/ ucc/g, " UCC");

// The ledgers' names, as the apps show them.
const ledgerName = (info, l) => (info?.ledgers?.[l]?.name || "XRP Ledger") + (info?.ledgers?.[l]?.network === "mainnet" ? "" : " testnet");
const short = (v) => (v && v.length > 16 ? v.slice(0, 8) + "…" + v.slice(-6) : v || "");
const nftText = (n) => (n.ledger === "stellar" ? n.code : short(n.nftId));

// A record's or bond's NFTs (a bond has one on each ledger), as the verify page shows them.
function nftRows(nfts, ledger, ref, amountNow) {
  if (!ledger) return [];
  if (ledger.model === "units") return (nfts || []).filter((x) => x.ref === ref && (x.kind === "bond" ? x.tokenId : x.units > 0)).map((n) => n.kind === "bond"
    ? [ledgerName(ledger, n.ledger) + " token", <span key={n.ledger}><a href={n.url} target="_blank" rel="noreferrer" style={linkStyle}>{short(n.tokenId)}</a>
      {" · " + Number(n.outstanding || 0).toLocaleString("en-US") + " units outstanding"}</span>]
    : ["Units on " + ledgerName(ledger, n.ledger), <span key={n.ledger + n.address}>{Number(n.units).toLocaleString("en-US") + " · "}
      {n.heldByRegistry ? "held by the registry for the holder" : <a href={n.url} target="_blank" rel="noreferrer" style={linkStyle}>{short(n.address)}</a>}</span>]);
  return (nfts || []).filter((x) => x.ref === ref && x.nftId).map((n) => {
    const where = n.heldByRegistry ? (n.offerTo ? "held by the registry, offered to the assignee's wallet" : "held by the registry")
      : "held by " + short(n.owner);
    return [(n.ledger === "stellar" ? "Stellar token" : "XRP Ledger NFT") + (ledger.ledgers?.[n.ledger || "xrpl"]?.network === "mainnet" ? "" : " (testnet)"),
      <span key={n.ledger}><a href={n.url} target="_blank" rel="noreferrer" style={linkStyle}>{nftText(n)}</a>
      {" · for " + usd(n.units) + (amountNow != null && Number(amountNow) !== n.units ? " (being re-issued)" : "") + " · " + where}
      {n.anchor && n.txUrl && <>{" · "}<a href={n.txUrl} target="_blank" rel="noreferrer" style={linkStyle}>document fingerprints on the ledger</a></>}</span>];
  });
}

/* ---------------- the assignee's NFT, on the ledger chosen for it ---------------- */

/* ---------------- the holder's units, on the ledger chosen for them ---------------- */

function HolderUnits({ rec, nfts, ledger, token, flash }) {
  const held = (nfts || []).filter((x) => x.ref === rec.id && x.kind === "record" && x.units > 0);
  // Signed by the issuer: units reach the wallet once the issuer approves sending them, in Xaman.
  const byIssuer = ledger.signer === "issuer";
  const waitingGive = (nfts || []).flatMap((x) => (x.ref === rec.id && x.kind === "record" ? x.waiting || [] : [])).find((w) => w.kind === "give");
  const [me, setMe] = useState(null);
  const [wallet, setWallet] = useState("");
  const [choice, setChoice] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [addReq, setAddReq] = useState(null);
  const load = () => api.holderNftRequest(token).then(setMe).catch(() => {});
  useEffect(() => { load(); }, [token, rec.id]);
  const on = Object.keys(ledger.ledgers || {});
  const at = me?.ledger || held[0]?.ledger || ledger.default || "xrpl";
  const pick = choice || at;
  const bondToken = (nfts || []).find((x) => x.ref === rec.bond && x.kind === "bond" && x.ledger === at);
  const inWallet = held.some((h) => !h.heldByRegistry);
  const say = { xrpl: ["XRP wallet address", "r…"], stellar: ["Stellar wallet address", "G…"], hedera: ["Hedera account", "0.0.…"] };
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.holderNftWallet(token, wallet.trim(), pick);
      setEditing(false); setChoice(""); load();
      flash(r.pending ? "Sent. The issuer approves the move to " + ledgerName(ledger, pick) + " before it happens."
        : inWallet ? "Saved. The registry takes the units back from your old wallet and sends them to the new one within a minute or two."
        : "Saved. The units go to that wallet once it has added the token.");
    } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="mt-6" data-testid="holder-units">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>Your units on {at === "xrpl" ? "the " : ""}{ledgerName(ledger, at)}</div>
      <p style={{ fontSize: 13, color: T.inkSoft, lineHeight: 1.6, marginBottom: 10 }}>
        One unit is one dollar of your assignment. Once they're in your wallet they're yours to hold or send to anyone: the register records each transfer as a new assignment.
      </p>
      <Rows data={[
        ...(held.length ? held.map((h) => ["Units", Number(h.units).toLocaleString("en-US") + (h.heldByRegistry ? ", held for you by the registry" : ", in " + short(h.address))])
          : [["Units", byIssuer && rec.status === "Accepted" ? (waitingGive ? Number(waitingGive.units).toLocaleString("en-US") + " on their way to " + short(waitingGive.address) + ", waiting for the issuer's approval"
            : "Not on the ledger yet: the issuer sends them to your wallet") : "Issued once your assignment takes effect"]]),
        (me?.connected || me?.wallet) && ["Your wallet", me.connected || me.wallet],
        bondToken && ["Token", <a href={bondToken.url} target="_blank" rel="noreferrer" style={linkStyle}>{short(bondToken.tokenId)}</a>],
      ]} />
      {byIssuer && waitingGive && rec.status === "Accepted" && (
        <div className="mt-3" data-testid="units-waiting" style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>
          Your wallet has the token. The issuer approves each transaction on the ledger in Xaman; your units arrive once they approve sending them.
        </div>)}
      {(me?.wallet || me?.connected) && (byIssuer ? !held.length && !waitingGive : held.some((h) => h.heldByRegistry)) && rec.status === "Accepted" && at === "xrpl" && (
        <div className="mt-3" data-testid="add-token">
          <div style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>
            Your units go to {short(me.connected || me.wallet)} once it has added the bond's token. Add it in Xaman with one approval; {byIssuer ? "the issuer then approves sending your units." : "the registry sends the units within a minute or two."}
          </div>
          {ledger.xaman !== false && !addReq && (
            <div className="mt-2"><Button disabled={busy} onClick={async () => {
              setBusy(true);
              try { setAddReq(await api.holderAddToken(token)); } catch (e) { flash(e.message); } finally { setBusy(false); }
            }}>{busy ? "Opening Xaman…" : "Add the token in Xaman"}</Button></div>)}
          {addReq && (
            <XamanRequest req={addReq} token={token} title="Add the token in Xaman" check={(uuid) => api.holderAddTokenCheck(token, uuid)}
              onSigned={() => { setAddReq(null); flash(byIssuer ? "Added. Your units are sent once the issuer approves it." : "Added. The registry sends your units to your wallet within a minute or two."); setTimeout(load, 4000); }}
              onCancel={() => setAddReq(null)}>
              Approve it in Xaman from {short(me.connected || me.wallet)}. It adds the token for {rec.bond} to your wallet so your units can be sent there; it moves nothing out of it.
            </XamanRequest>)}
          <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8, lineHeight: 1.5, wordBreak: "break-all" }}>In another XRPL wallet: {bondToken?.optIn}</div>
        </div>)}
      {(me?.wallet || me?.connected) && held.some((h) => h.heldByRegistry) && rec.status === "Accepted" && at !== "xrpl" && (
        <div className="mt-3" style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>Waiting for your wallet to add the token. {bondToken?.optIn}</div>)}
      {me?.request && (
        <div className="mt-3" style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>
          You asked to move them to {ledgerName(ledger, me.request.ledger)}. They move once the issuer approves.{" "}
          <button style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", cursor: "pointer", padding: 0 }}
            onClick={async () => { try { await api.holderNftRequest(token, true); load(); flash("Withdrawn."); } catch (e) { flash(e.message); } }}>Withdraw</button>
        </div>)}
      {me && !me.connected && <div className="mt-3" style={{ fontSize: 13, color: T.ink }}>Connect your wallet above to receive them.</div>}
    </div>
  );
}

/** A request waiting in Xaman: its QR code and link, checked every couple of seconds until it's answered. */
function XamanRequest({ req, token, title, children, onSigned, onCancel, check }) {
  const [state, setState] = useState("pending");
  const [err, setErr] = useState("");
  useEffect(() => {
    let stop = false, t;
    const tick = async () => {
      if (stop) return;
      try {
        const r = await (check ? check(req.uuid) : api.holderXamanCheck(token, req.uuid));
        if (stop) return;
        if (r.state === "signed") { stop = true; return onSigned(req.uuid, r.account); }
        if (r.state !== "pending") { stop = true; return setState(r.state); }
        setErr("");
      } catch (e) { setErr(e.message); }
      t = setTimeout(tick, 2000);
    };
    t = setTimeout(tick, 1500);
    return () => { stop = true; clearTimeout(t); };
  }, [req.uuid]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div role="dialog" aria-modal="true" aria-label={title} data-testid="xaman-request" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(20,24,30,0.55)",
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: T.white, borderRadius: 3, maxWidth: 400, width: "100%", padding: "20px 20px 16px", fontFamily: sans, boxShadow: "0 8px 30px rgba(0,0,0,0.25)" }}>
        <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, marginBottom: 6 }}>{title}</div>
        <div style={{ fontSize: 14, color: T.inkSoft, lineHeight: 1.55, marginBottom: 12 }}>{children}</div>
        {state === "pending" ? (
          <div className="flex gap-4 items-center flex-wrap">
            {req.qr && <img src={req.qr} alt="Scan with Xaman" width={150} height={150} />}
            <div style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>Scan this with Xaman, or <a href={req.link} target="_blank" rel="noreferrer" style={linkStyle}>open the request</a> on this device.
              <div style={{ color: T.inkSoft, marginTop: 4 }}>Waiting for you to approve it…</div></div>
          </div>
        ) : (
          <div style={{ fontSize: 14, color: T.red, lineHeight: 1.55 }}>The request was {state}. Nothing was changed.</div>
        )}
        {err && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8 }}>{err}</div>}
        <div className="mt-4"><Button variant="quiet" onClick={onCancel}>{state === "pending" ? "Cancel" : "Close"}</Button></div>
      </div>
    </div>
  );
}

/**
 * The assignee's wallet. Connecting one (in Xaman, which proves it's theirs) is where their units or NFT
 * go; from then on every action on the assignment is approved in Xaman from it, so the printed access
 * code alone only opens the page. Replacing it takes the current wallet's approval.
 */
function HolderWallet({ token, lender, flash, units, onChange }) {
  const [me, setMe] = useState(null);
  const [req, setReq] = useState(null); // { kind: "connect" | "replace", uuid, link, qr, current? , first? }
  const [busy, setBusy] = useState(false);
  const load = () => api.holderMine(token).then(setMe).catch(() => {});
  useEffect(() => { load(); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!me) return null;
  const start = async () => {
    setBusy(true);
    try { setReq({ kind: "connect", ...(await api.holderWalletStart(token)) }); } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  const finish = async (uuid, approval) => {
    try {
      const r = await api.holderWalletFinish(token, uuid, approval);
      if (r.needsApproval) return setReq({ kind: "replace", first: uuid, ...r.needsApproval });
      setReq(null); await load(); if (onChange) await onChange();
      flash(r.replaced ? "Wallet replaced: " + r.wallet + "." : "Wallet connected: " + r.wallet + ". From now on you approve your actions here in Xaman.");
    } catch (e) { setReq(null); flash(e.message); }
  };
  const what = lender ? "the pledge" : "this assignment";
  return (
    <div className="mt-6" data-testid="holder-wallet">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>Your wallet</div>
      {me.wallet ? (
        <>
          <Rows data={[["XRP Ledger wallet", <span style={{ fontVariantNumeric: "tabular-nums", wordBreak: "break-all" }}>{me.wallet}</span>]]} />
          <p style={{ fontSize: 13, color: T.inkSoft, lineHeight: 1.6, margin: "8px 0 0" }}>
            You approve every action on {what} in Xaman, from this wallet. The access code on your letter only opens this page.
          </p>
          {me.xaman && <div className="mt-2"><button style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", cursor: "pointer", padding: 0 }}
            disabled={busy} onClick={start}>Use a different wallet</button></div>}
        </>
      ) : (
        <>
          <p style={{ fontSize: 13, color: T.inkSoft, lineHeight: 1.6, margin: "0 0 10px" }}>
            {units ? "Connect your XRP Ledger wallet to receive your " + (units === "units" ? "units" : "NFT") + ". " : ""}
            Until you do, the access code on your letter opens {what} and confirms your actions. Once a wallet is connected,
            you approve each action in Xaman from it, so the letter alone can't change anything.
          </p>
          {me.xaman ? <Button disabled={busy} onClick={start}>{busy ? "Opening Xaman…" : "Connect your wallet with Xaman"}</Button>
            : <div style={{ fontSize: 13, color: T.inkSoft }}>Connecting a wallet isn't available on this site yet.</div>}
        </>
      )}
      {req && (
        <XamanRequest req={req} token={token} title={req.kind === "replace" ? "Approve in your current wallet" : "Connect your wallet"}
          onSigned={(uuid) => (req.kind === "replace" ? finish(req.first, uuid) : finish(uuid))} onCancel={() => setReq(null)}>
          {req.kind === "replace"
            ? <>Approve the change from the wallet connected now, <span style={{ wordBreak: "break-all" }}>{req.current}</span>.</>
            : <>Sign in with the wallet you want to use. Nothing is sent or charged.</>}
        </XamanRequest>
      )}
    </div>
  );
}

/** An assign-out's mailing came back, or was never delivered: roll it back with the address to use next. */
function MailingBack({ rec, onSave }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("returned");
  const [on, setOn] = useState(new Date().toISOString().slice(0, 10));
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const linkCss = { fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", cursor: "pointer", padding: 0 };
  if (!open) return <div className="mt-2"><button style={linkCss} onClick={() => setOpen(true)}>The mailing came back or wasn't delivered</button></div>;
  return (
    <div className="mt-3" data-testid="mailing-back">
      <div style={{ fontSize: 13, color: T.ink, lineHeight: 1.55, marginBottom: 8 }}>
        The mailing stays on the record as returned and you can mail it again: print the packet with the new address and record the new mailing.
        The access code stays the same.
      </div>
      <div className="flex gap-4 flex-wrap mb-2" style={{ fontSize: 14, color: T.ink }}>
        {[["returned", "Returned to sender"], ["undelivered", "Not delivered"]].map(([k, l]) => (
          <label key={k} className="flex items-center gap-2" style={{ cursor: "pointer" }}>
            <input type="radio" name={"mb-" + rec.id} checked={reason === k} onChange={() => setReason(k)} />{l}
          </label>))}
      </div>
      <Field label="Date it came back" type="date" value={on} onChange={setOn} />
      <Field label={"Address to mail " + rec.party + " next"} value={address} onChange={setAddress} placeholder="Street, city, state, ZIP" />
      <Field label="Note (optional)" value={note} onChange={setNote} />
      {err && <p style={{ color: T.red, fontSize: 13, margin: "0 0 8px" }}>{err}</p>}
      <div className="flex gap-3">
        <Button disabled={busy || !on || !address.trim()} onClick={async () => {
          setBusy(true); setErr("");
          try { await onSave({ reason, returnedOn: on, address: address.trim(), note: note.trim() }); setOpen(false); }
          catch (e) { setErr(e.message); } finally { setBusy(false); }
        }}>{busy ? "Saving…" : "Roll back the mailing"}</Button>
        <Button variant="quiet" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}

const WALLET_SAY = { xrpl: { label: "XRP wallet", ph: "r…" }, stellar: { label: "Stellar wallet", ph: "G…" } };

function HolderNft({ rec, nfts, ledger, token, flash }) {
  const mine = (nfts || []).filter((x) => x.ref === rec.id && x.nftId);
  const n = mine[0];
  const [wallet, setWallet] = useState("");
  const [choice, setChoice] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [xaman, setXaman] = useState(null);
  const [request, setRequest] = useState(null);
  useEffect(() => {
    if (!ledger) return;
    api.holderNftRequest(token).then((r) => setRequest(r.request)).catch(() => {});
  }, [token, rec.id, !!ledger]);
  if (!ledger) return null;
  const on = Object.keys(ledger.ledgers || { xrpl: 1 });
  const at = n?.ledger || ledger.default || "xrpl";
  const pick = choice || at;
  const inEffect = !["Issued", "AwaitingCredential", "CredentialRequested", "Redeemed", "Superseded", "Cancelled", "Rejected"].includes(rec.status);
  const forYou = n?.offerId && n.heldByRegistry;
  const yours = n?.nftId && !n.heldByRegistry;
  const save = async (w, l) => {
    setBusy(true);
    try {
      const r = await api.holderNftWallet(token, w, l);
      setEditing(false); setChoice("");
      if (r.pending) setRequest(r.pending);
      flash(r.pending ? "Sent. The issuer approves the move to " + ledgerName(ledger, l) + " before it happens."
        : w ? "Saved. The NFT is offered to that wallet within a minute or two." : "Removed. The registry holds the NFT for you.");
    } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  const accept = async () => {
    setBusy(true);
    try { setXaman(await api.holderNftAccept(token)); } catch (e) { flash(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="mt-6" data-testid="holder-nft">
      <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>Your NFT on {at === "xrpl" ? "the " : ""}{ledgerName(ledger, at)}</div>
      <p style={{ fontSize: 13, color: T.inkSoft, lineHeight: 1.6, marginBottom: 10 }}>
        Public proof of this assignment. It's optional and gives no rights of its own: your assignment is the record on the register.
      </p>
      <Rows data={[
        ["NFT", n?.nftId ? <a href={n.url} target="_blank" rel="noreferrer" style={linkStyle}>{nftText(n)}</a>
          : inEffect ? "Being issued" : "Issued once your assignment takes effect"],
        n?.nftId && ["For", usd(n.units)],
        n?.nftId && ["Where it is", yours ? "In wallet " + short(n.owner) + (n.locked ? " (it stays there: only the registry moves it)" : "")
          : forYou ? "Offered to your wallet " + short(n.offerTo) + ", waiting for you to accept" : "Held for you by the registry"],
      ]} />
      {forYou && n.ledger === "xrpl" && (
        <div className="mt-3">
          {ledger.xaman !== false && <Button disabled={busy} onClick={accept}>{busy ? "Opening Xaman…" : "Accept it with Xaman"}</Button>}
          {xaman && (
            <div className="mt-3 flex gap-4 items-center flex-wrap">
              <img src={xaman.qrPng} alt="Scan with Xaman" width={150} height={150} />
              <div style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>Scan this with Xaman, or <a href={xaman.link} target="_blank" rel="noreferrer" style={linkStyle}>open the request</a> on this device.<br />The NFT shows here once the ledger has it.</div>
            </div>
          )}
          <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8, lineHeight: 1.5, wordBreak: "break-all" }}>
            In another XRPL wallet, accept the NFT offer <span style={{ fontVariantNumeric: "tabular-nums", color: T.ink }}>{n.offerId}</span>.
          </div>
        </div>
      )}
      {forYou && n.ledger === "stellar" && (
        <div className="mt-3" style={{ fontSize: 13, color: T.ink, lineHeight: 1.6, wordBreak: "break-all" }}>
          It's waiting in your Stellar wallet as a claimable balance: open the wallet (LOBSTR, for one, lists it under pending payments) and claim it.
          The wallet adds the token {n.code} as it claims it.
          <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 6 }}>Claimable balance <span style={{ color: T.ink }}>{n.offerId}</span></div>
        </div>
      )}
      {request && (
        <div className="mt-3" data-testid="holder-nft-request" style={{ fontSize: 13, color: T.ink, lineHeight: 1.6 }}>
          You asked to move it to {ledgerName(ledger, request.ledger)}{request.wallet ? ", to wallet " + short(request.wallet) : ""}. It moves once the issuer approves.{" "}
          <button style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", cursor: "pointer", padding: 0 }}
            onClick={async () => { try { setRequest((await api.holderNftRequest(token, true)).request); flash("Withdrawn."); } catch (e) { flash(e.message); } }}>Withdraw</button>
        </div>
      )}
      <div className="mt-3">
        {!editing ? (
          <button style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", textUnderlineOffset: 2, cursor: "pointer", padding: 0 }}
            onClick={() => { setWallet(n?.offerTo || (yours ? n.owner : "")); setChoice(at); setEditing(true); }}>
            {forYou || yours ? "Use a different wallet" : "Receive it in your own wallet"}</button>
        ) : (
          <div>
            {on.length > 1 && (
              <div className="mb-3">
                <div style={{ fontSize: 13, color: T.ink, marginBottom: 4 }}>Ledger</div>
                <div className="flex gap-4 flex-wrap">
                  {on.map((l) => (
                    <label key={l} className="flex items-center gap-2" style={{ fontSize: 14, color: T.ink, cursor: "pointer" }}>
                      <input type="radio" name="nft-ledger" checked={pick === l} onChange={() => { setChoice(l); if (l !== at) setWallet(""); }} />
                      {ledgerName(ledger, l)}
                    </label>
                  ))}
                </div>
                {pick !== at && <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 4 }}>The issuer approves a move first. Then your NFT on {ledgerName(ledger, at)} is burned and a new one is issued on {ledgerName(ledger, pick)}.</div>}
              </div>
            )}
            <Field label={"Your " + (WALLET_SAY[pick] || WALLET_SAY.xrpl).label + " address" + (pick !== at ? " (optional)" : "")} value={wallet} onChange={setWallet}
              placeholder={(WALLET_SAY[pick] || WALLET_SAY.xrpl).ph} mono />
            <div className="flex gap-3">
              <Button disabled={busy || (!wallet.trim() && pick === at)} onClick={() => save(wallet.trim(), pick)}>{busy ? "Saving…" : "Save"}</Button>
              <Button variant="quiet" onClick={() => { setEditing(false); setChoice(""); }}>Cancel</Button>
            </div>
            {(forYou || yours) && pick === at && <div className="mt-2"><button style={{ fontSize: 13, color: T.inkSoft, background: "none", border: "none", textDecoration: "underline", cursor: "pointer", padding: 0 }}
              onClick={() => save("", at)}>Let the registry hold it instead</button></div>}
          </div>
        )}
      </div>
    </div>
  );
}

function VerifyRegister({ reg, bonds = [], events = [], issuerOf, nfts = [], nftLedger = null }) {
  const start = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("id") || "" : "";
  const [q, setQ] = useState(start);
  const [err, setErr] = useState("");
  const [res, setRes] = useState(null); // { kind: "record" | "bond", id }
  const [doc, setDoc] = useState(null);

  async function check(value = q) {
    const id = String(value).trim().toUpperCase();
    if (!id) return;
    setErr(""); setRes(null); setDoc(null);
    if (/^EX-/.test(id)) {
      try { setRes({ kind: "extract", id, ex: await api.extractConfirm(id) }); }
      catch { setErr("The register made no extract numbered " + id + ". Check the number printed at the top of the extract."); }
      return;
    }
    if (reg.some((a) => a.id.toUpperCase() === id)) setRes({ kind: "record", id });
    else if (bonds.some((x) => x.id.toUpperCase() === id)) setRes({ kind: "bond", id });
    else setErr("Nothing with the ID " + id + " is on the register. Check the ID on your paperwork.");
  }
  useEffect(() => { if (start && reg.length) check(start); }, [reg.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const r = res?.kind === "record" ? reg.find((a) => a.id.toUpperCase() === res.id) : null;
  const rb = res?.kind === "bond" ? bonds.find((x) => x.id.toUpperCase() === res.id) : r ? bonds.find((x) => x.id === r.bond) : null;
  const b = rb && (() => {
    const prior = (rb.prior || []).filter((p) => !p.reversed).reduce((t, p) => t + Number(p.units), 0);
    const redeemed = Number(rb.redeemed || 0), unassigned = Number(rb.unassigned), total = Number(rb.total);
    const live = reg.filter((a) => a.bond === rb.id && !["Redeemed", "Superseded", "Cancelled", "Rejected"].includes(a.status))
      .reduce((t, a) => t + Number(a.units), 0);
    return { id: rb.id, total, prior, redeemed, unassigned, live, reconciled: prior + redeemed + unassigned + live === total, instrumentHash: rb.instrumentHash };
  })();
  const target = r ? r.docHash : b?.instrumentHash;
  const match = doc && target ? doc.hash.toLowerCase() === target.toLowerCase() : null;
  const hist = r ? events.filter((e) => e.id === r.id) : [];

  return (
    <div>
      <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Verify an assignment</h1>
      <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 22px", maxWidth: "62ch" }}>
        Enter an assignment ID, a bond ID or a certified extract number (EX-…) from your paperwork to see how it stands on the register,
        and check your copy of the signed instrument. No names or contact details are shown here.
        Public notice of each assignment is its UCC filing with the state.
      </p>

      <Field label="Assignment, bond or extract number" value={q} onChange={(v) => { setQ(v); setErr(""); }} placeholder="KJPII-0001-BD-A00001" mono />
      <Button disabled={!q.trim()} onClick={() => check()}>Check the register</Button>

      {err && <div className="mt-4"><Note kind="warn">{err}</Note></div>}

      {res?.kind === "extract" && (
        <div className="mt-6" data-testid="extract-confirmed">
          <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, fontVariantNumeric: "tabular-nums", marginBottom: 8 }}>{res.ex.id}</div>
          <p style={{ fontSize: 15, color: T.ink, lineHeight: 1.6, marginBottom: 14 }}>
            The register made this extract. A printed copy is genuine only if the contents SHA-256 on it is exactly the one below.
          </p>
          <Rows data={[
            ["Record", res.ex.record],
            ["Made", new Date(res.ex.madeAt).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")],
            ["Made for", res.ex.madeBy],
            ["Contents SHA-256", res.ex.digest],
          ]} />
        </div>
      )}

      {r && (
        <div className="mt-6">
          <div className="flex items-center gap-3 mb-2 flex-wrap">
            <div style={{ fontFamily: serif, fontSize: 21, color: T.ink, fontVariantNumeric: "tabular-nums" }}>{r.id}</div>
            <Chip s={r.status} />
          </div>
          <p style={{ fontSize: 15, color: T.ink, lineHeight: 1.6, marginBottom: 14 }}>
            {r.status === "Redeemed" ? "This record was redeemed. " + usd(r.units) + " was paid out and retired."
              : r.status === "Superseded" ? "This record is closed. Its amount moved to another record."
              : r.status === "Cancelled" ? "This assign-out was cancelled. Its amount went back to the assignor."
              : r.status === "Rejected" ? "The assignee rejected this assignment. Its amount went back " + (r.origin === "AssignOut" ? "to the assignor's record." : "to the bond.")
              : "This record holds " + usd(r.units) + " of bond " + r.bond + "."}
          </p>
          <Rows data={[
            ["Amount", usd(r.units)],
            ["Status", LABEL[r.status] || r.status],
            ["Bond", r.bond],
            ["Issuer", issuerOf(r)],
            ["How it began", ORIGIN_SAY[r.origin] || r.origin],
            r.parent && ["From record", r.parent],
            ["UCC-3 filing", r.filingNumber || (r.filingRef ? "Recorded" : "Not recorded")],
            ["Certified mailing", r.deliveryRef ? "Recorded" + (r.mailedOn ? ", sent " + r.mailedOn : "") + " (the tracking number is shown only to the assignee)" : "Not recorded"],
            ["Delivery receipt", r.receiptRef ? "Recorded by the assignee" + (r.receivedOn ? ", received " + r.receivedOn : "")
              + (r.receiptMatches === true ? " · its tracking number matches the recorded mailing ✓" : r.receiptMatches === false ? " · its tracking number differs from the recorded mailing" : "") : "Not recorded"],
            r.noResponseAsOf && ["Response", "Offered; no authenticated response within the response period (recorded " + r.noResponseAsOf + ")"],
            ["Signed instrument fingerprint", shortHash(r.docHash)],
            ...nftRows(nfts, nftLedger, r.id, r.units),
          ]} />
        </div>
      )}

      {b && (
        <div className="mt-6">
          <div style={{ fontFamily: serif, fontSize: r ? 17 : 21, color: T.ink, marginBottom: 8 }}>{r ? "The bond it belongs to" : "Bond " + b.id}</div>
          <Rows data={[
            ["Bond", b.id],
            ["Total", usd(b.total)],
            ["Held in assignments", usd(b.live)],
            ["Prior instruments", usd(b.prior)],
            ["Redeemed and retired", usd(b.redeemed)],
            ["Left to assign", usd(b.unassigned)],
            ["Adds up to the total", b.reconciled ? "Yes ✓" : "No"],
            !r && ["Bond instrument fingerprint", shortHash(b.instrumentHash)],
            ...(r ? [] : nftRows(nfts, nftLedger, b.id)),
          ]} />
        </div>
      )}

      {(r || b) && (
        <div className="mt-6">
          <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 6 }}>
            {r ? "Check your copy of the assignment" : "Check a copy of the bond instrument"}
          </div>
          <p style={{ fontSize: 14, color: T.inkSoft, lineHeight: 1.6, marginBottom: 10 }}>
            Your browser fingerprints the file on this device and compares it with the one on record.
            Nothing is uploaded.
          </p>
          <DocDrop label="Signed PDF" value={doc} onChange={setDoc} />
          {match === true && <Note>Match. Your copy is exactly the document on record.</Note>}
          {match === false && <Note kind="warn">No match. This file isn't the document on record: it may be a different version, a scan, or an altered copy.</Note>}
        </div>
      )}

      {r && (
        <div className="mt-6">
          <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, marginBottom: 8 }}>History</div>
          <div style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
            {hist.length === 0 && <div className="px-3 py-2" style={{ fontSize: 14, color: T.inkSoft }}>No events recorded.</div>}
            {hist.map((e, i) => (
              <div key={e.eid || i} className="flex justify-between gap-3 px-3 py-2"
                style={{ background: i % 2 ? T.band : T.white, borderTop: i ? "1px solid " + T.rule : "none", fontSize: 14 }}>
                <span style={{ color: T.ink }}>{sayEvent(e.ev, e.ref)}</span>
                <span style={{ color: T.inkSoft, fontSize: 13, whiteSpace: "nowrap" }}>{e.t}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- app ---------------- */

// What the Canton screens borrow from this page's look.
const cantonUi = { T, serif, sans, Button, Field, Rows, Note };
const cantonLink = { color: T.ink, textDecoration: "underline", textUnderlineOffset: 2, background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 13 };

export default function HolderPortal() {
  // The signed-in record's session. The server says what each save does; once a wallet is connected,
  // the assignee approves it in Xaman (older passkey-secured records sign on their device).
  const session = useRef(null);
  // Canton (pilot): the record's standing there, when the registry runs with it switched on.
  const [canton, setCanton] = useState(null);
  const loadCanton = async () => {
    const s = session.current;
    if (!s) return null;
    const st = await api.canton("status", { token: s.token }).catch(() => null);
    setCanton(st);
    return st;
  };
  // Where to go once signed in with a passkey: first the Canton keys, if they aren't set up yet.
  const afterPasskey = async (rec) => {
    const st = await loadCanton();
    if (st?.enabled && st.onCanton && !st.party) return setView("cantonSetup");
    if (session.current?.lender) { setView("lender"); if (st?.enabled && st.party && st.toSign?.length) runCanton(); return; }
    setView(rec.status === "Issued" ? "claim" : "position");
    if (st?.enabled && st.party && st.toSign?.length) runCanton();
  };
  // Acts the register has and Canton doesn't, signed one by one with this browser's key: each is
  // checked against its hash here and shown to the assignee first (cantonAsk), never signed blind.
  const [cantonAsk, setCantonAsk] = useState(null); // { question, resolve }
  const ask = (question) => new Promise((resolve) => setCantonAsk({ question, resolve }));
  const runCanton = (opts) => {
    const s = session.current;
    if (!s) return;
    signWaiting(s.id, s.token, ask, opts).then((r) => {
      loadCanton();
      if (r.noKey) flash("Saved in the register. To sign it on Canton too, add this browser with your recovery code.");
      else if (r.declined) flash("Not signed on Canton yet. You can sign it from your assignment whenever you're ready.");
      else if (r.signed) flash(r.signed === 1 ? "Signed on Canton with your key." : "Signed " + r.signed + " changes on Canton with your key.");
    }).catch((e) => { loadCanton(); flash("Canton: " + e.message); });
  };
  const [myMail, setMyMail] = useState(null); // the signed-in record's certified mail number(s)
  // The readable numbers behind the register's hashes: the UCC-3 filing number is public; the
  // certified mail number only for the record's own signed-in holder.
  const filingSay = (a) => a.filingNumber ? a.filingNumber + (a.filedBy ? " · filed by " + a.filedBy : "")
    : a.filingRef ? "Filed (number not on the register)" : "Not yet filed";
  const mailSay = (a) => {
    const m = myMail && myMail.id === a.id ? myMail : null;
    if (!a.deliveryRef) return "Not yet mailed";
    if (!m) return "Recorded";
    const nums = [...new Set([m.instrumentMail, m.passkeyMail].filter(Boolean))];
    return nums.length ? nums.join(" · ") + (nums.length === 1 && a.origin !== "AssignOut" ? " (instrument and access code)" : "") : "Recorded";
  };
  const [signing, setSigning] = useState(false);
  const [approving, setApproving] = useState(null); // { req, resolve, reject } while a save waits on Xaman
  const beforeCommit = async (body) => {
    const s = session.current;
    if (!s) return null; // only an access request goes without a session
    const { sign } = await api.holderPrepare({ ...body, token: s.token });
    if (!sign.length) return { token: s.token };
    // A connected wallet approves the save in Xaman.
    if (sign.some((x) => x.wallet)) {
      const what = [...new Set(sign.map((x) => x.fn.replace(/([A-Z])/g, " $1").toLowerCase()))].join(", ");
      const req = await api.holderApprove(s.token, sign.map((x) => x.challenge), what);
      const uuid = await new Promise((resolve, reject) => setApproving({ req, resolve, reject, what }));
      return { token: s.token, approval: uuid };
    }
    setSigning(true);
    try {
      const assertions = [];
      for (const x of sign) assertions.push(await signWithDevice({ challenge: x.challenge, credId: x.credId, rpId: s.rpId }));
      return { token: s.token, assertions };
    } finally { setSigning(false); }
  };
  const { reg, setReg, bonds, events, setEvents, ready, error, reload, issuers, responseDays, stale, nfts, nftLedger } =
    useRegistry({ onNotice: (m) => flash(m), beforeCommit });
  // Every approved issuer shares this registry; each record names its issuer.
  const issuerOf = (rec) => {
    const b = bonds.find((x) => x.id === rec?.bond);
    return issuers.find((i) => i.id === b?.issuerId)?.legalName || "—";
  };
  const ucc1Of = (rec) => {
    const u = bonds.find((x) => x.id === rec?.bond)?.ucc1;
    return u?.number ? u.number + " · " + u.office + " · " + u.date : "—";
  };
  const pct = (u, bondId) => {
    const b = bonds.find((x) => x.id === bondId);
    return b ? ((u / b.total) * 100).toFixed(6) + "%" : "—";
  };
  const [tab, setTab] = useState(() => {
    // The front page links straight to a tab: /assignee#verify.
    const h = typeof window !== "undefined" ? window.location.hash.slice(1) : "";
    return h === "verify" ? "verify" : "access";
  });
  const [view, setView] = useState(null);
  const [openId, setOpenId] = useState(null);
  useEffect(() => {
    const onHash = () => {
      const h = window.location.hash.slice(1);
      if (["access", "verify"].includes(h)) { setTab(h); setView(null); setOpenId(null); }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [toast, setToast] = useState("");

  // sign-in
  // An assignment's own link, /assignee/<token>, opens its sign-in straight away; so does ?id=… (older QR codes).
  const [[linkedId, linkToken]] = useState(() => {
    if (typeof window === "undefined") return ["", ""];
    const m = window.location.pathname.match(/^\/assignee\/([^/]+)\/?$/);
    if (m) return ["", m[1].toLowerCase()];
    return [(new URLSearchParams(window.location.search).get("id") || "").trim().toUpperCase(), ""];
  });
  const [qId, setQId] = useState(linkedId);
  // The first-time tour of the review screen: offered when a new assignee first opens it.
  const [tour, setTour] = useState(null); // null | "offer" | "on"
  const tourSteps = (rec) => [
    { target: "amount", title: "Your amount",
      body: "This is what the register records for you, and its share of the bond. Check it against the signed instrument in your mailing." },
    { target: "details", title: "The details on record",
      body: "Who assigned it and to whom, the date, the UCC-3 and the certified mailing. The document hash is the signed instrument's fingerprint; the Verify tab checks your copy against it." },
    { target: "receipt", title: "Record your delivery receipt",
      body: "Choose Edit, enter the certified mail number, the date you received the mailing, and attach the receipt. Confirm, and it's recorded on the register." },
    { target: "accept", title: "Accept",
      body: "If everything matches, accept, and the acceptance is recorded. A response isn't required." },
    { target: "reject", title: "Or reject",
      body: "If it isn't right, reject it with a written reason of at least " + REJECTION_MIN + " characters. The amount goes back to " + (rec.origin === "AssignOut" ? "the assignor" : "the bond") + ". Rejecting is final." },
    { target: null, title: "That's it",
      body: "Sign in any time with your assignment ID and the access code on your letter; keep the letter private. Connect your wallet so the units come to you and the letter alone can't change anything. Once it's in effect you can assign portions onward, record UCC-3s and print mailing packets from your record. Reopen this tour from the link at the bottom of the review screen." },
  ];
  const [qKey, setQKey] = useState("");
  const [qErr, setQErr] = useState("");

  // lock
  const [lockKind, setLockKind] = useState("pledge");
  const [lockLender, setLockLender] = useState(""); // a pledge's lender, by legal name
  const [lockLenderContact, setLockLenderContact] = useState("");
  const [lenderCode, setLenderCode] = useState(null); // { code } | { error }: the code the assignee gives their lender
  const [rjReason, setRjReason] = useState(""); // why the holder rejects an assignment
  const [rjErr, setRjErr] = useState("");

  // assign out
  const [aUnits, setAUnits] = useState("");
  const [aParty, setAParty] = useState("");
  const [aContact, setAContact] = useState("");
  const [aPosition, setAPosition] = useState("");
  const [aAddress, setAAddress] = useState("");
  const [aDoc, setADoc] = useState(null); // the signed assignment to the new party
  // What the packet prints for this assignor, as the issuer's does for its own: who sends it, and the email for questions.
  const [aSentBy, setASentBy] = useState("");
  const [aEmail, setAEmail] = useState("");
  // The UCC-3, if it's filed already (otherwise recorded on the assignment later).
  const [aUcc, setAUcc] = useState("");
  const [aUccDoc, setAUccDoc] = useState(null);
  const [aErr, setAErr] = useState("");
  const [childIssued, setChildIssued] = useState(null);
  // The new assignee's access code, shown once on this screen once the assign-out is saved.
  const [childCode, setChildCode] = useState(null); // { code } | { error } | null while waiting
  // The same, from the list of assign-outs: for when the assignor left that screen before it showed.
  const [listCodes, setListCodes] = useState({});
  // A new address given when a mailing came back: the portal never shows addresses, so the reprint takes it from here.
  const [newAddress, setNewAddress] = useState({});
  // The mailing packet for an assign-out this assignee made: one letter with everything, the code included.
  function printFor(c, code, link, sent = {}) {
    try {
      const issuerMail = issuers.find((i) => i.id === bonds.find((b) => b.id === c.bond)?.issuerId)?.contactEmail;
      printPacket({ rec: c, code, link, token: packetToken(nfts, nftLedger, c.bond), bond: bonds.find((b) => b.id === c.bond), from: open?.party || c.assignor,
        sentBy: sent.sentBy || c.sentBy || undefined, issuer: issuerOf(c), contact: sent.questionsTo || c.questionsTo || issuerMail, site: window.location.origin, days: responseDays });
    } catch (e) { flash(e.message); }
  }

  async function showTransferCode(c) {
    try { const r = await api.assigneeCode(session.current?.token, c.id); setListCodes((m) => ({ ...m, [c.id]: { code: r.code, link: r.link, sentBy: r.sentBy, questionsTo: r.questionsTo } })); }
    catch (e) { setListCodes((m) => ({ ...m, [c.id]: { error: e.message } })); }
  }
  useEffect(() => {
    if (view !== "childIssued" || !childIssued || childCode) return;
    let stop = false, tries = 0;
    const tick = async () => {
      if (stop) return;
      try { const r = await api.assigneeCode(session.current?.token, childIssued.id); if (!stop) setChildCode({ code: r.code, link: r.link }); }
      catch (e) {
        // Not saved yet while the device is still signing: try again shortly.
        if (e.status === 404 && tries++ < 60) return setTimeout(tick, 1000);
        if (!stop) setChildCode({ error: e.message });
      }
    };
    tick();
    return () => { stop = true; };
  }, [view, childIssued, childCode]);

  // request access
  const [rId, setRId] = useState("");
  const [rParty, setRParty] = useState("");
  const [rContact, setRContact] = useState("");
  const [rPhone, setRPhone] = useState("");
  const [rErr, setRErr] = useState("");
  const [rDone, setRDone] = useState(null);

  // verify

  const open = reg.find((a) => a.id === openId);
  const children = open ? reg.filter((a) => a.parent === open.id) : [];
  const liveChildren = children.filter((c) => !["Cancelled"].includes(c.status));
  const pendingChildren = open ? pendingOf(reg, open.id) : [];

  const flash = (m) => { setToast(m); setTimeout(() => setToast(""), 2800); };
  const emit = (bond, id, ev, actor, ref) =>
    setEvents((e) => [{ eid: newEid(), bond, id, t: stamp(), ev, actor, ref: ref || "—" }, ...e]);

  const chainOf = (a) => {
    const line = []; let cur = a;
    while (cur) { line.unshift(cur); cur = reg.find((x) => x.id === cur.parent); }
    return line;
  };

  /* --- sign in --- */
  // Holder access: the assignment ID first. The server says what opens it: the one-time transfer
  // access code on the letter (or, for a record secured before codes were reusable, its passkey).
  const [qStep, setQStep] = useState(null); // null | { mode: "code" } | { mode: "passkey", ... }
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!ready || autoStarted.current || !(linkedId || linkToken) || tab !== "access") return;
    autoStarted.current = true;
    start(linkToken ? { link: linkToken } : linkedId);
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  async function start(given) {
    const link = given && typeof given === "object" && given.link ? given.link : "";
    const id = link ? "" : (typeof given === "string" ? given : qId).trim().toUpperCase();
    if (!id && !link) return;
    setQErr("");
    let r;
    try { r = await api.holderStart(id, link); } catch (e) { return setQErr(e.message); }
    if (r.mode === "code" || r.mode === "passkey") {
      // Typed in: keep the ID in the address, so the page can be reopened straight to it. A link stays as it is.
      if (!link) try { const u = new URL(window.location.href); u.searchParams.set("id", r.id); window.history.replaceState(null, "", u); } catch { /* fine without it */ }
      if (link) setQId(r.id);
      return setQStep(r);
    }
    if (r.mode === "locked") return setQErr(lockedSay(r.wait));
    if (r.mode === "closed") return setQErr("This record is " + (LABEL[r.status] || r.status).toLowerCase() + " and can no longer be acted on.");
    setQErr(r.error || "That assignment can't be opened.");
  }

  async function opened(id, res) {
    // A pledge's lender signs in as the record's ID with ~P: the same record, their own access code.
    const lender = id.endsWith("~P"), base = lender ? id.slice(0, -2) : id;
    const fresh = (await reload().catch(() => null))?.reg.find((a) => a.id === base) || reg.find((a) => a.id === base);
    if (!fresh) return setQErr("No assignment with that ID is on the register.");
    setQErr(""); setQKey(""); setQStep(null);
    session.current = { id: lender ? id : fresh.id, lender, token: res.token, rpId: res.rpId };
    api.holderMine(res.token).then(setMyMail).catch(() => setMyMail(null));
    setOpenId(fresh.id);
    setCanton(null);
    await afterPasskey(fresh);
    if (!lender && fresh.status === "Issued") setTour("offer");
  }

  async function signInWithCode() {
    const id = qStep?.id || qId.trim().toUpperCase();
    let res;
    try { res = await api.signIn(id, qKey); } catch (e) { setQErr(e.message); return; }
    if (!res.ok) {
      if (res.code === "locked") {
        await reload().catch(() => {});
        setQErr(lockedSay(res.wait));
      } else if (res.code === "mismatch") {
        setQErr("That access code doesn't match. " + res.left + (res.left === 1 ? " attempt" : " attempts") + " remaining before it locks.");
      } else {
        setQErr(res.error || "Sign-in failed.");
      }
      return;
    }
    await opened(id, res);
  }

  const [qBusy, setQBusy] = useState(false);
  async function signInWithPasskey() {
    const st = qStep;
    setQErr(""); setQBusy(true);
    try {
      const assertion = await signWithDevice({ challenge: st.challenge, credId: st.credId, rpId: st.rpId });
      const res = await api.signInPasskey({ id: st.id, challenge: st.challenge, exp: st.exp, ticket: st.ticket, assertion });
      await opened(st.id, res);
    } catch (e) {
      setQErr(e.message);
      if (/took too long/.test(e.message)) setQStep(null);
    } finally { setQBusy(false); }
  }

  // The holder confirms the assignment now instead of waiting out the response period.
  function confirmNow() {
    // A child taking effect may close its parent: zero units and nothing pending.
    setReg((r) => settleParent(
      r.map((a) => (a.id === open.id ? { ...a, status: "Accepted", accepted: today(), effective: "holder", effectiveOn: today() } : a)),
      open.origin === "AssignOut" ? open.parent : null
    ));
    emit(open.bond, open.id, "Acknowledged", "RELAYER");
    setView("position");
    flash("Confirmed. The assignment is in effect.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  // The only way to refuse an assignment: explicitly, with a reason. The amount goes back to
  // the assignor's record for an assign-out, otherwise to the bond.
  function rejectAssignment() {
    const why = rjReason.trim();
    if (why.length < REJECTION_MIN) return setRjErr("Explain why in at least " + REJECTION_MIN + " characters. The issuer and the assignor will read it.");
    setRjErr("");
    setReg((r) => r.map((a) => {
      if (a.id === open.id) return { ...a, status: "Rejected", rejectionReason: why, rejectedOn: today() };
      if (open.origin === "AssignOut" && a.id === open.parent) return { ...a, units: a.units + open.units };
      return a;
    }));
    emit(open.bond, open.id, "AssignmentRejected", "RELAYER", why);
    setRjReason("");
    setView(null); setOpenId(null);
    flash("Rejected. " + usd(open.units) + (open.origin === "AssignOut" ? " goes back to the assignor's record." : " goes back to the bond."));
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  function assignOut() {
    if (open.status !== "Accepted") return setAErr("Only a record that's in effect and unlocked can assign out.");
    const au = parseUnits(aUnits), u = au.units;
    if (au.error) return setAErr(au.error);
    if (u > open.units) return setAErr("You hold " + usd(open.units) + ".");
    if (!aParty.trim()) return setAErr("Enter the assignee's legal name.");
    if (!aContact.trim()) return setAErr("Name the person the assignment is addressed to.");
    if (!aAddress.trim()) return setAErr("Add a mailing address.");
    if (!aDoc) return setAErr("Add the signed assignment. Only its SHA-256 hash is kept.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(aEmail.trim())) return setAErr("Enter the email address " + aParty.trim() + " can write to with questions.");
    if (aUccDoc && !aUcc.trim()) return setAErr("Enter the UCC-3 filing number, or leave the UCC-3 for later.");
    if (aUcc.trim() && !aUccDoc) return setAErr("Attach the filed UCC-3, or leave the UCC-3 for later.");
    setAErr("");
    const sender = (aSentBy.trim() || open.contact || "").trim();

    const child = {
      id: nextChildId(reg, open.id), // a branch of the record it comes from: A00001-1, A00001-1-1, …
      bond: open.bond,
      parent: open.id,
      origin: "AssignOut",
      assignor: open.party,
      party: aParty.trim(),
      contact: aContact.trim(),
      position: aPosition.trim(),
      address: aAddress.trim(),
      units: u,
      issuedUnits: u,
      status: "Issued", // open to the assignee at once: they open it with the access code
      created: today(),
      accepted: null,
      docHash: aDoc.hash, // SHA-256 of the signed child instrument
      docFile: aDoc.name,
      filingRef: null,
      ...(aUcc.trim() ? { filingNumber: aUcc.trim(), filingDoc: aUccDoc.hash, filingFile: aUccDoc.name, filedBy: open.party, filedOn: today() } : {}),
      // Printed on the packet: "Sent by <name> for <assignor>", and where to write with questions.
      sentBy: sender ? sender + " for " + open.party : open.party,
      questionsTo: aEmail.trim(),
      deliveryRef: null,
      lockReason: null,
      lockedOn: null,
      unlockRequested: false,
    };
    // The parent keeps its status, even at zero units, until every child settles.
    setReg((r) => [
      ...r.map((a) => (a.id === open.id ? { ...a, units: a.units - u } : a)),
      child,
    ]);
    emit(child.bond, child.id, "AssignedOut", "RELAYER", child.docHash);
    setChildIssued(child); setChildCode(null);
    setAUnits(""); setAParty(""); setAContact(""); setAPosition(""); setAAddress(""); setADoc(null); setAUcc(""); setAUccDoc(null);
    setView("childIssued");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  // The holder records a UCC-3: on their own record, or on an assign-out they made. Saved like any
  // other change, and it's recorded with the filed copy's hash.
  const [uccFor, setUccFor] = useState(null);
  function recordUcc(rec, f) {
    const by = open.party; // whoever is signed in filed it: the holder, for their record or an assign-out they made
    setReg((r) => r.map((a) => (a.id === rec.id ? { ...a, ...f, filedBy: by } : a)));
    emit(rec.bond, rec.id, "FilingRecorded", "HOLDER", f.filingNumber);
    flash("UCC-3 " + f.filingNumber + " recorded with the filed copy's hash.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  function recordMailingOf(child, f) {
    setReg((r) => r.map((a) => (a.id === child.id ? { ...a, ...f } : a)));
    emit(child.bond, child.id, "DeliveryRecorded", "HOLDER", "sent " + f.mailedOn);
    flash("Mailing recorded: sent " + f.mailedOn + "." + (f.mailingDoc ? "" : " Attach the certified mail receipt whenever you have it."));
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  // The certified mail receipt for a mailing already recorded: added to the record's fingerprints.
  function attachReceiptOf(child, f) {
    setReg((r) => r.map((a) => (a.id === child.id ? { ...a, ...f } : a)));
    emit(child.bond, child.id, "MailReceiptAttached", "HOLDER", f.mailingDoc);
    flash("Certified mail receipt attached. Only its hash is kept.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  function recordReceipt(rec, f) {
    setReg((r) => r.map((a) => (a.id === rec.id ? { ...a, ...f } : a)));
    emit(rec.bond, rec.id, "ReceiptRecorded", "HOLDER", "received " + f.receivedOn);
    flash("Delivery receipt recorded with the receipt's hash.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  function cancelAssignOut(child) {
    // As the issuer deletes its own: until a delivery receipt is recorded.
    if (child.status !== "Issued" || child.receiptRef || child.receivedOn) return;
    if (open.status === "PendingRedemption") return;
    // Units go back; the parent's status is never touched, so a lock stays a lock.
    setReg((r) => r.map((a) => {
      if (a.id === child.id) return { ...a, status: "Cancelled" };
      if (a.id === open.id) return { ...a, units: a.units + child.units };
      return a;
    }));
    emit(child.bond, child.id, "AssignOutCancelled", "RELAYER", "—");
    flash("Cancelled. " + usd(child.units) + " returned to your record.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }

  // Replacing an assign-out this assignee made: directly while it's an offer, or by proposal once it's in effect.
  const replaceSender = (f) => ((f.sentBy || open.contact || "").trim() ? (f.sentBy || open.contact).trim() + " for " + open.party : open.party);
  function replaceOut(c, f) {
    if (c.status !== "Issued") return;
    const child = {
      id: nextChildId(reg, open.id), bond: c.bond, parent: open.id, origin: "AssignOut", replaces: c.id,
      assignor: open.party, party: f.party, contact: f.contact, position: "", address: f.address,
      units: c.units, issuedUnits: c.units, status: "Issued", created: today(), accepted: null,
      docHash: f.instr.hash, docFile: f.instr.name, filingRef: null, deliveryRef: null,
      sentBy: replaceSender(f), questionsTo: f.email, lockReason: null, lockedOn: null, unlockRequested: false,
    };
    setReg((r) => [...r.map((a) => (a.id === c.id ? { ...a, status: "Superseded", supersededDoc: f.doc.hash, replacedBy: child.id } : a)), child]);
    emit(c.bond, c.id, "AssignmentReplaced", "RELAYER", f.doc.hash);
    emit(child.bond, child.id, "AssignedOut", "RELAYER", child.docHash);
    setChildIssued(child); setChildCode(null);
    setView("childIssued");
  }
  function proposeOut(c, f) {
    const newId = nextChildId(reg, open.id);
    setReg((r) => r.map((a) => (a.id === c.id ? { ...a, replacement: { newId, party: f.party, contact: f.contact, address: f.address,
      docHash: f.instr.hash, docFile: f.instr.name, reasonDoc: f.doc.hash, proposedOn: today(), questionsTo: f.email, sentBy: replaceSender(f) } } : a)));
    emit(c.bond, c.id, "ReplacementProposed", "RELAYER", newId + " · " + f.doc.hash);
    flash("Proposed. " + c.id + " is replaced by " + newId + " only when " + c.party + " agrees.");
  }
  function withdrawOut(c) {
    setReg((r) => r.map((a) => (a.id === c.id ? { ...a, replacement: { ...a.replacement, withdrawnOn: today() } } : a)));
    emit(c.bond, c.id, "ReplacementWithdrawn", "RELAYER", c.replacement?.newId || "—");
    flash("Replacement proposal withdrawn.");
  }

  function lock() {
    const label = LOCK_KINDS.find(([k]) => k === lockKind)[1];
    const pledge = lockKind === "pledge", lender = lockLender.trim();
    if (pledge && !lender) return flash("Name the lender it's pledged to.");
    setReg((r) => r.map((a) => (a.id === open.id
      ? { ...a, status: "Locked", lockKind, lockReason: label, lockedOn: today(),
          pledgeTo: pledge ? lender : null, pledgeContact: pledge ? lockLenderContact.trim() || null : null }
      : a)));
    emit(open.bond, open.id, "Locked", "RELAYER", pledge ? "Pledged to " + lender : "—");
    setLockKind("pledge"); setLockLender(""); setLockLenderContact("");
    setView("position");
    flash(pledge ? "Locked and pledged to " + lender + ". Give them the code below; once they claim it, only they can release it."
      : "Locked. You can unlock it yourself whenever you're ready.");
    if (pledge) loadLenderCode(open.id, 20);
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }
  // The lender's one-time code, for the assignee to give them: shown until the lender uses it.
  async function loadLenderCode(id, tries = 0) {
    try { const r = await api.assigneeCode(session.current?.token, id + "~P"); setLenderCode({ code: r.code, link: r.link }); }
    catch (e) {
      if (e.status === 404 && tries > 0) return setTimeout(() => loadLenderCode(id, tries - 1), 1000);
      setLenderCode({ error: e.message });
    }
  }
  // The assignee lifts their own lock: any but a pledge its lender has claimed (that one is the lender's to release).
  function unlock() {
    const wasPledge = open.lockKind === "pledge";
    setReg((r) => r.map((a) => (a.id === open.id
      ? { ...a, status: "Accepted", lockKind: null, lockReason: null, lockedOn: null, pledgeTo: null, pledgeContact: null } : a)));
    emit(open.bond, open.id, "Unlocked", "RELAYER", wasPledge ? "Pledge withdrawn before the lender claimed it" : "—");
    setLenderCode(null);
    flash(wasPledge ? "Pledge withdrawn and unlocked. Your lender's code no longer works." : "Unlocked. It's back in effect.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }
  // The lender releases the pledge: the one thing they do here.
  function releasePledge() {
    setReg((r) => r.map((a) => (a.id === open.id
      ? { ...a, status: "Accepted", lockKind: null, lockReason: null, lockedOn: null, pledgeTo: null, pledgeContact: null } : a)));
    emit(open.bond, open.id, "PledgeReleased", "LENDER", "—");
    flash("Released. The assignment is unlocked; you no longer hold it as security.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }
  // A replacement the issuer proposed: nothing changes unless the assignee agrees.
  function answerReplacement(answer) {
    setReg((r) => r.map((a) => (a.id === open.id
      ? { ...a, replacementAnswer: answer, ...(answer === "consented" ? { status: "Superseded" } : {}) } : a)));
    emit(open.bond, open.id, answer === "consented" ? "ReplacementConsented" : "ReplacementDeclined", "RELAYER", open.replacement?.newId || "—");
    flash(answer === "consented" ? "Agreed. " + open.id + " is replaced by " + open.replacement.newId + "; you no longer hold it."
      : "Declined. Your assignment stays as it is.");
    if (canton?.enabled && canton.party) runCanton({ wait: true });
  }






  // "Request access" is held back until its use case is defined.
  const tabs = [["access", "Assignee access"], ["verify", "Verify"]];
  const inHolder = view && tab === "access";

  if (!ready) return <Loading error={error} />;

  return (
    <div style={{ background: T.paper, minHeight: "100%", fontFamily: sans }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Spectral:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap');
        * { box-sizing: border-box; }
        button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid ${T.ink}; outline-offset: 1px; }
        input:focus, textarea:focus { border-color: ${T.ink} !important; }`}</style>

      {stale && (
        <div style={{ background: T.ink, color: T.paper, fontSize: 14, fontFamily: sans }}>
          <div className="mx-auto flex items-center justify-between gap-3" style={{ maxWidth: 560, padding: "10px 18px" }}>
            <span>A newer version of the registry is live.</span>
            <button onClick={() => window.location.reload()} style={{ fontFamily: sans, fontSize: 14, color: T.ink, background: T.paper,
              border: "none", borderRadius: 2, padding: "6px 12px", cursor: "pointer", whiteSpace: "nowrap" }}>Reload</button>
          </div>
        </div>
      )}
      <div className="mx-auto" style={{ maxWidth: 560, padding: "20px 18px 56px" }}>
        <div className="flex items-baseline justify-between">
          <a href="/" style={{ fontFamily: serif, fontSize: 21, color: T.ink, fontWeight: 500, textDecoration: "none", display: "block" }}>Interest Registry</a>
        </div>

        <div className="flex gap-4 mt-4 mb-5" style={{ borderBottom: "1px solid " + T.rule }}>
          {tabs.map(([k, l]) => (
            <button key={k} onClick={() => { setTab(k); setView(null); setOpenId(null); }}
              style={{ fontFamily: sans, fontSize: 14, color: tab === k ? T.ink : T.inkSoft,
                padding: "0 0 8px", borderBottom: "2px solid " + (tab === k ? T.ink : "transparent"),
                background: "none", cursor: "pointer" }}>
              {l}
            </button>
          ))}
        </div>

        {/* ============ holder access ============ */}
        {tab === "access" && !view && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Open your assignment</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 22px", maxWidth: "62ch" }}>
              Enter the assignment ID from your instrument and the access code printed on the letter that came with it.
            </p>

            <Field label="Assignment ID" value={qId} onChange={(v) => { setQId(v); setQStep(null); setQErr(""); }} placeholder="KJPII-0001-BD-A00001" mono />

            {!qStep && <Button onClick={start}>Continue</Button>}

            {qStep?.mode === "code" && (
              <div>
                <Field label="Access code" value={qKey} onChange={(v) => setQKey(formatAccessCode(v))} code placeholder="XXXX-XXXX-XXXX-XXXX" mono
                  hint="Printed in red on the letter that came with your instrument." />
                <Button onClick={signInWithCode}>Continue</Button>
              </div>
            )}

            {qStep?.mode === "passkey" && (
              <div>
                <Rows data={[
                  ["Secured with", "A passkey"],
                  ["Set up", qStep.since || "—"],
                  ["Key", qStep.fingerprint],
                ]} />
                <div className="mt-4">
                  <Button disabled={qBusy} onClick={signInWithPasskey}>{qBusy ? "Confirm on your device…" : "Sign in with your passkey"}</Button>
                </div>
                <div style={{ fontSize: 13, color: T.inkSoft, marginTop: 10, lineHeight: 1.5 }}>
                  Use the device, password manager or security key you set it up with. If you used a YubiKey or a
                  Trezor and Bitwarden or your browser offers a saved passkey, choose “Use another device” or
                  “Security key” instead, then confirm on the key. Your passkey can't be reset or replaced by anyone,
                  the issuer included: it is your control of this assignment.
                </div>
              </div>
            )}

            {qErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, margin: "14px 0 0" }}>{qErr}</p>}

            <div className="mt-6">
              <Note>
                Your access code is printed on the letter in the certified mailing with your
                instrument. Nothing from the registry will ever email you one or ask for it.
              </Note>
            </div>
          </div>
        )}

        {/* ============ Canton keys (pilot) ============ */}
        {inHolder && view === "cantonSetup" && open && session.current && (
          <CantonSetup recordId={session.current.id} token={session.current.token} ui={cantonUi}
            onDone={async () => {
              const st = await loadCanton();
              flash("Your keys are set up. Keep the recovery code offline.");
              if (session.current?.lender) { setView("lender"); if (st?.toSign?.length) runCanton(); return; }
              setView(open.status === "Issued" ? "claim" : "position");
              if (open.status === "Issued") setTour("offer");
              else if (st?.toSign?.length) runCanton(); // acts made before Canton was switched on, signed now
            }} />
        )}

        {/* ============ claim ============ */}
        {inHolder && view === "claim" && open && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Review this assignment</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              You can accept it, or reject it with a reason; a response isn't required. Either way it's recorded with your signature.
            </p>

            <div data-tour="amount" className="mb-5 px-3 py-4" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white }}>
              <Label>What the register records for this assignment</Label>
              <div style={{ fontFamily: serif, fontSize: 34, color: T.ink, fontVariantNumeric: "tabular-nums", lineHeight: 1.1 }}>
                {usd(open.units)}
              </div>
              <div style={{ fontSize: 14, color: T.inkSoft, marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
                {pct(open.units, open.bond)} of {open.bond}
              </div>
              <div className="mt-4 pt-3" style={{ borderTop: "1px solid " + T.rule, fontSize: 14, color: T.ink, lineHeight: 1.6 }}>
                Check this against the instrument in front of you.
              </div>
            </div>

            <div data-tour="details"><Rows data={[
              ["Issuer", issuerOf(open)],
              ["Assignment", open.id],
              ["Assignor", open.assignor],
              ["Assignee", open.party],
              ["Attention of", open.contact],
              ["Position", open.position || "—"],
              ["Parent", open.parent || "Issuer-originated"],
              ["Dated", open.created],
              ["Document hash", open.docHash],
              ["UCC-3 filing", filingSay(open)],
              open.filingRef && ["UCC-3 filing ref", open.filingRef],
              ["Certified mailing", mailSay(open)],
              open.deliveryRef && ["Delivery ref", open.deliveryRef],
            ]} /></div>
            <div data-tour="receipt"><ReceiptRow rec={open} knownMail={myMail && myMail.id === open.id ? myMail.instrumentMail || myMail.passkeyMail : null} onSave={(f) => recordReceipt(open, f)} /></div>

            <div className="mt-5 space-y-3">
              <div data-tour="accept"><Button onClick={confirmNow}>Accept</Button></div>
              <div data-tour="reject"><Button variant="quiet" danger onClick={() => { setRjErr(""); setView("mismatch"); }}>
                Reject this assignment
              </Button></div>
              <Button variant="quiet" onClick={() => { setView(null); setOpenId(null); }}>Back</Button>
            </div>
            {session.current && <HolderWallet onChange={() => reload().catch(() => {})} token={session.current.token} flash={flash} units={nftLedger ? nftLedger.model === "units" ? "units" : "nft" : null} />}
            <div className="mt-4" style={{ textAlign: "center" }}>
              <button onClick={() => setTour("on")} style={{ ...linkStyle, background: "none", border: "none", padding: 0, fontSize: 13, color: T.inkSoft, cursor: "pointer" }}>Take the tour</button>
            </div>
            {tour === "offer" && <TourOffer onStart={() => setTour("on")} onSkip={() => { markTourSeen(); setTour(null); }} />}
            {tour === "on" && <Tour steps={tourSteps(open)} onClose={() => { markTourSeen(); setTour(null); }} />}
          </div>
        )}

        {/* ============ reject ============ */}
        {inHolder && view === "mismatch" && open && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Reject this assignment</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              Rejecting is final. {usd(open.units)} goes back {open.origin === "AssignOut" ? "to " + open.assignor + "'s record" : "to the bond"},
              and this record can't be revived. If the figures are simply wrong, you may prefer to
              contact {open.assignor} first; nothing changes until you respond.
            </p>
            <Rows data={[
              ["Assignment", open.id],
              ["Registered amount", usd(open.units)],
              ["Assignor", open.assignor],
              ["Document hash", shortHash(open.docHash)],
            ]} />
            <div className="mt-5">
              <Area label={"Reason for rejecting (at least " + REJECTION_MIN + " characters)"} value={rjReason} onChange={(v) => { setRjReason(v); setRjErr(""); }}
                rows={7} placeholder="For example: the amount on my instrument is different from the register, or I didn't agree to this assignment. Say what you expected and what you received." />
              <div style={{ fontSize: 12, color: rjReason.trim().length >= REJECTION_MIN ? T.inkSoft : T.red, margin: "-8px 0 12px", fontVariantNumeric: "tabular-nums" }}>
                {rjReason.trim().length} of {REJECTION_MIN} characters{rjReason.trim().length >= REJECTION_MIN ? " · enough" : ""}
              </div>
              {rjErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 12 }}>{rjErr}</p>}
              <div className="space-y-3">
                <Button danger disabled={rjReason.trim().length < REJECTION_MIN} onClick={rejectAssignment}>Reject</Button>
                <Button variant="quiet" onClick={() => setView("claim")}>Back to the assignment</Button>
              </div>
            </div>
          </div>
        )}

        {/* ============ position ============ */}
        {inHolder && view === "position" && open && (
          <div>
            <Label>{open.id}</Label>
            <div className="flex items-baseline gap-3">
              <div style={{ fontFamily: serif, fontSize: 34, color: T.ink, fontVariantNumeric: "tabular-nums", lineHeight: 1.1 }}>
                {usd(open.units)}
              </div>
              <Chip s={open.status} />
            </div>
            <div style={{ fontSize: 14, color: T.inkSoft, marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
              {pct(open.units, open.bond)} of {open.bond}
              {open.issuedUnits !== open.units ? " · issued at " + usd(open.issuedUnits) : ""}
            </div>

            {session.current && (
              <div style={{ fontSize: 13, marginTop: 8 }}>
                <button data-testid="print-extract" style={{ ...cantonLink }}
                  onClick={() => openExtract("/api/holder/extract", { token: session.current.token }).catch((e) => flash(e.message))}>
                  Print a certified extract of this record</button>
              </div>
            )}
            {session.current && <HolderWallet onChange={() => reload().catch(() => {})} token={session.current.token} flash={flash} units={nftLedger ? nftLedger.model === "units" ? "units" : "nft" : null} />}
            {session.current && !session.current.lender && nftLedger && (
              nftLedger.model === "units" ? <HolderUnits rec={open} nfts={nfts} ledger={nftLedger} token={session.current.token} flash={flash} />
                : <HolderNft rec={open} nfts={nfts} ledger={nftLedger} token={session.current.token} flash={flash} />
            )}
            {canton?.enabled && canton.party && session.current && (
              <>
                <div style={{ fontSize: 13, color: T.inkSoft, marginTop: 4 }} data-testid="canton-standing">
                  On Canton: {canton.toSign?.length ? (canton.toSign.length === 1 ? "one change" : canton.toSign.length + " changes") + " waiting for your key's signature"
                    : canton.contract === "Assignment" ? "in effect, signed with your own key" : "offered to you"}
                  {canton.toSign?.length ? <> · <button onClick={() => runCanton()} style={{ ...cantonLink }}>Review and sign</button></> : null}
                </div>
                <CantonKeys recordId={session.current.id} token={session.current.token} status={canton} ui={cantonUi}
                  onChanged={async (m) => { flash(m); const st = await loadCanton(); if (st?.toSign?.length) runCanton(); }} />
                <CantonRecord token={session.current.token} ui={cantonUi} />
              </>
            )}

            {open.status === "Locked" && (
              <div className="mt-4">
                <Note kind="warn">
                  This record is locked{open.lockReason ? " (" + open.lockReason.toLowerCase() + ")" : ""}.
                  Assigning out, redemption and replacement are blocked while it's locked.
                  {open.lockKind === "pledge"
                    ? open.pledgeClaimed
                      ? " Pledged to " + open.pledgeTo + ", who has claimed it: only they can release it."
                      : " Pledged to " + open.pledgeTo + ", who hasn't claimed it yet. Until they do, you can withdraw it."
                    : " You can unlock it whenever you're ready."}
                </Note>
                {open.lockKind === "pledge" && !open.pledgeClaimed && (
                  <div className="mt-3" style={{ fontSize: 14, color: T.ink, lineHeight: 1.55 }}>
                    {lenderCode?.code ? (
                      <>
                        Give {open.pledgeTo} this code with your pledge agreement. They open{" "}
                        <span style={{ fontFamily: mono }}>{(typeof window !== "undefined" ? window.location.origin : "") + "/assignee/" + (lenderCode.link || "")}</span>{" "}
                        and claim the pledge with it. The first time they open it, it's theirs: only they can release it.
                        <div data-testid="lender-code" style={{ fontFamily: mono, fontSize: 18, letterSpacing: 1, margin: "8px 0" }}>{lenderCode.code}</div>
                      </>
                    ) : lenderCode?.error ? <span style={{ color: T.red }}>{lenderCode.error}</span>
                      : <Button variant="quiet" onClick={() => loadLenderCode(open.id)}>Show {open.pledgeTo}'s code</Button>}
                  </div>
                )}
                {!(open.lockKind === "pledge" && open.pledgeClaimed) && (
                  <div className="mt-3 space-y-3">
                    <Button variant="quiet" onClick={unlock}>
                      {open.lockKind === "pledge" ? "Withdraw the pledge and unlock" : "Unlock"}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {open.replacement && !open.replacement.withdrawnOn && !open.replacementAnswer && ["Accepted", "Locked"].includes(open.status) && (
              <div className="mt-4" data-testid="replacement">
                <Note kind="caution">
                  {open.replacement.byAssignor ? open.assignor + ", your assignor," : "The issuer"} proposes replacing this assignment with {open.replacement.newId}, to {open.replacement.party}, for
                  the same {usd(open.units)}. Proposed {open.replacement.proposedOn}. Replacement memo: {shortHash(open.replacement.reasonDoc)};
                  new signed instrument: {shortHash(open.replacement.docHash)}. Nothing changes unless you agree. If you do,
                  this record ends and you no longer hold it.
                </Note>
                <div className="mt-3 space-y-3">
                  {open.status === "Locked"
                    ? <p style={{ fontSize: 14, color: T.inkSoft }}>It's locked; it can't be replaced until it's unlocked.</p>
                    : <Button danger onClick={() => answerReplacement("consented")}>Agree to the replacement</Button>}
                  <Button variant="quiet" onClick={() => answerReplacement("declined")}>Decline</Button>
                </div>
              </div>
            )}
            {open.status === "PendingRedemption" && (
              <div className="mt-4">
                <Note kind="warn">
                  Redemption requested. The record is frozen while the issuer reviews it. If
                  approved it becomes Redeemed, which is permanent.
                </Note>
              </div>
            )}
            {open.status === "Superseded" && (
              <div className="mt-4">
                <Note>
                  {open.replacementAnswer === "consented" && open.replacement
                    ? "Replaced by " + open.replacement.newId + ", with your consent. It stays on the register as history."
                    : "Every unit under this record has been assigned out and is in effect elsewhere, so it is superseded. It stays on the register as the parent of what came after it."}
                </Note>
              </div>
            )}
            {open.units === 0 && pendingChildren.length > 0 && (
              <div className="mt-4">
                <Note>
                  Every unit has been assigned out. This record stays open until each pending
                  transfer takes effect, is rejected or is cancelled, so a cancelled amount always has somewhere to return.
                </Note>
              </div>
            )}

            {open.status === "Accepted" && (
              <div className="mt-5 space-y-3">
                <Button onClick={() => setView("assign")} disabled={open.units <= 0}>
                  Assign out
                </Button>
                <Button variant="quiet" onClick={() => setView("lockConfirm")}>Lock this record</Button>
              </div>
            )}

            <div className="mt-5">
              <Rows data={[
                ["Issuer", issuerOf(open)],
                ["Bond UCC-1", ucc1Of(open)],
                ["Held by", open.party],
                ["Attention of", open.contact],
                ["Assignor", open.assignor],
                ["Parent", open.parent || "Issuer-originated"],
                ["In effect since", open.effectiveOn || open.accepted || "—"],
                ["Document hash", shortHash(open.docHash)],
                ["UCC-3 filing", filingSay(open)],
                open.filingRef && ["UCC-3 filing ref", shortHash(open.filingRef)],
                ["Certified mailing", mailSay(open)],
                ["Delivery ref", open.deliveryRef ? shortHash(open.deliveryRef) : "—"],
              ]} />
            </div>

            {(open.receiptRef || !TERMINAL.includes(open.status)) && (
              <ReceiptRow rec={open} knownMail={myMail && myMail.id === open.id ? myMail.instrumentMail || myMail.passkeyMail : null} onSave={(f) => recordReceipt(open, f)} />
            )}


            <div style={{ fontFamily: serif, fontSize: 18, color: T.ink, margin: "22px 0 10px" }}>
              Chain of authority
            </div>
            <div style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
              {chainOf(open).map((a, i, arr) => (
                <div key={a.id} className="px-3 py-3"
                  style={{ background: i % 2 ? T.band : T.white, borderTop: i ? "1px solid " + T.rule : "none" }}>
                  <div className="flex justify-between gap-3" style={{ fontSize: 14 }}>
                    <span style={{ color: T.ink, fontWeight: i === arr.length - 1 ? 600 : 400 }}>
                      {a.party}{i === arr.length - 1 ? " · this record" : ""}
                    </span>
                    <span style={{ color: T.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                      {usd(a.units)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 2, fontVariantNumeric: "tabular-nums" }}>
                    {a.id} · from {a.assignor}
                  </div>
                </div>
              ))}
            </div>

            <div style={{ fontFamily: serif, fontSize: 18, color: T.ink, margin: "22px 0 10px" }}>
              Assignments you've made
            </div>
            {liveChildren.length === 0 && (
              <div className="px-3 py-4" style={{ border: "1px solid " + T.rule, borderRadius: 2,
                fontSize: 14, color: T.inkSoft, lineHeight: 1.6 }}>
                None yet. When you assign out, you mail the signed instrument and the printed packet,
                with its access code, to the assignee in one certified mailing, then record its number and date here.
              </div>
            )}
            {liveChildren.map((c) => (
              <div key={c.id} className="px-3 py-3 mb-2"
                style={{ border: "1px solid " + T.rule, borderRadius: 2, background: T.white }}>
                <div className="flex justify-between items-baseline gap-3">
                  <span style={{ fontSize: 14, color: T.ink }}>{c.party}</span>
                  <span style={{ fontSize: 14, color: T.ink, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {usd(c.units)}
                  </span>
                </div>
                <div className="flex justify-between items-center gap-3 mt-2">
                  <span style={{ fontSize: 12, color: T.inkSoft, fontVariantNumeric: "tabular-nums" }}>
                    {c.id} · {c.created}
                  </span>
                  <Chip s={c.status} />
                </div>
                {!["Cancelled", "Rejected", "Superseded", "Redeemed"].includes(c.status) && !c.deviceKey?.fingerprint && (
                  <div className="mt-3">
                    {listCodes[c.id]?.code ? (
                      <div>
                        <div style={{ fontSize: 12, color: T.inkSoft, marginBottom: 4 }}>{c.party}'s access code: it's printed on the mailing packet you send with your signed instrument. It's shown until they open their assignment with it.</div>
                        <div className="px-3 py-2 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, fontSize: 20, letterSpacing: "0.08em",
                          color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>{listCodes[c.id].code}</div>
                        <div className="mt-2"><Button variant="quiet" onClick={() => printFor(newAddress[c.id] ? { ...c, address: newAddress[c.id] } : c, listCodes[c.id].code, listCodes[c.id].link, listCodes[c.id])}>Print mailing packet</Button></div>
                      </div>
                    ) : listCodes[c.id]?.error ? (
                      <div style={{ fontSize: 12, color: T.inkSoft, lineHeight: 1.5 }}>{listCodes[c.id].error}</div>
                    ) : (
                      <Button variant="quiet" onClick={() => showTransferCode(c)}>Show {c.party}'s access code</Button>
                    )}
                  </div>
                )}
                {(c.status === "Issued" || c.deliveryRef) && <MailingRow rec={c} onSave={(f) => recordMailingOf(c, f)} onAttach={(f) => attachReceiptOf(c, f)} />}
                {c.status === "Issued" && c.deliveryRef && !c.receiptRef && (
                  <MailingBack rec={c} onSave={async (f) => { await api.holderMailingReturned(session.current?.token, c.id, f); setNewAddress((m) => ({ ...m, [c.id]: f.address })); await reload().catch(() => {});
                    flash("Mailing rolled back. Print the packet again with the new address and record the new mailing."); }} />
                )}
                {c.receiptRef && (
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8 }}>{c.party} recorded receipt{c.receivedOn ? " " + c.receivedOn : ""}{c.receiptMatches === false ? " · tracking number differs from your mailing" : c.receiptMatches ? " · tracking number matches ✓" : ""}</div>
                )}
                {!c.filingNumber && !c.filingRef && !TERMINAL.includes(c.status) && (
                  uccFor === c.id ? <UccForm forWhom={c.party} onSave={(f) => { recordUcc(c, f); setUccFor(null); }} />
                    : <div className="mt-3"><Button variant="quiet" onClick={() => setUccFor(c.id)}>Record the UCC-3 for this assignment</Button></div>
                )}
                {c.filingNumber && (
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8 }}>UCC-3 {c.filingNumber}{c.filedBy ? " · filed by " + c.filedBy : ""}</div>
                )}
                {c.status === "Issued" && !c.receiptRef && !c.receivedOn && (
                  <div className="mt-3">
                    <Button variant="quiet" danger onClick={() => cancelAssignOut(c)}>
                      Cancel — return {usd(c.units)}
                    </Button>
                  </div>
                )}
                {["Issued", "Accepted"].includes(c.status) && pendingOf(reg, c.id).length === 0 && open.status !== "PendingRedemption" && (
                  <ReplaceOut c={c} onReplace={replaceOut} onPropose={proposeOut} onWithdraw={withdrawOut} defaultSentBy={open.contact} />
                )}
                {c.status === "Superseded" && c.replacedBy && (
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8 }}>Replaced by {c.replacedBy}.</div>
                )}
                {c.status === "Issued" && (c.receiptRef || c.receivedOn) && (
                  <div style={{ fontSize: 12, color: T.inkSoft, marginTop: 8, lineHeight: 1.5 }}>
                    {c.party}'s delivery receipt is recorded. Only they can accept or reject it now; you can no longer cancel it.
                  </div>
                )}
              </div>
            ))}

            <div className="mt-5">
              <Button variant="quiet" onClick={() => { setView(null); setOpenId(null); }}>Close</Button>
            </div>
          </div>
        )}

        {/* ============ assign out ============ */}
        {inHolder && view === "assign" && open && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink }}>Assign out</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              From {open.id}. You hold {usd(open.units)}.
            </p>

            <Note>
              You're the assignor for this portion, with the same steps the issuer has for its own: the register makes the
              assignee's access code, you print the mailing packet with it, mail it with your signed instrument, and record the
              mailing and the UCC-3. You can cancel it and take the amount back until a delivery receipt is recorded.
            </Note>

            <div className="mt-5">
              <Field label="Amount to assign" value={aUnits} onChange={setAUnits} placeholder="10,000.00" mono
                hint={aUnits ? (parseUnits(aUnits).error ||
                  usd(parseUnits(aUnits).units) + " · " + usd(Math.max(0, open.units - parseUnits(aUnits).units)) + " remaining") : null} />
            </div>

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>Assignee</div>
            <Field label="Legal name" value={aParty} onChange={setAParty} placeholder="Company E, LLC" />
            <Field label="Attention of" value={aContact} onChange={setAContact} placeholder="Full name" />
            <Field label="Position" value={aPosition} onChange={setAPosition} placeholder="Treasurer, Managing Member" />
            <Area label="Mailing address" value={aAddress} onChange={setAAddress}
              placeholder={"Company E, LLC\nAttn: name, position\nStreet\nCity, State ZIP"} />
            <DocDrop label="Signed assignment" value={aDoc} onChange={(v) => { setADoc(v); setAErr(""); }}
              hint="The assignment you signed to this party. It's hashed on this device; only the hash is kept." />

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>On the mailing packet</div>
            <Field label="Sent by" value={aSentBy} onChange={setASentBy} placeholder={open.contact || "Your name"}
              hint={"Printed as \"Sent by " + ((aSentBy.trim() || open.contact || "your name") + " for " + open.party) + "\"."} />
            <Field label="Email for questions" value={aEmail} onChange={(v) => { setAEmail(v); setAErr(""); }} placeholder="questions@example.com"
              hint="Printed on the packet for the assignee to write to. It isn't shown on the public register." />

            <div style={{ fontFamily: serif, fontSize: 17, color: T.ink, margin: "16px 0 12px" }}>UCC-3</div>
            <Field label="UCC-3 filing number" value={aUcc} onChange={(v) => { setAUcc(v); setAErr(""); }} placeholder="e.g. 2026 4417 0091" mono
              hint="If it's filed already. Otherwise leave it blank and record it on the assignment once it is." />
            <DocDrop label="Filed UCC-3 (acknowledgment copy)" value={aUccDoc} onChange={(v) => { setAUccDoc(v); setAErr(""); }}
              hint="Hashed on this device; only the hash is kept, with the filing number." />

            <div className="mb-4">
              <Note>
                If your wallet is connected, you approve the transfer in Xaman from it; the registry refuses it without that approval.
              </Note>
            </div>

            {aErr && <p style={{ color: T.red, fontSize: 14, lineHeight: 1.55, marginBottom: 16 }}>{aErr}</p>}

            <Button onClick={assignOut}>Create the assignment</Button>
            <div className="mt-3">
              <Button variant="quiet" onClick={() => { setView("position"); setAErr(""); }}>Cancel</Button>
            </div>
          </div>
        )}

        {/* ============ child issued ============ */}
        {inHolder && view === "childIssued" && childIssued && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Assignment created</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              Recorded. It's open to the assignee now:
              their access code below goes on the mailing packet with the instrument. These are the values the register generated; carry them onto
              the instrument you sign.
            </p>

            <Rows data={[
              ["Assignment ID", childIssued.id],
              ["Bond", childIssued.bond],
              ["Parent", childIssued.parent],
              ["Assignor", childIssued.assignor],
              ["Assignee", childIssued.party],
              ["Attention of", childIssued.contact],
              ["Position", childIssued.position || "—"],
              ["Amount", usd(childIssued.units)],
              ["Proportion", pct(childIssued.units, childIssued.bond)],
              ["Status", LABEL[childIssued.status]],
              ["Document hash", shortHash(childIssued.docHash)],
            ]} />

            <div className="mt-5">
              <Label>{childIssued.party}'s access code</Label>
              {!childCode ? (
                <div style={{ fontSize: 14, color: T.inkSoft, padding: "14px 0" }}>Saving the assignment…</div>
              ) : childCode.error ? (
                <Note kind="warn">{childCode.error}</Note>
              ) : (
                <>
                  <div className="px-3 py-4 mb-3 text-center" style={{ border: "2px solid " + T.ink, borderRadius: 2, background: T.white,
                    fontSize: 24, letterSpacing: "0.08em", color: T.ink, fontVariantNumeric: "tabular-nums", userSelect: "all" }}>
                    {childCode.code}
                  </div>
                  <div className="mb-3"><Button onClick={() => printFor({ ...childIssued, ...(reg.find((x) => x.id === childIssued.id) || {}), address: childIssued.address }, childCode.code, childCode.link, childIssued)}>Print mailing packet</Button></div>
                  <Note kind="warn">
                    <strong style={{ fontWeight: 600 }}>Keep it private.</strong> Print the mailing packet: one letter with the
                    assignment's entries, its own link and this code. Send it with your signed instrument to {childIssued.party} in one certified
                    mailing, then record its delivery receipt below. {childIssued.party} opens the link on the letter, enters
                    this code, and can connect their wallet to receive the units. You can show the code and print the packet
                    again from your record at any time.
                  </Note>
                  {(() => { const cur = reg.find((x) => x.id === childIssued.id) || childIssued;
                    return <MailingRow rec={cur} onSave={(f) => recordMailingOf(cur, f)} />; })()}
                </>
              )}
            </div>

            <div className="mt-4">
              <Note kind="caution">
                You can cancel this yourself and take the {usd(childIssued.units)} back until{" "}
                {childIssued.party}'s delivery receipt is recorded. After that only they can accept or
                reject it.
              </Note>
            </div>

            <div className="mt-5">
              <Button onClick={() => setView("position")}>Back to my record</Button>
            </div>
          </div>
        )}

        {/* ============ a pledge's lender ============ */}
        {inHolder && view === "lender" && open && session.current?.lender && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Pledge of {open.id}</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              {open.status === "Locked"
                ? open.party + " pledged this assignment to " + open.pledgeTo + ". While it's pledged it can't be assigned out, redeemed or replaced, and only you can release it: not the assignee, not the issuer."
                : "The pledge is released. Nothing else is yours to do here."}
            </p>
            <Rows data={[
              ["Assignee", open.party],
              ["Amount", usd(open.units)],
              ["Bond", open.bond],
              ["Issuer", issuerOf(open)],
              ...(open.status === "Locked" ? [["Pledged on", open.lockedOn || "—"]] : []),
            ]} />
            {canton?.enabled && canton.party && (
              <div style={{ fontSize: 13, color: T.inkSoft, marginTop: 10 }} data-testid="canton-standing">
                On Canton: {canton.toSign?.length ? "your release is waiting for your key's signature" : open.status === "Locked" ? "you're named as its lender" : "released"}
                {canton.toSign?.length ? <> · <button onClick={() => runCanton()} style={{ ...cantonLink }}>Review and sign</button></> : null}
              </div>
            )}
            {canton?.enabled && canton.party && <CantonRecord token={session.current.token} ui={cantonUi} />}
            {session.current && (
              <div style={{ fontSize: 13, marginTop: 10 }}>
                <button data-testid="print-extract" style={{ ...cantonLink }}
                  onClick={() => openExtract("/api/holder/extract", { token: session.current.token }).catch((e) => flash(e.message))}>
                  Print a certified extract of this record</button>
              </div>
            )}
            {open.status === "Locked" && <HolderWallet onChange={() => reload().catch(() => {})} token={session.current.token} lender flash={flash} />}
            {open.status === "Locked" && (
              <div className="mt-5 space-y-3">
                <Button danger onClick={releasePledge}>Release the pledge</Button>
              </div>
            )}
          </div>
        )}

        {/* ============ lock confirm ============ */}
        {inHolder && view === "lockConfirm" && open && (
          <div>
            <h1 style={{ fontFamily: serif, fontSize: 27, color: T.ink, lineHeight: 1.25 }}>Lock this record</h1>
            <p style={{ color: T.inkSoft, fontSize: 15, lineHeight: 1.6, margin: "10px 0 20px", maxWidth: "62ch" }}>
              Locking takes effect immediately and blocks assigning out. A signed
              lock notice is recorded with the reason you give.
            </p>

            <Label>Reason</Label>
            <div className="mb-4" style={{ border: "1px solid " + T.rule, borderRadius: 2 }}>
              {LOCK_KINDS.map(([k, l], i) => (
                <label key={k} className="flex items-center gap-3 px-3 py-2"
                  style={{ background: i % 2 ? T.band : T.white, fontSize: 14, color: T.ink, cursor: "pointer" }}>
                  <input type="radio" name="lockKind" checked={lockKind === k} onChange={() => setLockKind(k)} />
                  {l}
                </label>
              ))}
            </div>

            {lockKind === "pledge" && (
              <div className="mb-4">
                <Field label="Lender's legal name" value={lockLender} onChange={setLockLender} placeholder="First Bank, N.A." />
                <Field label="Lender's contact (optional)" value={lockLenderContact} onChange={setLockLenderContact} placeholder="Name, email or address" />
              </div>
            )}
            <Note kind="caution">
              {lockKind === "pledge"
                ? "You'll get an access code to give your lender. Once they open the pledge with it, only they can release it: not you, not the issuer. Until then you can withdraw it."
                : "You can unlock it yourself at any time. Nobody else can, not even the issuer."}
            </Note>
            <div className="mt-5 space-y-3">
              <Button disabled={lockKind === "pledge" && !lockLender.trim()} onClick={lock}>Lock it</Button>
              <Button variant="quiet" onClick={() => setView("position")}>Cancel</Button>
            </div>
          </div>
        )}

        {/* ============ verify ============ */}
        {tab === "verify" && <VerifyRegister reg={reg} bonds={bonds} events={events} issuerOf={issuerOf} nfts={nfts} nftLedger={nftLedger} />}
      </div>

      {approving && session.current && (
        <XamanRequest req={approving.req} token={session.current.token} title="Approve in Xaman"
          onSigned={(uuid) => { const r = approving.resolve; setApproving(null); r(uuid); }}
          onCancel={() => { const r = approving.reject; setApproving(null); r(new Error("Not approved in Xaman, so nothing was saved.")); }}>
          Approve this change ({approving.what}) from your connected wallet. It isn't saved until you do.
        </XamanRequest>
      )}
      {signing && (
        <div className="fixed left-0 right-0 flex justify-center px-4" style={{ top: 18, zIndex: 61 }}>
          <div className="px-4 py-3" style={{ background: T.white, color: T.ink, border: "1px solid " + T.ink, borderRadius: 2,
            fontSize: 14, maxWidth: 520, fontFamily: sans, lineHeight: 1.5 }}>
            Confirm with your passkey to sign this change. It isn't saved until you do.
          </div>
        </div>
      )}
      {cantonAsk && (
        <CantonAsk question={cantonAsk.question} ui={cantonUi}
          onAnswer={(yes) => { const r = cantonAsk.resolve; setCantonAsk(null); r(yes); }} />
      )}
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
