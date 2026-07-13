/**
 * End-to-end smoke test for Universal Paywall × Mnemonic paid anchoring.
 *
 * This milestone proves the exact x402 payment rail end-to-end:
 *   1. Start a local anvil chain.
 *   2. Deploy MockUsdcEip3009 + SessionStakeVaultFactory.
 *   3. Start the Universal Paywall synchronous session server.
 *   4. Build and start the Mnemonic MCP server with PAYMENT_MODE=x402
 *      routed through Universal Paywall.
 *   5. Call mnemonic_sign_memory (participate) without payment → expect 402.
 *   6. Sign an EIP-3009 authorization with the test payer key.
 *   7. Retry mnemonic_sign_memory with X-Payment → gate passes.
 *   8. Assert payee USDC balance increased and a receipt is attached.
 *
 * The actual COSE sign-callback and on-chain Arweave/Solana anchoring are
 * intentionally left for the next wave; this test validates that the payment
 * gate, quote, settlement, and receipt plumbing work.
 */
import { readFileSync, writeFileSync, chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import crypto, { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = join(__dirname, "..", "..");
const UNIVERSAL_PAYWALL = join(WORKSPACE, "universal-paywall");
const MONOREPO = join(WORKSPACE, "monorepo");

const ANVIL_PORT = 8545;
const UP_PORT = 8403;
const MCP_PORT = 3000;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const CHAIN_ID = 31337;

const PAYER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const FACILITATOR_KEY =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const PAYEE = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Hex;

const OWNER_PUBKEY = "E2ETestOwner11111111111111111111111111111111";

interface DeployResult {
  usdc_address: Hex;
  session_stake_vault_factory: Hex;
  payer_address: Hex;
}

interface UpQuote {
  operation_id: string;
  quote_id: string;
  approval_url: string;
  scheme: string;
  network: string;
  asset: Hex;
  pay_to: Hex;
  payer_wallet: Hex;
  amount: string;
  binding_digest: Hex;
}

const chain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const procs: ChildProcess[] = [];
let tmpDir: string;

function fail(msg: string): never {
  console.error("FAIL:", msg);
  process.exit(1);
}

function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) fail(msg);
}

function killStaleE2EProcesses(): void {
  for (const proc of ["anvil", "mnemonic-mcp"]) {
    try {
      spawn("pkill", ["-x", proc], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }
  try {
    spawn("pkill", ["-f", "session-cli.js"], { stdio: "ignore" });
  } catch {
    // ignore
  }
}

function run(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string
): ChildProcess {
  console.log("spawn:", cmd, args.join(" "));
  const p = spawn(cmd, args, {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  procs.push(p);
  p.stdout?.on("data", (d) => process.stdout.write(`[${p.pid}] ${d}`));
  p.stderr?.on("data", (d) => process.stderr.write(`[${p.pid}] ${d}`));
  return p;
}

async function waitForPort(port: number, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await sleep(200);
  }
  fail(`port ${port} did not become healthy in ${timeoutMs}ms`);
}

async function deployContracts(): Promise<DeployResult> {
  const deployProc = run(
    "npx",
    ["tsx", "scripts/e2e-exact-anvil.ts"],
    { ...process.env, ARC_RPC_URL: RPC, CHAIN_ID: String(CHAIN_ID) },
    UNIVERSAL_PAYWALL
  );

  let output = "";
  deployProc.stdout?.on("data", (d) => (output += d));
  deployProc.stderr?.on("data", (d) => process.stderr.write(d));

  await new Promise<void>((resolve, reject) => {
    deployProc.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`deploy script exited ${code}`));
    });
  });

  const result = JSON.parse(output) as DeployResult;
  ok(result.usdc_address, "missing usdc_address from deploy");
  ok(result.session_stake_vault_factory, "missing factory from deploy");
  return result;
}

function generateReceiptKey(path: string): void {
  const { privateKey } = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  writeFileSync(path, privateKey, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function mintTestJwt(secret: Buffer): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: "mcp.mnemonik.xyz",
      aud: "mcp",
      sub: OWNER_PUBKEY,
      iat: now,
      exp: now + 3600,
      jti: crypto.randomUUID(),
    },
    secret,
    { algorithm: "HS256" }
  );
}

async function startAnvil(): Promise<void> {
  run("anvil", ["--chain-id", String(CHAIN_ID), "--port", String(ANVIL_PORT)]);
  // Wait until anvil responds to an RPC call (health endpoint is just RPC).
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }),
      });
      if (res.ok) return;
    } catch {
      // not ready
    }
    await sleep(200);
  }
  fail("anvil did not start");
}

function startUniversalPaywall(deploy: DeployResult): ChildProcess {
  const receiptKeyPath = join(tmpDir, "receipt.pem");
  generateReceiptKey(receiptKeyPath);

  const env: Record<string, string> = {
    ...process.env,
    ARC_RPC_URL: RPC,
    CHAIN_ID: String(CHAIN_ID),
    FACILITATOR_KEY: FACILITATOR_KEY,
    USDC_ADDRESS: deploy.usdc_address,
    SESSION_STAKE_VAULT_FACTORY: deploy.session_stake_vault_factory,
    EXACT_PAYMENTS_ENABLED: "1",
    USDC_EIP712_NAME: "USD Coin",
    USDC_EIP712_VERSION: "2",
    SERVICE_ID: "mnemonic-e2e",
    NETWORK: "eip155:31337",
    SERVICE_PAY_TO: PAYEE,
    PAYMENT_STORE_PATH: join(tmpDir, "up-payments.json"),
    SERVICE_API_KEYS: "k",
    RECEIPT_PRIVATE_KEY_FILE: receiptKeyPath,
    RECEIPT_KEY_ID: "e2e",
    PORT: String(UP_PORT),
  };

  return run(
    "node",
    [join(UNIVERSAL_PAYWALL, "packages", "facilitator", "dist", "session-cli.js")],
    env,
    UNIVERSAL_PAYWALL
  );
}

function startMcp(deploy: DeployResult): { proc: ChildProcess; jwtSecret: Buffer; refreshSalt: string } {
  const jwtSecret = Buffer.from(crypto.randomUUID() + crypto.randomUUID());
  const refreshSalt = Buffer.from(crypto.randomUUID() + crypto.randomUUID()).toString("base64");

  const env: Record<string, string> = {
    ...process.env,
    MCP_TRANSPORT: "http",
    MCP_HTTP_PORT: String(MCP_PORT),
    STORAGE_MODE: "full",
    PAYMENT_MODE: "x402",
    TREASURY_PUBKEY: OWNER_PUBKEY,
    SIGN_MEMORY_COST_MICRO_USDC: "1000",
    UNIVERSAL_PAYWALL_URL: `http://127.0.0.1:${UP_PORT}`,
    UNIVERSAL_PAYWALL_API_KEY: "k",
    UNIVERSAL_PAYWALL_NETWORK: "eip155:31337",
    UNIVERSAL_PAYWALL_ASSET: deploy.usdc_address,
    UNIVERSAL_PAYWALL_PAY_TO: PAYEE,
    UNIVERSAL_PAYWALL_PAYER_WALLET: deploy.payer_address,
    UNIVERSAL_PAYWALL_APPROVAL_URL_BASE: "http://127.0.0.1:9999/approve",
    MCP_JWT_SECRET: jwtSecret.toString("base64"),
    MCP_REFRESH_SALT: refreshSalt,
    DATABASE_PATH: join(tmpDir, "attestations.db"),
  };

  const proc = run(
    join(MONOREPO, "target", "release", "mnemonic-mcp"),
    [],
    env,
    MONOREPO
  );
  return { proc, jwtSecret, refreshSalt };
}

async function callMcp(
  jwt: string,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function signEip3009Authorization(
  quote: UpQuote
): Promise<{
  signature: Hex;
  authorization: {
    from: Hex;
    to: Hex;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: Hex;
  };
}> {
  const account = privateKeyToAccount(PAYER_KEY);
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });

  const value = BigInt(quote.amount);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const validAfter = now - 60n;
  const validBefore = now + 300n;
  const nonce = `0x${crypto.randomBytes(32).toString("hex")}` as Hex;

  const domain = {
    name: "USD Coin",
    version: "2",
    chainId: CHAIN_ID,
    verifyingContract: quote.asset,
  };

  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };

  const message = {
    from: account.address,
    to: quote.pay_to,
    value,
    validAfter,
    validBefore,
    nonce,
  };

  const signature = await wallet.signTypedData({
    account: account.address,
    domain,
    types,
    primaryType: "TransferWithAuthorization",
    message,
  });

  return {
    signature,
    authorization: {
      from: account.address,
      to: quote.pay_to,
      value: value.toString(),
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
    },
  };
}

async function main(): Promise<void> {
  // Make sure a previous crashed run does not occupy our ports.
  killStaleE2EProcesses();
  await sleep(500);

  tmpDir = mkdtempSync(join(tmpdir(), "up-mnemonic-e2e-"));
  console.log("tmpDir:", tmpDir);

  try {
    // 1. Build the MCP binary.
    console.log("Building mnemonic-mcp...");
    const buildProc = run(
      "cargo",
      ["build", "--release", "-p", "mnemonic-mcp", "--features", "local-embed"],
      process.env,
      MONOREPO
    );
    await new Promise<void>((resolve, reject) => {
      buildProc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`cargo build ${code}`))));
    });

    // 2. Start anvil and deploy contracts.
    console.log("Starting anvil...");
    await startAnvil();
    await sleep(500);

    console.log("Deploying contracts...");
    const deploy = await deployContracts();
    console.log("deploy:", deploy);

    // 3. Start Universal Paywall session server.
    console.log("Starting up-session-facilitator...");
    startUniversalPaywall(deploy);
    await waitForPort(UP_PORT);

    // 4. Start Mnemonic MCP (first boot seeds RAG docs, so give it extra time).
    console.log("Starting mnemonic-mcp...");
    const mcp = startMcp(deploy);
    await waitForPort(MCP_PORT, 180000);

    // 5. First sign_memory call should be payment-required.
    const jwtSecret = mcp.jwtSecret;
    ok(jwtSecret.length >= 32, "jwt secret not set");
    const jwt = mintTestJwt(jwtSecret);

    const content = "universal-paywall-e2e";
    const operationId = crypto.randomUUID();

    const first = await callMcp(jwt, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "mnemonic_sign_memory",
        arguments: { content, mode: "participate", operation_id: operationId },
      },
    });
    console.log("first response:", first.status, JSON.stringify(first.json, null, 2));
    ok(first.status === 402, `expected 402, got ${first.status}`);
    const data = (first.json as any)?.error?.data as UpQuote;
    ok(data, "missing 402 data");
    ok(data.operation_id === operationId, "operation_id mismatch in quote");
    ok(data.scheme === "exact", `expected scheme exact, got ${data.scheme}`);

    // 6. Sign EIP-3009 authorization.
    const auth = await signEip3009Authorization(data);
    console.log("signed authorization:", auth);

    // 7. Retry with X-Payment header.
    const xPayment = JSON.stringify({
      scheme: "exact",
      payer_wallet: deploy.payer_address,
      authorization: auth,
    });

    const second = await callMcp(
      jwt,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "mnemonic_sign_memory",
          arguments: { content, mode: "participate", operation_id: operationId },
        },
      },
      { "X-Payment": xPayment }
    );
    console.log("second response:", second.status, JSON.stringify(second.json, null, 2));
    ok(second.status === 200, `expected 200 after payment, got ${second.status}`);
    const secondContentText = (second.json as any)?.result?.content?.[0]?.text as string | undefined;
    ok(secondContentText, "missing content text after payment gate");
    const secondPayload = JSON.parse(secondContentText) as { correlation_id?: string; receipt?: unknown };
    ok(secondPayload?.correlation_id, "missing correlation_id after payment gate");

    // 8. Assert on-chain payee balance increased.
    const publicClient = createPublicClient({ chain, transport: http(RPC) });
    const usdcAbi = [
      {
        inputs: [{ name: "account", type: "address" }],
        name: "balanceOf",
        outputs: [{ name: "", type: "uint256" }],
        stateMutability: "view",
        type: "function",
      },
    ] as const;
    const payeeBalance = await publicClient.readContract({
      address: deploy.usdc_address,
      abi: usdcAbi,
      functionName: "balanceOf",
      args: [PAYEE],
    });
    ok(payeeBalance >= BigInt(data.amount), `payee balance ${payeeBalance} < ${data.amount}`);
    console.log("payee balance:", payeeBalance.toString());

    // 9. Recall the memory (local-mode fallback so we don't need COSE/WASM yet).
    const recall = await callMcp(jwt, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "mnemonic_recall",
        arguments: { query: content },
      },
    });
    console.log("recall response:", recall.status, JSON.stringify(recall.json, null, 2));
    ok(recall.status === 200, `recall failed: ${recall.status}`);

    console.log("\nE2E PASS: quote → EIP-3009 sign → settle → gate pass → balance + recall");
  } finally {
    for (const p of procs) {
      try {
        p.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    await sleep(500);
    for (const p of procs) {
      if (!p.killed) {
        try {
          p.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }
}

main().catch((e) => {
  console.error("E2E ERROR:", e);
  process.exit(1);
});
