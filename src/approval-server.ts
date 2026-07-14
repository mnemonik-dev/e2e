/**
 * Approval server for the Universal Paywall exact x402 rail.
 *
 * Serves the production browser approval UI and proxies facilitator calls so
 * the facilitator API key never reaches the browser. The UI signs an EIP-3009
 * TransferWithAuthorization via the user's injected MetaMask wallet and submits
 * the signed authorization back to this server for settlement.
 *
 * TODO(extract-approval-ui): the static UI serving below should move into
 * @universal-paywall/approval-ui. This server should then import and mount the
 * package's built artifact (or consume it as a dependency) instead of reading
 * from ../dist/approval-ui.
 */
import express, { type Request, type Response } from "express";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIST = join(__dirname, "..", "dist", "approval-ui");

export interface ApprovalServerConfig {
  port: number;
  facilitatorUrl: string;
  facilitatorApiKey: string;
  /** Test-only: if set, enables /api/mock-sign for headless e2e. */
  mockSignerKey?: Hex;
}

interface StoredAuthorization {
  scheme: "exact";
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
}

const authorizations = new Map<string, StoredAuthorization>();

async function fetchFacilitator(path: string, init?: RequestInit): Promise<globalThis.Response> {
  const url = `${config.facilitatorUrl}${path}`;
  const headers: Record<string, string> = {
    "X-API-Key": config.facilitatorApiKey,
    ...(init?.headers as Record<string, string>),
  };
  return fetch(url, { ...init, headers });
}

let config: ApprovalServerConfig;

export function startApprovalServer(serverConfig: ApprovalServerConfig): {
  close: () => void;
  url: string;
} {
  config = serverConfig;
  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get("/api/quote/:operation_id", async (req: Request, res: Response) => {
    const operationId = Array.isArray(req.params.operation_id)
      ? req.params.operation_id[0]
      : req.params.operation_id;
    if (!operationId) {
      res.status(400).json({ error: "missing operation_id" });
      return;
    }
    const facilitatorRes = await fetchFacilitator(
      `/v1/quotes/${encodeURIComponent(operationId)}`
    );
    const body = await facilitatorRes.text();
    res.status(facilitatorRes.status).set("Content-Type", "application/json").send(body);
  });

  app.post("/api/settle", async (req: Request, res: Response) => {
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
    const settleRes = await fetchFacilitator("/v1/payments/settle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

  // Test-only endpoint: signs EIP-3009 typed data using a server-held key so
  // the e2e harness can run headlessly without a real wallet extension.
  if (config.mockSignerKey) {
    app.post("/api/mock-sign", async (req: Request, res: Response) => {
      const { typedData } = req.body as {
        typedData: {
          domain: Record<string, unknown>;
          types: Record<string, unknown>;
          primaryType: string;
          message: Record<string, unknown>;
        };
      };
      if (!typedData) {
        res.status(400).json({ error: "missing typedData" });
        return;
      }

      const account = privateKeyToAccount(config.mockSignerKey!);
      const chain = defineChain({
        id: Number(typedData.domain.chainId),
        name: "anvil",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
      });
      const wallet = createWalletClient({ account, chain, transport: http() });

      const signature = await wallet.signTypedData({
        account: account.address,
        domain: typedData.domain as any,
        types: typedData.types as any,
        primaryType: typedData.primaryType,
        message: typedData.message as any,
      });

      res.json({ signature });
    });
  }

  // The approval page is served for /approve and for any client-side route
  // fallback. Static assets are served from the Vite build output.
  app.use(express.static(UI_DIST));
  app.get("/approve", (_req: Request, res: Response) => {
    res.sendFile(join(UI_DIST, "index.html"));
  });

  const server = app.listen(config.port, () => {
    console.log(`approval server listening on http://127.0.0.1:${config.port}`);
  });

  return {
    url: `http://127.0.0.1:${config.port}`,
    close: () => server.close(),
  };
}
