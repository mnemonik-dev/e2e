/**
 * Opt-in external exact-payment smoke test.
 *
 * The runner talks only to an already deployed staging MCP. It never starts a
 * local chain, enables the test-only `/api/mock-sign` endpoint, or puts the
 * staging wallet key into the browser page. The page receives an EIP-1193
 * provider whose signing bridge is held by this Node process and accepts only
 * the exact provider-issued payment binding.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { chromium, type Page } from 'playwright';
import { createPublicClient, defineChain, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ed25519 } from '@noble/curves/ed25519';
import bs58 from 'bs58';
import cbor from 'cbor';

const ARC_TESTNET_CHAIN_ID = 5042002;
const USDC_BALANCE_OF_ABI = [{
  inputs: [{ name: 'account', type: 'address' }],
  name: 'balanceOf',
  outputs: [{ name: '', type: 'uint256' }],
  stateMutability: 'view',
  type: 'function',
}] as const;

interface Binding {
  operation_id: string;
  payer_wallet: Hex;
  artifact_hash: string;
  amount: string;
  asset: Hex;
  network: string;
  pay_to: Hex;
  expires_at: string;
  nonce: Hex;
}

interface Quote {
  operation_id: string;
  quote_id: string;
  approval_url: string;
  scheme: string;
  amount: string;
}

interface QuoteResponse {
  binding: Binding;
}

interface StagingConfig {
  evmRpcUrl: string;
  usdcAddress: Address;
  payTo: Address;
  facilitatorUrl: string | null;
  mcpUrl: string;
  mcpOrigin: string;
  mcpBearerToken: string;
  approvalBase: string;
  solanaRpcUrl: string;
  irysUrl: string;
  payerKey: Hex;
}

function fail(message: string): never {
  throw new Error(`staging_e2e_failed: ${message}`);
}

function ok(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`missing ${name}; run npm run staging:validate first`);
  return value;
}

function externalHttps(name: string): URL {
  let url: URL;
  try {
    url = new URL(required(name));
  } catch {
    fail(`${name} must be an absolute URL`);
  }
  if (url.protocol !== 'https:' || !url.hostname || url.hostname === 'localhost' || url.hostname.endsWith('.local')) {
    fail(`${name} must be an external HTTPS URL`);
  }
  return url;
}

function loadConfig(): StagingConfig {
  if (process.env.E2E_STAGING !== '1') fail('E2E_STAGING=1 is required');
  const chainId = Number(required('E2E_STAGING_CHAIN_ID'));
  ok(chainId === ARC_TESTNET_CHAIN_ID, 'only Arc Testnet (5042002) is allowed');
  ok(required('E2E_STAGING_CHAIN_NAME') === 'Arc Testnet', 'unexpected chain name');
  ok(required('E2E_STAGING_USDC_EIP712_NAME') === 'USDC', 'unexpected USDC EIP-712 name');
  ok(required('E2E_STAGING_USDC_EIP712_VERSION') === '2', 'unexpected USDC EIP-712 version');
  const payerKey = required('E2E_STAGING_PAYER_PRIVATE_KEY');
  ok(/^0x[0-9a-fA-F]{64}$/.test(payerKey), 'invalid staging payer key');

  const mcpUrl = externalHttps('E2E_STAGING_MCP_URL');
  const approvalBase = externalHttps('E2E_STAGING_APPROVAL_BASE');
  ok(mcpUrl.pathname.endsWith('/mcp'), 'MCP URL must end in /mcp');
  ok(approvalBase.pathname.startsWith('/approve'), 'approval URL must start with /approve');
  ok(mcpUrl.origin === approvalBase.origin, 'MCP and approval UI must be same-origin');

  // The staging facilitator is private behind the MCP; a direct preflight
  // only runs when a tailnet/local runner supplies both variables.
  const facilitatorUrl = process.env.E2E_STAGING_FACILITATOR_URL?.trim() || null;
  const facilitatorApiKey = process.env.E2E_STAGING_FACILITATOR_API_KEY?.trim() || null;
  ok(
    Boolean(facilitatorUrl) === Boolean(facilitatorApiKey),
    'E2E_STAGING_FACILITATOR_URL and E2E_STAGING_FACILITATOR_API_KEY must be set together or omitted together',
  );

  return {
    evmRpcUrl: externalHttps('E2E_STAGING_EVM_RPC_URL').toString(),
    usdcAddress: required('E2E_STAGING_USDC_ADDRESS') as Address,
    payTo: required('E2E_STAGING_PAY_TO') as Address,
    facilitatorUrl: facilitatorUrl ? externalHttps('E2E_STAGING_FACILITATOR_URL').toString() : null,
    mcpUrl: mcpUrl.toString(),
    mcpOrigin: mcpUrl.origin,
    mcpBearerToken: required('E2E_STAGING_MCP_BEARER_TOKEN'),
    approvalBase: approvalBase.toString(),
    solanaRpcUrl: externalHttps('E2E_STAGING_SOLANA_RPC_URL').toString(),
    irysUrl: externalHttps('E2E_STAGING_IRYS_URL').toString(),
    payerKey: payerKey as Hex,
  };
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const response = await fetch(url, init);
  const body = await response.text();
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    json = { text: body.slice(0, 256) };
  }
  return { status: response.status, json };
}

async function callMcp(config: StagingConfig, body: unknown): Promise<{ status: number; json: any }> {
  return fetchJson(config.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.mcpBearerToken}`,
    },
    body: JSON.stringify(body),
  });
}

async function signCallback(
  config: StagingConfig,
  correlationId: string,
  coseSignedBytes: string,
  signerPubkey: string,
): Promise<{ status: number; json: any }> {
  return fetchJson(new URL('/api/sign-callback', config.mcpOrigin).toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      correlation_id: correlationId,
      cose_signed_bytes: coseSignedBytes,
      signer_pubkey: signerPubkey,
    }),
  });
}

function signCose(canonicalCbor: Buffer, privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  const protectedHeader = new Map<number, unknown>([[1, -8], [3, 'application/cbor']]);
  const protectedBytes = cbor.encode(protectedHeader);
  const unprotectedHeader = new Map<number, unknown>([[4, Buffer.from(bs58.encode(publicKey))]]);
  const signature = ed25519.sign(cbor.encode(['Signature1', protectedBytes, Buffer.alloc(0), canonicalCbor]), privateKey);
  return cbor.encode([protectedBytes, unprotectedHeader, canonicalCbor, Buffer.from(signature)]);
}

function stagingWalletInitScript(payer: Address, chainId: number): string {
  const chainIdHex = `0x${chainId.toString(16)}`;
  return `
    window.ethereum = {
      isMetaMask: true,
      _selectedAddress: ${JSON.stringify(payer)},
      on: () => {}, removeListener: () => {},
      request: async ({ method, params = [] }) => {
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts': return [${JSON.stringify(payer)}];
          case 'eth_chainId': return ${JSON.stringify(chainIdHex)};
          case 'wallet_switchEthereumChain':
          case 'wallet_addEthereumChain': return null;
          case 'eth_signTypedData_v4': return window.__e2eSignExactTypedData(JSON.parse(params[1]));
          default: throw new Error('unsupported E2E provider method: ' + method);
        }
      },
    };
  `;
}

function assertExpectedTypedData(typedData: any, binding: Binding, payer: Address, config: StagingConfig): void {
  const message = typedData?.message;
  ok(typedData?.primaryType === 'TransferWithAuthorization', 'approval requested an unexpected typed-data primary type');
  ok(typedData?.domain?.name === 'USDC' && typedData?.domain?.version === '2', 'approval requested an unexpected EIP-712 domain');
  ok(Number(typedData?.domain?.chainId) === ARC_TESTNET_CHAIN_ID, 'approval requested an unexpected chain');
  ok(String(typedData?.domain?.verifyingContract).toLowerCase() === binding.asset.toLowerCase(), 'approval requested an unexpected asset');
  ok(String(message?.from).toLowerCase() === payer.toLowerCase(), 'approval requested an unexpected payer');
  ok(String(message?.to).toLowerCase() === binding.pay_to.toLowerCase(), 'approval requested an unexpected payee');
  ok(String(message?.value) === binding.amount, 'approval requested an unexpected amount');
  ok(String(message?.nonce).toLowerCase() === binding.nonce.toLowerCase(), 'approval requested an unexpected nonce');
  ok(binding.pay_to.toLowerCase() === config.payTo.toLowerCase(), 'provider quote payee differs from staging configuration');
  ok(binding.asset.toLowerCase() === config.usdcAddress.toLowerCase(), 'provider quote asset differs from staging configuration');

  const now = BigInt(Math.floor(Date.now() / 1000));
  const validAfter = BigInt(String(message?.validAfter));
  const validBefore = BigInt(String(message?.validBefore));
  ok(validAfter >= now - 120n && validAfter <= now + 15n, 'authorization validAfter outside expected approval window');
  ok(validBefore > now && validBefore <= now + 420n, 'authorization validBefore outside expected approval window');
}

async function assertSolanaTransaction(config: StagingConfig, signature: string): Promise<void> {
  const result = await fetchJson(config.solanaRpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'getTransaction',
      params: [signature, { encoding: 'json', maxSupportedTransactionVersion: 0 }],
    }),
  });
  ok(result.status === 200 && result.json?.result, 'Solana RPC did not confirm the external anchor transaction');
}

function writeEvidence(evidence: Record<string, unknown>): void {
  const encoded = JSON.stringify(evidence);
  const destination = process.env.E2E_RESULT_FILE;
  if (destination) writeFileSync(destination, `${encoded}\n`, { mode: 0o600 });
  console.log(`STAGING E2E PASS: ${encoded}`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const payer = privateKeyToAccount(config.payerKey);
  // The MCP binds each pending bundle to the authenticated subject and
  // rejects a sign-callback whose COSE signer differs from the JWT `sub`
  // (403 pending bundle owner mismatch). The runner therefore signs with
  // the dedicated staging subject keypair — the same identity the bearer
  // token was minted for — supplied as a 64-byte solana-keygen JSON path.
  const subjectPath = required('E2E_STAGING_SUBJECT_ED25519_PATH');
  const subjectSecret = new Uint8Array(JSON.parse(readFileSync(subjectPath, 'utf8')));
  ok(subjectSecret.length === 64, 'staging subject keypair must be a 64-byte solana-keygen JSON array');
  const ownerPrivate = subjectSecret.slice(0, 32);
  const ownerPublic = ed25519.getPublicKey(ownerPrivate);
  const ownerPubkey = bs58.encode(ownerPublic);
  const content = `staging-exact-${crypto.randomUUID()}`;

  if (config.facilitatorUrl) {
    const facilitatorHealth = await fetchJson(new URL('/health', config.facilitatorUrl).toString(), {
      headers: { 'X-API-Key': required('E2E_STAGING_FACILITATOR_API_KEY') },
    });
    ok(facilitatorHealth.status === 200, `facilitator health returned ${facilitatorHealth.status}`);
  }

  const first = await callMcp(config, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'mnemonic_sign_memory', arguments: { content, mode: 'participate' } },
  });
  ok(first.status === 200, `canonical artifact request returned ${first.status}`);
  const firstText = first.json?.result?.content?.[0]?.text;
  ok(typeof firstText === 'string', 'canonical artifact response missing content');
  const firstPayload = JSON.parse(firstText) as { correlation_id?: string; canonical_cbor_b64?: string };
  ok(firstPayload.correlation_id && firstPayload.canonical_cbor_b64, 'canonical artifact response incomplete');
  const coseB64 = signCose(Buffer.from(firstPayload.canonical_cbor_b64, 'base64'), ownerPrivate, ownerPublic).toString('base64');

  const walletRequired = await signCallback(config, firstPayload.correlation_id, coseB64, ownerPubkey);
  ok(walletRequired.status === 428, `expected wallet-link requirement, got ${walletRequired.status}`);
  const walletChallenge = await fetchJson(new URL(`/api/wallet-link/${encodeURIComponent(firstPayload.correlation_id)}`, config.mcpOrigin).toString());
  ok(walletChallenge.status === 200 && typeof walletChallenge.json?.message === 'string', 'wallet link challenge unavailable');
  const walletLinkSignature = await payer.signMessage({ message: walletChallenge.json.message });
  const linked = await fetchJson(new URL(`/api/wallet-link/${encodeURIComponent(firstPayload.correlation_id)}`, config.mcpOrigin).toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signature: walletLinkSignature }),
  });
  ok(linked.status === 200, `wallet link failed with ${linked.status}`);

  const quoted = await signCallback(config, firstPayload.correlation_id, coseB64, ownerPubkey);
  ok(quoted.status === 402, `expected signed-artifact quote, got ${quoted.status}`);
  const quote = quoted.json?.payment as Quote | undefined;
  ok(quote?.operation_id === firstPayload.correlation_id && quote.scheme === 'exact', 'missing exact quote');
  const quoteResponse = await fetchJson(new URL(`/api/quote/${encodeURIComponent(firstPayload.correlation_id)}`, config.mcpOrigin).toString());
  ok(quoteResponse.status === 200, 'provider quote unavailable from approval origin');
  const binding = (quoteResponse.json as QuoteResponse).binding;
  ok(binding?.operation_id === firstPayload.correlation_id, 'provider binding does not match operation');
  ok(binding.payer_wallet.toLowerCase() === payer.address.toLowerCase(), 'quote payer does not match staging wallet');

  const chain = defineChain({
    // Arc's native gas token is USDC (18-decimal native representation; the
    // ERC-20 view at the USDC precompile is 6-decimal).
    id: ARC_TESTNET_CHAIN_ID, name: 'Arc Testnet', nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
    rpcUrls: { default: { http: [config.evmRpcUrl] } },
  });
  const evm = createPublicClient({ chain, transport: http(config.evmRpcUrl) });
  const balanceBefore = await evm.readContract({ address: config.usdcAddress, abi: USDC_BALANCE_OF_ABI, functionName: 'balanceOf', args: [config.payTo] });

  const browser = await chromium.launch({ headless: true });
  try {
    const page: Page = await browser.newPage();
    let mockSignRequested = false;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/mock-sign') mockSignRequested = true; });
    await page.exposeFunction('__e2eSignExactTypedData', async (typedData: unknown) => {
      assertExpectedTypedData(typedData, binding, payer.address, config);
      return payer.signTypedData(typedData as any);
    });
    await page.addInitScript(stagingWalletInitScript(payer.address, ARC_TESTNET_CHAIN_ID));
    await page.goto(quote.approval_url, { waitUntil: 'networkidle' });
    await page.locator('#approve-btn').click();
    await page.locator('#status.ok').waitFor({ timeout: 45_000 });
    ok(!mockSignRequested, 'approval page attempted to use the test-only mock signer');
  } finally {
    await browser.close();
  }

  const resumeToken = new URL(quote.approval_url).searchParams.get('resume_token');
  ok(resumeToken, 'approval URL did not contain a resume capability');
  const operation = await fetchJson(new URL(`/api/operations/${encodeURIComponent(firstPayload.correlation_id)}?resume_token=${encodeURIComponent(resumeToken)}`, config.mcpOrigin).toString());
  ok(operation.status === 200 && operation.json?.state === 'payment_ready', 'durable payment receipt was not available');
  ok(operation.json?.receipt?.operation_id === firstPayload.correlation_id, 'receipt did not bind to the operation');

  const delivered = await signCallback(config, firstPayload.correlation_id, coseB64, ownerPubkey);
  ok(delivered.status === 200 && delivered.json?.status === 'ok', `external delivery failed with ${delivered.status}`);
  const solanaTx = delivered.json?.solana_tx as string | undefined;
  const arweaveTx = delivered.json?.arweave_tx as string | undefined;
  ok(solanaTx && !solanaTx.startsWith('local:'), 'missing external Solana transaction');
  ok(arweaveTx && !arweaveTx.startsWith('local:'), 'missing external Arweave transaction');
  await assertSolanaTransaction(config, solanaTx);

  const balanceAfter = await evm.readContract({ address: config.usdcAddress, abi: USDC_BALANCE_OF_ABI, functionName: 'balanceOf', args: [config.payTo] });
  ok(balanceAfter - balanceBefore === BigInt(quote.amount), 'payee balance did not increase by exactly one quote amount');
  const duplicate = await signCallback(config, firstPayload.correlation_id, coseB64, ownerPubkey);
  ok(duplicate.status >= 400, 'duplicate delivery callback was accepted');
  const balanceAfterDuplicate = await evm.readContract({ address: config.usdcAddress, abi: USDC_BALANCE_OF_ABI, functionName: 'balanceOf', args: [config.payTo] });
  ok(balanceAfterDuplicate === balanceAfter, 'duplicate callback changed the payee balance');

  const recall = await callMcp(config, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mnemonic_recall', arguments: { query: content } },
  });
  ok(recall.status === 200, `recall returned ${recall.status}`);
  const recalled = recall.json?.result?.content?.[0]?.text;
  ok(typeof recalled === 'string' && JSON.parse(recalled)?.results?.[0]?.content === content, 'recall did not return the staged artifact');

  writeEvidence({
    status: 'passed', chain_id: ARC_TESTNET_CHAIN_ID, operation_id: firstPayload.correlation_id,
    settlement_tx: operation.json.receipt?.settlement_tx ?? null,
    solana_tx: solanaTx, arweave_tx: arweaveTx,
    irys_endpoint_host: new URL(config.irysUrl).host,
    proof: ['canonical_cose_binding', 'wallet_link', 'durable_receipt', 'one_exact_settlement', 'solana_rpc_confirmation', 'duplicate_callback_rejected', 'recall'],
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
