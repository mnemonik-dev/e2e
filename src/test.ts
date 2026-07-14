/**
 * End-to-end smoke test for Universal Paywall × Mnemonic paid anchoring.
 *
 * This milestone proves the exact x402 payment rail end-to-end:
 *   1. Start a local anvil EVM chain.
 *   2. Deploy MockUsdcEip3009 + SessionStakeVaultFactory.
 *   3. Start local solana-test-validator + arlocal for real anchoring.
 *   4. Start the Universal Paywall synchronous session server.
 *   5. Build and start the Mnemonic MCP server with PAYMENT_MODE=x402
 *      routed through Universal Paywall, serving the approval UI itself.
 *   6. Call mnemonic_sign_memory (participate) without payment → expect 402.
 *   7. Open the returned approval_url on the MCP server and sign an EIP-3009
 *      TransferWithAuthorization via MetaMask (real extension or mock provider).
 *   8. Retry mnemonic_sign_memory with X-Payment → gate passes.
 *   9. COSE_Sign1 the returned canonical CBOR with the owner Ed25519 key and
 *      POST to /api/sign-callback (real local anchoring).
 *  10. Assert on-chain payee balance increased and recall returns the memory.
 */
import { readFileSync, writeFileSync, chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import crypto, { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import { createPublicClient, defineChain, http, type Hex } from "viem";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import cbor from "cbor";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { bootstrap, getWallet, MetaMaskWallet, type Dappwright } from "@tenkeylabs/dappwright";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = join(__dirname, "..", "..");
const UNIVERSAL_PAYWALL = join(WORKSPACE, "universal-paywall");
const APPROVAL_UI = join(UNIVERSAL_PAYWALL, "packages", "approval-ui");
const MONOREPO = join(WORKSPACE, "monorepo");

const ANVIL_PORT = 8545;
const UP_PORT = 8403;
const MCP_PORT = 3000;
const SOLANA_RPC_PORT = 8899;
const ARWEAVE_PORT = 1984;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const CHAIN_ID = 31337;

const PAYER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const FACILITATOR_KEY =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const PAYEE = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Hex;

const chain = defineChain({
  id: CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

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

const procs: ChildProcess[] = [];
let tmpDir: string;
let browser: Browser | BrowserContext | undefined;
let page: Page | undefined;
let metamaskWallet: Dappwright | undefined;

function fail(msg: string): never {
  console.error("FAIL:", msg);
  process.exit(1);
}

function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) fail(msg);
}

function killStaleE2EProcesses(): void {
  for (const proc of ["anvil", "mnemonic-mcp", "solana-test-validator"]) {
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
  try {
    spawn("pkill", ["-f", "arlocal"], { stdio: "ignore" });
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

async function waitForSolanaValidator(timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${SOLANA_RPC_PORT}/health`);
      if (res.ok) return;
    } catch {
      // not ready
    }
    await sleep(200);
  }
  fail(`solana-test-validator did not become healthy in ${timeoutMs}ms`);
}

async function waitForArlocal(timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${ARWEAVE_PORT}/info`);
      if (res.ok) return;
    } catch {
      // not ready
    }
    await sleep(200);
  }
  fail(`arlocal did not become healthy in ${timeoutMs}ms`);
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

function mintTestJwt(secret: Buffer, sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: "mcp.mnemonik.xyz",
      aud: "mcp",
      sub,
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

function startLocalAnchors(): void {
  console.log("Starting local anchor nodes (solana-test-validator + arlocal)...");
  run("solana-test-validator", [
    "--reset",
    "--rpc-port",
    String(SOLANA_RPC_PORT),
    "--ledger",
    join(tmpDir, "solana-ledger"),
  ]);
  run("npx", ["arlocal", String(ARWEAVE_PORT)]);
}

async function buildApprovalUi(): Promise<void> {
  console.log("Building @universal-paywall/approval-ui...");
  const proc = run("npm", ["run", "build"], process.env, APPROVAL_UI);
  await new Promise<void>((resolve, reject) => {
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`approval-ui build ${code}`))));
  });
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

async function cargoBuildMcp(mockMetaMask: boolean): Promise<void> {
  const features = mockMetaMask ? "local-embed,approval-mock-signer" : "local-embed";
  const proc = run(
    "cargo",
    ["build", "--release", "-p", "mnemonic-mcp", "--features", features],
    process.env,
    MONOREPO
  );
  await new Promise<void>((resolve, reject) => {
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`cargo build ${code}`))));
  });
}

async function airdropToMcpIdentity(configDir: string): Promise<void> {
  console.log("Airdropping SOL to MCP identity...");
  const proc = run(
    join(MONOREPO, "target", "release", "mnemonic-mcp"),
    ["identity"],
    { ...process.env, MNEMONIC_CONFIG_DIR: configDir },
    MONOREPO
  );
  let pubkey = "";
  proc.stdout?.on("data", (d) => (pubkey += d));
  await new Promise<void>((resolve, reject) => {
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`identity command ${code}`))));
  });
  pubkey = pubkey.trim();
  ok(pubkey.length > 0, "failed to resolve MCP identity pubkey");
  console.log("MCP identity pubkey:", pubkey);

  const airdrop = run(
    "solana",
    ["airdrop", "2", pubkey, "--url", `http://127.0.0.1:${SOLANA_RPC_PORT}`],
    process.env,
    MONOREPO
  );
  await new Promise<void>((resolve, reject) => {
    airdrop.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`solana airdrop ${code}`))));
  });
}

function startMcp(
  deploy: DeployResult,
  ownerPubkey: string,
  configDir: string,
  mockMetaMask: boolean
): { proc: ChildProcess; jwtSecret: Buffer; refreshSalt: string } {
  const jwtSecret = Buffer.from(crypto.randomUUID() + crypto.randomUUID());
  const refreshSalt = Buffer.from(crypto.randomUUID() + crypto.randomUUID()).toString("base64");

  const env: Record<string, string> = {
    ...process.env,
    MCP_TRANSPORT: "http",
    MCP_HTTP_PORT: String(MCP_PORT),
    STORAGE_MODE: "full",
    PAYMENT_MODE: "x402",
    TREASURY_PUBKEY: ownerPubkey,
    SIGN_MEMORY_COST_MICRO_USDC: "1000",
    UNIVERSAL_PAYWALL_URL: `http://127.0.0.1:${UP_PORT}`,
    UNIVERSAL_PAYWALL_API_KEY: "k",
    UNIVERSAL_PAYWALL_NETWORK: "eip155:31337",
    UNIVERSAL_PAYWALL_ASSET: deploy.usdc_address,
    UNIVERSAL_PAYWALL_PAY_TO: PAYEE,
    UNIVERSAL_PAYWALL_PAYER_WALLET: deploy.payer_address,
    UNIVERSAL_PAYWALL_APPROVAL_URL_BASE: `http://127.0.0.1:${MCP_PORT}/approve`,
    UNIVERSAL_PAYWALL_EIP712_NAME: "USD Coin",
    UNIVERSAL_PAYWALL_EIP712_VERSION: "2",
    UNIVERSAL_PAYWALL_CHAIN_RPC_URL: RPC,
    UNIVERSAL_PAYWALL_CHAIN_NAME: "anvil",
    UNIVERSAL_PAYWALL_CHAIN_CURRENCY_SYMBOL: "ETH",
    UNIVERSAL_PAYWALL_CHAIN_CURRENCY_DECIMALS: "18",
    MNEMONIC_APPROVAL_UI_DIST: join(APPROVAL_UI, "dist"),
    MCP_JWT_SECRET: jwtSecret.toString("base64"),
    MCP_REFRESH_SALT: refreshSalt,
    DATABASE_PATH: join(tmpDir, "attestations.db"),
    MNEMONIC_CONFIG_DIR: configDir,
    SOLANA_RPC_URL: `http://127.0.0.1:${SOLANA_RPC_PORT}`,
    ARWEAVE_URL: `http://127.0.0.1:${ARWEAVE_PORT}`,
  };

  if (mockMetaMask) {
    env.MNEMONIC_APPROVAL_MOCK_SIGNER = PAYER_KEY;
  }

  const proc = run(join(MONOREPO, "target", "release", "mnemonic-mcp"), [], env, MONOREPO);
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

async function signCallback(
  correlationId: string,
  coseB64: string,
  signerPubkey: string
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`http://127.0.0.1:${MCP_PORT}/api/sign-callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      correlation_id: correlationId,
      cose_signed_bytes: coseB64,
      signer_pubkey: signerPubkey,
    }),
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

function signCose(canonicalCbor: Buffer, privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  const protectedHeader = new Map<number, unknown>([
    [1, -8], // alg: EdDSA
    [3, "application/cbor"], // content_type
  ]);
  const protectedBytes = cbor.encode(protectedHeader);
  const kid = Buffer.from(bs58.encode(publicKey));
  const unprotectedHeader = new Map<number, unknown>([[4, kid]]);

  // Sig_structure per RFC 9052 §4.4
  const sigStructure = ["Signature1", protectedBytes, Buffer.alloc(0), canonicalCbor];
  const tbs = cbor.encode(sigStructure);
  const signature = ed25519.sign(tbs, privateKey);

  const coseSign1 = [protectedBytes, unprotectedHeader, canonicalCbor, Buffer.from(signature)];
  return cbor.encode(coseSign1);
}

async function pollAuthorization(operationId: string, timeoutMs = 30000): Promise<{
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
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(
      `http://127.0.0.1:${MCP_PORT}/api/authorization?operation_id=${encodeURIComponent(operationId)}`
    );
    if (res.ok) {
      const data = (await res.json()) as {
        scheme: string;
        payer_wallet: Hex;
        authorization: {
          signature: Hex;
          authorization: {
            from: Hex;
            to: Hex;
            value: string;
            validAfter: string;
            validBefore: string;
            nonce: Hex;
          };
        };
      };
      return data.authorization;
    }
    await sleep(200);
  }
  fail(`authorization not available for ${operationId} within ${timeoutMs}ms`);
}

function mockMetaMaskInitScript(payerAddress: Hex): string {
  return `
    window.ethereum = {
      isMetaMask: true,
      _selectedAddress: ${JSON.stringify(payerAddress)},
      request: async ({ method, params }) => {
        const addr = window.ethereum._selectedAddress;
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [addr];
          case 'eth_chainId':
            return '0x' + (31337).toString(16);
          case 'wallet_switchEthereumChain':
          case 'wallet_addEthereumChain':
            return null;
          case 'eth_signTypedData_v4': {
            const typedData = JSON.parse(params[1]);
            const res = await fetch('/api/mock-sign', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ typed_data: typedData }),
            });
            if (!res.ok) {
              const err = await res.text();
              throw new Error('mock sign failed: ' + err);
            }
            const { signature } = await res.json();
            return signature;
          }
          default:
            throw new Error('unsupported mock method: ' + method);
        }
      },
    };
  `;
}

async function launchBrowserWithMetaMask(): Promise<{
  browser: BrowserContext;
  page: Page;
  wallet: Dappwright;
}> {
  const [wallet, _, context] = await bootstrap("", {
    wallet: "metamask",
    version: MetaMaskWallet.recommendedVersion,
    seed: "test test test test test test test test test test test junk",
    password: "TestPassword123!",
    headless: false,
  });

  // The seed phrase derives anvil account #1 (the payer) as the second
  // MetaMask account. Switch to it so signatures come from the address
  // expected by the operation binding.
  await wallet.switchAccount("Account 2");

  const hasAnvil = await wallet.hasNetwork("anvil").catch(() => false);
  if (!hasAnvil) {
    await wallet.addNetwork({
      networkName: "anvil",
      rpc: RPC,
      chainId: CHAIN_ID,
      symbol: "ETH",
    });
  }
  await wallet.switchNetwork("anvil");

  const page = await context.newPage();
  return { browser: context, page, wallet };
}

async function main(): Promise<void> {
  // Make sure a previous crashed run does not occupy our ports.
  killStaleE2EProcesses();
  await sleep(500);

  tmpDir = mkdtempSync(join(tmpdir(), "up-mnemonic-e2e-"));
  console.log("tmpDir:", tmpDir);
  const configDir = join(tmpDir, "mnemonic-config");

  try {
    const useMockMetaMask = process.env.E2E_MOCK_METAMASK === "1";

    // 1. Build the MCP binary (feature set depends on test mode).
    console.log("Building mnemonic-mcp...");
    await cargoBuildMcp(useMockMetaMask);

    // 2. Start anvil and deploy contracts.
    console.log("Starting anvil...");
    await startAnvil();
    await sleep(500);

    console.log("Deploying contracts...");
    const deploy = await deployContracts();
    console.log("deploy:", deploy);

    // 3. Start local anchor nodes (real Solana + Arweave local testnets).
    startLocalAnchors();
    await waitForSolanaValidator();
    await waitForArlocal();

    // 4. Start Universal Paywall session server.
    console.log("Starting up-session-facilitator...");
    startUniversalPaywall(deploy);
    await waitForPort(UP_PORT);

    // 5. Build the approval UI package and start the browser approval server.
    console.log("Building approval UI...");
    await buildApprovalUi();
    console.log("E2E mock MetaMask:", useMockMetaMask);

    // 6. Start Mnemonic MCP (first boot seeds RAG docs, so give it extra time).
    console.log("Starting mnemonic-mcp...");

    // Owner identity: generate an Ed25519 keypair. The base58 pubkey is used
    // as the JWT sub and as the COSE signer kid / signer_pubkey.
    const ownerPrivateKey = ed25519.utils.randomPrivateKey();
    const ownerPublicKey = ed25519.getPublicKey(ownerPrivateKey);
    const ownerPubkey = bs58.encode(ownerPublicKey);
    console.log("owner pubkey:", ownerPubkey);

    const mcp = startMcp(deploy, ownerPubkey, configDir, useMockMetaMask);
    await waitForPort(MCP_PORT, 180000);

    // 7. Fund the MCP server's Solana identity so it can pay memo tx fees.
    await airdropToMcpIdentity(configDir);

    // 8. First sign_memory call should be payment-required.
    const jwtSecret = mcp.jwtSecret;
    ok(jwtSecret.length >= 32, "jwt secret not set");
    const jwt = mintTestJwt(jwtSecret, ownerPubkey);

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

    // 9. Browser approval: open the approval_url on the MCP server, click
    // the approve button, and wait for the page to report success. The page
    // signs the EIP-3009 authorization in-browser and submits it to the
    // MCP server's /api/settle endpoint.
    console.log("Launching browser for approval_url:", data.approval_url);
    if (useMockMetaMask) {
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage();
      page.on("console", (msg) => console.log(`[browser:${msg.type()}]`, msg.text()));
      page.on("pageerror", (err) => console.error("[browser:error]", err.message));
      await page.addInitScript(mockMetaMaskInitScript(deploy.payer_address));
    } else {
      const mm = await launchBrowserWithMetaMask();
      browser = mm.browser;
      page = mm.page;
      metamaskWallet = mm.wallet;
      page.on("console", (msg) => console.log(`[browser:${msg.type()}]`, msg.text()));
      page.on("pageerror", (err) => console.error("[browser:error]", err.message));
    }

    await page.goto(data.approval_url, { waitUntil: "networkidle" });
    await page.click("#approve-btn");
    if (!useMockMetaMask && metamaskWallet) {
      console.log("Confirming MetaMask connection...");
      await metamaskWallet.approve();
      console.log("Confirming MetaMask signature...");
      await metamaskWallet.sign();
    }
    try {
      await page.waitForSelector("#status.ok", { timeout: 30000 });
    } catch (e) {
      await page.screenshot({ path: join(tmpDir, "approval-error.png") });
      console.error("approval page screenshot:", join(tmpDir, "approval-error.png"));
      throw e;
    }
    console.log("Browser approval completed");

    // 9b. Retrieve the signed authorization from the MCP server.
    const auth = await pollAuthorization(operationId);
    console.log("retrieved authorization:", auth);

    // 10. Retry with X-Payment header.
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
    const secondPayload = JSON.parse(secondContentText) as {
      correlation_id?: string;
      canonical_cbor_b64?: string;
      receipt?: unknown;
    };
    ok(secondPayload?.correlation_id, "missing correlation_id after payment gate");
    ok(secondPayload?.canonical_cbor_b64, "missing canonical_cbor_b64");

    // 10b. Complete the deferred signing: COSE_Sign1 the canonical CBOR and
    // POST to /api/sign-callback. This persists the memory so recall can find
    // it. With STORAGE_MODE=full this performs a real Arweave upload + Solana
    // memo anchor against the local testnet nodes.
    const canonicalCbor = Buffer.from(secondPayload.canonical_cbor_b64, "base64");
    const coseBytes = signCose(canonicalCbor, ownerPrivateKey, ownerPublicKey);
    const coseB64 = coseBytes.toString("base64");

    const callback = await signCallback(secondPayload.correlation_id, coseB64, ownerPubkey);
    console.log("sign-callback response:", callback.status, JSON.stringify(callback.json, null, 2));
    ok(callback.status === 200, `expected 200 from sign-callback, got ${callback.status}`);
    const callbackStatus = (callback.json as any)?.status as string | undefined;
    ok(callbackStatus === "ok", `expected status ok, got ${callbackStatus}`);

    // Verify the attestation used real (local) tx ids, not synthetic local: ids.
    const callbackJson = callback.json as {
      solana_tx?: string;
      arweave_tx?: string;
    };
    ok(
      callbackJson.solana_tx && !callbackJson.solana_tx.startsWith("local:"),
      "expected real solana_tx anchor"
    );
    ok(
      callbackJson.arweave_tx && !callbackJson.arweave_tx.startsWith("local:"),
      "expected real arweave_tx anchor"
    );

    // 11. Assert on-chain payee balance increased.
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

    // 12. Recall the memory and assert it is returned.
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
    const recallText = (recall.json as any)?.result?.content?.[0]?.text as string | undefined;
    ok(recallText, "missing recall content text");
    const recallPayload = JSON.parse(recallText) as { results?: { content?: string }[] };
    ok(recallPayload.results && recallPayload.results.length > 0, "recall returned no results");
    const recalledContent = recallPayload.results[0]?.content;
    ok(recalledContent === content, `recalled content mismatch: ${recalledContent}`);

    console.log("\nE2E PASS: quote → EIP-3009 sign → settle → gate pass → sign-callback → recall");
  } finally {
    try {
      await page?.close();
    } catch {
      // ignore
    }
    try {
      await browser?.close();
    } catch {
      // ignore
    }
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
