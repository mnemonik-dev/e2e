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
import { readFileSync, writeFileSync, chmodSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import crypto, { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import { createPublicClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import cbor from "cbor";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { MetaMaskWallet } from "@tenkeylabs/dappwright";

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
const CHAIN_ID_HEX = "0x" + CHAIN_ID.toString(16);
const CHAIN_NAME = "Anvil Local";

const PAYER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const FACILITATOR_KEY =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const PAYEE = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Hex;

const chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_NAME,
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
let metamaskWallet: MetaMaskWallet | undefined;

function fail(msg: string): never {
  // Throwing lets `main`'s finally block stop local validators and browser
  // processes. Calling process.exit here used to bypass that cleanup and made
  // a failed iteration contaminate the next one.
  throw new Error(msg);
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

async function buildContracts(): Promise<void> {
  console.log("Building Universal Paywall test contracts...");
  const proc = run("forge", ["build"], process.env, join(UNIVERSAL_PAYWALL, "contracts"));
  await new Promise<void>((resolve, reject) => {
    proc.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`forge build ${code}; install Foundry and retry`))
    );
  });
}

async function buildFacilitator(): Promise<void> {
  console.log("Building @universal-paywall/facilitator...");
  const proc = run(
    "npm",
    ["run", "--workspace", "@universal-paywall/facilitator", "build"],
    process.env,
    UNIVERSAL_PAYWALL
  );
  await new Promise<void>((resolve, reject) => {
    proc.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`facilitator build ${code}; run npm ci in universal-paywall`))
    );
  });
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
    NETWORK: `eip155:${CHAIN_ID}`,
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
): {
  proc: ChildProcess;
  jwtSecret: Buffer;
  refreshSalt: string;
  env: Record<string, string>;
} {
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
    UNIVERSAL_PAYWALL_NETWORK: `eip155:${CHAIN_ID}`,
    UNIVERSAL_PAYWALL_ASSET: deploy.usdc_address,
    UNIVERSAL_PAYWALL_PAY_TO: PAYEE,
    UNIVERSAL_PAYWALL_PAYER_WALLET: deploy.payer_address,
    UNIVERSAL_PAYWALL_APPROVAL_URL_BASE: `http://127.0.0.1:${MCP_PORT}/approve`,
    UNIVERSAL_PAYWALL_EIP712_NAME: "USD Coin",
    UNIVERSAL_PAYWALL_EIP712_VERSION: "2",
    UNIVERSAL_PAYWALL_CHAIN_RPC_URL: RPC,
    UNIVERSAL_PAYWALL_CHAIN_NAME: CHAIN_NAME,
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
  return { proc, jwtSecret, refreshSalt, env };
}

async function restartMcp(mcp: {
  proc: ChildProcess;
  jwtSecret: Buffer;
  refreshSalt: string;
  env: Record<string, string>;
}): Promise<typeof mcp> {
  mcp.proc.kill("SIGTERM");
  await new Promise<void>((resolve) => mcp.proc.once("exit", () => resolve()));
  const proc = run(join(MONOREPO, "target", "release", "mnemonic-mcp"), [], mcp.env, MONOREPO);
  await waitForPort(MCP_PORT, 180000);
  return { ...mcp, proc };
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

async function dumpPopup(popup: Page, tmpDir: string, label: string): Promise<void> {
  const ts = Date.now();
  const url = popup.url();
  const html = await popup.content().catch(() => "<!-- content unavailable -->")
  writeFileSync(join(tmpDir, `mm-${label}-${ts}.html`), html);
  await popup.screenshot({ path: join(tmpDir, `mm-${label}-${ts}.png`) }).catch(() => {});
  console.log(`[mm] ${label} popup URL:`, url);
}

async function clickVisible(popup: Page, selectors: string[], timeout = 2000): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = popup.locator(sel).first();
      await loc.waitFor({ state: "visible", timeout });
      await loc.click();
      return true;
    } catch {
      // try next selector
    }
  }
  return false;
}

async function waitForMetaMaskPopup(
  context: BrowserContext,
  tmpDir: string,
  label: string
): Promise<Page> {
  const deadline = Date.now() + 30000;
  const isRequestPopup = async (candidate: Page): Promise<boolean> => {
    if (candidate.isClosed() || !candidate.url().startsWith("chrome-extension://gadekpdjmpjjnnemgnhkbjgnjpdaakgh/")) {
      return false;
    }
    const selectors = label === "connect"
      ? ['[data-testid="confirm-btn"]', 'button:has-text("Connect")', 'button:has-text("Next")']
      : ['[data-testid="confirm-footer-button"]', '[data-testid="signature-request-scroll-button"]', 'button:has-text("Sign")'];
    return (await Promise.all(
      selectors.map((selector) => candidate.locator(selector).first().isVisible().catch(() => false))
    )).some(Boolean);
  };

  while (Date.now() < deadline) {
    // A MetaMask request page can initially be reported as home.html; only
    // accept it once its request-specific controls are rendered. This avoids
    // treating the extension's idle tab as an approval notification.
    for (const candidate of context.pages()) {
      if (await isRequestPopup(candidate)) {
        console.log(`[mm] detected ${label} request UI:`, candidate.url());
        await dumpPopup(candidate, tmpDir, `${label}-open`);
        return candidate;
      }
    }
    await sleep(100);
  }

  throw new Error(`Timeout waiting for MetaMask ${label} popup`);
}

async function handleMetaMaskConnect(popup: Page, tmpDir: string): Promise<Page | null> {
  console.log("[mm] handling connect popup...");
  // Keep this list connect-specific. A notification can be reused for the
  // following typed-data request; clicking its generic footer here rejects or
  // confirms the signature before the sign handler can inspect it.
  const primarySelectors = [
    '[data-testid="confirm-btn"]',
    'button:has-text("Connect")',
    'button:has-text("Next")',
  ];

  for (let attempt = 1; attempt <= 3 && !popup.isClosed(); attempt++) {
    if (!await clickVisible(popup, primarySelectors, 2000)) {
      await dumpPopup(popup, tmpDir, `connect-retry-${attempt}`);
      continue;
    }

    // Wait for the provider response to settle. If this same page becomes the
    // signature request, return it without clicking any signature controls.
    await Promise.race([
      popup.waitForEvent("close").catch(() => {}),
      sleep(1000),
    ]);
    if (popup.isClosed()) {
      console.log("[mm] connect popup closed");
      return null;
    }
    if (await popup.locator('[data-testid="confirm-footer-button"]').isVisible().catch(() => false)) {
      console.log("[mm] connect popup transitioned to signature request");
      return popup;
    }

    // MetaMask 13.x may retain the notification window at its idle route
    // (#/) after accepting the connection instead of closing it. The missing
    // connect control is the completion signal; the typed-data request will
    // arrive in a subsequent notification.
    if (!await popup.locator('[data-testid="confirm-btn"]').isVisible().catch(() => false)) {
      console.log("[mm] connect request completed; notification returned to idle route");
      return null;
    }
    await dumpPopup(popup, tmpDir, `connect-step-${attempt}`);
  }

  await dumpPopup(popup, tmpDir, "connect-failed");
  throw new Error("MetaMask connect popup did not close or transition to a signature request");
}

async function handleMetaMaskSign(popup: Page, tmpDir: string): Promise<void> {
  console.log("[mm] handling signature popup...");

  const maxSteps = 12;
  for (let step = 1; step <= maxSteps && !popup.isClosed(); step++) {
    await sleep(500);
    await dumpPopup(popup, tmpDir, `sign-step-${step}`);

    // Primary sign/confirm button. The Blockaid security scan is neutralized
    // at the network level, so the "Review alert" footer should not appear.
    const primaryBtn = popup.locator('[data-testid="confirm-footer-button"]');
    const fallbackSign = popup.locator('button').filter({ hasText: /^Sign( message)?$/ });
    const fallbackConfirm = popup.locator('button').filter({ hasText: /^Confirm$/ });

    let clicked = false;
    for (const loc of [primaryBtn, fallbackSign, fallbackConfirm]) {
      try {
        await loc.waitFor({ state: "visible", timeout: 2000 });
        await loc.click();
        clicked = true;
        break;
      } catch {
        // try next locator
      }
    }

    if (clicked) {
      await sleep(800);
      if (popup.isClosed()) {
        console.log("[mm] signature popup closed");
        return;
      }
      continue;
    }

    // Some signature flows require scrolling to the bottom before the primary
    // button is enabled.
    const scrollBtn = popup.locator('[data-testid="signature-request-scroll-button"]');
    if (await scrollBtn.isVisible().catch(() => false)) {
      console.log("[mm] scrolling signature request...");
      await scrollBtn.click();
      continue;
    }

    console.log(`[mm] no clickable primary button on step ${step}, retrying...`);
    await sleep(1000);
  }

  if (!popup.isClosed()) {
    await dumpPopup(popup, tmpDir, "sign-failed");
    throw new Error("MetaMask signature popup did not close after clicking primary buttons");
  }
  console.log("[mm] signature popup closed");
}

async function approveWithRealMetaMask(
  page: Page,
  context: BrowserContext,
  tmpDir: string
): Promise<void> {
  // Make sure the approve button is actually enabled before clicking.
  await page.waitForSelector("#approve-btn:not([disabled])", { timeout: 10000 });
  console.log("approve button enabled, clicking...");

  // Bring the approval page to the foreground. MetaMask's notification popup
  // is more reliable when the requesting tab is the active tab.
  await page.bringToFront();
  await sleep(500);

  // 1. Arm the popup watcher before clicking. Do not use Dappwright's
  // wallet.approve(): on MetaMask 13.x its popup action can run after the
  // notification closes, producing a "Target page ... has been closed" error.
  const connectPopupPromise = waitForMetaMaskPopup(context, tmpDir, "connect");
  await page.click("#approve-btn");
  const connectPopup = await connectPopupPromise;
  const reusedSignPopup = await handleMetaMaskConnect(connectPopup, tmpDir);
  console.log("[mm] connect approved");

  // 2. Signature popup from eth_signTypedData_v4. MetaMask can either open a
  // fresh notification or reuse the page that just handled the connection.
  console.log("[mm] waiting for signature popup...");
  const signPopup = reusedSignPopup ?? await waitForMetaMaskPopup(context, tmpDir, "sign");
  await handleMetaMaskSign(signPopup, tmpDir);
}

function mockMetaMaskInitScript(payerAddress: Hex, rejectFirstSignature = false): string {
  return `
    let rejectNextTypedDataSignature = ${JSON.stringify(rejectFirstSignature)};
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
            return ${JSON.stringify(CHAIN_ID_HEX)};
          case 'wallet_switchEthereumChain':
          case 'wallet_addEthereumChain':
            return null;
          case 'eth_signTypedData_v4': {
            if (rejectNextTypedDataSignature) {
              rejectNextTypedDataSignature = false;
              const error = new Error('User rejected request');
              error.code = 4001;
              throw error;
            }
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
  wallet: MetaMaskWallet;
}> {
  // Load the prepared MetaMask extension directly instead of using dappwright's
  // bootstrap helper. bootstrap() sometimes closes the extension's home tab and
  // then fails to navigate back to chrome-extension://.../home.html with
  // ERR_BLOCKED_BY_CLIENT on this MetaMask / Playwright / macOS combination.
  const metamaskVersion = MetaMaskWallet.recommendedVersion;
  const extensionPath = join(tmpdir(), "dappwright", "metamask", metamaskVersion.replace(/\./g, "_"));
  if (!existsSync(extensionPath)) {
    throw new Error(`MetaMask extension cache not found at ${extensionPath}. Run: npm run prepare-metamask-cache`);
  }

  const userDataDir = mkdtempSync(join(tmpdir(), "up-mnemonic-mm-profile-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  // Wait for MetaMask's home tab to open (it usually opens automatically when
  // the extension loads). Use the deterministic extension ID from the cached
  // manifest key.
  const extensionId = "gadekpdjmpjjnnemgnhkbjgnjpdaakgh";
  const homeUrl = `chrome-extension://${extensionId}/home.html`;
  let mmPage: Page | undefined;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    mmPage = context.pages().find((p) => p.url().startsWith(homeUrl));
    if (mmPage) break;
    await sleep(500);
  }
  if (!mmPage) {
    throw new Error("MetaMask extension home page did not open after launch");
  }

  // Run MetaMask onboarding with the deterministic test seed. Account 1 is the
  // default onboarding account; Account 2 is anvil account #1 (the payer).
  const wallet = new MetaMaskWallet(mmPage);
  await wallet.setup({
    seed: "test test test test test test test test test test test junk",
    password: "TestPassword123!",
  });
  await wallet.switchAccount("Account 2");

  // Use a dedicated local network. Never label a localhost chain as Mainnet:
  // the wallet must display the same chain identity the approval payload uses.
  const hasAnvil = await wallet.hasNetwork(CHAIN_NAME).catch(() => false);
  if (!hasAnvil) {
    await wallet.addNetwork({
      networkName: CHAIN_NAME,
      rpc: RPC,
      chainId: CHAIN_ID,
      symbol: "ETH",
    });
  }
  await wallet.switchNetwork(CHAIN_NAME);

  // Neutralize Blockaid security-provider responses. Returning an empty/safe
  // scan result prevents the "Malicious address" modal from appearing on the
  // local signature request, so the real-MetaMask test can proceed directly.
  await context.route(/security-alerts\.api\.cx\.metamask\.io/i, (route) => {
    const url = route.request().url();
    console.log("[mm] intercepting security request:", url);
    if (url.includes("/address/evm/scan")) {
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) });
    } else if (url.includes("/validate/")) {
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
    } else {
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
    }
  });

  // Open a separate tab for the approval page. Keep the MetaMask home page
  // open in the background so the extension service worker stays alive and the
  // connect/sign notifications are routed through a fresh popup rather than
  // reopening the home tab as a generic wallet page.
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

    // 1. Build every generated local dependency. This makes `npm test`
    // reproducible from a clean checkout instead of relying on untracked
    // Foundry artifacts or a stale facilitator dist directory.
    await buildContracts();
    await buildFacilitator();

    // 2. Build the MCP binary (feature set depends on test mode).
    console.log("Building mnemonic-mcp...");
    await cargoBuildMcp(useMockMetaMask);

    // 3. Start anvil and deploy contracts.
    console.log("Starting anvil...");
    await startAnvil();
    await sleep(500);

    console.log("Deploying contracts...");
    const deploy = await deployContracts();
    console.log("deploy:", deploy);

    // 4. Start local anchor nodes (real Solana + Arweave local testnets).
    startLocalAnchors();
    await waitForSolanaValidator();
    await waitForArlocal();

    // 5. Start Universal Paywall session server.
    console.log("Starting up-session-facilitator...");
    startUniversalPaywall(deploy);
    await waitForPort(UP_PORT);

    // 6. Build the approval UI package and start the browser approval server.
    console.log("Building approval UI...");
    await buildApprovalUi();
    console.log("E2E mock MetaMask:", useMockMetaMask);

    // 7. Start Mnemonic MCP (first boot seeds RAG docs, so give it extra time).
    console.log("Starting mnemonic-mcp...");

    // Owner identity: generate an Ed25519 keypair. The base58 pubkey is used
    // as the JWT sub and as the COSE signer kid / signer_pubkey.
    const ownerPrivateKey = ed25519.utils.randomPrivateKey();
    const ownerPublicKey = ed25519.getPublicKey(ownerPrivateKey);
    const ownerPubkey = bs58.encode(ownerPublicKey);
    console.log("owner pubkey:", ownerPubkey);

    let mcp = startMcp(deploy, ownerPubkey, configDir, useMockMetaMask);
    await waitForPort(MCP_PORT, 180000);

    // 7. Fund the MCP server's Solana identity so it can pay memo tx fees.
    await airdropToMcpIdentity(configDir);

    // 8. First sign_memory call creates the canonical unsigned artifact.
    const jwtSecret = mcp.jwtSecret;
    ok(jwtSecret.length >= 32, "jwt secret not set");
    const jwt = mintTestJwt(jwtSecret, ownerPubkey);

    const content = "universal-paywall-e2e";
    const first = await callMcp(jwt, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "mnemonic_sign_memory",
        arguments: { content, mode: "participate" },
      },
    });
    console.log("first response:", first.status, JSON.stringify(first.json, null, 2));
    ok(first.status === 200, `expected unsigned artifact response, got ${first.status}`);
    const firstContentText = (first.json as any)?.result?.content?.[0]?.text as string | undefined;
    ok(firstContentText, "missing unsigned artifact response");
    const firstPayload = JSON.parse(firstContentText) as {
      correlation_id?: string;
      canonical_cbor_b64?: string;
    };
    ok(firstPayload.correlation_id, "missing correlation_id before payment");
    ok(firstPayload.canonical_cbor_b64, "missing canonical_cbor_b64 before payment");

    // 9. The client signs the exact canonical artifact first. The callback
    // verifies and stages that COSE envelope, then creates the exact quote
    // bound to the signed-envelope hash.
    const canonicalCbor = Buffer.from(firstPayload.canonical_cbor_b64, "base64");
    const coseBytes = signCose(canonicalCbor, ownerPrivateKey, ownerPublicKey);
    const coseB64 = coseBytes.toString("base64");
    const walletLinkRequired = await signCallback(firstPayload.correlation_id, coseB64, ownerPubkey);
    console.log("wallet-link response:", walletLinkRequired.status, JSON.stringify(walletLinkRequired.json, null, 2));
    ok(walletLinkRequired.status === 428, `expected 428 wallet link, got ${walletLinkRequired.status}`);
    const linkMessage = (walletLinkRequired.json as any)?.message as string | undefined;
    ok(linkMessage, "missing wallet-link message");
    const wallet = privateKeyToAccount(PAYER_KEY);
    const walletLinkSignature = await wallet.signMessage({ message: linkMessage });
    const walletLink = await fetch(
      `http://127.0.0.1:${MCP_PORT}/api/wallet-link/${encodeURIComponent(firstPayload.correlation_id)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signature: walletLinkSignature }),
      }
    );
    ok(walletLink.status === 200, `wallet link failed: ${walletLink.status}`);

    const quoteCallback = await signCallback(firstPayload.correlation_id, coseB64, ownerPubkey);
    console.log("signed-artifact quote response:", quoteCallback.status, JSON.stringify(quoteCallback.json, null, 2));
    ok(quoteCallback.status === 402, `expected 402 after wallet link, got ${quoteCallback.status}`);
    const data = (quoteCallback.json as any)?.payment as UpQuote;
    ok(data, "missing payment quote after client signing");
    ok(data.operation_id === firstPayload.correlation_id, "operation_id must equal signed artifact correlation_id");
    ok(data.scheme === "exact", `expected scheme exact, got ${data.scheme}`);

    // 10. Browser approval: open the approval_url on the MCP server, click
    // the approve button, and wait for the page to report success. The page
    // signs the EIP-3009 authorization in-browser and submits it to the
    // MCP server's /api/settle endpoint.
    console.log("Launching browser for approval_url:", data.approval_url);
    if (useMockMetaMask) {
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage();
      page.on("console", (msg) => console.log(`[browser:${msg.type()}]`, msg.text()));
      page.on("pageerror", (err) => console.error("[browser:error]", err.message));
      await page.addInitScript(mockMetaMaskInitScript(deploy.payer_address, true));
    } else {
      const mm = await launchBrowserWithMetaMask();
      browser = mm.browser;
      page = mm.page;
      metamaskWallet = mm.wallet;
      page.on("console", (msg) => console.log(`[browser:${msg.type()}]`, msg.text()));
      page.on("pageerror", (err) => console.error("[browser:error]", err.message));
    }

    await page.goto(data.approval_url, { waitUntil: "networkidle" });

    // Diagnostic snapshot of the approval page before interacting.
    const approvalHtml = await page.content();
    writeFileSync(join(tmpDir, "approval-page.html"), approvalHtml);
    await page.screenshot({ path: join(tmpDir, "approval-page.png") });
    const preStatus = (await page.locator("#status").textContent().catch(() => "")) ?? "";
    console.log("approval page status before click:", preStatus.trim());

    // Wait up to 10s for MetaMask's content script to inject window.ethereum.
    const hasEthereum = await page.waitForFunction(
      () => typeof (window as any).ethereum !== "undefined",
      { timeout: 10000 }
    ).then(() => true).catch(() => false);
    console.log("window.ethereum injected:", hasEthereum);

    if (!useMockMetaMask && hasEthereum) {
      // MetaMask's content script is sometimes flaky in a fresh Playwright
      // context. A reload lets it re-inject reliably before we interact.
      console.log("Reloading approval page to ensure MetaMask is attached...");
      await page.reload({ waitUntil: "networkidle" });
    }

    if (useMockMetaMask) {
      // A user rejection must leave the quote available for a safe retry and
      // must not result in a settlement. The deterministic mock rejects only
      // this first signature; the next click follows the normal happy path.
      await page.click("#approve-btn");
      await page.waitForSelector("#status.err", { timeout: 10000 });
      const rejectionStatus = (await page.locator("#status").textContent()) ?? "";
      console.log("wallet rejection status:", rejectionStatus.trim());
      ok(rejectionStatus.toLowerCase().includes("reject"), "wallet rejection was not shown");
      await page.click("#approve-btn");
    } else if (metamaskWallet && browser) {
      // Real MetaMask extension: let dappwright detect and confirm the connect
      // popup, then handle the signature notification ourselves.
      await approveWithRealMetaMask(page, browser as BrowserContext, tmpDir);
    }
    try {
      await page.waitForSelector("#status.ok", { timeout: 30000 });
    } catch (e) {
      await page.screenshot({ path: join(tmpDir, "approval-error.png") });
      console.error("approval page screenshot:", join(tmpDir, "approval-error.png"));
      throw e;
    }
    console.log("Browser approval completed");

    // The browser resumes through a durable receipt/status endpoint. The
    // former raw EIP-3009 authorization endpoint must not exist in production.
    const approvalParams = new URL(data.approval_url).searchParams;
    const resumeToken = approvalParams.get("resume_token");
    ok(resumeToken, "approval URL must include an expiring resume capability");
    const invalidResume = await fetch(
      `http://127.0.0.1:${MCP_PORT}/api/operations/${encodeURIComponent(firstPayload.correlation_id)}?resume_token=invalid`
    );
    ok(invalidResume.status === 401, "invalid resume capability must be rejected");
    const statusResponse = await fetch(
      `http://127.0.0.1:${MCP_PORT}/api/operations/${encodeURIComponent(firstPayload.correlation_id)}?resume_token=${encodeURIComponent(resumeToken!)}`
    );
    ok(statusResponse.ok, `operation status failed: ${statusResponse.status}`);
    const operationStatus = (await statusResponse.json()) as {
      operation_id?: string;
      state?: string;
      receipt?: { operation_id?: string } | null;
    };
    ok(operationStatus.operation_id === firstPayload.correlation_id, "operation status id mismatch");
    ok(operationStatus.state === "payment_ready", `expected payment_ready, got ${operationStatus.state}`);
    ok(operationStatus.receipt?.operation_id === firstPayload.correlation_id, "missing durable provider receipt");
    const legacyAuthorization = await fetch(
      `http://127.0.0.1:${MCP_PORT}/api/authorization?operation_id=${encodeURIComponent(firstPayload.correlation_id)}`
    );
    ok(legacyAuthorization.status === 404, "raw authorization endpoint must not be routed");

    // The signed artifact, quote, and wallet settlement must survive an MCP
    // restart. The final callback below therefore has no in-memory pending
    // bundle or quote map available to it.
    console.log("Restarting MCP before delivery callback...");
    mcp = await restartMcp(mcp);

    // 11. Re-submit the same signed artifact. The server reads the settled
    // provider receipt by operation_id and anchors exactly those COSE bytes;
    // no raw EIP-3009 authorization is read back by the test or client.
    const callback = await signCallback(firstPayload.correlation_id, coseB64, ownerPubkey);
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
    ok(
      payeeBalance === BigInt(data.amount),
      `payee balance ${payeeBalance} must equal exactly one payment of ${data.amount}`
    );
    console.log("payee balance:", payeeBalance.toString());

    // A browser retry after a successful callback must not re-run delivery or
    // settle the EIP-3009 authorization again. The terminal delivery record
    // rejects it and the USDC payee balance stays unchanged.
    const duplicateCallback = await signCallback(firstPayload.correlation_id, coseB64, ownerPubkey);
    ok(
      duplicateCallback.status >= 400,
      `expected duplicate callback rejection, got ${duplicateCallback.status}`
    );
    const payeeBalanceAfterDuplicate = await publicClient.readContract({
      address: deploy.usdc_address,
      abi: usdcAbi,
      functionName: "balanceOf",
      args: [PAYEE],
    });
    ok(
      payeeBalanceAfterDuplicate === payeeBalance,
      "duplicate callback changed the payee balance"
    );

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

    console.log("\nE2E PASS: canonical artifact → client COSE sign → quote → EIP-3009 settle → anchor → recall");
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

function writeE2eResult(result: Record<string, unknown>): void {
  const path = process.env.E2E_RESULT_FILE;
  if (path) writeFileSync(path, `${JSON.stringify(result)}\n`, { mode: 0o600 });
}

main()
  .then(() => writeE2eResult({ status: "passed" }))
  .catch((e) => {
    console.error("E2E ERROR:", e);
    writeE2eResult({ status: "failed", error: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
  });
