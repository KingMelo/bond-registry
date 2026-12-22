// Wallet sign-in for issuer accounts, end to end: Xaman (against a stand-in for Xaman's platform
// API), Stellar (keys made here, signing the challenge transaction) and Hedera (ED25519 and ECDSA
// keys made here, signing as hedera_signMessage does, against a stand-in for the mirror node).
// Connect while signed in, sign in with it, and the refusals; then the screens in a browser.
//
// Needs Postgres on 127.0.0.1:54329 and the apps built (npm run build). Run from the repo root:
//   node e2e/wallet-signin-e2e.mjs [screenshot-dir]
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");
const { Keypair, Networks, TransactionBuilder } = require("@stellar/stellar-sdk");
const { ed25519 } = await import("@noble/curves/ed25519");
const { secp256k1 } = await import("@noble/curves/secp256k1");
const { keccak_256 } = await import("@noble/hashes/sha3");

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SHOTS = process.argv[2] || null;
const DB = "postgres://postgres@127.0.0.1:54329/xse";
const I = "http://localhost:5012";
const XPORT = 5099;
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// The stand-in for Xaman: payloads it issued, and what the person did with each.
const payloads = new Map(); let seq = 0;
const approve = (id, account, identifier) => { for (const p of payloads.values()) if (p.identifier === id) Object.assign(p, { signed: true, account, ...(identifier ? { identifier } : {}) }); };
// Hedera accounts: ED25519 and ECDSA keys, and one with a key list (refused).
const hederaAccounts = new Map();
const edKey = ed25519.utils.randomPrivateKey(), ecKey = secp256k1.utils.randomPrivateKey();
hederaAccounts.set("0.0.1001", { type: "ed25519", priv: edKey, mirror: { _type: "ED25519", key: Buffer.from(ed25519.getPublicKey(edKey)).toString("hex") } });
hederaAccounts.set("0.0.1002", { type: "ecdsa", priv: ecKey, mirror: { _type: "ECDSA_SECP256K1", key: Buffer.from(secp256k1.getPublicKey(ecKey, true)).toString("hex") } });
hederaAccounts.set("0.0.1003", { type: "list", mirror: { _type: "ProtobufEncoded", key: "2a0408011200" } });
// A SignatureMap as hedera_signMessage returns it: the prefixed message signed, in protobuf, base64.
const pb = (field, bytes) => Buffer.concat([Buffer.from([(field << 3) | 2, bytes.length]), Buffer.from(bytes)]);
function hederaSign(account, message, keyOverride) {
  const a = hederaAccounts.get(account);
  const bytes = Buffer.from("\x19Hedera Signed Message:\n" + message.length + message, "utf8");
  if (a.type === "ed25519") {
    const priv = keyOverride || a.priv;
    return pb(1, Buffer.concat([pb(1, ed25519.getPublicKey(priv)), pb(3, ed25519.sign(bytes, priv))])).toString("base64");
  }
  const sig = secp256k1.sign(keccak_256(bytes), a.priv).toCompactRawBytes();
  return pb(1, Buffer.concat([pb(1, secp256k1.getPublicKey(a.priv, true)), pb(6, sig)])).toString("base64");
}
const stellarSign = (xdr, kp) => { const t = TransactionBuilder.fromXDR(xdr, Networks.PUBLIC); t.sign(kp); return t.toXDR(); };

const fake = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d));
  req.on("end", () => {
    const send = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (!req.url.startsWith("/mirror/") && (req.headers["x-api-key"] !== "k" || req.headers["x-api-secret"] !== "s")) return send({ error: "auth" }, 403);
    const path = req.url.replace("/api/v1/platform/", "");
    if (path === "payload" && req.method === "POST") {
      const b = JSON.parse(body);
      if (b.txjson?.TransactionType !== "SignIn" || b.options?.submit !== false) return send({ error: "bad" }, 400);
      const uuid = "00000000-0000-4000-8000-" + String(++seq).padStart(12, "0");
      payloads.set(uuid, { signed: false, identifier: b.custom_meta.identifier });
      // A 1x1 PNG stands in for the QR code.
      const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      return send({ uuid, next: { always: "https://xumm.app/sign/" + uuid }, refs: { qr_png: png } });
    }
    if (path.startsWith("payload/")) {
      const uuid = path.slice(8), p = payloads.get(uuid);
      if (!p) return send({ error: "nf" }, 404);
      return send({ meta: { uuid, resolved: p.signed, signed: p.signed, cancelled: false, expired: false },
        payload: { tx_type: "SignIn" }, response: { account: p.signed ? p.account : null }, custom_meta: { identifier: p.identifier } });
    }
    if (path.startsWith("kyc-status/")) return send({ kycApproved: true });
    // Hedera's mirror node: the accounts made below.
    const acct = req.url.match(/^\/mirror\/api\/v1\/accounts\/(0\.0\.\d+)$/);
    if (acct) return hederaAccounts.has(acct[1]) ? send({ account: acct[1], key: hederaAccounts.get(acct[1]).mirror }) : send({ _status: { messages: [{ message: "Not found" }] } }, 404);
    send({ error: "unknown" }, 404);
  });
});
await new Promise((r) => fake.listen(XPORT, r));

execSync(`psql -h 127.0.0.1 -p 54329 -U postgres -q -c "drop database if exists xse" -c "create database xse"`, { stdio: "ignore" });
const procs = [];
process.on("exit", () => procs.forEach((c) => c.kill()));
await new Promise((res, rej) => {
  const c = spawn("node", ["server/index.js"], { cwd: ROOT, env: { ...process.env, APP: "issuer", PORT: "5012", EXTRA_WALLETS: "stellar,hedera", DATABASE_URL: DB, SEED_SAMPLE: "0",
    ADMIN_SETUP_CODE: "setup-123", PASSKEY_PEPPER: "x", XAMAN_API_URL: `http://127.0.0.1:${XPORT}/api/v1/platform`, XAMAN_API_KEY: "k", XAMAN_API_SECRET: "s",
    HEDERA_MIRROR_URL: `http://127.0.0.1:${XPORT}/mirror`, WALLETCONNECT_PROJECT_ID: "test-project", WALLET_REQUESTS_PER_MINUTE: "500",
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" } });
  procs.push(c); let out = "";
  c.stdout.on("data", (d) => { out += d; if (out.includes("listening")) res(c); });
  c.stderr.on("data", (d) => process.stdout.write("[issuer err] " + d));
  setTimeout(() => rej(new Error("issuer didn't start")), 20000);
});

// A browser of our own: one cookie jar per "browser".
const browser = () => {
  const jar = new Map();
  return async (method, path, body) => {
    const r = await fetch(I + path, { method, headers: { "Content-Type": "application/json", Origin: I,
      Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") }, body: body ? JSON.stringify(body) : undefined });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const v = kv.slice(i + 1);
      if (v === "" || /Max-Age=0/.test(sc)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), v); }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
};
const MINE = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", OTHER = "rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY";

const a = browser();
ok((await a("POST", "/api/auth/signup", { email: "owner@acme.example", password: "long enough pw", name: "Owner", legalName: "Acme Capital", issuerCode: "ACME" })).status === 200, "issuer owner signs up");
const b = browser();
ok((await b("POST", "/api/auth/signup", { email: "other@beta.example", password: "long enough pw", name: "Other", legalName: "Beta Capital", issuerCode: "BETA" })).status === 200, "second issuer signs up");
const opts = (await a("GET", "/api/auth/me")).body.wallets;
ok(opts.xaman === true && opts.stellar.network === "public" && opts.hedera?.chain === "hedera:mainnet" && opts.hedera.projectId === "test-project",
  "/me says which wallets are on: Xaman, Stellar (public network), Hedera (mainnet)");

// Signing in with a Xaman account that isn't connected.
const anon = browser();
let s = await anon("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
ok(s.status === 200 && s.body.qr && s.body.link, "sign-in request starts with a QR code and a link");
ok((await anon("POST", "/api/auth/xaman/check", { id: s.body.id })).body.state === "pending", "pending until approved");
ok((await anon("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 409, "finishing before approval is refused");
approve(s.body.id, MINE);
ok((await anon("POST", "/api/auth/xaman/check", { id: s.body.id })).body.state === "signed", "signed once approved");
let f = await anon("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 403 && /isn't connected/.test(f.body.error), "an unconnected Xaman account can't sign in");
ok((await anon("GET", "/api/auth/me")).body.user === null, "and no session was made");

// Connecting needs a signed-in user.
ok((await anon("POST", "/api/auth/xaman/start", { purpose: "connect" })).status === 401, "connecting needs a sign-in");
s = await a("POST", "/api/auth/xaman/start", { purpose: "connect" });
approve(s.body.id, MINE);
f = await a("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 200 && f.body.address === MINE, "owner connects a Xaman account");
ok((await a("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 400, "the request can't be used twice");
let w = (await a("GET", "/api/auth/wallets")).body.wallets;
ok(w.length === 1 && w[0].address === MINE && w[0].kycApproved === true, "it's listed, with Xaman's KYC flag");
s = await b("POST", "/api/auth/xaman/start", { purpose: "connect" });
approve(s.body.id, MINE);
ok((await b("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 409, "another account can't take the same Xaman account");

// Signing in with it.
const c = browser();
s = await c("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await c("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 200, "signs in with the connected Xaman account");
ok((await c("GET", "/api/auth/me")).body.user?.email === "owner@acme.example", "as the owner, with the owner's issuers");

// Refusals: another browser's request, and a request Xaman returns for something else.
const d = browser(), e = browser();
s = await d("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await e("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 400, "a request started in another browser is refused");
s = await d("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE, "xrq_something_else");
f = await d("POST", "/api/auth/xaman/finish", { id: s.body.id });
ok(f.status === 400 && /different request/.test(f.body.error), "a request Xaman returns for something else is refused");

// Disconnecting.
ok((await b("POST", "/api/auth/wallets/remove", { id: w[0].id })).status === 404, "another account can't disconnect it");
ok((await a("POST", "/api/auth/wallets/remove", { id: w[0].id })).status === 200, "the owner disconnects it");
const g = browser();
s = await g("POST", "/api/auth/xaman/start", { purpose: "sign_in" });
approve(s.body.id, MINE);
ok((await g("POST", "/api/auth/xaman/finish", { id: s.body.id })).status === 403, "a disconnected Xaman account can't sign in");

// Stellar: connect with a key made here, then sign in with it.
const xlm = Keypair.random(), xlmOther = Keypair.random();
const stellarProve = async (who, purpose, kp, signer = kp) => {
  const ch = await who("POST", "/api/auth/wallet/challenge", { purpose, network: "stellar", address: kp.publicKey() });
  if (ch.status !== 200) return ch;
  return who("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: stellarSign(ch.body.sign, signer) });
};
ok((await a("POST", "/api/auth/wallet/challenge", { purpose: "connect", network: "stellar", address: "GNOTANADDRESS" })).status === 400, "stellar: a bad address is refused");
ok((await stellarProve(a, "connect", xlm, xlmOther)).status === 400, "stellar: a signature by another key is refused");
f = await stellarProve(a, "connect", xlm);
ok(f.status === 200 && f.body.address === xlm.publicKey(), "stellar: owner connects a Stellar wallet");
ok((await stellarProve(b, "connect", xlm)).status === 409, "stellar: another account can't take it");
const xs = browser();
ok((await stellarProve(xs, "sign_in", xlm)).status === 200 && (await xs("GET", "/api/auth/me")).body.user?.email === "owner@acme.example",
  "stellar: signs in as the owner");
ok((await stellarProve(browser(), "sign_in", xlmOther)).status === 403, "stellar: an unconnected wallet can't sign in");
{
  const p = browser(), q = browser();
  const ch = await p("POST", "/api/auth/wallet/challenge", { purpose: "sign_in", network: "stellar", address: xlm.publicKey() });
  const sig = stellarSign(ch.body.sign, xlm);
  ok((await q("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: sig })).status === 400, "stellar: a challenge from another browser is refused");
  ok((await p("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: sig })).status === 200, "stellar: the same challenge works in its own browser");
  ok((await p("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: sig })).status === 400, "stellar: and only once");
}

// Hedera: ED25519 and ECDSA accounts; a key list is refused.
const hederaProve = async (who, purpose, account, keyOverride) => {
  const ch = await who("POST", "/api/auth/wallet/challenge", { purpose, network: "hedera", address: account });
  if (ch.status !== 200) return ch;
  return who("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: hederaSign(account, ch.body.sign, keyOverride) });
};
{
  const ch = await a("POST", "/api/auth/wallet/challenge", { purpose: "connect", network: "hedera", address: "0.0.1001" });
  ok(ch.body.sign.includes("Account: 0.0.1001") && ch.body.sign.includes("localhost:5012"), "hedera: the challenge names the account and this site");
}
ok((await a("POST", "/api/auth/wallet/challenge", { purpose: "connect", network: "hedera", address: "0.0.x" })).status === 400, "hedera: a bad account ID is refused");
ok((await hederaProve(a, "connect", "0.0.1001", ed25519.utils.randomPrivateKey())).status === 400, "hedera: a signature by another key is refused");
f = await hederaProve(a, "connect", "0.0.1001");
ok(f.status === 200 && f.body.address === "0.0.1001", "hedera: owner connects an ED25519 account");
f = await hederaProve(a, "connect", "0.0.1002");
ok(f.status === 200 && f.body.address === "0.0.1002", "hedera: owner connects an ECDSA account");
{
  const ch = await a("POST", "/api/auth/wallet/challenge", { purpose: "connect", network: "hedera", address: "0.0.1003" });
  f = await a("POST", "/api/auth/wallet/prove", { id: ch.body.id, signature: "AAAA" });
  ok(f.status === 502 && /multi-signature/.test(f.body.error), "hedera: an account with a key list is refused, with the reason");
  const nx = await a("POST", "/api/auth/wallet/challenge", { purpose: "connect", network: "hedera", address: "0.0.9999" });
  f = await a("POST", "/api/auth/wallet/prove", { id: nx.body.id, signature: "AAAA" });
  ok(f.status === 502 && /no account/.test(f.body.error), "hedera: an account Hedera doesn't have is refused");
}
for (const acct of ["0.0.1001", "0.0.1002"]) {
  const hs = browser();
  ok((await hederaProve(hs, "sign_in", acct)).status === 200 && (await hs("GET", "/api/auth/me")).body.user?.email === "owner@acme.example",
    "hedera: signs in with " + acct);
}
w = (await a("GET", "/api/auth/wallets")).body.wallets;
ok(w.length === 3 && w.map((x) => x.network).sort().join() === "hedera,hedera,stellar", "all three are listed with their networks");
await a("POST", "/api/auth/wallets/remove", { id: w.find((x) => x.address === "0.0.1001").id });
ok((await hederaProve(browser(), "sign_in", "0.0.1001")).status === 403, "hedera: a disconnected account can't sign in");

// In the browser: connect from the Wallets tab, sign out, sign in with Xaman.
const br = await chromium.launch();
const page = await br.newPage({ viewport: { width: 900, height: 900 } });
await page.goto(I);
await page.getByPlaceholder("you@example.com").fill("owner@acme.example");
await page.locator("input[type=password]").fill("long enough pw");
await page.getByRole("button", { name: "Sign in", exact: true }).click();
await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 15000 });
await page.getByRole("button", { name: "Wallets", exact: true }).click();
await page.getByTestId("wallets-panel").waitFor();
await page.getByRole("button", { name: /Connect Xaman/ }).click();

await page.getByAltText("QR code to scan with Xaman").waitFor();
const pending = [...payloads.entries()].pop()[1];
approve(pending.identifier, OTHER);
await page.getByTitle(OTHER).waitFor({ timeout: 10000 });
ok(await page.getByTestId("connected-wallet").count() === 3, "browser: Xaman connected from the Wallets tab, listed with the Stellar and Hedera wallets");
ok(await page.getByRole("button", { name: "Connect Xaman (XRP)" }).isEnabled(), "browser: the button is ready again for another account");
// Stellar opens the wallet picker (Freighter, xBull, Lobstr…).
await page.getByRole("button", { name: "Connect a Stellar wallet (XLM)" }).click();
await page.getByTestId("stellar-kit-overlay").waitFor({ timeout: 15000 });
await page.waitForTimeout(1500);
const kitText = await page.getByTestId("stellar-kit-overlay").innerText().catch(() => "");
ok(/freighter/i.test(kitText) || (await page.getByTestId("stellar-kit-overlay").locator("*").count()) > 3, "browser: the Stellar wallet picker opens");
if (SHOTS) await page.screenshot({ path: SHOTS + "/stellar-picker.png" });
await page.getByTestId("stellar-kit-overlay").click({ position: { x: 5, y: 5 } });
await page.getByTestId("stellar-kit-overlay").waitFor({ state: "detached" });
ok(await page.getByRole("button", { name: "Connect a Stellar wallet (XLM)" }).isEnabled(), "browser: clicking outside the Stellar picker closes it and frees the button");
// Hedera: an installed extension answers Hedera's query, and is offered with the QR code.
await page.evaluate(() => window.addEventListener("message", (e) => {
  if (e.data?.type === "hedera-extension-query") window.postMessage({ type: "hedera-extension-response", metadata: { id: "hashpack-test", name: "HashPack", icon: "" } }, "*");
}));
await page.getByRole("button", { name: "Connect a Hedera wallet (HBAR)" }).click();
await page.getByRole("button", { name: "HashPack" }).waitFor({ timeout: 5000 });
ok(await page.getByRole("button", { name: "A phone wallet (QR code)" }).isVisible(), "browser: Hedera offers the installed extension and a phone wallet");
if (SHOTS) await page.screenshot({ path: SHOTS + "/wallets-tab.png", fullPage: true });
await page.getByTestId("hedera-connect").getByText("Cancel").click();
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-tab.png", fullPage: true });
await page.getByRole("button", { name: "Sign out" }).click();
await page.getByTestId("xaman-sign_in").waitFor();
ok(await page.getByRole("button", { name: "Sign in with a Stellar wallet (XLM)" }).isVisible() && await page.getByRole("button", { name: "Sign in with a Hedera wallet (HBAR)" }).isVisible(),
  "browser: the sign-in screen offers Xaman, Stellar and Hedera");
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-signin.png", fullPage: true });
await page.getByRole("button", { name: /Sign in with Xaman/ }).click();

await page.getByAltText("QR code to scan with Xaman").waitFor();
if (SHOTS) await page.screenshot({ path: SHOTS + "/xaman-qr.png", fullPage: true });
approve([...payloads.entries()].pop()[1].identifier, OTHER);
await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 10000 });
ok(true, "browser: signed in with Xaman");
await br.close();

fake.close();
console.log(fails ? fails + " failed" : "all passed");
process.exit(fails ? 1 : 0);
