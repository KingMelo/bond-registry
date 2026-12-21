// Stellar and Hedera wallets for issuer sign-in. The server writes a one-time challenge, the
// wallet signs it, and the signature is checked here against the wallet's own key; nothing is
// sent to either ledger.
//
//   Stellar  a challenge transaction (the wallet's own account at sequence 0, so no ledger would
//            ever accept it), signed by the address, as SEP-10 does. Freighter, xBull, Lobstr…
//   Hedera   a text message signed with hedera_signMessage over WalletConnect (HIP-820): the
//            wallet signs "\x19Hedera Signed Message:\n" + length + message and returns a
//            SignatureMap. The account's key comes from Hedera's mirror node; single ED25519 or
//            ECDSA (secp256k1) keys only. HashPack, Blade, Kabila…

import { Account, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { ed25519 } from "@noble/curves/ed25519";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

export class WalletError extends Error {}

/* ---------------- Stellar ---------------- */

export const STELLAR = process.env.STELLAR_NETWORK === "testnet"
  ? { name: "testnet", passphrase: Networks.TESTNET }
  : { name: "public", passphrase: Networks.PUBLIC };

export const stellarAddressOk = (a) => typeof a === "string" && StrKey.isValidEd25519PublicKey(a);

/** The transaction the wallet at `address` signs to prove it holds the key. */
export function stellarChallenge(address, nonce, minutes) {
  if (!stellarAddressOk(address)) throw new WalletError("That isn't a Stellar address (it starts with G).");
  const now = Math.floor(Date.now() / 1000);
  return new TransactionBuilder(new Account(address, "-1"), {
    fee: "100", networkPassphrase: STELLAR.passphrase, timebounds: { minTime: now, maxTime: now + minutes * 60 },
  })
    .addOperation(Operation.manageData({ name: "registrar sign-in", value: nonce.slice(0, 64) }))
    .build()
    .toXDR();
}

/** Whether `signedXdr` is the challenge, unchanged, signed by `address`. */
export function stellarSigned(address, challengeXdr, signedXdr) {
  try {
    const original = TransactionBuilder.fromXDR(challengeXdr, STELLAR.passphrase);
    const signed = TransactionBuilder.fromXDR(String(signedXdr || ""), STELLAR.passphrase);
    const hash = Buffer.from(signed.hash());
    if (!hash.equals(Buffer.from(original.hash()))) return false;
    const kp = Keypair.fromPublicKey(address);
    const hint = Buffer.from(kp.signatureHint());
    return signed.signatures.some((s) => Buffer.from(s.hint.value).equals(hint) && kp.verify(hash, Buffer.from(s.signature.value)));
  } catch {
    return false;
  }
}

/* ---------------- Hedera ---------------- */

export const HEDERA = process.env.HEDERA_NETWORK === "testnet"
  ? { name: "testnet", chain: "hedera:testnet", mirror: "https://testnet.mirrornode.hedera.com" }
  : { name: "mainnet", chain: "hedera:mainnet", mirror: "https://mainnet-public.mirrornode.hedera.com" };
const mirrorUrl = () => (process.env.HEDERA_MIRROR_URL || HEDERA.mirror).replace(/\/+$/, "");

export const hederaAccountOk = (a) => typeof a === "string" && /^0\.0\.\d{1,12}$/.test(a);

/** The text the Hedera account signs. */
export function hederaChallenge(account, { site, nonce, minutes }) {
  if (!hederaAccountOk(account)) throw new WalletError("That isn't a Hedera account ID (like 0.0.12345).");
  const now = new Date();
  return [
    "Sign in to the Registrar at " + site + ".",
    "",
    "Account: " + account,
    "Request: " + nonce,
    "Issued: " + now.toISOString(),
    "Expires: " + new Date(now.getTime() + minutes * 60_000).toISOString(),
    "",
    "Signing costs nothing and sends no transaction.",
  ].join("\n");
}

/** What hedera_signMessage signs: the message with Hedera's prefix (HIP-820). */
export const hederaPrefixed = (message) => Buffer.from("\x19Hedera Signed Message:\n" + message.length + message, "utf8");

// The few protobuf fields of a SignatureMap: repeated SignaturePair sigPair = 1, and in each
// pair pubKeyPrefix = 1, ed25519 = 3, ECDSA_secp256k1 = 6.
function fields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let n = 0, shift = 0, b;
    do {
      if (i >= buf.length) throw new WalletError("Bad signature map.");
      b = buf[i++]; n += (b & 0x7f) * 2 ** shift; shift += 7;
    } while (b & 0x80);
    return n;
  };
  while (i < buf.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new WalletError("Bad signature map.");
      out.push({ field, bytes: buf.subarray(i, i + len) }); i += len;
    } else if (wire === 0) varint();
    else throw new WalletError("Bad signature map.");
  }
  return out;
}
export function signaturePairs(base64) {
  const map = Buffer.from(String(base64 || ""), "base64");
  return fields(map).filter((f) => f.field === 1).map((f) => {
    const p = { prefix: Buffer.alloc(0), ed25519: null, ecdsa: null };
    for (const x of fields(f.bytes)) {
      if (x.field === 1) p.prefix = Buffer.from(x.bytes);
      if (x.field === 3) p.ed25519 = Buffer.from(x.bytes);
      if (x.field === 6) p.ecdsa = Buffer.from(x.bytes);
    }
    return p;
  });
}

const ED_DER = "302a300506032b6570032100";
const EC_DER = "3036301006072a8648ce3d020106052b8104000a032200";

/** The account's key from the mirror node: { type: "ed25519" | "ecdsa", key: Buffer }. */
export async function hederaKey(account) {
  let res;
  try {
    res = await fetch(mirrorUrl() + "/api/v1/accounts/" + encodeURIComponent(account), { signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new WalletError("Hedera's mirror node didn't answer. Try again in a moment.");
  }
  if (res.status === 404) throw new WalletError("Hedera has no account " + account + ".");
  const j = await res.json().catch(() => null);
  if (!res.ok || !j) throw new WalletError("Hedera's mirror node refused the request (" + res.status + ").");
  if (j.deleted) throw new WalletError("Hedera account " + account + " was deleted.");
  const t = j.key?._type, hex = String(j.key?.key || "").toLowerCase();
  if (t === "ED25519") {
    const raw = hex.startsWith(ED_DER) ? hex.slice(ED_DER.length) : hex;
    if (!/^[0-9a-f]{64}$/.test(raw)) throw new WalletError("Hedera returned a key we can't read.");
    return { type: "ed25519", key: Buffer.from(raw, "hex") };
  }
  if (t === "ECDSA_SECP256K1") {
    const raw = hex.startsWith(EC_DER) ? hex.slice(EC_DER.length) : hex;
    if (!/^0[23][0-9a-f]{64}$/.test(raw)) throw new WalletError("Hedera returned a key we can't read.");
    return { type: "ecdsa", key: Buffer.from(raw, "hex") };
  }
  throw new WalletError("This Hedera account has a multi-signature key. Use an account with a single key (HashPack's and Blade's usual accounts do).");
}

/** Whether `signatureMap` (base64) holds a signature of `message` by `key`. */
export function hederaSigned(key, message, signatureMap) {
  let pairs;
  try { pairs = signaturePairs(signatureMap); } catch { return false; }
  const bytes = hederaPrefixed(message);
  return pairs.some((p) => {
    if (p.prefix.length && !key.key.subarray(0, p.prefix.length).equals(p.prefix)) return false;
    try {
      if (key.type === "ed25519" && p.ed25519?.length === 64) return ed25519.verify(p.ed25519, bytes, key.key);
      if (key.type === "ecdsa" && p.ecdsa?.length === 64) return secp256k1.verify(p.ecdsa, keccak_256(bytes), key.key, { lowS: false });
    } catch { /* a malformed signature is simply not a match */ }
    return false;
  });
}
