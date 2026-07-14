# Universal Paywall × Mnemonic End-to-End Test

This package orchestrates a full smoke test of the exact x402 payment rail between [Universal Paywall](../universal-paywall/) and the [Mnemonic MCP server](../monorepo/mcp).

## What it proves

1. Starts a local anvil EVM chain.
2. Deploys `MockUsdcEip3009` + `SessionStakeVaultFactory` and funds a test payer.
3. Starts the Universal Paywall synchronous session facilitator.
4. Builds and starts `mnemonic-mcp` with `PAYMENT_MODE=x402` routed through Universal Paywall.
5. Calls `mnemonic_sign_memory` (participate mode) without payment and receives HTTP 402 + a quote with an `approval_url`.
6. Opens the `approval_url` in a browser, where a production approval page signs an EIP-3009 `TransferWithAuthorization` via MetaMask.
7. The approval server settles the exact payment with the facilitator.
8. Retries the same call with `X-Payment` and the payment gate passes.
9. Verifies the payee USDC balance increased.
10. Generates an Ed25519 owner keypair, builds a COSE_Sign1 envelope over the returned canonical CBOR, and POSTs it to `/api/sign-callback`.
11. Calls `mnemonic_recall` and asserts the memory is returned in the results.

Live Arweave/Solana anchoring is substituted with synthetic `local:` ids (via `MNEMONIC_DEFERRED_SYNTHETIC_ANCHOR=1`) so the full write → sign → recall loop can run offline and in CI. Production browser flows still anchor for real.

## Browser approval page

The page is built with Vite and vanilla JS into `dist/approval-ui/`:

```bash
npm run build:ui
```

It is served by the approval server (`src/approval-server.ts`) and:
- Loads the operation quote from `/api/quote/:operation_id`.
- Detects an injected MetaMask wallet (`window.ethereum`).
- Signs EIP-3009 typed data in-browser.
- Submits the signed authorization to `/api/settle`, which proxies settlement to the facilitator.

The facilitator API key never reaches the browser.

## Test modes

### Mock MetaMask (default, headless, CI-friendly)

```bash
npm run test
# or explicitly
E2E_MOCK_METAMASK=1 npm run test
```

This injects a fake `window.ethereum` provider into the browser context and signs typed data server-side with the test payer key. No browser window opens and no extension is required.

### Real MetaMask extension (manual, headed)

```bash
npm run test:real-metamask
```

This loads the real MetaMask Chromium extension via `@tenkeylabs/dappwright`, opens a visible browser window, and automates the signature popup. It requires the extension to be cached first.

#### Cache the MetaMask extension

The first run needs to download MetaMask v13.17.0 from GitHub. The test will try to do this automatically, but dappwright's downloader can hang in some network environments. To prepare the cache manually:

```bash
cd /Users/syi/src/payments-and-extensions/e2e
mkdir -p .metamask
curl -L -o .metamask/metamask-chrome-13.17.0.zip \
  "https://github.com/MetaMask/metamask-extension/releases/download/v13.17.0/metamask-chrome-13.17.0.zip"
node scripts/prepare-metamask-cache.js
```

The cache is written to `/tmp/dappwright/metamask/13_17_0/` so it can be reused across runs.

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) (`anvil` on PATH)
- Rust toolchain with `cargo` (builds `mnemonic-mcp` with `--features local-embed`)
- Node.js 20+ and `npm`
- Chromium browser (Playwright will install it on first use: `npx playwright install chromium`)

## Install

```bash
cd /Users/syi/src/payments-and-extensions/e2e
npm install
npx playwright install chromium
```

## Run

```bash
npm run test
```

The first run compiles `mnemonic-mcp` with the local embedding feature, which may take a few minutes. Subsequent runs reuse the cached artifact and are much faster.

## Test layout

- `src/test.ts` — orchestrator and assertions.
- `src/approval-server.ts` — Express server that serves the approval UI and proxies facilitator calls.
- `src/approval-ui/` — production browser approval page source (Vite + vanilla JS + viem).
- `package.json` — test scripts and dependencies.
- `tsconfig.json` — TypeScript configuration.
- `vite.config.js` — Vite build configuration for the approval UI.

## Key env values used

| Variable | Value |
|---|---|
| Anvil RPC | `http://127.0.0.1:8545` |
| Chain ID | `31337` |
| Facilitator port | `8403` |
| MCP HTTP port | `3000` |
| Approval server port | `9999` |
| Payer key | anvil account #1 |
| Facilitator key | anvil account #2 |
| Payee | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` |

## Troubleshooting

- **Port already in use** — the test kills stale `anvil`, `mnemonic-mcp`, and `session-cli.js` processes at startup. If it still fails, run `pkill -x anvil; pkill -x mnemonic-mcp; pkill -f session-cli.js` manually.
- **Build warnings** — `mnemonic-mcp` is compiled with `--features local-embed` so recall works without an external embedding API key.
- **MetaMask cache missing** — if `npm run test:real-metamask` hangs on "Waiting for primary worker to download metamask", prepare the cache manually as described above.
