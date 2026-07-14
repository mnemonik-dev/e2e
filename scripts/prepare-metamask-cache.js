#!/usr/bin/env node
/**
 * Prepares the dappwright MetaMask extension cache from a locally downloaded
 * Chrome extension zip. Run this after downloading the extension from GitHub.
 *
 * Example:
 *   curl -L -o .metamask/metamask-chrome-13.17.0.zip \
 *     https://github.com/MetaMask/metamask-extension/releases/download/v13.17.0/metamask-chrome-13.17.0.zip
 *   node scripts/prepare-metamask-cache.js
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

const VERSION = "13.17.0";
const ZIP = path.join(process.cwd(), ".metamask", `metamask-chrome-${VERSION}.zip`);
const CACHE_DIR = path.join(os.tmpdir(), "dappwright", "metamask", VERSION.replace(/\./g, "_"));
const PUB_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnpiOcYGaEp02v5On5luCk/4g9j+ujgWeGlpZVibaSz6kUlyiZvcVNIIUXR568uv5NrEi5+j9+HbzshLALhCn9S43E7Ha6Xkdxs3kOEPBu8FRNwFh2S7ivVr6ixnl2FCGwfkP1S1r7k665eC1/xYdJKGCc8UByfSw24Rtl5odUqZX1SaE6CsQEMymCFcWhpE3fV+LZ6RWWJ63Zm1ac5KmKzXdj7wZzN3onI0Csc8riBZ0AujkThJmCR8tZt2PkVUDX9exa0XkJb79pe0Ken5Bt2jylJhmQB7R3N1pVNhNQt17Sytnwz6zG2YsB2XNd/1VYJe52cPNJc7zvhQJpHjh5QIDAQAB";

if (!fs.existsSync(ZIP)) {
  console.error(`Extension zip not found: ${ZIP}`);
  process.exit(1);
}

fs.rmSync(CACHE_DIR, { recursive: true, force: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

console.log(`Extracting ${ZIP} to ${CACHE_DIR}...`);
execSync(`unzip -q "${ZIP}" -d "${CACHE_DIR}"`);

const manifestPath = path.join(CACHE_DIR, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
manifest.key = PUB_KEY;
fs.writeFileSync(manifestPath, JSON.stringify(manifest));

fs.writeFileSync(path.join(CACHE_DIR, ".success"), "");

console.log(`MetaMask ${VERSION} cache ready at ${CACHE_DIR}`);
