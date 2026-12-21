// The browser side of Stellar and Hedera wallet sign-in. Each connector finds the wallet's
// address, then signs the challenge the server wrote. Both libraries load only when used.
//
//   Stellar  Stellar Wallets Kit's own picker: Freighter, xBull, Lobstr, Albedo and others.
//   Hedera   WalletConnect with Hedera's namespace (HIP-820): a browser extension that answers
//            Hedera's extension query (HashPack, Blade, Kabila), or a QR code for a phone wallet.

export class WalletUserError extends Error {}

/** A wallet's error as a sentence for the person: declines read as declines. */
export function walletErrorText(e) {
  if (e instanceof WalletUserError) return e.message;
  const msg = String(e?.message || "");
  if (/closed the modal/i.test(msg)) return "You closed the wallet list. Choose a wallet when ready.";
  if (e?.code === 4001 || e?.code === -4 || e?.code === 5000 || /reject|denied|declin|cancel|closed/i.test(msg)) return "You declined in your wallet. Try again when ready.";
  return msg ? "Your wallet said: " + msg.slice(0, 200) : "Your wallet didn't answer. Try again.";
}

/* ---------------- Stellar ---------------- */

let kit = null;
async function stellarKit(network) {
  kit ??= (async () => {
    const sdk = await import("@creit.tech/stellar-wallets-kit/sdk");
    const { defaultModules } = await import("@creit.tech/stellar-wallets-kit/modules/utils");
    const { Networks } = await import("@creit.tech/stellar-wallets-kit/types");
    sdk.StellarWalletsKit.init({ modules: defaultModules(), network: network === "testnet" ? Networks.TESTNET : Networks.PUBLIC });
    return sdk.StellarWalletsKit;
  })();
  return kit;
}

// The kit's picker goes in a full-screen overlay of our own, so it sits above the page.
function overlay(testId) {
  const shade = document.createElement("div");
  shade.setAttribute("data-testid", testId);
  Object.assign(shade.style, { position: "fixed", inset: "0", zIndex: "2147483647", display: "flex", alignItems: "center",
    justifyContent: "center", padding: "16px", background: "rgba(26, 34, 51, 0.55)", overflowY: "auto" });
  const box = document.createElement("div");
  Object.assign(box.style, { width: "min(420px, 100%)", maxHeight: "100%" });
  shade.appendChild(box);
  document.body.appendChild(shade);
  return { box, shade, remove: () => shade.remove() };
}

export const stellar = {
  /** Opens the wallet picker; the address of the wallet chosen. */
  async connect(opts) {
    const k = await stellarKit(opts.network);
    const o = overlay("stellar-kit-overlay");
    try {
      // A click outside the picker gives up, as its own close button does.
      const outside = new Promise((_, reject) => o.shade.addEventListener("click", (e) => {
        if (e.target === o.shade) reject(new WalletUserError("You closed the wallet list. Choose a wallet when ready."));
      }));
      const { address } = await Promise.race([k.authModal({ container: o.box }), outside]);
      return address;
    } finally { o.remove(); }
  },
  /** The challenge transaction, signed. */
  async sign(opts, xdr, address) {
    const k = await stellarKit(opts.network);
    const { signedTxXdr } = await k.signTransaction(xdr, { networkPassphrase: opts.passphrase, address });
    return signedTxXdr;
  },
};

/* ---------------- Hedera ---------------- */

// Hedera's extension protocol (as in @hashgraph/hedera-wallet-connect): ask, and wallets answer.
function findExtensions(ms = 400) {
  return new Promise((resolve) => {
    const found = new Map();
    const on = (event) => {
      const d = event?.data;
      if (d?.type === "hedera-extension-response" && d.metadata?.id) found.set(d.metadata.id, d.metadata);
    };
    window.addEventListener("message", on);
    window.postMessage({ type: "hedera-extension-query" }, "*");
    setTimeout(() => { window.removeEventListener("message", on); resolve([...found.values()]); }, ms);
  });
}

// Gives up on `fn` after `ms`, with `message`; a failed start is forgotten so the next try starts afresh.
function withTimeout(ms, message, fn) {
  let timer;
  return Promise.race([
    fn().finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => { client = null; reject(new WalletUserError(message)); }, ms); }),
  ]);
}

let client = null;
async function signClient(opts) {
  client ??= (async () => {
    const { default: SignClient } = await import("@walletconnect/sign-client");
    return SignClient.init({
      projectId: opts.projectId,
      metadata: { name: "Registrar", description: "Issuer console of the interest registry", url: window.location.origin, icons: [window.location.origin + "/favicon.ico"] },
    });
  })().catch((e) => { client = null; throw e; });
  return client;
}

let modal = null;
async function qrModal(opts) {
  modal ??= (async () => {
    const { WalletConnectModal } = await import("@walletconnect/modal");
    return new WalletConnectModal({ projectId: opts.projectId, chains: [opts.chain], themeMode: "light" });
  })();
  return modal;
}

let session = null; // { topic, account, extensionId }

export const hedera = {
  /** Browser extensions for Hedera that are installed here. */
  extensions: () => findExtensions(),
  /**
   * Opens a WalletConnect session with a Hedera wallet: the extension `extensionId`, or a QR code
   * for a phone. Returns the account ID ("0.0.12345") it signs for.
   */
  async connect(opts, extensionId) {
    const { uri, approval } = await withTimeout(30_000, "WalletConnect didn't answer. Check your connection and try again.", async () => {
      const c = await signClient(opts);
      return c.connect({
        requiredNamespaces: { hedera: { chains: [opts.chain], methods: ["hedera_signMessage"], events: ["chainChanged", "accountsChanged"] } },
      });
    });
    if (!uri) throw new WalletUserError("WalletConnect didn't start. Try again.");
    let m = null;
    if (extensionId) window.postMessage({ type: "hedera-extension-connect-" + extensionId, pairingString: uri }, "*");
    else { m = await qrModal(opts); await m.openModal({ uri }); }
    let s;
    try {
      s = await new Promise((resolve, reject) => {
        approval().then(resolve, reject);
        // Closing the QR code gives up.
        if (m) m.subscribeModal((state) => { if (!state.open) reject(new WalletUserError("You closed the QR code. Try again when ready.")); });
      });
    } finally { if (m) m.closeModal(); }
    const accounts = (s.namespaces?.hedera?.accounts || []).filter((a) => a.startsWith(opts.chain + ":"));
    if (!accounts.length) throw new WalletUserError("Your wallet didn't share a Hedera " + (opts.network === "testnet" ? "testnet" : "mainnet") + " account.");
    session = { topic: s.topic, account: accounts[0], extensionId: extensionId || null };
    return accounts[0].split(":").pop();
  },
  /** The challenge, signed by the connected account: a base64 SignatureMap. */
  async sign(opts, message) {
    if (!session) throw new WalletUserError("Connect your Hedera wallet first.");
    const c = await signClient(opts);
    if (session.extensionId) window.postMessage({ type: "hedera-extension-open-" + session.extensionId }, "*");
    try {
      const r = await c.request({ topic: session.topic, chainId: opts.chain,
        request: { method: "hedera_signMessage", params: { signerAccountId: session.account, message } } });
      if (!r?.signatureMap) throw new WalletUserError("Your wallet didn't return a signature.");
      return r.signatureMap;
    } finally {
      // One signature is all we need; the session ends here.
      const topic = session.topic; session = null;
      c.disconnect({ topic, reason: { code: 6000, message: "Signed in" } }).catch(() => {});
    }
  },
};
