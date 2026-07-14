# Universal Paywall × Mnemonic End-to-End Test

This package orchestrates a full, reproducible smoke test of the exact x402 payment rail between [Universal Paywall](../universal-paywall/) and the [Mnemonic MCP server](../monorepo/mcp).

It proves that a paying client can:

1. Receive a 402 Payment Required response from `mnemonic-mcp`.
2. Open a browser approval page and authorize an exact USDC (EIP-3009) payment.
3. Submit the signed authorization so the facilitator settles on-chain.
4. Retry the original MCP call with the payment proof and pass the gate.
5. Complete a deferred client signature (COSE_Sign1) to anchor the memory.
6. Recall the stored memory and verify the on-chain payee balance increased.

Live Arweave/Solana anchoring is substituted with synthetic `local:` ids (via `MNEMONIC_DEFERRED_SYNTHETIC_ANCHOR=1`) so the full write → sign → recall loop can run offline and in CI. Production browser flows still anchor for real.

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

The first run compiles `mnemonic-mcp` with `--features local-embed`, which may take a few minutes. Subsequent runs reuse the cached Rust artifact and are much faster.

---

## What the test does

`src/test.ts` performs the following steps in order:

1. **Kills stale processes** left over from previous runs (`anvil`, `mnemonic-mcp`, `session-cli.js`).
2. **Builds** `mnemonic-mcp` in release mode with `local-embed`.
3. **Starts a local anvil EVM chain** on port `8545`.
4. **Deploys** `MockUsdcEip3009` + `SessionStakeVaultFactory` and funds a test payer via `universal-paywall/scripts/e2e-exact-anvil.ts`.
5. **Starts the Universal Paywall synchronous session facilitator** on port `8403`.
6. **Builds and starts the browser approval server** on port `9999`.
7. **Starts `mnemonic-mcp`** in HTTP mode with `PAYMENT_MODE=x402` on port `3000`.
8. **Calls `mnemonic_sign_memory`** (participate mode) without payment → receives HTTP `402` + a quote with `approval_url`.
9. **Opens the `approval_url`** in a Chromium browser:
   - Mock mode injects a fake `window.ethereum` provider.
   - Real mode loads the MetaMask extension and automates connect + signature popups.
10. **The approval page signs** an EIP-3009 `TransferWithAuthorization` and submits it to `/api/settle`, which proxies settlement to the facilitator.
11. **Retries the same MCP call** with the `X-Payment` header → the payment gate passes.
12. **Generates an Ed25519 owner keypair**, builds a COSE_Sign1 envelope over the returned canonical CBOR, and POSTs it to `/api/sign-callback`.
13. **Verifies** the payee USDC balance increased on-chain.
14. **Calls `mnemonic_recall`** and asserts the stored memory is returned.

---

## System architecture

```
┌─────────────────┐      ┌─────────────────────────┐      ┌──────────────────┐
│   e2e harness   │─────▶│   approval server :9999 │─────▶│   facilitator    │
│   src/test.ts   │      │   src/approval-server.ts│      │   :8403          │
└─────────────────┘      └─────────────────────────┘      └──────────────────┘
         │                          │                              │
         │                          ▼                              ▼
         │                ┌─────────────────────┐         ┌───────────────┐
         │                │ approval page       │         │   anvil :8545 │
         │                │ dist/approval-ui/   │         │   local EVM   │
         │                └─────────────────────┘         └───────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         mnemonic-mcp :3000                              │
│    PAYMENT_MODE=x402  →  Universal Paywall exact rail                     │
│    MNEMONIC_DEFERRED_SYNTHETIC_ANCHOR=1  →  synthetic local anchors       │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) (`anvil` on PATH)
- Rust toolchain with `cargo` (builds `mnemonic-mcp` with `--features local-embed`)
- Node.js 20+ and `npm`
- Chromium browser (Playwright installs it automatically with `npx playwright install chromium`)
- For real MetaMask mode: enough disk space for the MetaMask extension zip (~50 MB)

---

## Install

```bash
cd /Users/syi/src/payments-and-extensions/e2e
npm install
npx playwright install chromium
```

---

## Run the tests

### Mock MetaMask mode (default, headless)

This is the recommended mode for CI and fast local feedback. It injects a fake `window.ethereum` provider into the browser context and signs typed data server-side with the test payer key. No browser window opens and no MetaMask extension is required.

```bash
npm test
# equivalent to
E2E_MOCK_METAMASK=1 npm run test
```

Expected final line:

```
E2E PASS: quote → EIP-3009 sign → settle → gate pass → sign-callback → recall
```

### Real MetaMask extension mode

This loads the real MetaMask Chromium extension via `@tenkeylabs/dappwright`, opens a visible browser window, and automates:

1. The **connect** prompt (`wallet.approve()`).
2. The **network/switch** prompt (pre-configured by adding `anvil` chain 31337 ahead of time).
3. The **signature** prompt (`wallet.sign()`).

```bash
npm run test:real-metamask
```

This mode requires the MetaMask extension cache. See the next section.

---

## MetaMask extension cache

The real-extension test needs MetaMask v13.17.0. Dappwright can download it automatically on first run, but the downloader sometimes hangs in restricted network environments. Preparing the cache manually is more reliable and fully reproducible.

### Option A: automatic download

Just run the real test:

```bash
npm run test:real-metamask
```

Dappwright will download and cache the extension if it is not already present.

### Option B: manual cache (recommended for CI/reproducibility)

```bash
cd /Users/syi/src/payments-and-extensions/e2e

mkdir -p .metamask

curl -L -o .metamask/metamask-chrome-13.17.0.zip \
  "https://github.com/MetaMask/metamask-extension/releases/download/v13.17.0/metamask-chrome-13.17.0.zip"

node scripts/prepare-metamask-cache.js
```

The cache is written to `/tmp/dappwright/metamask/13_17_0/` and reused across runs. The `.metamask/` directory is gitignored and should **not** be committed.

---

## Understanding the output

A successful run prints these checkpoints:

```
first response: 402 { ... }
Launching browser for approval_url: http://127.0.0.1:9999/approve?...
Confirming MetaMask connection...      # real mode only
Confirming MetaMask signature...       # real mode only
Browser approval completed
retrieved authorization: { ... }
second response: 200 { ... }
sign-callback response: 200 { ... }
payee balance: 1000
recall response: 200 { ... }

E2E PASS: quote → EIP-3009 sign → settle → gate pass → sign-callback → recall
```

If any assertion fails, the harness prints `FAIL:` or `E2E ERROR:` and exits with a non-zero code. A screenshot is saved to the temporary directory on approval-page errors.

---

## Environment reference

| Component | URL / port | Notes |
|---|---|---|
| Anvil RPC | `http://127.0.0.1:8545` | chain id `31337` |
| Facilitator | `http://127.0.0.1:8403` | Universal Paywall session server |
| MCP | `http://127.0.0.1:3000/mcp` | `PAYMENT_MODE=x402` |
| Approval server | `http://127.0.0.1:9999` | serves UI and proxies facilitator calls |
| Approval page | `/approve?operation_id=...&quote_id=...` | built into `dist/approval-ui/` |
| Payer key | anvil account #1 | `0x7099...79C8` |
| Facilitator key | anvil account #2 | signs settlement transactions |
| Payee | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | receives the USDC |

### Test-specific environment variables

| Variable | Default | Effect |
|---|---|---|
| `E2E_MOCK_METAMASK` | `1` in `npm test` | Use the fake injected provider instead of the real extension. |
| `TEST_WORKER_INDEX` / `TEST_PARALLEL_INDEX` | `0` in `npm run test:real-metamask` | Dappwright parallel-test indices. |
| `MNEMONIC_DEFERRED_SYNTHETIC_ANCHOR` | `1` | Use synthetic `local:` ids instead of live Solana/Arweave. |

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Port already in use` | The harness kills stale `anvil`, `mnemonic-mcp`, and `session-cli.js` processes at startup. If it still fails, run `pkill -x anvil; pkill -x mnemonic-mcp; pkill -f session-cli.js` manually. |
| `No Ethereum wallet detected` | You are running the real mode without the MetaMask extension. Run mock mode (`npm test`) or prepare the extension cache. |
| `npm run test:real-metamask` hangs on MetaMask download | Prepare the cache manually as described above. |
| Type errors | Run `npm run typecheck`. The project pins TypeScript 5.x; make sure you are not accidentally using a global `tsc`. |
| Build warnings for `mnemonic-mcp` | Expected: it is compiled with `--features local-embed` so recall works without an external embedding API key. |
| Approval page error | Check the screenshot path printed in the logs and the browser console messages. |

---

## Test layout

| Path | Purpose |
|---|---|
| `src/test.ts` | Main orchestrator, assertions, mock/real MetaMask setup. |
| `src/approval-server.ts` | Express server: serves UI, proxies quote/settle/authorization to facilitator, test-only mock signer. |
| `src/approval-ui/` | Production browser approval page source (Vite + vanilla JS + viem). |
| `scripts/prepare-metamask-cache.js` | Extracts and patches the MetaMask extension zip for dappwright. |
| `vite.config.js` | Vite build configuration for the approval UI. |
| `package.json` | Test scripts and dependencies. |
| `tsconfig.json` | TypeScript configuration. |

---

## Future extraction

The approval UI (`src/approval-ui/`) and its Vite config are intentionally self-contained so they can later move into a dedicated `@universal-paywall/approval-ui` package. Source files contain `TODO(extract-approval-ui)` markers describing the move. Until that package exists, the e2e workspace builds the UI into `dist/approval-ui/` and the approval server serves it directly.

---

## CI notes

- Use `npm test` (mock mode) for CI. It is fully headless, has no extension dependency, and runs in a few seconds once the Rust artifact is cached.
- Cache `monorepo/target/release/mnemonic-mcp` and `node_modules` between runs.
- Do **not** commit `.metamask/` or `dist/approval-ui/`; both are gitignored. The approval UI is rebuilt on every test run.
