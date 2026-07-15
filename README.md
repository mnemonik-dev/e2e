# Universal Paywall × Mnemonic End-to-End Test

This package orchestrates a full, reproducible smoke test of the exact x402 payment rail between [Universal Paywall](../universal-paywall/) and the [Mnemonic MCP server](../monorepo/mcp).

It proves that a paying client can:

1. Receive a `402 Payment Required` response from `mnemonic-mcp`.
2. Create a client-signed COSE artifact, verify a wallet-to-subject link, and receive an exact USDC (EIP-3009) quote bound to that signed artifact.
3. Open a browser approval page hosted by `mnemonic-mcp` and settle the exact payment on-chain.
4. Verify the durable provider receipt and restart MCP before delivery.
5. Resume exactly the signed artifact, anchor it once, reject a duplicate callback, and recall it.

Local anchoring uses a real `solana-test-validator` and `arlocal` against a local anvil EVM chain, so the test exercises the same code paths as production.

---

## Table of contents

- [Quick start](#quick-start)
- [What the test does](#what-the-test-does)
- [System architecture](#system-architecture)
- [Prerequisites](#prerequisites)
- [Install](#install)
- [Run the tests](#run-the-tests)
  - [Mock MetaMask mode (default, headless)](#mock-metamask-mode-default-headless)
  - [Real MetaMask extension mode](#real-metamask-extension-mode)
  - [External staging preflight](#external-staging-preflight)
- [MetaMask extension cache](#metamask-extension-cache)
- [Understanding the output](#understanding-the-output)
- [Environment reference](#environment-reference)
- [Troubleshooting](#troubleshooting)
- [Test layout](#test-layout)

---

## Quick start

```bash
# From the repository root
cd /Users/syi/src/payments-and-extensions/e2e

# Install dependencies and the Chromium binary for Playwright
npm install
npx playwright install chromium

# Run the fully automated, headless mock-MetaMask test
npm test
```

The first run compiles `mnemonic-mcp` with `--features local-embed,approval-mock-signer`, which may take a few minutes. Subsequent runs reuse the cached Rust artifact and are much faster.

---

## What the test does

`src/test.ts` performs the following steps in order:

1. **Kills stale processes** left over from previous runs (`anvil`, `mnemonic-mcp`, `solana-test-validator`, `arlocal`, `session-cli.js`).
2. **Builds** `mnemonic-mcp` in release mode with `local-embed` (+ `approval-mock-signer` in mock mode).
3. **Starts a local anvil EVM chain** on port `8545`.
4. **Deploys** `MockUsdcEip3009` + `SessionStakeVaultFactory` and funds a test payer via `universal-paywall/scripts/e2e-exact-anvil.ts`.
5. **Starts local anchor nodes**: `solana-test-validator` on port `8899` and `arlocal` on port `1984`.
6. **Starts the Universal Paywall synchronous session facilitator** on port `8403`.
7. **Builds the approval UI package** (`@universal-paywall/approval-ui`).
8. **Starts `mnemonic-mcp`** in HTTP mode with `PAYMENT_MODE=x402` on port `3000`, serving the approval UI itself.
9. **Airdrops SOL** to the MCP server's Solana identity so it can pay memo-transaction fees.
10. **Calls `mnemonic_sign_memory`** (participate mode) without payment → receives HTTP `402` + a quote with `approval_url`.
11. **Opens the `approval_url`** in a Chromium browser:
    - Mock mode injects a fake `window.ethereum` provider.
    - Real mode uses Dappwright to onboard MetaMask, select Account 2, add/select
      `Anvil Local` (chain ID `31337`), then automate the connect and signature requests.
12. **The approval page signs** an EIP-3009 `TransferWithAuthorization` and submits it to `/api/settle`, which proxies settlement to the facilitator.
13. **Retries the same MCP call** with the `X-Payment` header → the payment gate passes.
14. **Generates an Ed25519 owner keypair**, builds a COSE_Sign1 envelope over the returned canonical CBOR, and POSTs it to `/api/sign-callback`.
15. **Verifies** real `solana_tx` and `arweave_tx` tx ids are returned and that the payee USDC balance increased on-chain.
16. **Calls `mnemonic_recall`** and asserts the stored memory is returned.

---

## System architecture

```
┌─────────────────┐      ┌─────────────────────────┐      ┌──────────────────┐
│   e2e harness   │─────▶│   mnemonic-mcp :3000    │─────▶│   facilitator    │
│   src/test.ts   │      │   serves approval UI    │      │   :8403          |
└─────────────────┘      │   proxies quote/settle  │      └──────────────────┘
         │               └─────────────────────────┘              │
         │                          │                             ▼
         │                          ▼                    ┌───────────────┐
         │                ┌─────────────────────┐         │   anvil :8545 │
         │                │ approval page       │         │   local EVM   │
         │                │ /approve            │         └───────────────┘
         │                └─────────────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│              solana-test-validator :8899  +  arlocal :1984               │
│                       real local anchoring                               │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) (`anvil` on PATH)
- Solana CLI (`solana`, `solana-test-validator` on PATH)
- Rust toolchain with `cargo` (builds `mnemonic-mcp`)
- Node.js 22+ and `npm` (required by the local Dappwright checkout)
- Chromium browser (Playwright installs it automatically with `npx playwright install chromium`)
- For real MetaMask mode: a prepared MetaMask v13.17.0 extension cache (see below)

---

## Install

```bash
cd /Users/syi/src/payments-and-extensions/e2e
npm install
npx playwright install chromium
```

### Temporary local Dappwright checkout

Until the open Dappwright PR is released, this checkout uses the sibling
`../dappwright` repository through a `file:` development dependency. Build it
before installing E2E dependencies:

```bash
cd /Users/syi/src/payments-and-extensions/dappwright
yarn --ignore-engines build

cd ../e2e
npm install
```

After the PR is released, replace the `file:../dappwright` dependency with the
released version and remove this temporary section.

---

## Run the tests

### Mock MetaMask mode (default, headless)

This is the recommended mode for CI and fast local feedback. It injects a fake `window.ethereum` provider into the browser context and signs typed data server-side with the test payer key. No browser window opens and no MetaMask extension is required.

```bash
npm test
# equivalent to
E2E_MOCK_METAMASK=1 npx tsx src/test.ts
```

Expected final line:

```
E2E PASS: canonical artifact → client COSE sign → quote → EIP-3009 settle → anchor → recall
```

### Real MetaMask extension mode

This loads the real MetaMask Chromium extension via `@tenkeylabs/dappwright`, opens a visible browser window, and automates:

1. The **connect** prompt.
2. Adding and selecting the dedicated **Anvil Local** network (chain ID `31337`).
3. The **signature** prompt.

```bash
npm run test:real-metamask
```

This mode requires the MetaMask extension cache. See the next section.

### External staging preflight

The external-delivery gate is intentionally separate from the local test. It
is opt-in and validates configuration without starting a wallet, browser, or
payment. It accepts only the approved Base Sepolia + test-USDC rail and emits
endpoint hostnames and variable names—not secrets or query strings.

```bash
set -a
source .env.staging       # stored outside Git; start from .env.staging.example
set +a
npm run staging:validate
```

It fails closed for localhost endpoints, embedded credentials, a non-HTTPS
endpoint, a non-Base-Sepolia chain, a different USDC contract, an incorrect
EIP-712 domain, a missing `/approve` route, or a relative Solana key path.
Passing this command is a precondition for the separately approved external
E2E; it does not settle a payment or expose a wallet authorization.

Once the isolated staging MCP, its OAuth token, relay identity, and a funded
staging-only Base Sepolia USDC wallet are provisioned, run the actual external
gate from an approved runner:

```bash
set -a
source .env.staging
set +a
npm run test:staging
```

`test:staging` does not use `/api/mock-sign` and does not put the EVM key into
the page. It injects an EIP-1193 provider whose Node-side bridge signs only
the exact `TransferWithAuthorization` typed data matching the facilitator's
binding: payer, Base Sepolia USDC contract, payee, amount, and nonce. The
runner verifies the durable receipt, one on-chain balance increase, external
Solana transaction, duplicate-callback rejection, and recall. Its evidence
record contains only operation and transaction identifiers; it never contains
the raw EIP-3009 authorization, bearer token, or private key.

---

## MetaMask extension cache

The real-extension test requires a prepared MetaMask v13.17.0 cache. The test loads that cache directly and fails with a clear error if it is absent; it does not download the extension itself.

Prepare it once:

```bash
cd /Users/syi/src/payments-and-extensions/e2e

mkdir -p .metamask

curl -L -o .metamask/metamask-chrome-13.17.0.zip \
  "https://github.com/MetaMask/metamask-extension/releases/download/v13.17.0/metamask-chrome-13.17.0.zip"

node scripts/prepare-metamask-cache.js
```

The cache is written to your OS temp directory under `dappwright/metamask/13_17_0/` and reused across runs. The `.metamask/` directory is gitignored and should **not** be committed.

---

## Understanding the output

A successful run prints these checkpoints:

```
first response: 402 { ... }
Launching browser for approval_url: http://127.0.0.1:3000/approve?...
approve button enabled, clicking...     # real mode only
[mm] detected connect request UI: ...   # real mode only
[mm] connect approved                   # real mode only
[mm] waiting for signature popup...     # real mode only
Browser approval completed
wallet-link response: 200 { ... }
signed-artifact quote response: 402 { ... }
operation status: payment_ready with durable receipt
sign-callback response: 200 { ... }
payee balance: 1000
recall response: 200 { ... }

E2E PASS: canonical artifact → client COSE sign → quote → EIP-3009 settle → anchor → recall
```

If any assertion fails, the harness prints `FAIL:` or `E2E ERROR:` and exits with a non-zero code. A screenshot is saved to the temporary directory on approval-page errors.

---

## Environment reference

| Component | URL / port | Notes |
|---|---|---|
| Anvil RPC | `http://127.0.0.1:8545` | chain ID `31337` (`Anvil Local`) |
| Facilitator | `http://127.0.0.1:8403` | Universal Paywall session server |
| MCP | `http://127.0.0.1:3000/mcp` | `PAYMENT_MODE=x402`, serves `/approve` |
| Solana | `http://127.0.0.1:8899` | `solana-test-validator` |
| Arweave | `http://127.0.0.1:1984` | `arlocal` |
| Approval page | `/approve?operation_id=...&quote_id=...` | built by `@universal-paywall/approval-ui` |
| Payer key | anvil account #1 | `0x7099...79C8` |
| Facilitator key | anvil account #2 | signs settlement transactions |
| Payee | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | receives the USDC |

### Test-specific environment variables

| Variable | Default | Effect |
|---|---|---|
| `E2E_MOCK_METAMASK` | `1` in `npm test` | Use the fake injected provider instead of the real extension. |

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Port already in use` | The harness kills stale processes at startup. If it still fails, run `pkill -x anvil; pkill -x mnemonic-mcp; pkill -x solana-test-validator; pkill -f arlocal; pkill -f session-cli.js` manually. |
| `MetaMask extension cache not found` | Download the pinned extension zip and run `npm run prepare-metamask-cache`. |
| Real-wallet request timeout | Inspect the temporary-directory `mm-*.html` and `mm-*.png` diagnostics printed by the test; the mock test remains the supported CI gate. |
| Type errors | Run `npm run typecheck`. The project pins TypeScript 5.x; make sure you are not accidentally using a global `tsc`. |
| Build warnings for `mnemonic-mcp` | Expected: it is compiled with `--features local-embed` so recall works without an external embedding API key. |
| Approval page error | Check the screenshot path printed in the logs and the browser console messages. |
| Arweave upload validation error | Make sure `arlocal` is the version pinned in `e2e/package.json`. Newer/older arlocal versions may change `/tx/solana` validation. |

---

## Test layout

| Path | Purpose |
|---|---|
| `src/test.ts` | Main orchestrator, assertions, mock/real MetaMask setup. |
| `scripts/prepare-metamask-cache.js` | Extracts and patches the MetaMask extension zip for dappwright. |
| `package.json` | Test scripts and dependencies. |
| `tsconfig.json` | TypeScript configuration. |
| `../universal-paywall/packages/approval-ui/` | Production browser approval page source (Vite + vanilla TS + viem). |
| `../monorepo/mcp/src/approval.rs` | Approval routes embedded in `mnemonic-mcp`. |

---

## CI notes

- Use `npm test` (mock mode) for CI. It is fully headless, has no extension dependency, and runs in a few minutes once the Rust artifact is cached.
- Cache `monorepo/target/release/mnemonic-mcp`, `universal-paywall/packages/approval-ui/dist`, and `node_modules` between runs.
- Do **not** commit `.metamask/` or `.tmp/` directories; both are gitignored.
