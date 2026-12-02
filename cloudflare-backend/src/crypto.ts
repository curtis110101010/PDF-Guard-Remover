import type {
  LegacyKeyType,
  OfflineLeasePayload,
  RemoteOfflineLicensePayload,
} from "./types.js";

export const PRODUCT_ID = "pdf-guard-remover";
export const LEGACY_PDFGR1_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfcyDVCbH9FZvXrWpQrt+bAuR1QkUdk7KLUQx1gd7OI0=
-----END PUBLIC KEY-----`;

const PBKDF2_ITERATIONS = 100000;
const CARD_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32 unambiguous chars
const ADMIN_COOKIE_TTL_MS = 12 * 60 * 60 * 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function hexEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(value)));
  return hexEncode(new Uint8Array(digest));
}

export function randomTokenHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return hexEncode(bytes);
}

export function randomNumericCode(length = 6): string {
  let out = "";
  const buf = new Uint8Array(16);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      // Rejection sampling to avoid modulo bias (250 is a multiple of 10)
      if (buf[i] < 250) {
        out += String(buf[i] % 10);
      }
    }
  }
  return out;
}

export function generateCardCode(): string {
  // 20 chars grouped 4-4-4-4-4 (2^100 entropy); CARD_ALPHABET length is 32 so (byte & 31) is uniform
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let chars = "";
  for (let i = 0; i < 20; i += 1) {
    chars += CARD_ALPHABET[bytes[i] & 31];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}-${chars.slice(16, 20)}`;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const subtleWithTiming = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView | ArrayBuffer, right: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (a.byteLength === b.byteLength && typeof subtleWithTiming.timingSafeEqual === "function") {
    return subtleWithTiming.timingSafeEqual(a, b);
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(a))),
    crypto.subtle.digest("SHA-256", toArrayBuffer(encoder.encode(b))),
  ]);
  return constantTimeEqualBytes(new Uint8Array(hashA), new Uint8Array(hashB));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(encoder.encode(password)),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: toArrayBuffer(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    256,
  );
  const hashBytes = new Uint8Array(derivedBits);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${base64UrlEncode(salt)}$${base64UrlEncode(hashBytes)}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") {
    return false;
  }
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 1000000) {
    return false;
  }
  try {
    const salt = base64UrlDecode(parts[2]);
    const expected = base64UrlDecode(parts[3]);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(encoder.encode(password)),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: toArrayBuffer(salt),
        iterations,
        hash: "SHA-256",
      },
      keyMaterial,
      expected.byteLength * 8,
    );
    return constantTimeEqualBytes(new Uint8Array(derivedBits), expected);
  } catch {
    return false;
  }
}

export function pemToDer(pem: string): Uint8Array {
  const normalized = pem
    .replace(/\\r/g, "")
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(normalized);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function normalizeMachineCode(value: string): string {
  const hex = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^0-9A-F]/g, "");
  if (!hex) return "";
  const chunks = hex.match(/.{1,4}/g);
  return chunks ? chunks.join("-") : "";
}

export function isValidMachineCode(value: unknown): boolean {
  const raw = String(value || "").trim();
  if (!raw || !/^[0-9a-fA-F-\s]+$/.test(raw)) {
    return false;
  }
  const hexOnly = raw.replace(/[^0-9a-fA-F]/g, "");
  return hexOnly.length === 32;
}

async function deriveEd25519VerifyKeyFromPrivatePem(privateKeyPem: string): Promise<CryptoKey> {
  const privateKeyDer = pemToDer(privateKeyPem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(privateKeyDer),
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  if (!jwk.x) {
    throw new Error("Unable to derive Ed25519 public key from PKCS8 private key");
  }
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      x: jwk.x,
      ext: true,
    },
    { name: "Ed25519" },
    false,
    ["verify"],
  );
}

export async function signRemoteOfflineLicense(
  payload: RemoteOfflineLicensePayload,
  privateKeyPem: string,
): Promise<string> {
  const privateKeyDer = pemToDer(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(privateKeyDer),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const signatureBuffer = await crypto.subtle.sign(
    "Ed25519",
    cryptoKey,
    toArrayBuffer(payloadBytes),
  );
  return `PDFGR2.${base64UrlEncode(payloadBytes)}.${base64UrlEncode(new Uint8Array(signatureBuffer))}`;
}

export async function verifyRemoteOfflineLicense(
  licenseKey: string,
  expectedMachineCode: string,
  privateKeyPem: string,
): Promise<LegacyVerificationResult> {
  const normalizedKey = String(licenseKey || "").replace(/\s+/g, "");
  const normalizedMachine = normalizeMachineCode(expectedMachineCode);
  if (!normalizedMachine) {
    return { valid: false, code: "INVALID_MACHINE_CODE", error: "设备机器码格式无效" };
  }
  const parts = normalizedKey.split(".");
  if (parts.length !== 3 || parts[0] !== "PDFGR2" || !parts[1] || !parts[2]) {
    return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥格式不正确" };
  }
  if (!String(privateKeyPem || "").trim()) {
    return {
      valid: false,
      code: "LEASE_KEY_NOT_CONFIGURED",
      error: "服务端签名密钥尚未配置，请联系管理员处理",
    };
  }
  try {
    const payloadBytes = base64UrlDecode(parts[1]);
    const signatureBytes = base64UrlDecode(parts[2]);
    const verifyKey = await deriveEd25519VerifyKeyFromPrivatePem(privateKeyPem);
    const validSignature = await crypto.subtle.verify(
      "Ed25519",
      verifyKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(payloadBytes),
    );
    if (!validSignature) {
      return { valid: false, code: "INVALID_LEGACY_SIGNATURE", error: "离线激活密钥签名校验失败" };
    }
    const payload = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>;
    if (payload.v !== 2 || payload.product !== PRODUCT_ID || payload.license !== "permanent") {
      return { valid: false, code: "INVALID_LEGACY_KEY", error: "该离线激活密钥不适用于当前软件" };
    }
    if (normalizeMachineCode(String(payload.machineCode || "")) !== normalizedMachine) {
      return { valid: false, code: "MACHINE_CODE_MISMATCH", error: "离线激活密钥与当前设备机器码不匹配" };
    }
    return { valid: true, keyType: "PDFGR2" };
  } catch {
    return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥解析失败" };
  }
}

export interface LegacyVerificationResult {
  valid: boolean;
  keyType?: LegacyKeyType;
  code?: string;
  error?: string;
}

export async function verifyLegacyLicenseKey(
  licenseKey: string,
  expectedMachineCode: string,
  allowPlain1: boolean,
  leasePrivateKeyPem = "",
): Promise<LegacyVerificationResult> {
  const normalizedKey = String(licenseKey || "").replace(/\s+/g, "");
  const normalizedMachine = normalizeMachineCode(expectedMachineCode);
  if (!normalizedMachine) {
    return { valid: false, code: "INVALID_MACHINE_CODE", error: "设备机器码格式无效" };
  }

  if (normalizedKey.startsWith("PDFGR2.")) {
    return verifyRemoteOfflineLicense(normalizedKey, normalizedMachine, leasePrivateKeyPem);
  }

  if (normalizedKey.startsWith("PLAIN1.")) {
    if (!allowPlain1) {
      return {
        valid: false,
        code: "PLAIN1_DISABLED",
        error: "当前已关闭旧版无签名离线密钥自助迁移，请联系客服协助处理",
      };
    }
    const parts = normalizedKey.split(".");
    if (parts.length !== 2 || !parts[1]) {
      return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥格式不正确" };
    }
    try {
      const payloadBytes = base64UrlDecode(parts[1]);
      const payload = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>;
      if (payload.v !== 2 || payload.product !== PRODUCT_ID || payload.license !== "permanent") {
        return { valid: false, code: "INVALID_LEGACY_KEY", error: "该离线激活密钥不适用于当前软件" };
      }
      if (normalizeMachineCode(String(payload.machineCode || "")) !== normalizedMachine) {
        return { valid: false, code: "MACHINE_CODE_MISMATCH", error: "离线激活密钥与当前设备机器码不匹配" };
      }
      return { valid: true, keyType: "PLAIN1" };
    } catch {
      return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥内容损坏" };
    }
  }

  const parts = normalizedKey.split(".");
  if (parts.length !== 3 || parts[0] !== "PDFGR1" || !parts[1] || !parts[2]) {
    return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥格式不正确" };
  }

  try {
    const payloadBytes = base64UrlDecode(parts[1]);
    const signatureBytes = base64UrlDecode(parts[2]);
    const publicKeyDer = pemToDer(LEGACY_PDFGR1_PUBLIC_KEY_PEM);
    const cryptoKey = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(publicKeyDer),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const validSignature = await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(payloadBytes),
    );
    if (!validSignature) {
      return { valid: false, code: "INVALID_LEGACY_SIGNATURE", error: "离线激活密钥签名校验失败" };
    }
    const payload = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>;
    if (payload.v !== 1 || payload.product !== PRODUCT_ID || payload.license !== "permanent") {
      return { valid: false, code: "INVALID_LEGACY_KEY", error: "该离线激活密钥不适用于当前软件" };
    }
    if (normalizeMachineCode(String(payload.machineCode || "")) !== normalizedMachine) {
      return { valid: false, code: "MACHINE_CODE_MISMATCH", error: "离线激活密钥与当前设备机器码不匹配" };
    }
    return { valid: true, keyType: "PDFGR1" };
  } catch {
    return { valid: false, code: "INVALID_LEGACY_KEY", error: "离线激活密钥解析失败" };
  }
}

export async function signOfflineLease(
  payload: OfflineLeasePayload,
  privateKeyPem: string,
): Promise<string> {
  const privateKeyDer = pemToDer(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(privateKeyDer),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const signatureBuffer = await crypto.subtle.sign(
    "Ed25519",
    cryptoKey,
    toArrayBuffer(payloadBytes),
  );
  return `LEASE1.${base64UrlEncode(payloadBytes)}.${base64UrlEncode(new Uint8Array(signatureBuffer))}`;
}

export async function verifyOfflineLease(
  leaseToken: string,
  publicKeyPem: string,
): Promise<{ valid: boolean; payload?: OfflineLeasePayload; error?: string }> {
  const parts = String(leaseToken || "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== "LEASE1" || !parts[1] || !parts[2]) {
    return { valid: false, error: "凭据格式不正确" };
  }
  try {
    const payloadBytes = base64UrlDecode(parts[1]);
    const signatureBytes = base64UrlDecode(parts[2]);
    const publicKeyDer = pemToDer(publicKeyPem);
    const cryptoKey = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(publicKeyDer),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(payloadBytes),
    );
    if (!valid) {
      return { valid: false, error: "凭据签名无效" };
    }
    const payload = JSON.parse(decoder.decode(payloadBytes)) as OfflineLeasePayload;
    return { valid: true, payload };
  } catch {
    return { valid: false, error: "凭据内容损坏" };
  }
}

async function importHmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(encoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

export async function createAdminCookieToken(secret: string, nowMs = Date.now()): Promise<string> {
  const payloadObj = {
    v: 1,
    iat: nowMs,
    exp: nowMs + ADMIN_COOKIE_TTL_MS,
    nonce: randomTokenHex(16),
  };
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payloadObj)));
  const key = await importHmacKey(secret, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, toArrayBuffer(encoder.encode(payloadB64)));
  const sigB64 = base64UrlEncode(new Uint8Array(sigBuf));
  return `${payloadB64}.${sigB64}`;
}

export async function verifyAdminCookieToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return false;
  }
  try {
    const key = await importHmacKey(secret, ["sign"]);
    const expectedSigBuf = await crypto.subtle.sign(
      "HMAC",
      key,
      toArrayBuffer(encoder.encode(parts[0])),
    );
    const providedSigBytes = base64UrlDecode(parts[1]);
    if (!constantTimeEqualBytes(new Uint8Array(expectedSigBuf), providedSigBytes)) {
      return false;
    }
    const payload = JSON.parse(decoder.decode(base64UrlDecode(parts[0]))) as {
      v?: number;
      exp?: number;
    };
    return payload.v === 1 && typeof payload.exp === "number" && payload.exp > nowMs;
  } catch {
    return false;
  }
}
