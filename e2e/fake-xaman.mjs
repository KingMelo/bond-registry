// A stand-in for Xaman's platform API in the end-to-end tests: SignIn payloads, and approving one
// as a given account (what the person does in the app).
import http from "node:http";

export async function startFakeXaman(port) {
  const payloads = new Map(); let seq = 0;
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d));
    req.on("end", () => {
      const send = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.headers["x-api-key"] !== "k" || req.headers["x-api-secret"] !== "s") return send({ error: "auth" }, 403);
      const path = req.url.replace("/api/v1/platform/", "");
      if (path === "payload" && req.method === "POST") {
        const b = JSON.parse(body);
        const uuid = "00000000-0000-4000-8000-" + String(++seq).padStart(12, "0");
        payloads.set(uuid, { signed: false, identifier: b.custom_meta?.identifier, instruction: b.custom_meta?.instruction, txjson: b.txjson });
        return send({ uuid, next: { always: "https://xumm.app/sign/" + uuid }, refs: { qr_png: "data:image/png;base64," } });
      }
      if (path.startsWith("payload/")) {
        const uuid = path.slice(8), p = payloads.get(uuid);
        if (!p) return send({ error: "nf" }, 404);
        return send({ meta: { uuid, resolved: p.signed || !!p.expired, signed: p.signed, cancelled: false, expired: !!p.expired },
          payload: { tx_type: p.txjson?.TransactionType }, response: { account: p.signed ? p.account : null, txid: p.signed ? p.txid || null : null }, custom_meta: { identifier: p.identifier } });
      }
      send({ error: "unknown" }, 404);
    });
  });
  await new Promise((r) => server.listen(port, r));
  return {
    env: { XAMAN_API_URL: `http://127.0.0.1:${port}/api/v1/platform`, XAMAN_API_KEY: "k", XAMAN_API_SECRET: "s" },
    payloads,
    // A transaction is signed and submitted in the app; `txid` is its hash on the ledger.
    approve: (uuid, account, txid) => Object.assign(payloads.get(uuid), { signed: true, account, txid }),
    expire: (uuid) => Object.assign(payloads.get(uuid), { expired: true }),
    close: () => server.close(),
  };
}

/** Connects `address` to the signed-in assignment as its wallet, approving in the stand-in Xaman.
 *  Replacing a connected wallet is approved by `current` (the address connected now). */
export async function connectWallet(hcall, xaman, token, address, current) {
  const w = await hcall("/api/holder/wallet/start", { token });
  xaman.approve(w.uuid, address);
  const r = await hcall("/api/holder/wallet/finish", { token, uuid: w.uuid });
  if (!r.needsApproval) return r;
  xaman.approve(r.needsApproval.uuid, current);
  return hcall("/api/holder/wallet/finish", { token, uuid: w.uuid, approval: r.needsApproval.uuid });
}
