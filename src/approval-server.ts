/**
 * Minimal browser approval page for the Universal Paywall exact x402 rail.
 *
 * Serves a page at /approve?operation_id=...&quote_id=... that:
 *   1. Fetches the payment status (including binding) from the facilitator.
 *   2. Displays what is being paid for.
 *   3. On user approval, signs an EIP-3009 TransferWithAuthorization in the
 *      browser using viem + a test private key injected by the e2e harness.
 *   4. Submits the signed authorization to this server's /api/submit endpoint.
 *
 * The e2e harness then reads the stored authorization via /api/authorization
 * and retries the Mnemonic MCP call with X-Payment.
 */
import express, { type Request, type Response } from "express";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export interface ApprovalServerConfig {
  port: number;
  facilitatorUrl: string;
  facilitatorApiKey: string;
  rpcUrl: string;
  chainId: number;
  payerKey: Hex;
  eip712Name: string;
  eip712Version: string;
}

interface StoredAuthorization {
  scheme: "exact";
  payer_wallet: string;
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
}

const authorizations = new Map<string, StoredAuthorization>();

function buildApprovePage(config: ApprovalServerConfig): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Approve Payment</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 40px auto; padding: 0 20px; }
    h1 { font-size: 20px; }
    .field { margin: 12px 0; }
    .label { color: #666; font-size: 12px; text-transform: uppercase; }
    .value { font-family: monospace; word-break: break-all; }
    button { padding: 12px 24px; font-size: 16px; margin-top: 20px; cursor: pointer; }
    #status { margin-top: 20px; padding: 12px; border-radius: 6px; display: none; }
    #status.ok { display: block; background: #e6f4ea; color: #137333; }
    #status.err { display: block; background: #fce8e8; color: #a50e0e; }
  </style>
</head>
<body>
  <h1>Approve Universal Paywall Payment</h1>
  <div id="loading">Loading payment details...</div>
  <div id="details" style="display:none">
    <div class="field"><div class="label">Operation</div><div class="value" id="operation-id"></div></div>
    <div class="field"><div class="label">Amount</div><div class="value" id="amount"></div></div>
    <div class="field"><div class="label">Asset</div><div class="value" id="asset"></div></div>
    <div class="field"><div class="label">Pay to</div><div class="value" id="pay-to"></div></div>
    <button id="approve-btn" disabled>Approve & Pay</button>
  </div>
  <div id="status"></div>

  <script type="module">
    const CONFIG = {
      facilitatorUrl: ${JSON.stringify(config.facilitatorUrl)},
      facilitatorApiKey: ${JSON.stringify(config.facilitatorApiKey)},
      rpcUrl: ${JSON.stringify(config.rpcUrl)},
      chainId: ${config.chainId},
      payerKey: ${JSON.stringify(config.payerKey)},
      eip712Name: ${JSON.stringify(config.eip712Name)},
      eip712Version: ${JSON.stringify(config.eip712Version)},
    };

    const params = new URLSearchParams(window.location.search);
    const operationId = params.get('operation_id');
    const quoteId = params.get('quote_id');

    if (!operationId || !quoteId) {
      showStatus('Missing operation_id or quote_id', true);
      throw new Error('missing params');
    }

    document.getElementById('operation-id').textContent = operationId;

    function showStatus(msg, isError) {
      const el = document.getElementById('status');
      el.textContent = msg;
      el.className = isError ? 'err' : 'ok';
    }

    async function loadDetails() {
      const res = await fetch(\`\${CONFIG.facilitatorUrl}/v1/quotes/\${encodeURIComponent(operationId)}\`, {
        headers: { 'X-API-Key': CONFIG.facilitatorApiKey },
      });
      if (!res.ok) throw new Error(\`facilitator status \${res.status}\`);
      const data = await res.json();
      const binding = data.binding;
      if (!binding) throw new Error('facilitator did not return binding');
      document.getElementById('amount').textContent = binding.amount;
      document.getElementById('asset').textContent = binding.asset;
      document.getElementById('pay-to').textContent = binding.pay_to;
      document.getElementById('loading').style.display = 'none';
      document.getElementById('details').style.display = 'block';
      document.getElementById('approve-btn').disabled = false;
      return binding;
    }

    let binding;
    try {
      binding = await loadDetails();
    } catch (e) {
      showStatus('Failed to load payment details: ' + e.message, true);
      throw e;
    }

    document.getElementById('approve-btn').addEventListener('click', async () => {
      const btn = document.getElementById('approve-btn');
      btn.disabled = true;
      btn.textContent = 'Signing...';
      try {
        const { createPublicClient, createWalletClient, defineChain, http } = await import('https://esm.sh/viem@2.55.1');
        const { privateKeyToAccount } = await import('https://esm.sh/viem@2.55.1/accounts');

        const chain = defineChain({
          id: CONFIG.chainId,
          name: 'anvil',
          nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
          rpcUrls: { default: { http: [CONFIG.rpcUrl] } },
        });
        const account = privateKeyToAccount(CONFIG.payerKey);
        const wallet = createWalletClient({ account, chain, transport: http(CONFIG.rpcUrl) });

        const value = BigInt(binding.amount);
        const now = BigInt(Math.floor(Date.now() / 1000));
        const validAfter = now - 60n;
        const validBefore = now + 300n;
        // The nonce MUST match the binding nonce; the facilitator validates the
        // exact binding on settlement.
        const nonce = binding.nonce;

        const signature = await wallet.signTypedData({
          account: account.address,
          domain: {
            name: CONFIG.eip712Name,
            version: CONFIG.eip712Version,
            chainId: CONFIG.chainId,
            verifyingContract: binding.asset,
          },
          types: {
            TransferWithAuthorization: [
              { name: 'from', type: 'address' },
              { name: 'to', type: 'address' },
              { name: 'value', type: 'uint256' },
              { name: 'validAfter', type: 'uint256' },
              { name: 'validBefore', type: 'uint256' },
              { name: 'nonce', type: 'bytes32' },
            ],
          },
          primaryType: 'TransferWithAuthorization',
          message: {
            from: account.address,
            to: binding.pay_to,
            value,
            validAfter,
            validBefore,
            nonce,
          },
        });

        const auth = {
          scheme: 'exact',
          payer_wallet: account.address,
          authorization: {
            signature,
            authorization: {
              from: account.address,
              to: binding.pay_to,
              value: value.toString(),
              validAfter: validAfter.toString(),
              validBefore: validBefore.toString(),
              nonce,
            },
          },
        };

        btn.textContent = 'Settling...';
        const submitRes = await fetch('/api/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation_id: operationId, binding, authorization: auth }),
        });
        if (!submitRes.ok) throw new Error(\`submit failed: \${submitRes.status}\`);
        showStatus('Payment approved and settled.', false);
        btn.textContent = 'Approved';
      } catch (e) {
        showStatus('Approval failed: ' + e.message, true);
        btn.disabled = false;
        btn.textContent = 'Approve & Pay';
      }
    });
  </script>
</body>
</html>`;
}

export function startApprovalServer(config: ApprovalServerConfig): { close: () => void; url: string } {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get("/approve", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html");
    res.send(buildApprovePage(config));
  });

  app.post("/api/submit", async (req: Request, res: Response) => {
    const { operation_id, binding, authorization } = req.body as {
      operation_id: string;
      binding: Record<string, unknown>;
      authorization: StoredAuthorization;
    };
    if (!operation_id || !binding || !authorization) {
      res.status(400).json({ error: "missing operation_id, binding or authorization" });
      return;
    }

    // Settle directly with the facilitator so the payment is recorded.
    const settleRes = await fetch(`${config.facilitatorUrl}/v1/payments/settle`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": config.facilitatorApiKey,
      },
      body: JSON.stringify({ binding, payment: authorization }),
    });

    // Store the authorization so the e2e harness can pick it up.
    authorizations.set(operation_id, authorization);

    if (!settleRes.ok) {
      const body = await settleRes.text();
      res.status(502).json({ error: `facilitator settle failed: ${settleRes.status} ${body}` });
      return;
    }

    res.json({ ok: true });
  });

  app.get("/api/authorization", (req: Request, res: Response) => {
    const opId = req.query.operation_id as string | undefined;
    if (!opId) {
      res.status(400).json({ error: "missing operation_id" });
      return;
    }
    const auth = authorizations.get(opId);
    if (!auth) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.json(auth);
  });

  const server = app.listen(config.port, () => {
    console.log(`approval server listening on http://127.0.0.1:${config.port}`);
  });

  return {
    url: `http://127.0.0.1:${config.port}`,
    close: () => server.close(),
  };
}
