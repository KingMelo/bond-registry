# Bond Interest Registry

A register of assigned interests in private bonds. Each assignment is a line on the bond's record, updated as the signed paperwork happens. The register is the record; each approved bond and each assignment in effect also gets an NFT on a public ledger (the XRP Ledger, or Stellar per record) as public, checkable proof of it (see [XRPL NFTs](#xrpl-nfts) and [Stellar tokens](#stellar-tokens)). Assignees don't need a wallet. Any number of issuers can register their bonds; one public registry serves all of them.

The register in Postgres is the only record. Polygon was retired in November 2026, before anything went live on it; the next ledger is Canton, for private contracts between the parties, and public notice stays with the UCC filings. See the [Canton design](https://claude.ai/artifact/WCxQLzY9Zx8MUep8tTVioe).

- [`docs/workflow-spec.md`](docs/workflow-spec.md) — the original workflow spec. Its contract and on-chain sections describe the retired Polygon mirror.
- [`prototypes/platform-console.jsx`](prototypes/platform-console.jsx) — the platform's back office: review queue for issuers and bonds, issuer list, bond directory, staff.
- [`prototypes/issuer-account.jsx`](prototypes/issuer-account.jsx) — issuer sign-in, sign-up and teams.
- [`prototypes/issuer-console.jsx`](prototypes/issuer-console.jsx) — the issuer console (bonds, records, event log; no approvals: assignees never wait on the issuer), scoped to one issuer.
- [`prototypes/holder-portal.jsx`](prototypes/holder-portal.jsx) — the public registry (assignee access, review, accept or reject, assign out, verify).

The apps share one register in Postgres through a small API server (`server/`). The same server runs three times:

| Service | `APP` | Who uses it |
|---|---|---|
| Assignee portal | `holder` | Public, at registry.omni-stance.com. `/` is the front page ([`apps/holder/public/home.html`](apps/holder/public/home.html)); the portal is at `/assignee` (`/assignee?id=<ID>` opens one assignment; the old `/holder` redirects). Assignees open an assignment with the access code printed on their letter, every time; once they connect a wallet with Xaman, their units go there and each act is approved in Xaman from that wallet. Anyone can verify an assignment. Shows approved issuers only. |
| Issuer console | `issuer` | Issuer accounts (email and password). Each issuer sees and changes only its own bonds. |
| Platform console | `platform` | Platform staff only. Reviews issuers and bonds; directory of every bond's totals. Never shows holder names or contact details. |

## Issuers, bonds and reviews

- **Platform owner and staff.** The owner is created once on the platform console with the setup code in `ADMIN_SETUP_CODE`, and takes over any issuer with no members, such as the sample `KPII` register. The owner invites staff with one-time codes; every staff member can review.
- **Issuers apply.** Anyone can create an issuer account on the issuer console with a legal name and a permanent 3–6 character code. The application waits in the platform's review queue; until it is approved the issuer can't register bonds.
- **Each bond is reviewed.** An approved issuer registers a bond: name, face amount, the SHA-256 hash of its signed instrument, and its UCC-1 financing statement (filing number, office, date and the filed copy's hash), plus an optional master collateral assignment agreement. Files are dropped or chosen and hashed in the browser; they are never uploaded. The UCC-1 can be added after registration, but the bond can't be approved without it, and once approved the UCC-1 is fixed. The bond waits for platform review: the issuer can record prior instruments, but can't issue against it, and it isn't on the public registry. Platform staff approve it, or decline it with a reason the issuer sees. A declined bond can't be changed.
- **The owner's own issuers.** An issuer the platform owner creates (from the issuer console's **New issuer**, signed in with the owner account) is approved immediately, and its bonds go live as soon as they are registered with their UCC-1. Everyone else's issuers and bonds go through both reviews.
- **Directory.** The platform console lists every bond with its total, prior instruments, units assigned, redeemed and unassigned, record counts and document hashes. Holder names and contact details stay between issuers and their holders.
- **Sign in with a wallet.** An issuer user connects wallets in the console's Wallets tab, and any of them then signs in instead of the password (which keeps working). Signing in costs nothing and sends no transaction. One account per wallet; requests are tied to the browser that started them and used once.
  - **XRP, with Xaman:** approve a SignIn request scanned as a QR code. Needs `XAMAN_API_KEY` and `XAMAN_API_SECRET` on the issuer service; without them the Xaman button doesn't show.
  - **XLM, with a Stellar wallet** (Freighter, xBull, Lobstr, Albedo… through Stellar Wallets Kit): the wallet signs a challenge transaction that no ledger would accept, as SEP-10 does. Stellar's public network; `STELLAR_NETWORK=testnet` for the test network.
  - **HBAR, with a Hedera wallet** (HashPack, Blade, Kabila… as a browser extension, or a phone wallet by QR code, over WalletConnect): the wallet signs a message with `hedera_signMessage` (HIP-820), checked against the account's key from Hedera's mirror node. Single ED25519 or ECDSA keys only. Needs `WALLETCONNECT_PROJECT_ID` (a Reown project) on the issuer service; Hedera mainnet, `HEDERA_NETWORK=testnet` for the test network.
  - Tested by `e2e/wallet-signin-e2e.mjs`, with stand-ins for Xaman and the mirror node and keys made in the test.
- **Teams.** An issuer's owner creates one-time invite codes (valid seven days) in the Team tab. Every member can act for now; the 2-of-3 multisig will map to members later.
- **Suspension.** A suspended issuer can't change anything. Its live records stay publicly verifiable.

The server enforces all of this: an issuer's requests only reach bonds it owns, bond IDs carry its code, a bond's total and document hashes are fixed at registration, and only platform staff can sign in to the platform console. Each bond and record carries a revision number, so a save made from an out-of-date copy of that record is refused while unrelated changes elsewhere never block it. Passwords are scrypt hashes; sessions are HttpOnly cookies that last seven days; cross-site POSTs are refused.

Passkeys are generated in the issuer console, shown once, and stored only as a salted hash. The holder portal never receives passkeys, addresses or mail numbers. The server refuses any holder change outside the holder-initiated transitions and any save that breaks the units rule. Events are append-only in the database.

**Amounts.** Every amount is stored as a whole number of cents and shown in dollars, so $9,428.87 is recorded exactly and the units rule never has to round. Amount boxes accept "$", commas and up to two decimal places. A register from before cents is converted once, on first start.

## XRPL NFTs

Off unless `XRPL_NFTS` is `testnet` or `mainnet` (set on every service; the issuer service does the minting). Each NFT is a snapshot of the register, and the register decides:

- **One NFT per approved bond,** held by the registry's minting account, and **one per assignment in effect** (accepted, locked or pending redemption) for its amount. An offer not yet accepted, and a closed record, has none.
- **Its URI** is its metadata on the public registry, with the amount it was minted for: `https://registry.omni-stance.com/api/nft/<record>?amount=1700.00`. That JSON (name, description, image, attributes, `external_url` to the verify page, in the XLS-24 style) is what Xaman and explorers show; it also says whether the NFT still matches the register. One bond's NFTs share a taxon (from the bond ID). Every mint, burn, offer, acceptance and move is in the event log, by the `REGISTRY` actor.
- **Every NFT is burnable by the registry** (defeasible). When an amount changes, a record closes (assigned out, redeemed, superseded, cancelled) or the issuer asks, the NFT is burned, and a new one is issued if the record is still in effect.
- **Wallets are optional.** The registry holds an NFT until an XRP wallet is on the record: the issuer records it (console, record sheet, "NFT on the XRP Ledger") or the assignee does, signed in to the portal ("Receive it in your own XRP wallet"). It is then offered to that wallet, and the assignee accepts it there: in any XRPL wallet with the offer ID, or with a Xaman link (console and portal, when Xaman is set up on that service). Saves in the portal and bond approvals on the platform wake the issuer service's sync at once (Postgres `NOTIFY`).
- **Locked by default:** only the registry moves it (a new wallet on record burns it and offers a new one). The issuer can tick **Let the holder send it on themselves** per record; that NFT is re-issued as transferable, its holder can send it, and the console and verify page show where it went. The wallet on record follows it, so a re-issue goes to whoever holds it now. The register still decides who holds the assignment.
- The sync runs after each save and every two minutes (`XRPL_SYNC_MS`), over JSON-RPC (`XRPL_RPC_URL`; XRPL Labs' testnet node, or xrplcluster.com on mainnet). Mints are recorded before they're sent, so a restart never mints twice.
- **Minting account:** `XRPL_NFT_SEED` on the issuer service. Required on mainnet, and it needs XRP for fees and the owner reserve. On testnet, if it isn't set, one is made, funded from the faucet and kept sealed in the database.
- **Document fingerprints on the ledger.** Each mint transaction carries a memo (type `bond-registry/anchor/v1`, JSON) with the SHA-256 fingerprints on record: for a bond, its instrument, UCC-1 (number and filed copy) and master agreement; for an assignment, its signed instrument, UCC-3, certified mail receipt and the assignee's delivery receipt. A receipt attached later (the certified mail receipt is optional when the mailing is recorded) re-issues the NFT to carry it. If they change, the NFT is re-issued with the new ones, so the ledger keeps a permanent record of what was anchored and when.
- **Certified extracts** show the record's live NFT (with links to it and its mint transaction on the ledger's explorer), its earlier burned NFTs with the reason for each, and the bond's NFT.
- Tested by `e2e/xrpl-nfts-e2e.mjs` against the real XRPL testnet.
- **Low funds:** the console warns when the minting account's spare XRP (balance less reserves) is under `XRPL_LOW_XRP` (default 5).

### Going to mainnet

1. Create an XRP account for minting, fund it (about 2 XRP per NFT in effect covers the reserves, plus fees), and set its seed as `XRPL_NFT_SEED` on the issuer service (registrar). Keep the seed only there.
2. Set `XRPL_NFTS=mainnet` on all three services (registrar, interest-registry, platform). Optionally set `XRPL_RPC_URL` to your own node.
3. For the assignee's Xaman button, give the holder service (interest-registry) the same `XAMAN_API_KEY` and `XAMAN_API_SECRET` as the issuer service (Railway references work: `${{registrar.XAMAN_API_KEY}}`).
4. Deploy. The first sync mints the bond and assignment NFTs on mainnet; the testnet ones stay on testnet and are no longer shown.
5. Keep the account above `XRPL_LOW_XRP`; the console shows a warning before it runs out.

## Bond units (the token is what holders own)

**Set aside for now: Stellar and Hedera.** Production runs on the XRP Ledger and Xaman only. The Stellar and Hedera code stays in place: turn it back on with `STELLAR_NFTS` / `HEDERA_NFTS`, and wallet sign-in with `EXTRA_WALLETS=stellar,hedera`.

**Signed by the issuer (the default, `TOKEN_SIGNER=issuer`).** The registry holds no ledger key. Each issuer's owner chooses the issuer's own XRP wallet in the console's **Ledger** tab, with a Xaman sign-in; the bonds' tokens are created from it, and every ledger transaction (creating a token, sending units to a holder's wallet, taking them back for a lost wallet, a lock or a closed record) waits on that tab until the issuer approves it in Xaman. The sync plans the transactions and follows the ledger; it checks each one the issuer signed against what was asked for before the register counts it. Holders' own transfers between wallets need no approval. Units of a holder without a wallet stay off the ledger until the issuer sends them. The issuer's wallet pays the reserves (about 0.2 XRP for each token and holding it issues) and fees; the tab shows its spare XRP. Only the XRP Ledger works this way; `TOKEN_SIGNER=registry` keeps the registry's own accounts (keys in `XRPL_NFT_SEED` / `XRPL_VAULT_SEED`, made from the faucet on testnet), as the tests of that mode use.

**Mainnet**, signed by the issuer: set `XRPL_NFTS=mainnet` on all three services, with `XAMAN_API_KEY` / `XAMAN_API_SECRET` on the registrar and interest-registry services. No seed is needed. The issuer then chooses its wallet and approves its tokens on the Ledger tab.

Off unless `TOKEN_MODEL=units` (set on every service). It replaces the per-record NFTs: the ledgers are the ones switched on with `XRPL_NFTS`, `STELLAR_NFTS` and `HEDERA_NFTS`. The register organizes the tokens and is where holders get access back; the holders own and trade the units.

- **One token per bond on each ledger, one unit per dollar:** an XRP Ledger MPT (whole units, lockable, clawback), a Stellar asset (`BU` + 10 characters, from the clawback-enabled issuing account; `display_decimals=0` in stellar.toml) and a Hedera HTS fungible token (0 decimals; the registry's operator account is the treasury and holds the supply, wipe, freeze and admin keys). Creating each anchors the bond's fingerprints (XRPL memo, Stellar memo hash, Hedera token memo).
- **Each record in effect holds its whole dollars** on the ledger chosen for it (cents stay on the register). They sit in the registry's vault until the holder's wallet is on record and has added the token (XRPL: opt in; Stellar: trustline; Hedera: associate, or automatic associations), then go to that wallet, with the record's fingerprints anchored in the transaction. Locked, pledged or redeeming records' units wait in the vault.
- **Holders send units from their wallet to anyone who has added the token**; no approval. The registry follows each wallet it knows holds units: every transfer becomes a new record (origin `LedgerTransfer`, party "Wallet …", with its own sealed access code for the issuer to give the new holder), taken from the sender's records oldest first. Units sent back to the issuing account or the vault return to the bond's unassigned amount. Each bond still adds up to its total.
- **Wallets:** the holder connects their wallet with a Xaman sign-in, which proves it's theirs. To use a new wallet, the current one approves the change in Xaman; the registry then claws the units back from the old wallet and issues them to the new. The access code alone can't name or change a wallet. A move to another ledger is a request the issuer approves.
- **The register follows only plain transfers** (payments; Stellar path payments that deliver the same asset). Units sold on Stellar's exchange or put in a claimable balance aren't followed: the console flags any wallet whose balance differs from the register.
- The registry's own transactions are journaled before they're sent (`token_ops`), so a restart never sends one twice. Tested by `e2e/units-e2e.mjs` (registry-signed) against the real XRPL and Stellar testnets, and `e2e/issuer-signs-e2e.mjs` (signed by the issuer in Xaman, played by the test) against the real XRPL testnet.
- **Hedera:** `HEDERA_NFTS=testnet`, with `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` on the issuer service (registrar); the vault account is made from the operator on first use.

## Stellar tokens

Off unless `STELLAR_NFTS` is `testnet` or `mainnet` (set on every service). With more than one ledger on, **each bond is anchored on every one**, and **each assignment's NFT lives on one ledger**, chosen per record: `NFT_DEFAULT_LEDGER` (`xrpl` unless set), changed by the issuer (console, "Ledger for this record's NFT"), or asked for by the assignee (portal). **An assignee's move needs the issuer's approval:** it waits on the record's NFT panel (and the bond's row counts the waiting ones) until the issuer approves or declines it, and the assignee can withdraw it; each step is in the event log. A wallet change on the same ledger needs no approval. Changing it burns the NFT on the old ledger ("the record's NFT moved to Stellar") and issues one on the new.

- **The token:** asset `BR` + 10 characters, issued by the registry's issuing account; one indivisible unit (0.0000001) exists. The issuing account has `AUTH_REVOCABLE` and `AUTH_CLAWBACK_ENABLED`, and the registry's host as its home domain, so wallets read each live token's name and image from `/.well-known/stellar.toml` on the public registry.
- **Mint:** one transaction, signed by the issuing account and the registry's vault account: the vault trusts the asset (limit one unit) and the issuer pays it the unit. Its memo is a hash: the SHA-256 of the fingerprints JSON (the same fields as on the XRP Ledger), which the database and the certified extract keep in full, so anyone can hash it and compare.
- **To a wallet:** a claimable balance from the vault, claimable by the assignee's wallet (and by the vault, to take it back). The assignee claims it in their wallet (LOBSTR lists it under pending payments), which adds the asset as it does.
- **Locked by default:** once claimed, the holder's trustline is set to "authorized to maintain liabilities" only, so it can't be sent on. Transferable tokens stay authorized; the register follows them to whoever holds them, and the wallet on record follows too.
- **Burn:** in the vault, the unit is paid back to the issuer and the trustline closed; in a wallet, it is clawed back; offered, the vault reclaims it first. A holder paying it back to the issuing account burns it, and the registry issues it again.
- **Accounts:** `STELLAR_NFT_SECRET` (issuing) and `STELLAR_VAULT_SECRET` (vault) on the issuer service. On testnet, if unset, both are made through Friendbot and kept sealed in the database. Each needs XLM for fees and reserves (about 0.5 XLM per token the vault holds). The console warns below `STELLAR_LOW_XLM` (default 5).
- The sync runs with the XRP Ledger's (`STELLAR_SYNC_MS`, Horizon at `STELLAR_HORIZON_URL`). Tested by `e2e/stellar-nfts-e2e.mjs` against the real Stellar testnet.

## Running locally

```
npm install
npm run build
DATABASE_URL=postgres://… APP=holder PORT=4101 npm start
DATABASE_URL=postgres://… APP=issuer PORT=4102 npm start
DATABASE_URL=postgres://… APP=platform PORT=4103 ADMIN_SETUP_CODE=… npm start
```

An empty database is created and loaded with the sample register (issuer `KPII`) on first start. A register from before issuer accounts is assigned to `KPII` automatically.

Environment variables: `DATABASE_URL` (required), `APP` (`holder` or `issuer`), `ADMIN_SETUP_CODE` (platform console only; needed until the platform owner account exists), `PASSKEY_PEPPER` (mixed into passkey hashes; set it once and keep it, or existing passkeys stop working), `PGSSL=1` (for databases that need TLS), `SEED_SAMPLE=0` (start an empty database with no sample issuer), `ISSUER_URL` (holder site only; where the front page's Issuer sign-in button goes, defaults to the live issuer console). Assignee passkeys: `HOLDER_RP_ID` and `HOLDER_ORIGIN` (the site passkeys belong to; default to the request's host). Password reset (issuer and platform consoles): `RESEND_API_KEY` (a Resend API key; without it the Forgot password form says reset isn't set up), `MAIL_FROM` (sender, e.g. `Bond Registry <no-reply@yourdomain.com>` on a domain verified in Resend; defaults to Resend's test sender, which only delivers to the Resend account's own address) and optionally `PUBLIC_URL` (the console's address for the link in the email; defaults to the Railway domain).

## Assignee signatures

Every act an assignee takes on their own assignment (accept, reject, lock, assign out, and recording a mailing, delivery receipt or assign-out UCC-3) is kept in `holder_signatures` over a challenge the server builds from the act itself, the signer and a count that only goes up. Until a wallet is connected, the access code's session makes the act. Once one is, the act needs a Xaman sign-in from that wallet whose identifier is tied to exactly these acts; each approval counts once. Records secured with a passkey before access codes became reusable still sign with it.

## Tests

With Postgres on 127.0.0.1:54329 (trust auth) and the apps built:

```
node e2e/holder-access-e2e.mjs     # access-code sessions, kept acts, re-checks every kept act
node e2e/holder-wallet-e2e.mjs     # connecting a wallet with Xaman; acts approved from it; replacing it
node e2e/holder-browser-e2e.mjs    # the assignee portal in a browser
node e2e/no-approvals-e2e.mjs      # nothing waits on the issuer; a locked access code opens again by itself
```
