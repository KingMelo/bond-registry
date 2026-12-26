// Shared register, kept in Postgres behind the API.
// Each app keeps working with plain React state (reg, bonds, events). Every
// change is diffed against what the server last confirmed and saved as one
// commit; changes from the other app arrive by polling.

import { useCallback, useEffect, useRef, useState } from "react";

const POLL_MS = 4000;

// The build this page was loaded from; when the server answers from a newer one, the page offers a reload.
let pageBuild = null;
const staleListeners = new Set();
export const onNewVersion = (fn) => { staleListeners.add(fn); return () => staleListeners.delete(fn); };

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const build = res.headers.get("x-registry-build");
  if (build) { if (!pageBuild) pageBuild = build; else if (build !== pageBuild) staleListeners.forEach((fn) => fn()); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Request failed (" + res.status + ").");
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Opens a certified extract (a page the server builds) in a new tab, ready to print.
 * The tab is opened at the click, before the request, so the browser doesn't block it.
 */
export async function openExtract(url, body) {
  const w = window.open("", "_blank");
  if (w) w.document.write("<p style='font:15px system-ui;padding:24px'>Preparing the certified extract…</p>");
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "The extract couldn't be made (" + res.status + ").");
    const html = await res.text();
    if (w) { w.document.open(); w.document.write(html); w.document.close(); }
    else { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([html], { type: "text/html" })); a.download = "register-extract.html"; a.click(); }
  } catch (e) { if (w) w.close(); throw e; }
}

export const api = {
  signIn: (id, passkey) => call("POST", "/api/holder/signin", { id, passkey }),
  holderPrepare: (body) => call("POST", "/api/holder/prepare", body),
  holderStart: (id, link) => call("POST", "/api/holder/start", link ? { link } : { id }),
  issuerLedger: (issuer) => call("POST", "/api/issuer/ledger", { issuer }),
  issuerLedgerWalletStart: (issuer) => call("POST", "/api/issuer/ledger/wallet/start", { issuer }),
  issuerLedgerWalletFinish: (issuer, uuid) => call("POST", "/api/issuer/ledger/wallet/finish", { issuer, uuid }),
  issuerLedgerAsk: (issuer, id) => call("POST", "/api/issuer/ledger/ask", { issuer, id }),
  issuerLedgerAnswer: (issuer, id) => call("POST", "/api/issuer/ledger/answer", { issuer, id }),
  walletReset: (issuer, id, body) => call("POST", "/api/issuer/record/wallet-reset", { issuer, id, ...body }),
  mailingReturned: (issuer, id, body) => call("POST", "/api/issuer/record/mailing-returned", { issuer, id, ...body }),
  holderMailingReturned: (token, id, body) => call("POST", "/api/holder/mailing-returned", { token, id, ...body }),
  deleteRecord: (issuer, id) => call("POST", "/api/issuer/record/delete", { issuer, id }),
  recordLink: (issuer, id) => call("POST", "/api/issuer/record-link", { issuer, id }),
  signInPasskey: (body) => call("POST", "/api/holder/signin-passkey", body),
  holderMine: (token) => call("POST", "/api/holder/mine", { token }),
  assigneeCode: (token, id) => call("POST", "/api/holder/assignee-code", { token, id }),
  holderApprove: (token, challenges, what) => call("POST", "/api/holder/approve", { token, challenges, what }),
  holderXamanCheck: (token, uuid) => call("POST", "/api/holder/xaman/check", { token, uuid }),
  holderWalletStart: (token) => call("POST", "/api/holder/wallet/start", { token }),
  holderWalletFinish: (token, uuid, approval) => call("POST", "/api/holder/wallet/finish", { token, uuid, ...(approval ? { approval } : {}) }),
  // Canton (pilot): status, key setup and changes, and acts signed on Canton.
  canton: (step, body) => call("POST", "/api/holder/canton/" + step, body),
  extractConfirm: (id) => call("GET", "/api/extract/" + encodeURIComponent(id)),
  setPasskey: (issuer, id, passkey) => call("POST", "/api/issuer/passkey", { issuer, id, passkey }),
  revealAccessCode: (issuer, id) => call("POST", "/api/issuer/access-code/reveal", { issuer, id }),
  clearLockout: (issuer, id) => call("POST", "/api/issuer/clear-lockout", { issuer, id }),
  me: () => call("GET", "/api/auth/me"),
  setup: (body) => call("POST", "/api/auth/setup", body),
  signup: (body) => call("POST", "/api/auth/signup", body),
  login: (email, password) => call("POST", "/api/auth/login", { email, password }),
  logout: () => call("POST", "/api/auth/logout"),
  setName: (name) => call("POST", "/api/auth/name", { name }),
  setLegalName: (issuer, legalName) => call("POST", "/api/issuer/legal-name", { issuer, legalName }),
  setContactEmail: (issuer, email) => call("POST", "/api/issuer/contact-email", { issuer, email }),
  forgot: (email) => call("POST", "/api/auth/forgot", { email }),
  resetPassword: (token, password) => call("POST", "/api/auth/reset", { token, password }),
  createIssuer: (legalName, issuerCode) => call("POST", "/api/issuers", { legalName, issuerCode }),
  team: (issuer) => call("GET", "/api/team?issuer=" + encodeURIComponent(issuer)),
  invite: (issuer) => call("POST", "/api/team/invite", { issuer }),
  // Wallet sign-in (issuer console): Xaman, Stellar and Hedera
  xamanStart: (purpose) => call("POST", "/api/auth/xaman/start", { purpose }),
  xamanCheck: (id) => call("POST", "/api/auth/xaman/check", { id }),
  xamanFinish: (id) => call("POST", "/api/auth/xaman/finish", { id }),
  walletChallenge: (body) => call("POST", "/api/auth/wallet/challenge", body),
  walletProve: (id, signature) => call("POST", "/api/auth/wallet/prove", { id, signature }),
  wallets: () => call("GET", "/api/auth/wallets"),
  removeWallet: (id) => call("POST", "/api/auth/wallets/remove", { id }),
  // XRPL NFTs (issuer console)
  nftSettings: (issuer, ref, settings) => call("POST", "/api/issuer/nft/settings", { issuer, ref, ...settings }),
  nftLedgerRequest: (issuer, ref, approve, reason) => call("POST", "/api/issuer/nft/ledger-request", { issuer, ref, approve, reason }),
  holderNftRequest: (token, withdraw) => call("POST", "/api/holder/nft/request", { token, ...(withdraw ? { withdraw: true } : {}) }),
  nftReissue: (issuer, ref) => call("POST", "/api/issuer/nft/reissue", { issuer, ref }),
  nftAcceptLink: (issuer, ref) => call("POST", "/api/issuer/nft/accept-link", { issuer, ref }),
  holderNftWallet: (token, wallet, ledger) => call("POST", "/api/holder/nft/wallet", { token, wallet, ...(ledger ? { ledger } : {}) }),
  holderAddToken: (token) => call("POST", "/api/holder/units/add-token", { token }),
  holderAddTokenCheck: (token, uuid) => call("POST", "/api/holder/units/add-token/check", { token, uuid }),
  holderNftAccept: (token) => call("POST", "/api/holder/nft/accept-link", { token }),
  // platform console
  summary: () => call("GET", "/api/platform/summary"),
  platformIssuers: () => call("GET", "/api/platform/issuers"),
  setIssuerStatus: (id, status) => call("POST", "/api/platform/issuers/" + encodeURIComponent(id) + "/status", { status }),
  platformBonds: () => call("GET", "/api/platform/bonds"),
  reviewBond: (id, decision, note) => call("POST", "/api/platform/bonds/" + encodeURIComponent(id) + "/review", { decision, note }),
  staff: () => call("GET", "/api/platform/staff"),
  staffInvite: () => call("POST", "/api/platform/invite"),
};

const byId = (list, key = "id") => new Map(list.map((x) => [x[key], x]));

// `issuer` scopes the issuer console to one issuer; the holder portal leaves it out.
// `beforeCommit`, when given, adds to each save: the holder portal uses it to get the holder's
// approval for the acts the save makes (in Xaman, once a wallet is connected).
export function useRegistry({ onNotice, issuer, beforeCommit } = {}) {
  const [reg, setReg] = useState([]);
  const [bonds, setBonds] = useState([]);
  const [events, setEvents] = useState([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState({ issuer: null, issuers: [], responseDays: 30, nfts: [], nftLedger: null });
  const scope = issuer ? "issuer=" + encodeURIComponent(issuer) : "";
  const stateUrl = (since) => "/api/state?" + [scope, since != null ? "since=" + since : ""].filter(Boolean).join("&");

  const synced = useRef({ version: 0, reg: new Map(), bonds: new Map(), events: new Set() });
  const latest = useRef({ reg, bonds, events });
  // After a save, the server's copy carries what only it works out (fingerprints, matches):
  // the next poll takes the whole state, once nothing local is waiting to be saved.
  const refetch = useRef(false);
  latest.current = { reg, bonds, events };
  const busy = useRef(false);
  const notice = useRef(onNotice);
  notice.current = onNotice;
  const before = useRef(beforeCommit);
  before.current = beforeCommit;

  const adopt = useCallback((s) => {
    synced.current = {
      version: s.version,
      reg: byId(s.reg),
      bonds: byId(s.bonds),
      events: new Set(s.events.map((e) => e.eid)),
    };
    latest.current = { reg: s.reg, bonds: s.bonds, events: s.events };
    setReg(s.reg); setBonds(s.bonds); setEvents(s.events);
    setInfo({ issuer: s.issuer || null, issuers: s.issuers || [], responseDays: s.responseDays || 30, nfts: s.nfts || [], nftLedger: s.nftLedger || null });
  }, []);

  const reload = useCallback(async () => {
    const s = await call("GET", stateUrl());
    adopt(s);
    setReady(true);
    setError("");
    return s;
  }, [adopt, scope]);

  // Anything whose object identity changed since the last confirmed state is
  // sent; the apps always replace a record rather than mutating it.
  const flush = useCallback(async () => {
    if (busy.current) return;
    const { reg: r, bonds: b, events: ev } = latest.current;
    const s = synced.current;
    const changedReg = r.filter((a) => s.reg.get(a.id) !== a);
    const changedBonds = b.filter((x) => s.bonds.get(x.id) !== x);
    const newEvents = ev.filter((e) => !s.events.has(e.eid));
    if (!changedReg.length && !changedBonds.length && !newEvents.length) return;

    busy.current = true;
    try {
      const body = { issuer, base: s.version, reg: changedReg, bonds: changedBonds, events: newEvents };
      const extra = before.current ? await before.current(body) : null;
      const { version, revs } = await call("POST", "/api/commit", { ...body, ...(extra || {}) });
      // Carry the server's new revisions forward. A record that was edited again while
      // this save was in flight keeps the newer edit, which then saves with the new revision.
      // Each saved copy is made once, here: the state updates below reuse the same objects, so
      // the confirmed copy and the one on screen stay identical (and nothing is sent twice).
      const savedOf = (list, got, map) => new Map(list.map((x) => { const v = { ...x, rev: got[x.id] }; map.set(x.id, v); return [x.id, [x, v]]; }));
      const savedReg = savedOf(changedReg, revs.reg, s.reg), savedBonds = savedOf(changedBonds, revs.bonds, s.bonds);
      const settleAll = (list, saved) => list.map((x) => {
        const hit = saved.get(x.id);
        return !hit ? x : x === hit[0] ? hit[1] : { ...x, rev: hit[1].rev };
      });
      latest.current = { ...latest.current, reg: settleAll(latest.current.reg, savedReg), bonds: settleAll(latest.current.bonds, savedBonds) };
      setReg((cur) => settleAll(cur, savedReg));
      setBonds((cur) => settleAll(cur, savedBonds));
      newEvents.forEach((e) => s.events.add(e.eid));
      s.version = version;
      refetch.current = true;
    } catch (e) {
      await reload().catch(() => {});
      notice.current?.(e.status === 409
        ? "Someone else changed this record before your change was saved. The latest version has been loaded — please redo your last step."
        : e.message + " The register has been reloaded.");
    } finally {
      busy.current = false;
    }
    // Pick up anything changed while the commit was in flight.
    flush();
  }, [reload, issuer]);

  useEffect(() => { if (ready) flush(); }, [reg, bonds, events, ready, flush]);

  useEffect(() => {
    reload().catch((e) => setError(e.message));
    const t = setInterval(async () => {
      if (busy.current) return;
      try {
        const full = refetch.current;
        const s = await call("GET", stateUrl(full ? null : synced.current.version));
        if (s.unchanged || busy.current) return;
        const { reg: r, bonds: b, events: ev } = latest.current;
        const pending = r.some((a) => synced.current.reg.get(a.id) !== a) ||
          b.some((x) => synced.current.bonds.get(x.id) !== x) ||
          ev.some((e) => !synced.current.events.has(e.eid));
        if (!pending) { adopt(s); if (full) refetch.current = false; }
      } catch { /* try again next tick */ }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [reload, adopt, scope]);

  const [stale, setStale] = useState(false);
  useEffect(() => onNewVersion(() => setStale(true)), []);

  return { reg, setReg, bonds, setBonds, events, setEvents, ready, error, reload, stale,
    issuerInfo: info.issuer, issuers: info.issuers, responseDays: info.responseDays, nfts: info.nfts, nftLedger: info.nftLedger };
}

// The end of the response period: the date sent plus the response days, or null before mailing.
// If no authenticated response is recorded by then, the register records only that; it doesn't
// decide what follows, which is for counsel.
export function responseDeadline(rec, days) {
  if (!rec?.deliveredAt) return null;
  const d = new Date(new Date(rec.deliveredAt).getTime() + days * 86400000);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Hashes are long; show the ends.
export const shortHash = (h) => (typeof h === "string" && h.length > 20 ? h.slice(0, 10) + "…" + h.slice(-6) : h || "—");

// Reads a dollar amount typed into an amount box and returns it in cents, the unit every
// amount is stored in. "$9,428.87" is 942887; three or more decimal places are refused.
// String arithmetic, so nothing is rounded by floating point.
export function parseUnits(text) {
  const t = String(text || "").replace(/[$,\s]/g, "");
  if (!t) return { units: 0, error: "Enter an amount." };
  const m = t.match(/^(\d*)(?:\.(\d*))?$/);
  if (!m || (!m[1] && !m[2])) return { units: 0, error: "Enter an amount in dollars and cents, like 9,428.87." };
  if ((m[2] || "").length > 2) return { units: 0, error: "Use at most two decimal places, for cents." };
  const units = parseInt(m[1] || "0", 10) * 100 + parseInt(((m[2] || "") + "00").slice(0, 2), 10);
  if (units <= 0) return { units: 0, error: "Enter an amount above zero." };
  return { units };
}

// Cents as dollars, always with both decimal places.
export const dollars = (cents) =>
  "$" + (Number(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const today = () =>
  new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export const stamp = () => {
  const d = new Date();
  return today() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
};

export const newEid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// 16 characters from a set without look-alikes (no 0/O, 1/I/L), in groups of four.
export function generatePasskey() {
  const set = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let chars = "";
  while (chars.length < 16) {
    // Rejection sampling keeps every character equally likely.
    for (const b of crypto.getRandomValues(new Uint8Array(32)))
      if (b < 248 && chars.length < 16) chars += set[b % set.length];
  }
  return chars.match(/.{4}/g).join("-");
}

export function Loading({ error }) {
  return (
    <div style={{ padding: "48px 18px", textAlign: "center", fontFamily: "'IBM Plex Sans', system-ui, sans-serif",
      color: error ? "#A32F2B" : "#5C6472", fontSize: 14 }}>
      {error ? "Couldn't load the register: " + error : "Loading the register…"}
    </div>
  );
}

// ------------------------------------------------------------------ assignment IDs
//
// An assignment the issuer makes is <bond>-A00001, -A00002, …: each is tied to its original assignor
// and secured party. Every assign-out under it, however far down the line, is A00001-1, A00001-2, …:
// one dash, one count of how many times that assignment has been assigned out. Which record each
// came from is its parent, kept on the record.

/** The issuer-made assignment an ID belongs to: <bond>-A00001 for A00001 and A00001-7 alike. */
export const rootId = (id) => String(id).replace(/(-A\d+)-\d+$/, "$1");

/** The next issuer-made ID on a bond: one past the highest A-number in use (assign-outs don't count). */
export function nextIssuedId(reg, bondId) {
  // Numbers held by replacement proposals count too, so a consent never finds its number taken.
  const n = reg.filter((a) => a.bond === bondId).flatMap((a) => [a.id, a.replacement?.newId]).map((id) => /-A(\d+)$/.exec(id || "")?.[1]).filter(Boolean)
    .reduce((m, x) => Math.max(m, Number(x)), 0);
  return bondId + "-A" + String(n + 1).padStart(5, "0");
}

/** The next assign-out ID under the same issuer-made assignment: <root>-<n>, one past the highest in use. */
export function nextChildId(reg, parentId) {
  const root = rootId(parentId);
  const re = new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-(\\d+)$");
  // A number a pending replacement proposal has reserved is taken too.
  const ids = reg.flatMap((a) => [a.id, a.replacement && !a.replacement.withdrawnOn && !a.replacementAnswer ? a.replacement.newId : null]).filter(Boolean);
  const n = ids.map((id) => re.exec(id)?.[1]).filter(Boolean).reduce((m, x) => Math.max(m, Number(x)), 0);
  return root + "-" + (n + 1);
}
