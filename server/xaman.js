// Xaman (formerly XUMM), the XRP Ledger wallet app, for issuer sign-in: SignIn requests through
// Xaman's platform API with the app's key and secret (XAMAN_API_KEY, XAMAN_API_SECRET), server side
// only. Endpoints and fields as in Xaman's official SDK (xumm-sdk): POST /payload,
// GET /payload/<uuid>, GET /kyc-status/<account>, headers x-api-key / x-api-secret.

const API = () => (process.env.XAMAN_API_URL || "https://xumm.app/api/v1/platform").replace(/\/+$/, "");
const R_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

export const configured = () => !!(process.env.XAMAN_API_KEY && process.env.XAMAN_API_SECRET);

export class XamanError extends Error {}

async function call(path, { method = "GET", body } = {}) {
  if (!configured()) throw new XamanError("Xaman isn't set up on this site yet.");
  let res;
  try {
    res = await fetch(API() + "/" + path, {
      method,
      headers: { "Content-Type": "application/json", "x-api-key": process.env.XAMAN_API_KEY, "x-api-secret": process.env.XAMAN_API_SECRET },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new XamanError("Xaman didn't answer. Try again in a moment.");
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new XamanError("Xaman refused the request (" + res.status + ").");
  return json;
}

/** A SignIn request: approving it proves control of the account the person picks; nothing goes on the ledger. */
export async function createSignIn({ identifier, instruction, returnUrl, expireMinutes = 5 }) {
  const r = await call("payload", {
    method: "POST",
    body: {
      txjson: { TransactionType: "SignIn" },
      options: { submit: false, expire: expireMinutes, ...(returnUrl ? { return_url: { web: returnUrl, app: returnUrl } } : {}) },
      custom_meta: { identifier, instruction },
    },
  });
  if (!r.uuid || !r.next?.always || !r.refs?.qr_png) throw new XamanError("Xaman's answer was incomplete.");
  return { uuid: r.uuid, link: r.next.always, qrPng: r.refs.qr_png };
}

/** Where a SignIn request stands: pending, expired, cancelled, rejected, or signed by `account`. */
export async function readSignIn(uuid) {
  const r = await call("payload/" + encodeURIComponent(uuid));
  const m = r.meta || {};
  if (m.uuid !== uuid || r.payload?.tx_type !== "SignIn") throw new XamanError("Xaman returned a different request.");
  if (m.signed) {
    const account = r.response?.account || "";
    if (!R_ADDRESS.test(account)) throw new XamanError("Xaman didn't return the signing account.");
    return { state: "signed", account, identifier: r.custom_meta?.identifier ?? null };
  }
  if (m.cancelled) return { state: "cancelled" };
  if (m.expired) return { state: "expired" };
  if (m.resolved) return { state: "rejected" };
  return { state: "pending" };
}

/** Where a transaction request stands: pending, expired, cancelled, rejected, or signed (with its txid). */
export async function readPayload(uuid) {
  const r = await call("payload/" + encodeURIComponent(uuid));
  const m = r.meta || {};
  if (m.uuid !== uuid) throw new XamanError("Xaman returned a different request.");
  if (m.signed) return { state: "signed", account: r.response?.account || null, txid: r.response?.txid || null, type: r.payload?.tx_type || null };
  if (m.cancelled) return { state: "cancelled" };
  if (m.expired) return { state: "expired" };
  if (m.resolved) return { state: "rejected" };
  return { state: "pending" };
}

/** Xaman's KYC flag for the account; null when Xaman couldn't be asked. */
export async function kycApproved(account) {
  if (!R_ADDRESS.test(account)) return null;
  try {
    const r = await call("kyc-status/" + account);
    return typeof r.kycApproved === "boolean" ? r.kycApproved : null;
  } catch { return null; }
}

/** A transaction for someone to sign in Xaman and submit to the ledger (e.g. accepting an NFT offer). */
export async function createPayload({ txjson, instruction, expireMinutes = 60, network }) {
  const r = await call("payload", {
    method: "POST",
    body: { txjson, options: { submit: true, expire: expireMinutes, ...(network ? { force_network: network } : {}) }, custom_meta: { instruction } },
  });
  if (!r.uuid || !r.next?.always || !r.refs?.qr_png) throw new XamanError("Xaman's answer was incomplete.");
  return { uuid: r.uuid, link: r.next.always, qrPng: r.refs.qr_png };
}
