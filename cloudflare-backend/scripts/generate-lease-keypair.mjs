#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendDir = path.resolve(__dirname, "..");
const devVarsPath = path.join(backendDir, ".dev.vars");
const publicKeyFilePath = path.join(backendDir, "lease-public-key.pem");

const args = new Set(process.argv.slice(2));
const force = args.has("--force");
const stdoutOnly = args.has("--stdout-only");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString().trim();
const adminSessionSecret = crypto.randomBytes(32).toString("hex");

const escapedPrivateKey = privateKeyPem.replace(/\r?\n/g, "\\n");

const devVarsContent = [
  "# Local development secrets for Wrangler (gitignored - NEVER commit)",
  `LEASE_SIGNING_PRIVATE_KEY="${escapedPrivateKey}"`,
  `ADMIN_PASSWORD="admin123456"`,
  `ADMIN_SESSION_SECRET="${adminSessionSecret}"`,
  `RESEND_API_KEY=""`,
  `RESEND_FROM_EMAIL="noreply@example.com"`,
  `DEV_EXPOSE_RESET_CODE="true"`,
  "",
].join("\n");

if (!stdoutOnly) {
  if (fs.existsSync(devVarsPath) && !force) {
    console.log(`[INFO] ${devVarsPath} already exists. Pass --force to overwrite.`);
  } else {
    fs.writeFileSync(devVarsPath, devVarsContent, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(publicKeyFilePath, `${publicKeyPem}\n`, { encoding: "utf8" });
    console.log(`[INFO] Generated Ed25519 keypair and wrote ${devVarsPath}`);
    console.log(`[INFO] Wrote SPKI public key to ${publicKeyFilePath}`);
  }
}

console.log("\n=== LEASE_PUBLIC_KEY_PEM (pin this in Electron client) ===");
console.log(publicKeyPem);
console.log("=========================================================\n");
