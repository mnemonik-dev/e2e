/**
 * Fail-closed validation for the external Phase 1 staging E2E.
 *
 * It intentionally prints only variable names and non-secret network identity
 * data. It never prints API keys, endpoint query strings, or key material.
 */

const required = [
  'E2E_STAGING_EVM_RPC_URL',
  'E2E_STAGING_CHAIN_ID',
  'E2E_STAGING_CHAIN_NAME',
  'E2E_STAGING_USDC_ADDRESS',
  'E2E_STAGING_USDC_EIP712_NAME',
  'E2E_STAGING_USDC_EIP712_VERSION',
  'E2E_STAGING_PAY_TO',
  'E2E_STAGING_FACILITATOR_URL',
  'E2E_STAGING_FACILITATOR_API_KEY',
  'E2E_STAGING_APPROVAL_BASE',
  'E2E_STAGING_SOLANA_RPC_URL',
  'E2E_STAGING_IRYS_URL',
  'E2E_STAGING_SOLANA_KEYPAIR_PATH',
] as const;

function fail(message: string): never {
  throw new Error(`invalid_staging_configuration: ${message}`);
}

function requiredValue(name: (typeof required)[number]): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`missing ${name}`);
  return value;
}

function externalHttps(name: (typeof required)[number]): URL {
  const value = requiredValue(name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`${name} must be an absolute HTTPS URL`);
  }
  if (url.protocol !== 'https:' || !url.hostname || url.hostname === 'localhost' || url.hostname.endsWith('.local')) {
    fail(`${name} must target an external HTTPS endpoint`);
  }
  if (url.username || url.password) fail(`${name} must not embed credentials`);
  return url;
}

function evmAddress(name: 'E2E_STAGING_USDC_ADDRESS' | 'E2E_STAGING_PAY_TO'): string {
  const address = requiredValue(name);
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) fail(`${name} must be a 20-byte EVM address`);
  return address;
}

function main(): void {
  if (process.env.E2E_STAGING !== '1') fail('E2E_STAGING=1 is required');
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length) fail(`missing ${missing.join(', ')}`);

  const evmRpc = externalHttps('E2E_STAGING_EVM_RPC_URL');
  const facilitator = externalHttps('E2E_STAGING_FACILITATOR_URL');
  const approval = externalHttps('E2E_STAGING_APPROVAL_BASE');
  const solana = externalHttps('E2E_STAGING_SOLANA_RPC_URL');
  const irys = externalHttps('E2E_STAGING_IRYS_URL');
  const chainId = Number(requiredValue('E2E_STAGING_CHAIN_ID'));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) fail('E2E_STAGING_CHAIN_ID must be a positive integer');
  evmAddress('E2E_STAGING_USDC_ADDRESS');
  evmAddress('E2E_STAGING_PAY_TO');

  // The default choice is intentional, but deployment inputs stay explicit so
  // a different EIP-3009-compatible testnet cannot be selected accidentally.
  if (chainId === 31337) fail('E2E_STAGING_CHAIN_ID must not be the local Anvil chain');
  console.log(JSON.stringify({
    status: 'valid',
    chain_id: chainId,
    chain_name: requiredValue('E2E_STAGING_CHAIN_NAME'),
    endpoints: {
      evm_rpc_host: evmRpc.host,
      facilitator_host: facilitator.host,
      approval_host: approval.host,
      solana_rpc_host: solana.host,
      irys_host: irys.host,
    },
    configured: required,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
