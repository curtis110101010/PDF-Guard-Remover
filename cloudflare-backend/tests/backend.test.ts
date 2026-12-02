import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64UrlEncode, signRemoteOfflineLicense, verifyOfflineLease } from "../src/crypto.js";
import { handleWorkerFetch } from "../src/index.js";
import { createTestD1Database } from "./d1-shim.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASE_URL = "http://127.0.0.1:8787";

// Load the real generated Ed25519 keypair from .dev.vars & lease-public-key.pem
function loadDevLeaseKeypair(): { privateKeyPem: string; publicKeyPem: string } {
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  const pubKeyPath = path.resolve(__dirname, "../lease-public-key.pem");
  if (fs.existsSync(devVarsPath) && fs.existsSync(pubKeyPath)) {
    const devVars = fs.readFileSync(devVarsPath, "utf8");
    const match = devVars.match(/^LEASE_SIGNING_PRIVATE_KEY="([^"]+)"/m);
    const publicKeyPem = fs.readFileSync(pubKeyPath, "utf8").trim();
    if (match?.[1] && publicKeyPem) {
      return { privateKeyPem: match[1], publicKeyPem };
    }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString().trim(),
  };
}

function makePlain1Key(machineCode: string): string {
  const payload = {
    v: 2,
    product: "pdf-guard-remover",
    license: "permanent",
    machineCode,
    issuedAt: new Date().toISOString(),
  };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  return `PLAIN1.${encoded}`;
}

function makeFakePdfgr1Key(machineCode: string): string {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const payload = {
    v: 1,
    product: "pdf-guard-remover",
    license: "permanent",
    machineCode,
    issuedAt: new Date().toISOString(),
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = crypto.sign(null, payloadBytes, privateKey);
  return `PDFGR1.${payloadBytes.toString("base64url")}.${sig.toString("base64url")}`;
}

interface TestContext {
  env: Env;
  sqlite: ReturnType<typeof createTestD1Database>["sqlite"];
  leasePublicKeyPem: string;
  req: (
    method: string,
    route: string,
    opts?: { body?: unknown; token?: string; cookie?: string; ip?: string; baseUrl?: string },
  ) => Promise<{ status: number; data: Record<string, any>; headers: Headers }>;
  rawReq: (
    method: string,
    route: string,
    opts?: { body?: unknown; ip?: string; baseUrl?: string },
  ) => Promise<Response>;
  adminLogin: () => Promise<string>;
}

function createTestContext(envOverrides?: Partial<Env>): TestContext {
  const { db, sqlite } = createTestD1Database();
  const { privateKeyPem, publicKeyPem } = loadDevLeaseKeypair();

  const env = {
    DB: db,
    ASSETS: {
      fetch: async () => new Response("<html>admin</html>", { status: 200 }),
    } as unknown as Fetcher,
    LEASE_SIGNING_PRIVATE_KEY: privateKeyPem,
    ADMIN_PASSWORD: "admin-secret-password",
    ADMIN_SESSION_SECRET: "test-admin-session-secret-0123456789",
    RESEND_API_KEY: "",
    RESEND_FROM_EMAIL: "noreply@pdfguard.test",
    DEV_EXPOSE_RESET_CODE: "true",
    ...(envOverrides || {}),
  } as Env;

  async function rawReq(
    method: string,
    route: string,
    opts?: { body?: unknown; token?: string; cookie?: string; ip?: string; baseUrl?: string },
  ): Promise<Response> {
    const headers = new Headers();
    if (opts?.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (opts?.token) {
      headers.set("Authorization", `Bearer ${opts.token}`);
    }
    if (opts?.cookie) {
      headers.set("Cookie", opts.cookie);
    }
    if (opts?.ip) {
      headers.set("CF-Connecting-IP", opts.ip);
    }
    const request = new Request(`${opts?.baseUrl || BASE_URL}${route}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    return handleWorkerFetch(request, env);
  }

  async function req(
    method: string,
    route: string,
    opts?: { body?: unknown; token?: string; cookie?: string; ip?: string; baseUrl?: string },
  ) {
    const response = await rawReq(method, route, opts);
    const data = (await response.json()) as Record<string, any>;
    return { status: response.status, data, headers: response.headers };
  }

  async function adminLogin(): Promise<string> {
    const res = await req("POST", "/api/admin/login", {
      body: { password: env.ADMIN_PASSWORD },
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("Set-Cookie") || "";
    const cookiePair = setCookie.split(";")[0];
    expect(cookiePair).toContain("pdfg_admin_session=");
    return cookiePair;
  }

  return { env, sqlite, leasePublicKeyPem: publicKeyPem, req, rawReq, adminLogin };
}

const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

describe("PDF Guard Remover Cloudflare Backend", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(() => {
    ctx.sqlite.close();
    vi.restoreAllMocks();
  });

  it("serves health endpoint cleanly", async () => {
    const res = await ctx.req("GET", "/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.service).toBe("pdf-guard-auth");
    expect(typeof res.data.time).toBe("string");
  });

  it("registers user, verifies Ed25519 offline lease, and rejects duplicate email", async () => {
    const badEmail = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "not-an-email", password: "password123", deviceId: "DEV-1" },
    });
    expect(badEmail.status).toBe(400);
    expect(badEmail.data.code).toBe("INVALID_EMAIL");
    expect(EMOJI_REGEX.test(badEmail.data.error)).toBe(false);

    const shortPw = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "alice@example.com", password: "123", deviceId: "DEV-1" },
    });
    expect(shortPw.status).toBe(400);
    expect(shortPw.data.code).toBe("INVALID_PASSWORD");

    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: {
        email: "Alice@Example.com",
        password: "password123",
        deviceId: "AAAA-BBBB-CCCC-DDDD-1111-2222-3333-4444",
        deviceName: "Alice-PC",
      },
    });
    expect(reg.status).toBe(200);
    expect(reg.data.ok).toBe(true);
    expect(reg.data.token).toMatch(/^[0-9a-f]{64}$/);
    expect(reg.data.user).toMatchObject({
      email: "alice@example.com",
      planType: "none",
      activated: false,
      permanent: false,
      expiresAt: null,
      maxOnlineDevices: 1,
      status: "active",
    });

    const leaseCheck = await verifyOfflineLease(reg.data.offlineLease, ctx.leasePublicKeyPem);
    expect(leaseCheck.valid).toBe(true);
    expect(leaseCheck.payload).toMatchObject({
      v: 1,
      product: "pdf-guard-remover",
      email: "alice@example.com",
      deviceId: "AAAA-BBBB-CCCC-DDDD-1111-2222-3333-4444",
      planType: "none",
      activated: false,
      permanent: false,
      maxOnlineDevices: 1,
    });
    const issuedMs = Date.parse(leaseCheck.payload!.issuedAt);
    const graceMs = Date.parse(leaseCheck.payload!.graceUntil);
    expect(graceMs - issuedMs).toBe(24 * 60 * 60 * 1000);

    const dup = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "alice@example.com", password: "password123", deviceId: "DEV-2" },
    });
    expect(dup.status).toBe(409);
    expect(dup.data.code).toBe("EMAIL_EXISTS");
  });

  it("enforces single-device auto-kick, heartbeat checks, and logout", async () => {
    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: {
        email: "single@example.com",
        password: "password123",
        deviceId: "DEVICE-A",
        deviceName: "Laptop-A",
      },
    });
    const tokenA = reg.data.token as string;

    // Same-device re-login replaces session without counting as kicking another device
    const reloginA = await ctx.req("POST", "/api/v1/auth/login", {
      body: {
        email: "single@example.com",
        password: "password123",
        deviceId: "DEVICE-A",
        deviceName: "Laptop-A",
      },
    });
    expect(reloginA.status).toBe(200);
    expect(reloginA.data.kickedCount).toBe(0);
    const tokenA2 = reloginA.data.token as string;

    // Old token on same device is expired (not kicked by another device)
    const oldHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: tokenA,
      body: { deviceId: "DEVICE-A" },
    });
    expect(oldHb.status).toBe(401);
    expect(oldHb.data.code).toBe("SESSION_EXPIRED");

    // Device B logs in -> kicks Device A
    const loginB = await ctx.req("POST", "/api/v1/auth/login", {
      body: {
        email: "single@example.com",
        password: "password123",
        deviceId: "DEVICE-B",
        deviceName: "Desktop-B",
      },
    });
    expect(loginB.status).toBe(200);
    expect(loginB.data.kickedCount).toBe(1);
    const tokenB = loginB.data.token as string;

    // Device A heartbeat returns SESSION_KICKED
    const kickedHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: tokenA2,
      body: { deviceId: "DEVICE-A" },
    });
    expect(kickedHb.status).toBe(401);
    expect(kickedHb.data.code).toBe("SESSION_KICKED");
    expect(kickedHb.data.error).toBe("您的账号已在其他设备登录，当前设备已下线");

    // Device B heartbeat succeeds and returns fresh signed lease
    const okHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: tokenB,
      body: { deviceId: "DEVICE-B", deviceName: "Desktop-B-Renamed" },
    });
    expect(okHb.status).toBe(200);
    expect(okHb.data.session.deviceName).toBe("Desktop-B-Renamed");
    const verified = await verifyOfflineLease(okHb.data.offlineLease, ctx.leasePublicKeyPem);
    expect(verified.valid).toBe(true);

    // Logout revokes Device B
    const logout = await ctx.req("POST", "/api/v1/auth/logout", { token: tokenB });
    expect(logout.status).toBe(200);
    const afterLogout = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: tokenB,
      body: { deviceId: "DEVICE-B" },
    });
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.data.code).toBe("SESSION_EXPIRED");
  });

  it("handles card generation, redemption, stacking, already-permanent rejection, and revoke", async () => {
    const cookie = await ctx.adminLogin();
    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "buyer@example.com", password: "password123", deviceId: "DEV-BUYER" },
    });
    const token = reg.data.token as string;

    const genMonthly = await ctx.req("POST", "/api/admin/cards/generate", {
      cookie,
      body: { planType: "monthly", count: 4, batchNo: "BATCH-M1", note: "测试月卡" },
    });
    expect(genMonthly.status).toBe(200);
    expect(genMonthly.data.cards).toHaveLength(4);
    for (const c of genMonthly.data.cards) {
      expect(c.code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){4}$/);
      expect(c.code.startsWith("PDFG-")).toBe(false);
    }

    const genYearly = await ctx.req("POST", "/api/admin/cards/generate", {
      cookie,
      body: { planType: "yearly", count: 2, batchNo: "BATCH-Y1" },
    });
    const genPerm = await ctx.req("POST", "/api/admin/cards/generate", {
      cookie,
      body: { planType: "permanent", count: 1, batchNo: "BATCH-P1" },
    });

    // Redeem 1st monthly card (lowercase & without dashes to test 20-char normalization)
    const m1Code = genMonthly.data.cards[0].code as string;
    const redeem1 = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: ` ${m1Code.replace(/-/g, "").toLowerCase()} `, deviceId: "DEV-BUYER" },
    });
    expect(redeem1.status).toBe(200);
    expect(redeem1.data.user.activated).toBe(true);
    expect(redeem1.data.user.planType).toBe("monthly");
    expect(redeem1.data.redeemed).toEqual({ planType: "monthly", durationDays: 30 });
    const exp1 = Date.parse(redeem1.data.user.expiresAt);
    expect(exp1 - Date.now()).toBeGreaterThan(29 * 86400000);

    // Re-redeeming used card fails with CARD_KEY_USED
    const reuse = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: m1Code, deviceId: "DEV-BUYER" },
    });
    expect(reuse.status).toBe(409);
    expect(reuse.data.code).toBe("CARD_KEY_USED");

    // Redeem 2nd monthly card -> stacks +30 days
    const m2Code = genMonthly.data.cards[1].code as string;
    const redeem2 = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: m2Code, deviceId: "DEV-BUYER" },
    });
    expect(redeem2.status).toBe(200);
    const exp2 = Date.parse(redeem2.data.user.expiresAt);
    expect(Math.round((exp2 - exp1) / 86400000)).toBe(30);

    // Redeem yearly card -> stacks +365 days and upgrades planType to yearly
    const y1Code = genYearly.data.cards[0].code as string;
    const redeemY = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: y1Code, deviceId: "DEV-BUYER" },
    });
    expect(redeemY.status).toBe(200);
    expect(redeemY.data.user.planType).toBe("yearly");
    const expY = Date.parse(redeemY.data.user.expiresAt);
    expect(Math.round((expY - exp2) / 86400000)).toBe(365);

    // Revoke remaining unused cards in BATCH-M1 (cards[2] and cards[3]); used ones stay used!
    const revokeBatch = await ctx.req("POST", "/api/admin/cards/revoke", {
      cookie,
      body: { batchNo: "BATCH-M1" },
    });
    expect(revokeBatch.status).toBe(200);
    expect(revokeBatch.data.revokedCount).toBe(2);

    const redeemRevoked = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: genMonthly.data.cards[2].code, deviceId: "DEV-BUYER" },
    });
    expect(redeemRevoked.status).toBe(400);
    expect(redeemRevoked.data.code).toBe("CARD_KEY_REVOKED");

    // Redeem permanent card
    const redeemPerm = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: genPerm.data.cards[0].code, deviceId: "DEV-BUYER" },
    });
    expect(redeemPerm.status).toBe(200);
    expect(redeemPerm.data.user.planType).toBe("permanent");
    expect(redeemPerm.data.user.permanent).toBe(true);
    expect(redeemPerm.data.user.expiresAt).toBeNull();

    // Permanent user trying to redeem yearly card -> 400 ALREADY_PERMANENT, card NOT consumed!
    const y2Code = genYearly.data.cards[1].code as string;
    const permReject = await ctx.req("POST", "/api/v1/license/redeem", {
      token,
      body: { code: y2Code, deviceId: "DEV-BUYER" },
    });
    expect(permReject.status).toBe(400);
    expect(permReject.data.code).toBe("ALREADY_PERMANENT");
    expect(permReject.data.error).toContain("该卡密未被消耗");

    const cardList = await ctx.req("GET", `/api/admin/cards?q=${encodeURIComponent(y2Code)}`, {
      cookie,
    });
    expect(cardList.status).toBe(200);
    expect(cardList.data.items[0].status).toBe("unused");
  });

  it("permanently blocks PLAIN1 migration and supports signed PDFGR2 migration & 2-device upgrade", async () => {
    const cookie = await ctx.adminLogin();
    const mc1 = "1111-2222-3333-4444-5555-6666-7777-8888";
    const mc2 = "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-0000-1111";
    const mc3 = "9999-8888-7777-6666-5555-4444-3333-2222";

    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "legacy@example.com", password: "password123", deviceId: mc1 },
    });
    const token1 = reg.data.token as string;

    // Invalid PDFGR1 signature (signed with wrong Ed25519 key) must fail
    const badPdfgr1 = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token1,
      body: {
        licenseKey: makeFakePdfgr1Key(mc1),
        machineCode: mc1,
        deviceId: mc1,
      },
    });
    expect(badPdfgr1.status).toBe(400);
    expect(badPdfgr1.data.code).toBe("INVALID_LEGACY_SIGNATURE");

    // Unsigned PLAIN1 migration is permanently rejected even by default
    const blockedPlain1 = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token1,
      body: {
        licenseKey: makePlain1Key(mc1),
        machineCode: mc1,
        deviceId: mc1,
      },
    });
    expect(blockedPlain1.status).toBe(403);
    expect(blockedPlain1.data.code).toBe("PLAIN1_DISABLED");

    // Admin attempting to re-enable PLAIN1 migration is rejected
    const attemptEnablePlain1 = await ctx.req("PATCH", "/api/admin/settings", {
      cookie,
      body: { allowPlain1Migration: true },
    });
    expect(attemptEnablePlain1.status).toBe(400);
    expect(attemptEnablePlain1.data.code).toBe("PLAIN1_PERMANENTLY_DISABLED");

    const signedKey1 = await signRemoteOfflineLicense(
      {
        v: 2,
        product: "pdf-guard-remover",
        license: "permanent",
        machineCode: mc1,
        grantId: "grant_mig_1",
        issuedAt: new Date().toISOString(),
      },
      ctx.env.LEASE_SIGNING_PRIVATE_KEY,
    );
    const signedKey2 = await signRemoteOfflineLicense(
      {
        v: 2,
        product: "pdf-guard-remover",
        license: "permanent",
        machineCode: mc2,
        grantId: "grant_mig_2",
        issuedAt: new Date().toISOString(),
      },
      ctx.env.LEASE_SIGNING_PRIVATE_KEY,
    );

    // Machine code mismatch must fail
    const mismatch = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token1,
      body: {
        licenseKey: signedKey1,
        machineCode: mc1,
        deviceId: mc2,
      },
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.data.code).toBe("MACHINE_CODE_MISMATCH");

    // Migrate Machine 1 (signed PDFGR2)
    const mig1 = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token1,
      body: {
        licenseKey: signedKey1,
        machineCode: mc1,
        deviceId: mc1,
      },
    });
    expect(mig1.status).toBe(200);
    expect(mig1.data.addedDays).toBe(365);
    expect(mig1.data.claimedLegacyCount).toBe(1);
    expect(mig1.data.user.planType).toBe("yearly");
    expect(mig1.data.user.activated).toBe(true);
    expect(mig1.data.user.maxOnlineDevices).toBe(1);
    const expAfter1 = Date.parse(mig1.data.user.expiresAt);

    // Duplicate migration on Machine 1 returns 409 LEGACY_ALREADY_CLAIMED
    const dupMig1 = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token1,
      body: {
        licenseKey: signedKey1,
        machineCode: mc1,
        deviceId: mc1,
      },
    });
    expect(dupMig1.status).toBe(409);
    expect(dupMig1.data.code).toBe("LEGACY_ALREADY_CLAIMED");

    // Log in on Machine 2 (kicks Machine 1 because maxOnlineDevices is still 1)
    const login2 = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "legacy@example.com", password: "password123", deviceId: mc2 },
    });
    expect(login2.data.kickedCount).toBe(1);
    const token2 = login2.data.token as string;

    // Migrate Machine 2 -> 2 years + 2 simultaneous online devices!
    const mig2 = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token: token2,
      body: {
        licenseKey: signedKey2,
        machineCode: mc2,
        deviceId: mc2,
      },
    });
    expect(mig2.status).toBe(200);
    expect(mig2.data.claimedLegacyCount).toBe(2);
    expect(mig2.data.user.maxOnlineDevices).toBe(2);
    const expAfter2 = Date.parse(mig2.data.user.expiresAt);
    expect(Math.round((expAfter2 - expAfter1) / 86400000)).toBe(365);

    // Now Machine 1 logs back in -> does NOT kick Machine 2 (both online simultaneously!)
    const login1Again = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "legacy@example.com", password: "password123", deviceId: mc1 },
    });
    expect(login1Again.status).toBe(200);
    expect(login1Again.data.kickedCount).toBe(0);
    const token1New = login1Again.data.token as string;

    // Both Machine 1 and Machine 2 heartbeats succeed
    const hb1 = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: token1New,
      body: { deviceId: mc1 },
    });
    const hb2 = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: token2,
      body: { deviceId: mc2 },
    });
    expect(hb1.status).toBe(200);
    expect(hb2.status).toBe(200);

    // Make Machine 2's session clearly older than Machine 1, then Machine 3 logs in -> kicks Machine 2
    ctx.sqlite
      .prepare("UPDATE sessions SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE device_id = ?")
      .run(mc2);

    const login3 = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "legacy@example.com", password: "password123", deviceId: mc3 },
    });
    expect(login3.status).toBe(200);
    expect(login3.data.kickedCount).toBe(1);

    // Machine 2 is kicked, Machine 1 & Machine 3 remain online
    const hb2After = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: token2,
      body: { deviceId: mc2 },
    });
    expect(hb2After.status).toBe(401);
    expect(hb2After.data.code).toBe("SESSION_KICKED");

    const hb1After = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: token1New,
      body: { deviceId: mc1 },
    });
    expect(hb1After.status).toBe(200);
  });

  it("handles forgot-password 6-digit flow, cooldown, attempt limits, session revocation, and Resend", async () => {
    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "reset@example.com", password: "oldpassword", deviceId: "DEV-R1" },
    });
    const oldToken = reg.data.token as string;

    // Unregistered email must return uniform 200 without leaking existence or exposing devCode
    const missing = await ctx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "nobody@example.com" },
    });
    expect(missing.status).toBe(200);
    expect(missing.data.ok).toBe(true);
    expect(missing.data.devCode).toBeUndefined();

    // Unregistered email reset returns generic RESET_CODE_INVALID (not USER_NOT_FOUND)
    const missingReset = await ctx.req("POST", "/api/v1/auth/forgot-password/reset", {
      body: { email: "nobody@example.com", code: "123456", newPassword: "newpassword" },
    });
    expect(missingReset.status).toBe(400);
    expect(missingReset.data.code).toBe("RESET_CODE_INVALID");

    // Send code in dev mode -> exposes devCode
    const send1 = await ctx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "reset@example.com" },
    });
    expect(send1.status).toBe(200);
    expect(send1.data.devCode).toMatch(/^\d{6}$/);
    const code1 = send1.data.devCode as string;

    // Immediate retry within 60s -> rate limited
    const sendCooldown = await ctx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "reset@example.com" },
    });
    expect(sendCooldown.status).toBe(429);
    expect(sendCooldown.data.code).toBe("RATE_LIMITED");

    // 5 wrong attempts lock out the code
    const wrongCode = code1 === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i += 1) {
      const bad = await ctx.req("POST", "/api/v1/auth/forgot-password/reset", {
        body: { email: "reset@example.com", code: wrongCode, newPassword: "newpassword" },
      });
      expect(bad.status).toBe(400);
      expect(bad.data.code).toBe("RESET_CODE_INVALID");
    }
    const fifthBad = await ctx.req("POST", "/api/v1/auth/forgot-password/reset", {
      body: { email: "reset@example.com", code: wrongCode, newPassword: "newpassword" },
    });
    expect(fifthBad.status).toBe(429);
    expect(fifthBad.data.code).toBe("RESET_CODE_ATTEMPTS_EXCEEDED");

    // Even right code fails after 5 attempts
    const blockedRight = await ctx.req("POST", "/api/v1/auth/forgot-password/reset", {
      body: { email: "reset@example.com", code: code1, newPassword: "newpassword" },
    });
    expect(blockedRight.status).toBe(429);

    // Simulate >60s passing by backdating previous code's created_at
    ctx.sqlite
      .prepare("UPDATE password_reset_codes SET created_at = ?")
      .run(new Date(Date.now() - 120 * 1000).toISOString());

    const send2 = await ctx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "reset@example.com" },
    });
    expect(send2.status).toBe(200);
    const code2 = send2.data.devCode as string;

    // Reset password succeeds and revokes all existing sessions
    const resetOk = await ctx.req("POST", "/api/v1/auth/forgot-password/reset", {
      body: { email: "reset@example.com", code: code2, newPassword: "newpassword123" },
    });
    expect(resetOk.status).toBe(200);

    // Old session revoked
    const oldHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: oldToken,
      body: { deviceId: "DEV-R1" },
    });
    expect(oldHb.status).toBe(401);
    expect(oldHb.data.code).toBe("SESSION_EXPIRED");

    // Old password rejected, new password accepted
    const oldLogin = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "reset@example.com", password: "oldpassword", deviceId: "DEV-R1" },
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "reset@example.com", password: "newpassword123", deviceId: "DEV-R1" },
    });
    expect(newLogin.status).toBe(200);

    // Production without RESEND_API_KEY and DEV_EXPOSE_RESET_CODE=false returns EMAIL_NOT_CONFIGURED
    const prodCtx = createTestContext({ RESEND_API_KEY: "", DEV_EXPOSE_RESET_CODE: "false" });
    await prodCtx.req("POST", "/api/v1/auth/register", {
      body: { email: "prod@example.com", password: "password123", deviceId: "DEV-P1" },
    });
    const unconf = await prodCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "prod@example.com" },
    });
    expect(unconf.status).toBe(503);
    expect(unconf.data.code).toBe("EMAIL_NOT_CONFIGURED");
    prodCtx.sqlite.close();

    // Resend configured -> sends via https://api.resend.com/emails
    const resendCtx = createTestContext({
      RESEND_API_KEY: "re_test_123456",
      RESEND_FROM_EMAIL: "no-reply@example.com",
      DEV_EXPOSE_RESET_CODE: "false",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ id: "email_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await resendCtx.req("POST", "/api/v1/auth/register", {
      body: { email: "resend@example.com", password: "password123", deviceId: "DEV-RS" },
    });
    const sent = await resendCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "resend@example.com" },
    });
    expect(sent.status).toBe(200);
    expect(sent.data.devCode).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [fetchUrl, fetchInit] = fetchSpy.mock.calls[0];
    expect(fetchUrl).toBe("https://api.resend.com/emails");
    const emailPayload = JSON.parse(String(fetchInit?.body || "{}"));
    expect(emailPayload.to).toEqual(["resend@example.com"]);
    expect(EMOJI_REGEX.test(emailPayload.subject)).toBe(false);
    expect(EMOJI_REGEX.test(emailPayload.text)).toBe(false);

    // Admin test-email also works with Resend
    const adminCookie = await resendCtx.adminLogin();
    const testEmail = await resendCtx.req("POST", "/api/admin/test-email", {
      cookie: adminCookie,
      body: { to: "ops@example.com" },
    });
    expect(testEmail.status).toBe(200);
    expect(testEmail.data.messageId).toBe("email_123");
    resendCtx.sqlite.close();

    // Hourly limit: max 5 codes per hour per email
    const rateCtx = createTestContext();
    await rateCtx.req("POST", "/api/v1/auth/register", {
      body: { email: "hourly@example.com", password: "password123", deviceId: "DEV-HR" },
    });
    for (let i = 0; i < 5; i += 1) {
      const r = await rateCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
        body: { email: "hourly@example.com" },
      });
      expect(r.status).toBe(200);
      // Backdate by 2 minutes so cooldown passes while staying within the same hour
      rateCtx.sqlite
        .prepare("UPDATE password_reset_codes SET created_at = ? WHERE email = ?")
        .run(new Date(Date.now() - (i + 2) * 60 * 1000).toISOString(), "hourly@example.com");
    }
    const sixth = await rateCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      body: { email: "hourly@example.com" },
    });
    expect(sixth.status).toBe(429);
    expect(sixth.data.code).toBe("RATE_LIMITED");
    rateCtx.sqlite.close();

    // Per-IP rate limit: max 10 send-code requests per hour per IP (even across different emails)
    const ipRateCtx = createTestContext();
    const attackerIp = "198.51.100.88";
    for (let i = 0; i < 10; i += 1) {
      const r = await ipRateCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
        ip: attackerIp,
        body: { email: `probe${i}@example.com` },
      });
      expect(r.status).toBe(200);
    }
    const eleventh = await ipRateCtx.req("POST", "/api/v1/auth/forgot-password/send-code", {
      ip: attackerIp,
      body: { email: "probe10@example.com" },
    });
    expect(eleventh.status).toBe(429);
    expect(eleventh.data.code).toBe("RATE_LIMITED");
    ipRateCtx.sqlite.close();
  });

  it("supports admin stats, user editing, kicking, banning, and settings", async () => {
    // Unauthenticated admin check fails
    const unauth = await ctx.req("GET", "/api/admin/me");
    expect(unauth.status).toBe(401);

    const cookie = await ctx.adminLogin();
    const me = await ctx.req("GET", "/api/admin/me", { cookie });
    expect(me.status).toBe(200);
    expect(me.data.authenticated).toBe(true);

    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "member@example.com", password: "password123", deviceId: "DEV-M1" },
    });
    const userId = reg.data.user.id as string;
    const token = reg.data.token as string;

    // Edit user: add 30 days + set maxOnlineDevices = 3
    const patched = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { addDays: 30, maxOnlineDevices: 3 },
    });
    expect(patched.status).toBe(200);
    expect(patched.data.user.activated).toBe(true);
    expect(patched.data.user.planType).toBe("monthly");
    expect(patched.data.user.maxOnlineDevices).toBe(3);

    // Kick user
    const kick = await ctx.req("POST", `/api/admin/users/${userId}/kick`, { cookie });
    expect(kick.status).toBe(200);
    expect(kick.data.kickedCount).toBe(1);

    const kickedHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token,
      body: { deviceId: "DEV-M1" },
    });
    expect(kickedHb.status).toBe(401);
    expect(kickedHb.data.code).toBe("SESSION_EXPIRED");

    // Re-login then ban user
    const login2 = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "member@example.com", password: "password123", deviceId: "DEV-M1" },
    });
    const token2 = login2.data.token as string;

    const ban = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { status: "banned", banReason: "违规共享账号" },
    });
    expect(ban.status).toBe(200);
    expect(ban.data.user.status).toBe("banned");
    expect(ban.data.user.activeSessions).toBe(0);

    // Heartbeat & login both return 403 USER_BANNED
    const bannedHb = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: token2,
      body: { deviceId: "DEV-M1" },
    });
    expect(bannedHb.status).toBe(403);
    expect(bannedHb.data.code).toBe("USER_BANNED");

    const bannedLogin = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "member@example.com", password: "password123", deviceId: "DEV-M1" },
    });
    expect(bannedLogin.status).toBe(403);
    expect(bannedLogin.data.code).toBe("USER_BANNED");

    // Users list & stats
    const users = await ctx.req("GET", "/api/admin/users?status=banned", { cookie });
    expect(users.status).toBe(200);
    expect(users.data.total).toBe(1);
    expect(users.data.items[0].email).toBe("member@example.com");

    const stats = await ctx.req("GET", "/api/admin/stats", { cookie });
    expect(stats.status).toBe(200);
    expect(stats.data.stats).toMatchObject({
      totalUsers: 1,
      bannedUsers: 1,
      onlineSessions: 0,
      allowPlain1Migration: false,
      resendConfigured: false,
      leaseKeyConfigured: true,
    });

    // Admin logout clears cookie
    const logout = await ctx.req("POST", "/api/admin/logout", { cookie });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("attaches security headers to all responses and Secure flag on HTTPS admin cookie", async () => {
    const apiRes = await ctx.rawReq("GET", "/api/v1/health");
    const staticRes = await ctx.rawReq("GET", "/");
    const notFoundRes = await ctx.rawReq("GET", "/api/v1/does-not-exist");

    for (const res of [apiRes, staticRes, notFoundRes]) {
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    }

    const httpsLogin = await ctx.req("POST", "/api/admin/login", {
      baseUrl: "https://authpdf.curmaxx.com",
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(httpsLogin.status).toBe(200);
    const setCookie = httpsLogin.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");

    const httpLogin = await ctx.req("POST", "/api/admin/login", {
      baseUrl: "http://127.0.0.1:8787",
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(httpLogin.status).toBe(200);
    expect(httpLogin.headers.get("Set-Cookie") || "").not.toContain("Secure");
  });

  it("enforces admin per-IP lockout (15m & 60m), randomized delay, and success reset", async () => {
    const ip = "203.0.113.10";

    // First wrong password should include randomized 400-700ms delay
    const t0 = Date.now();
    const fail1 = await ctx.req("POST", "/api/admin/login", {
      ip,
      body: { password: "wrong-password" },
    });
    const elapsed = Date.now() - t0;
    expect(fail1.status).toBe(401);
    expect(elapsed).toBeGreaterThanOrEqual(380);
    expect(EMOJI_REGEX.test(fail1.data.error)).toBe(false);

    // Valid login clears failure counter for this IP
    const okLogin = await ctx.req("POST", "/api/admin/login", {
      ip,
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(okLogin.status).toBe(200);
    const clearedRow = ctx.sqlite
      .prepare("SELECT * FROM login_rate_limits WHERE scope = ?")
      .get(`admin_ip:${ip}`);
    expect(clearedRow).toBeUndefined();

    // 5 failures within 15 min -> 15 min IP lockout
    for (let i = 0; i < 4; i += 1) {
      const r = await ctx.req("POST", "/api/admin/login", {
        ip,
        body: { password: "wrong-password" },
      });
      expect(r.status).toBe(401);
    }
    const fail5 = await ctx.req("POST", "/api/admin/login", {
      ip,
      body: { password: "wrong-password" },
    });
    expect(fail5.status).toBe(429);
    expect(fail5.data.code).toBe("ADMIN_LOGIN_LOCKED");
    expect(fail5.data.error).toContain("15 分钟");

    // Even correct password is blocked while locked
    const blockedValid = await ctx.req("POST", "/api/admin/login", {
      ip,
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(blockedValid.status).toBe(429);

    // Another IP is still allowed to log in
    const otherIpLogin = await ctx.req("POST", "/api/admin/login", {
      ip: "203.0.113.99",
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(otherIpLogin.status).toBe(200);

    // Simulate 15-min lock expiring (still inside 60-min window) -> 5 more failures hit 10 -> 60 min lock!
    ctx.sqlite
      .prepare("UPDATE login_rate_limits SET locked_until = ? WHERE scope = ?")
      .run(new Date(Date.now() - 1000).toISOString(), `admin_ip:${ip}`);
    // Clear global counter so we isolate per-IP 10-failure escalation
    ctx.sqlite.prepare("DELETE FROM login_rate_limits WHERE scope = 'admin_global'").run();

    for (let i = 0; i < 4; i += 1) {
      // Clear interim 15m lock if triggered while still within first 15m
      ctx.sqlite
        .prepare("UPDATE login_rate_limits SET locked_until = NULL WHERE scope = ?")
        .run(`admin_ip:${ip}`);
      await ctx.req("POST", "/api/admin/login", {
        ip,
        body: { password: "wrong-password" },
      });
    }
    ctx.sqlite
      .prepare("UPDATE login_rate_limits SET locked_until = NULL WHERE scope = ?")
      .run(`admin_ip:${ip}`);
    const fail10 = await ctx.req("POST", "/api/admin/login", {
      ip,
      body: { password: "wrong-password" },
    });
    expect(fail10.status).toBe(429);
    expect(fail10.data.code).toBe("ADMIN_LOGIN_LOCKED");
    expect(fail10.data.error).toContain("60 分钟");
  }, 30000);

  it("throttles distributed admin brute-force without locking out valid admin login from clean IP", async () => {
    for (let i = 1; i <= 19; i += 1) {
      const r = await ctx.req("POST", "/api/admin/login", {
        ip: `198.51.100.${i}`,
        body: { password: "wrong-password" },
      });
      expect(r.status).toBe(401);
    }

    const twentieth = await ctx.req("POST", "/api/admin/login", {
      ip: "198.51.100.20",
      body: { password: "wrong-password" },
    });
    expect(twentieth.status).toBe(429);
    expect(twentieth.data.code).toBe("ADMIN_LOGIN_LOCKED");

    // Brand-new IP with WRONG password is immediately throttled (and locked after 2 tries)
    const attackerRetry1 = await ctx.req("POST", "/api/admin/login", {
      ip: "198.51.100.200",
      body: { password: "wrong-password" },
    });
    expect(attackerRetry1.status).toBe(429);
    expect(attackerRetry1.data.code).toBe("ADMIN_LOGIN_LOCKED");

    // Brand-new clean IP with CORRECT password MUST still succeed (prevents attacker self-DoS)
    const freshAdminLogin = await ctx.req("POST", "/api/admin/login", {
      ip: "198.51.100.250",
      body: { password: ctx.env.ADMIN_PASSWORD },
    });
    expect(freshAdminLogin.status).toBe(200);
    expect(freshAdminLogin.data.ok).toBe(true);
  }, 30000);

  it("enforces per-IP rate limit on user registration (5 registrations per 60 min)", async () => {
    const regIp = "203.0.113.77";
    for (let i = 1; i <= 5; i += 1) {
      const r = await ctx.req("POST", "/api/v1/auth/register", {
        ip: regIp,
        body: {
          email: `batch${i}@example.com`,
          password: "password123",
          deviceId: `DEV-REG-${i}`,
        },
      });
      expect(r.status).toBe(200);
    }

    const sixthReg = await ctx.req("POST", "/api/v1/auth/register", {
      ip: regIp,
      body: {
        email: "batch6@example.com",
        password: "password123",
        deviceId: "DEV-REG-6",
      },
    });
    expect(sixthReg.status).toBe(429);
    expect(sixthReg.data.code).toBe("REGISTER_RATE_LIMITED");
  });

  it("enforces per-IP+email rate limit on user login (10 failures in 15 min)", async () => {
    await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "target@example.com", password: "correctpassword", deviceId: "DEV-T1" },
    });

    const ip = "203.0.113.55";
    for (let i = 0; i < 9; i += 1) {
      const r = await ctx.req("POST", "/api/v1/auth/login", {
        ip,
        body: { email: "target@example.com", password: "wrong", deviceId: "DEV-T1" },
      });
      expect(r.status).toBe(401);
    }

    const tenth = await ctx.req("POST", "/api/v1/auth/login", {
      ip,
      body: { email: "target@example.com", password: "wrong", deviceId: "DEV-T1" },
    });
    expect(tenth.status).toBe(429);
    expect(tenth.data.code).toBe("LOGIN_RATE_LIMITED");
    expect(EMOJI_REGEX.test(tenth.data.error)).toBe(false);

    // Same IP + same email with right password is blocked while locked
    const blocked = await ctx.req("POST", "/api/v1/auth/login", {
      ip,
      body: { email: "target@example.com", password: "correctpassword", deviceId: "DEV-T1" },
    });
    expect(blocked.status).toBe(429);

    // Different IP can still log in normally
    const otherIp = await ctx.req("POST", "/api/v1/auth/login", {
      ip: "203.0.113.56",
      body: { email: "target@example.com", password: "correctpassword", deviceId: "DEV-T1" },
    });
    expect(otherIp.status).toBe(200);
  });

  it("supports admin changing user email and resetting user password with session revocation", async () => {
    const cookie = await ctx.adminLogin();

    // Register two users
    const reg1 = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "typo@example.com", password: "oldPassword1", deviceId: "DEV-U1" },
    });
    const reg2 = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "other@example.com", password: "otherPassword", deviceId: "DEV-U2" },
    });
    const userId = reg1.data.user.id as string;
    const oldToken = reg1.data.token as string;
    expect(reg2.status).toBe(200);

    // Invalid email rejected
    const badEmail = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { email: "not-valid-email" },
    });
    expect(badEmail.status).toBe(400);
    expect(badEmail.data.code).toBe("INVALID_EMAIL");
    expect(badEmail.data.error).toBe("邮箱格式不正确");
    expect(EMOJI_REGEX.test(badEmail.data.error)).toBe(false);

    // Duplicate email rejected with 409 EMAIL_ALREADY_EXISTS
    const dupEmail = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { email: "OTHER@example.com" },
    });
    expect(dupEmail.status).toBe(409);
    expect(dupEmail.data.code).toBe("EMAIL_ALREADY_EXISTS");
    expect(dupEmail.data.error).toBe("该邮箱已被其他账号注册");

    // Weak password rejected with 400 WEAK_PASSWORD
    const weakPw = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { newPassword: "12345" },
    });
    expect(weakPw.status).toBe(400);
    expect(weakPw.data.code).toBe("WEAK_PASSWORD");
    expect(weakPw.data.error).toBe("新密码长度不能少于 6 位");

    // Update email only -> emailChanged: true, passwordReset: false; existing session stays valid
    const emailUpdated = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { email: "  Fixed@Example.com  " },
    });
    expect(emailUpdated.status).toBe(200);
    expect(emailUpdated.data.emailChanged).toBe(true);
    expect(emailUpdated.data.passwordReset).toBe(false);
    expect(emailUpdated.data.user.email).toBe("fixed@example.com");
    expect(emailUpdated.data.user.activeSessions).toBe(1);

    // Login works with new email and fails with old email
    const loginOldEmail = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "typo@example.com", password: "oldPassword1", deviceId: "DEV-U1" },
    });
    expect(loginOldEmail.status).toBe(401);

    const loginNewEmail = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "fixed@example.com", password: "oldPassword1", deviceId: "DEV-U1" },
    });
    expect(loginNewEmail.status).toBe(200);
    const activeTokenBeforeReset = loginNewEmail.data.token as string;
    expect(oldToken).not.toBe(activeTokenBeforeReset);

    // Admin resets password -> passwordReset: true, emailChanged: false, all active sessions revoked
    const pwReset = await ctx.req("PATCH", `/api/admin/users/${userId}`, {
      cookie,
      body: { newPassword: "ResetPass999" },
    });
    expect(pwReset.status).toBe(200);
    expect(pwReset.data.passwordReset).toBe(true);
    expect(pwReset.data.emailChanged).toBe(false);
    expect(pwReset.data.user.activeSessions).toBe(0);

    // Existing session is now revoked
    const hbAfterReset = await ctx.req("POST", "/api/v1/session/heartbeat", {
      token: activeTokenBeforeReset,
      body: { deviceId: "DEV-U1" },
    });
    expect(hbAfterReset.status).toBe(401);
    expect(hbAfterReset.data.code).toBe("SESSION_EXPIRED");

    // Old password fails, new password succeeds
    const loginOldPw = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "fixed@example.com", password: "oldPassword1", deviceId: "DEV-U1" },
    });
    expect(loginOldPw.status).toBe(401);

    const loginNewPw = await ctx.req("POST", "/api/v1/auth/login", {
      body: { email: "fixed@example.com", password: "ResetPass999", deviceId: "DEV-U1" },
    });
    expect(loginNewPw.status).toBe(200);
  });

  it("supports admin-managed announcement defaults, validation, updates, disable toggle, and public fetch", async () => {
    // 1. Default public fetch (no auth required) matches docs/announcement.json5 and sets Cache-Control: no-store
    const defaultPublic = await ctx.req("GET", "/api/v1/announcement");
    expect(defaultPublic.status).toBe(200);
    expect(defaultPublic.headers.get("Cache-Control")).toBe("no-store");
    expect(defaultPublic.data).toMatchObject({
      ok: true,
      enabled: true,
      title: "软件使用须知与更新公告",
      publishedAt: "2026-08-28",
      updatedAt: "2026-08-28",
    });
    expect(defaultPublic.data.content).toContain("欢迎使用 PDF Guard Remover");

    // 2. Admin endpoints require auth
    const unauthGet = await ctx.req("GET", "/api/admin/announcement");
    expect(unauthGet.status).toBe(401);
    const unauthPut = await ctx.req("PUT", "/api/admin/announcement", {
      body: { enabled: true, title: "Test", content: "Body" },
    });
    expect(unauthPut.status).toBe(401);

    const cookie = await ctx.adminLogin();
    const defaultAdmin = await ctx.req("GET", "/api/admin/announcement", { cookie });
    expect(defaultAdmin.status).toBe(200);
    expect(defaultAdmin.data.announcement).toEqual({
      enabled: true,
      title: "软件使用须知与更新公告",
      publishedAt: "2026-08-28",
      updatedAt: "2026-08-28",
      content: defaultPublic.data.content,
    });

    // 3. Validation errors
    const badBool = await ctx.req("PUT", "/api/admin/announcement", {
      cookie,
      body: { enabled: "yes", title: "标题", content: "正文" },
    });
    expect(badBool.status).toBe(400);
    expect(badBool.data.code).toBe("INVALID_ANNOUNCEMENT");
    expect(EMOJI_REGEX.test(badBool.data.error)).toBe(false);

    const emptyEnabled = await ctx.req("PUT", "/api/admin/announcement", {
      cookie,
      body: { enabled: true, title: "   ", content: "正文" },
    });
    expect(emptyEnabled.status).toBe(400);
    expect(emptyEnabled.data.code).toBe("INVALID_ANNOUNCEMENT");

    const tooLongTitle = await ctx.req("PUT", "/api/admin/announcement", {
      cookie,
      body: { enabled: true, title: "A".repeat(121), content: "正文" },
    });
    expect(tooLongTitle.status).toBe(400);
    expect(tooLongTitle.data.code).toBe("INVALID_ANNOUNCEMENT");

    // 4. Update & publish (with empty publishedAt defaulting to UTC+8 YYYY-MM-DD)
    const updated = await ctx.req("PUT", "/api/admin/announcement", {
      cookie,
      body: {
        enabled: true,
        title: "  版本 2.0 升级通知  ",
        publishedAt: "",
        content: "1. 新增云端账号与卡密体系。\r\n2. 支持多端漫游与一键迁移。",
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.data.ok).toBe(true);
    expect(updated.data.announcement.enabled).toBe(true);
    expect(updated.data.announcement.title).toBe("版本 2.0 升级通知");
    expect(updated.data.announcement.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(updated.data.announcement.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(updated.data.announcement.content).toBe(
      "1. 新增云端账号与卡密体系。\n2. 支持多端漫游与一键迁移。",
    );

    // Public endpoint immediately reflects updated announcement
    const livePublic = await ctx.req("GET", "/api/v1/announcement");
    expect(livePublic.status).toBe(200);
    expect(livePublic.data).toEqual({
      ok: true,
      ...updated.data.announcement,
    });

    // 5. Disable announcement (empty title/content allowed when disabled)
    const disabled = await ctx.req("PUT", "/api/admin/announcement", {
      cookie,
      body: {
        enabled: false,
        title: "版本 2.0 升级通知",
        publishedAt: "2026-12-02",
        content: "",
      },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.data.announcement.enabled).toBe(false);
    expect(disabled.data.announcement.publishedAt).toBe("2026-12-02");

    const disabledPublic = await ctx.req("GET", "/api/v1/announcement");
    expect(disabledPublic.status).toBe(200);
    expect(disabledPublic.data.enabled).toBe(false);
    expect(disabledPublic.data.publishedAt).toBe("2026-12-02");
  });

  it("supports admin remote offline-permanent grants, PDFGR2 signing, re-claim idempotency, and cloud migration", async () => {
    const cookie = await ctx.adminLogin();
    const rawHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const normMc = "A1B2-C3D4-E5F6-0718-293A-4B5C-6D7E-8F90";

    // Unauthenticated admin access fails
    const unauth = await ctx.req("GET", "/api/admin/offline-grants");
    expect(unauth.status).toBe(401);

    // Invalid machine code rejected on both admin & client endpoints
    const badAdmin = await ctx.req("POST", "/api/admin/offline-grants", {
      cookie,
      body: { machineCode: "NOT-A-VALID-HEX-CODE" },
    });
    expect(badAdmin.status).toBe(400);
    expect(badAdmin.data.code).toBe("INVALID_MACHINE_CODE");
    expect(EMOJI_REGEX.test(badAdmin.data.error)).toBe(false);

    const badClient = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: "1234-5678" },
    });
    expect(badClient.status).toBe(400);
    expect(badClient.data.code).toBe("INVALID_MACHINE_CODE");

    // Claiming ungranted machine returns granted: false
    const notGranted = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: normMc },
    });
    expect(notGranted.status).toBe(200);
    expect(notGranted.data).toEqual({ ok: true, granted: false });

    // Admin creates grant using unformatted lowercase hex -> normalized to XXXX-XXXX-...
    const created = await ctx.req("POST", "/api/admin/offline-grants", {
      cookie,
      body: { machineCode: rawHex, note: "老用户换机补发" },
    });
    expect(created.status).toBe(200);
    expect(created.data.grant).toMatchObject({
      machineCode: normMc,
      note: "老用户换机补发",
      status: "pending",
      claimedAt: null,
    });
    const grantId = created.data.grant.id as string;

    // Duplicate active grant rejected with 409 ALREADY_GRANTED
    const dup = await ctx.req("POST", "/api/admin/offline-grants", {
      cookie,
      body: { machineCode: normMc, note: "重复下发" },
    });
    expect(dup.status).toBe(409);
    expect(dup.data.code).toBe("ALREADY_GRANTED");

    // Admin stats reflect pending grant
    const statsPending = await ctx.req("GET", "/api/admin/stats", { cookie });
    expect(statsPending.data.stats.offlineGrantsPending).toBe(1);
    expect(statsPending.data.stats.offlineGrantsClaimed).toBe(0);

    // Revoke grant -> claim returns granted: false
    const revoked = await ctx.req("POST", `/api/admin/offline-grants/${grantId}/revoke`, {
      cookie,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.data.grant.status).toBe("revoked");

    const claimRevoked = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: normMc },
    });
    expect(claimRevoked.status).toBe(200);
    expect(claimRevoked.data).toEqual({ ok: true, granted: false });

    // Re-creating revoked grant reactivates it to pending with updated note
    const reactivated = await ctx.req("POST", "/api/admin/offline-grants", {
      cookie,
      body: { machineCode: normMc, note: "重新启用授权" },
    });
    expect(reactivated.status).toBe(200);
    expect(reactivated.data.grant.id).toBe(grantId);
    expect(reactivated.data.grant.status).toBe("pending");
    expect(reactivated.data.grant.note).toBe("重新启用授权");

    // Client claims grant -> receives valid Ed25519-signed PDFGR2 key verifiable by pinned SPKI public key
    const claim1 = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: normMc },
    });
    expect(claim1.status).toBe(200);
    expect(claim1.data.granted).toBe(true);
    expect(claim1.data.grantId).toBe(grantId);
    const licenseKey = claim1.data.licenseKey as string;
    expect(licenseKey.startsWith("PDFGR2.")).toBe(true);

    // Cryptographically verify PDFGR2 signature with Node crypto using pinned SPKI public key
    const parts = licenseKey.split(".");
    expect(parts).toHaveLength(3);
    const payloadBytes = Buffer.from(parts[1], "base64url");
    const sigBytes = Buffer.from(parts[2], "base64url");
    expect(crypto.verify(null, payloadBytes, ctx.leasePublicKeyPem, sigBytes)).toBe(true);
    const parsedPayload = JSON.parse(payloadBytes.toString("utf8"));
    expect(parsedPayload).toMatchObject({
      v: 2,
      product: "pdf-guard-remover",
      license: "permanent",
      machineCode: normMc,
      grantId,
    });

    // Re-claim before migration is idempotent and succeeds
    const claim2 = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: normMc },
    });
    expect(claim2.status).toBe(200);
    expect(claim2.data.granted).toBe(true);
    expect(claim2.data.grantId).toBe(grantId);

    // Admin list & stats show claimed
    const listClaimed = await ctx.req(
      "GET",
      `/api/admin/offline-grants?status=claimed&q=${encodeURIComponent("A1B2")}`,
      { cookie },
    );
    expect(listClaimed.status).toBe(200);
    expect(listClaimed.data.total).toBe(1);
    expect(listClaimed.data.items[0].status).toBe("claimed");
    expect(listClaimed.data.items[0].claimedAt).toBeTruthy();

    // Disable PLAIN1 migration to prove PDFGR2 STILL migrates via Ed25519 signature!
    await ctx.req("PATCH", "/api/admin/settings", {
      cookie,
      body: { allowPlain1Migration: false },
    });

    const reg = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "remote-grant@example.com", password: "password123", deviceId: normMc },
    });
    const token = reg.data.token as string;

    // Tampered PDFGR2 signature fails
    const tamperedKey = `PDFGR2.${parts[1]}.${Buffer.alloc(64, 1).toString("base64url")}`;
    const badMigrate = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token,
      body: { licenseKey: tamperedKey, machineCode: normMc, deviceId: normMc },
    });
    expect(badMigrate.status).toBe(400);
    expect(badMigrate.data.code).toBe("INVALID_LEGACY_SIGNATURE");

    // Valid PDFGR2 migrates cleanly even with allow_plain1_migration = false
    const migrated = await ctx.req("POST", "/api/v1/legacy/migrate", {
      token,
      body: { licenseKey, machineCode: normMc, deviceId: normMc },
    });
    expect(migrated.status).toBe(200);
    expect(migrated.data.addedDays).toBe(365);
    expect(migrated.data.user.planType).toBe("yearly");
    expect(migrated.data.user.activated).toBe(true);

    // Verify legacy_claims recorded key_type = 'PDFGR2'
    const claimRow = ctx.sqlite
      .prepare("SELECT key_type FROM legacy_claims WHERE machine_code = ?")
      .get(normMc) as { key_type: string };
    expect(claimRow.key_type).toBe("PDFGR2");

    // Once migrated, offline-grant/claim MUST return granted: false!
    const claimAfterMigrate = await ctx.req("POST", "/api/v1/offline-grant/claim", {
      body: { machineCode: normMc },
    });
    expect(claimAfterMigrate.status).toBe(200);
    expect(claimAfterMigrate.data).toEqual({ ok: true, granted: false });

    // Admin cannot revoke or re-grant a migrated machine code
    const revokeMigrated = await ctx.req("POST", `/api/admin/offline-grants/${grantId}/revoke`, {
      cookie,
    });
    expect(revokeMigrated.status).toBe(409);
    expect(revokeMigrated.data.code).toBe("ALREADY_MIGRATED");

    const regrantMigrated = await ctx.req("POST", "/api/admin/offline-grants", {
      cookie,
      body: { machineCode: normMc },
    });
    expect(regrantMigrated.status).toBe(409);
    expect(regrantMigrated.data.code).toBe("ALREADY_MIGRATED");
  });

  it("enforces brute-force rate limiting on card redemption and keeps legacy PDFG card compatibility", async () => {
    const cookie = await ctx.adminLogin();
    const regA = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "redeem-a@example.com", password: "password123", deviceId: "DEV-RA" },
    });
    const regB = await ctx.req("POST", "/api/v1/auth/register", {
      body: { email: "redeem-b@example.com", password: "password123", deviceId: "DEV-RB" },
    });
    const tokenA = regA.data.token as string;
    const tokenB = regB.data.token as string;

    // Seed a legacy 4-segment PDFG card directly in DB and verify backward-compat redemption works
    const legacyCode = "PDFG-2345-6789-ABCD";
    ctx.sqlite
      .prepare(
        `INSERT INTO card_keys (id, code, plan_type, duration_days, batch_no, note, status, created_at)
         VALUES ('legacy-card-1', ?, 'monthly', 30, 'LEGACY-B1', NULL, 'unused', ?)`,
      )
      .run(legacyCode, new Date().toISOString());

    // Fail 3 times on user A, then redeem valid legacy card -> counters cleared!
    const ipA = "198.51.100.41";
    for (let i = 0; i < 3; i += 1) {
      const bad = await ctx.req("POST", "/api/v1/license/redeem", {
        token: tokenA,
        ip: ipA,
        body: { code: "2345-6789-ABCD-EFGH-JKLM", deviceId: "DEV-RA" },
      });
      expect(bad.status).toBe(404);
    }

    const redeemLegacy = await ctx.req("POST", "/api/v1/license/redeem", {
      token: tokenA,
      ip: ipA,
      body: { code: "pdfg23456789abcd", deviceId: "DEV-RA" },
    });
    expect(redeemLegacy.status).toBe(200);
    expect(redeemLegacy.data.user.activated).toBe(true);
    const clearedUser = ctx.sqlite
      .prepare("SELECT * FROM login_rate_limits WHERE scope = ?")
      .get(`redeem_user:${regA.data.user.id}`);
    const clearedIp = ctx.sqlite
      .prepare("SELECT * FROM login_rate_limits WHERE scope = ?")
      .get(`redeem_ip:${ipA}`);
    expect(clearedUser).toBeUndefined();
    expect(clearedIp).toBeUndefined();

    // Generate a valid 5-segment card for verifying lockout blocks even valid cards
    const gen = await ctx.req("POST", "/api/admin/cards/generate", {
      cookie,
      body: { planType: "monthly", count: 1, batchNo: "BATCH-RL" },
    });
    const validCard = gen.data.cards[0].code as string;

    // 10 failed attempts on user A from ipA -> locks BOTH user A and ipA for 15 min
    for (let i = 0; i < 9; i += 1) {
      const r = await ctx.req("POST", "/api/v1/license/redeem", {
        token: tokenA,
        ip: ipA,
        body: { code: "AAAA-BBBB-CCCC-DDDD-EEEE", deviceId: "DEV-RA" },
      });
      expect(r.status).toBe(404);
    }
    const tenth = await ctx.req("POST", "/api/v1/license/redeem", {
      token: tokenA,
      ip: ipA,
      body: { code: "AAAA-BBBB-CCCC-DDDD-EEEE", deviceId: "DEV-RA" },
    });
    expect(tenth.status).toBe(429);
    expect(tenth.data.code).toBe("REDEEM_RATE_LIMITED");
    expect(EMOJI_REGEX.test(tenth.data.error)).toBe(false);

    // User A is blocked even from a different IP
    const userBlockedOtherIp = await ctx.req("POST", "/api/v1/license/redeem", {
      token: tokenA,
      ip: "198.51.100.99",
      body: { code: validCard, deviceId: "DEV-RA" },
    });
    expect(userBlockedOtherIp.status).toBe(429);
    expect(userBlockedOtherIp.data.code).toBe("REDEEM_RATE_LIMITED");

    // User B from the locked ipA is also blocked
    const ipBlockedOtherUser = await ctx.req("POST", "/api/v1/license/redeem", {
      token: tokenB,
      ip: ipA,
      body: { code: validCard, deviceId: "DEV-RB" },
    });
    expect(ipBlockedOtherUser.status).toBe(429);
    expect(ipBlockedOtherUser.data.code).toBe("REDEEM_RATE_LIMITED");

    // User B from a clean IP succeeds and consumes the valid 5-segment card
    const cleanSuccess = await ctx.req("POST", "/api/v1/license/redeem", {
      token: tokenB,
      ip: "198.51.100.88",
      body: { code: validCard, deviceId: "DEV-RB" },
    });
    expect(cleanSuccess.status).toBe(200);
    expect(cleanSuccess.data.user.activated).toBe(true);
  });

  it("supports admin-managed software update changelog defaults, validation, publish, wildcard, and disable toggle", async () => {
    // 1. Default public fetch (disabled by default, no auth required, Cache-Control: no-store)
    const defaultPublic = await ctx.req("GET", "/api/v1/update-announcement");
    expect(defaultPublic.status).toBe(200);
    expect(defaultPublic.headers.get("Cache-Control")).toBe("no-store");
    expect(defaultPublic.data).toEqual({
      ok: true,
      enabled: false,
      version: "",
      title: "",
      publishedAt: "",
      updatedAt: "",
      content: "",
      releaseNotes: [],
    });

    // 2. Admin endpoints require auth
    const unauthGet = await ctx.req("GET", "/api/admin/update-announcement");
    expect(unauthGet.status).toBe(401);
    const unauthPut = await ctx.req("PUT", "/api/admin/update-announcement", {
      body: { enabled: true, content: "新增功能" },
    });
    expect(unauthPut.status).toBe(401);

    const cookie = await ctx.adminLogin();
    const defaultAdmin = await ctx.req("GET", "/api/admin/update-announcement", { cookie });
    expect(defaultAdmin.status).toBe(200);
    expect(defaultAdmin.data.updateAnnouncement).toEqual({
      enabled: false,
      version: "",
      title: "",
      publishedAt: "",
      updatedAt: "",
      content: "",
      releaseNotes: [],
    });

    // 3. Validation errors (zero emoji)
    const badBool = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: { enabled: "yes", content: "正文" },
    });
    expect(badBool.status).toBe(400);
    expect(badBool.data.code).toBe("INVALID_UPDATE_ANNOUNCEMENT");
    expect(EMOJI_REGEX.test(badBool.data.error)).toBe(false);

    const badVersion = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: { enabled: true, version: "invalid-ver", content: "修复若干问题" },
    });
    expect(badVersion.status).toBe(400);
    expect(badVersion.data.code).toBe("INVALID_UPDATE_ANNOUNCEMENT");
    expect(EMOJI_REGEX.test(badVersion.data.error)).toBe(false);

    const emptyEnabled = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: { enabled: true, version: "0.3.2", content: "   " },
    });
    expect(emptyEnabled.status).toBe(400);
    expect(emptyEnabled.data.code).toBe("INVALID_UPDATE_ANNOUNCEMENT");

    const tooLongTitle = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: { enabled: true, title: "T".repeat(121), content: "修复若干问题" },
    });
    expect(tooLongTitle.status).toBe(400);
    expect(tooLongTitle.data.code).toBe("INVALID_UPDATE_ANNOUNCEMENT");

    const tooLongContent = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: { enabled: true, content: "C".repeat(10001) },
    });
    expect(tooLongContent.status).toBe(400);
    expect(tooLongContent.data.code).toBe("INVALID_UPDATE_ANNOUNCEMENT");

    // 4. Publish versioned update changelog ("v0.3.2" -> "0.3.2", empty publishedAt -> UTC+8 date)
    const published = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: {
        enabled: true,
        version: "  v0.3.2  ",
        title: "  v0.3.2 重大体验更新  ",
        publishedAt: "",
        content: "1. 更新日志支持从管理控制台实时编辑发布。\r\n2. 优化自动更新与客户端公告稳定性。\r\n- 修复部分极端文档导出细节。",
      },
    });
    expect(published.status).toBe(200);
    expect(published.data.ok).toBe(true);
    expect(published.data.updateAnnouncement).toMatchObject({
      enabled: true,
      version: "0.3.2",
      title: "v0.3.2 重大体验更新",
      content: "1. 更新日志支持从管理控制台实时编辑发布。\n2. 优化自动更新与客户端公告稳定性。\n- 修复部分极端文档导出细节。",
      releaseNotes: [
        "更新日志支持从管理控制台实时编辑发布。",
        "优化自动更新与客户端公告稳定性。",
        "修复部分极端文档导出细节。",
      ],
    });
    expect(published.data.updateAnnouncement.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(published.data.updateAnnouncement.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    // Public endpoint reflects published update changelog immediately
    const livePublic = await ctx.req("GET", "/api/v1/update-announcement");
    expect(livePublic.status).toBe(200);
    expect(livePublic.data).toEqual({
      ok: true,
      ...published.data.updateAnnouncement,
    });

    // 5. Wildcard empty version supported
    const wildcard = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: {
        enabled: true,
        version: "",
        title: "",
        publishedAt: "2026-12-03",
        content: "优化去水印算法精度",
      },
    });
    expect(wildcard.status).toBe(200);
    expect(wildcard.data.updateAnnouncement.version).toBe("");
    expect(wildcard.data.updateAnnouncement.publishedAt).toBe("2026-12-03");
    expect(wildcard.data.updateAnnouncement.releaseNotes).toEqual(["优化去水印算法精度"]);

    // 6. Disable toggle: admin keeps draft while public hides content & releaseNotes
    const disabled = await ctx.req("PUT", "/api/admin/update-announcement", {
      cookie,
      body: {
        enabled: false,
        version: "0.3.3",
        title: "草稿标题",
        publishedAt: "2026-12-04",
        content: "草稿更新日志内容",
      },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.data.updateAnnouncement.enabled).toBe(false);
    expect(disabled.data.updateAnnouncement.content).toBe("草稿更新日志内容");

    const disabledAdmin = await ctx.req("GET", "/api/admin/update-announcement", { cookie });
    expect(disabledAdmin.status).toBe(200);
    expect(disabledAdmin.data.updateAnnouncement.enabled).toBe(false);
    expect(disabledAdmin.data.updateAnnouncement.version).toBe("0.3.3");
    expect(disabledAdmin.data.updateAnnouncement.content).toBe("草稿更新日志内容");

    const disabledPublic = await ctx.req("GET", "/api/v1/update-announcement");
    expect(disabledPublic.status).toBe(200);
    expect(disabledPublic.data).toEqual({
      ok: true,
      enabled: false,
      version: "",
      title: "",
      publishedAt: "",
      updatedAt: disabled.data.updateAnnouncement.updatedAt,
      content: "",
      releaseNotes: [],
    });
  });
});
