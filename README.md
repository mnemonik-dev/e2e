# Universal Paywall × Mnemonic End-to-End Test

This package orchestrates a full smoke test of the exact x402 payment rail between [Universal Paywall](../universal-paywall/) and the [Mnemonic MCP server](../monorepo/mcp).

## What it proves

1. Starts a local anvil EVM chain.
2. Deploys `MockUsdcEip3009` + `SessionStakeVaultFactory` and funds a test payer.
3. Starts the Universal Paywall synchronous session facilitator.
4. Builds and starts `mnemonic-mcp` with `PAYMENT_MODE=x402` routed through Universal Paywall.
5. Calls `mnemonic_sign_memory` (participate mode) without payment and receives HTTP 402 + a quote.
6. Signs an EIP-3009 `TransferWithAuthorization` with the test payer key.
7. Retries the same call with `X-Payment` and settles the exact payment on-chain.
8. Verifies the payee USDC balance increased.
9. Generates an Ed25519 owner keypair, builds a COSE_Sign1 envelope over the returned canonical CBOR, and POSTs it to `/api/sign-callback`.
10. Calls `mnemonic_recall` and asserts the memory is returned in the results.

Live Arweave/Solana anchoring is substituted with synthetic `local:` ids (via `MNEMONIC_DEFERRED_SYNTHETIC_ANCHOR=1`) so the full write → sign → recall loop can run offline and in CI. Production browser flows still anchor for real.

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) (`anvil` on PATH)
- Rust toolchain with `cargo` (builds `mnemonic-mcp` with `--features local-embed`)
- Node.js 20+ and `npm`

## Install

```bash
cd /Users/syi/src/payments-and-extensions/e2e
npm install
```

## Run

```bash
npm run test
```

The first run compiles `mnemonic-mcp` with the local embedding feature, which may take a few minutes. Subsequent runs reuse the cached artifact and are much faster.

## Test layout

- `src/test.ts` — orchestrator and assertions.
- `package.json` — test script and dependencies (`viem`, `jsonwebtoken`, `tsx`, etc.).
- `tsconfig.json` — TypeScript configuration.

## Key env values used

| Variable | Value |
|---|---|
| Anvil RPC | `http://127.0.0.1:8545` |
| Chain ID | `31337` |
| Facilitator port | `8403` |
| MCP HTTP port | `3000` |
| Payer key | anvil account #1 |
| Facilitator key | anvil account #2 |
| Payee | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` |

## Troubleshooting

- **Port already in use** — the test kills stale `anvil`, `mnemonic-mcp`, and `session-cli.js` processes at startup. If it still fails, run `pkill -x anvil; pkill -x mnemonic-mcp; pkill -f session-cli.js` manually.
- **Build warnings** — `mnemonic-mcp` is compiled with `--features local-embed` so recall works without an external embedding API key.
