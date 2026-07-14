import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
} from "viem";

/**
 * Production browser approval page for the Universal Paywall exact x402 rail.
 *
 * Expects to be served at /approve?operation_id=...&quote_id=...
 * Uses the user's injected MetaMask wallet (window.ethereum) to sign an
 * EIP-3009 TransferWithAuthorization, then submits the signed authorization
 * back to the approval server for settlement.
 *
 * TODO(extract-approval-ui): move this module into @universal-paywall/approval-ui
 * when the package is created. The signing logic should remain framework-agnostic
 * vanilla JS so it can be wrapped by React/Vue/Svelte consumers later.
 */

const UI = {
  loading: document.getElementById("loading"),
  details: document.getElementById("details"),
  approveBtn: document.getElementById("approve-btn"),
  status: document.getElementById("status"),
  operationId: document.getElementById("operation-id"),
  amount: document.getElementById("amount"),
  asset: document.getElementById("asset"),
  payTo: document.getElementById("pay-to"),
};

const params = new URLSearchParams(window.location.search);
const operationId = params.get("operation_id");
const quoteId = params.get("quote_id");

function showStatus(message, isError) {
  UI.status.textContent = message;
  UI.status.className = isError ? "err" : "ok";
}

function hideLoading() {
  UI.loading.classList.add("hidden");
  UI.details.classList.remove("hidden");
}

function parseChainId(network) {
  // network is expected to be "eip155:<chainId>"
  if (!network || !network.startsWith("eip155:")) {
    throw new Error(`Unsupported network format: ${network}`);
  }
  return Number(network.slice("eip155:".length));
}

async function loadQuote() {
  const res = await fetch(`/api/quote/${encodeURIComponent(operationId)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to load quote: ${res.status} ${body}`);
  }
  return await res.json();
}

function detectEthereumProvider() {
  const provider = window.ethereum;
  if (!provider) {
    throw new Error("No Ethereum wallet detected. Please install MetaMask.");
  }
  if (!provider.isMetaMask) {
    // Some wallets set isMetaMask=true for compatibility; we still allow
    // any EIP-1193 provider, but warn if it is clearly not MetaMask.
    console.warn("Detected a non-MetaMask injected wallet; continuing anyway.");
  }
  return provider;
}

async function ensureChain(walletClient, chainId, rpcUrl) {
  const chain = defineChain({
    id: chainId,
    name: "anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });

  // Check current chain.
  const currentChainId = await walletClient.getChainId();
  if (currentChainId === chainId) return chain;

  // Request switch.
  try {
    await walletClient.switchChain({ id: chainId });
  } catch (switchError) {
    // 4902 = chain not added; try to add it.
    if (switchError?.code === 4902) {
      await walletClient.addChain({ chain });
      await walletClient.switchChain({ id: chainId });
    } else {
      throw switchError;
    }
  }
  return chain;
}

async function signAndSettle(binding) {
  const provider = detectEthereumProvider();
  const chainId = parseChainId(binding.network);

  const walletClient = createWalletClient({
    transport: custom(provider),
  });

  const accounts = await walletClient.requestAddresses();
  if (!accounts || accounts.length === 0) {
    throw new Error("No accounts available. Please unlock MetaMask.");
  }
  const account = accounts[0];

  // Ensure the wallet is on the right chain. The RPC URL used here is only
  // for the chain definition metadata; actual signing happens client-side.
  const rpcUrl = "http://127.0.0.1:8545";
  await ensureChain(walletClient, chainId, rpcUrl);

  const value = BigInt(binding.amount);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const validAfter = now - 60n;
  const validBefore = now + 300n;

  // The nonce MUST match the operation binding exactly; the facilitator
  // validates the binding digest on settlement.
  const nonce = binding.nonce;

  const signature = await walletClient.signTypedData({
    account,
    domain: {
      name: "USD Coin",
      version: "2",
      chainId,
      verifyingContract: binding.asset,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: account,
      to: binding.pay_to,
      value,
      validAfter,
      validBefore,
      nonce,
    },
  });

  const authorization = {
    scheme: "exact",
    payer_wallet: account,
    authorization: {
      signature,
      authorization: {
        from: account,
        to: binding.pay_to,
        value: value.toString(),
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        nonce,
      },
    },
  };

  const settleRes = await fetch("/api/settle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation_id: operationId, binding, authorization }),
  });

  if (!settleRes.ok) {
    const body = await settleRes.text();
    throw new Error(`Settlement failed: ${settleRes.status} ${body}`);
  }
}

async function init() {
  if (!operationId || !quoteId) {
    showStatus("Missing operation_id or quote_id in URL.", true);
    return;
  }

  try {
    const quote = await loadQuote();
    const binding = quote.binding;
    if (!binding) {
      throw new Error("Quote did not include a binding.");
    }
    if (binding.operation_id !== operationId) {
      throw new Error("Operation ID mismatch in quote.");
    }

    UI.operationId.textContent = operationId;
    UI.amount.textContent = binding.amount;
    UI.asset.textContent = binding.asset;
    UI.payTo.textContent = binding.pay_to;

    hideLoading();

    if (!window.ethereum) {
      showStatus("No Ethereum wallet detected. Please install MetaMask.", true);
      return;
    }

    UI.approveBtn.disabled = false;
  } catch (err) {
    showStatus(`Failed to load payment details: ${err.message}`, true);
    console.error(err);
  }
}

UI.approveBtn.addEventListener("click", async () => {
  UI.approveBtn.disabled = true;
  UI.approveBtn.textContent = "Confirm in wallet...";

  try {
    const quote = await loadQuote();
    await signAndSettle(quote.binding);
    showStatus("Payment approved and settled.", false);
    UI.approveBtn.textContent = "Approved";
  } catch (err) {
    showStatus(`Approval failed: ${err.message}`, true);
    UI.approveBtn.disabled = false;
    UI.approveBtn.textContent = "Approve & Pay";
    console.error(err);
  }
});

init();
