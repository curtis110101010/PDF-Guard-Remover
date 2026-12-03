const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createActivationManager } = require("../electron/activation.cjs");
const {
  DEFAULT_CLOUD_API_BASE_URL,
  DEFAULT_LEASE_PUBLIC_KEY_PEM,
  NETWORK_VERIFICATION_ERROR,
  createCloudAuthManager,
  verifyOfflineLease,
} = require("../electron/cloud-auth.cjs");

function signTestLease(payload, privateKey) {
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const sigBytes = crypto.sign(null, payloadBytes, privateKey);
  return `LEASE1.${payloadBytes.toString("base64url")}.${sigBytes.toString("base64url")}`;
}

function makeSignedPdfgr2License(machineCode, privateKey, grantId = "grant_legacy_test") {
  const payload = {
    v: 2,
    product: "pdf-guard-remover",
    machineCode,
    license: "permanent",
    grantId,
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const sigBytes = crypto.sign(null, payloadBytes, privateKey);
  return `PDFGR2.${payloadBytes.toString("base64url")}.${sigBytes.toString("base64url")}`;
}

function makePlainLicense(machineCode) {
  const payload = {
    v: 2,
    product: "pdf-guard-remover",
    machineCode,
    license: "permanent",
  };
  return `PLAIN1.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", async () => {
        let body = null;
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            body = null;
          }
        }
        try {
          const result = await handler({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body,
          });
          res.statusCode = result.status || 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify(result.json ?? {}));
        } catch (err) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function runTests() {
  console.log("Running cloud auth & offline lease automated tests...");

  // 1. Pinned default Ed25519 SPKI public key is valid and matches backend key if present
  const pinnedKeyObj = crypto.createPublicKey(DEFAULT_LEASE_PUBLIC_KEY_PEM);
  assert.strictEqual(pinnedKeyObj.asymmetricKeyType, "ed25519", "Pinned lease key must be Ed25519");
  const backendPubKeyPath = path.join(__dirname, "../cloudflare-backend/lease-public-key.pem");
  if (fs.existsSync(backendPubKeyPath)) {
    const backendPem = fs.readFileSync(backendPubKeyPath, "utf8").trim();
    assert.strictEqual(
      DEFAULT_LEASE_PUBLIC_KEY_PEM.trim(),
      backendPem,
      "Pinned LEASE_PUBLIC_KEY_PEM must exactly match cloudflare-backend/lease-public-key.pem",
    );
  }

  // Generate an ephemeral Ed25519 keypair for deterministic lease tests
  const { publicKey: testPubKey, privateKey: testPrivKey } = crypto.generateKeyPairSync("ed25519");
  const testPubPem = testPubKey.export({ type: "spki", format: "pem" }).toString();
  const { privateKey: wrongPrivKey } = crypto.generateKeyPairSync("ed25519");

  const DEVICE_A = "1111-2222-3333-4444-5555-6666-7777-8888";
  const DEVICE_B = "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-0000-1111";
  const BASE_TIME = Date.now();

  // 2. Pure verifyOfflineLease unit tests
  {
    const basePayload = {
      v: 1,
      product: "pdf-guard-remover",
      userId: "usr_1",
      email: "user@example.com",
      sessionId: "sess_1",
      deviceId: DEVICE_A,
      planType: "monthly",
      activated: true,
      permanent: false,
      expiresAt: new Date(BASE_TIME + 30 * 86400000).toISOString(),
      maxOnlineDevices: 1,
      issuedAt: new Date(BASE_TIME).toISOString(),
      graceUntil: new Date(BASE_TIME + 24 * 3600000).toISOString(),
    };
    const validLease = signTestLease(basePayload, testPrivKey);

    // Valid within 24h
    const okRes = verifyOfflineLease(validLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 23 * 3600000,
      maxObservedUtcMs: BASE_TIME,
    });
    assert.strictEqual(okRes.valid, true);
    assert.strictEqual(okRes.entitled, true);
    assert.strictEqual(okRes.permanent, false);

    // Wrong signature
    const wrongSigLease = signTestLease(basePayload, wrongPrivKey);
    const badSigRes = verifyOfflineLease(wrongSigLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 1000,
    });
    assert.strictEqual(badSigRes.valid, false);
    assert.strictEqual(badSigRes.reason, "INVALID_SIGNATURE");

    // Tampered payload
    const parts = validLease.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify({ ...basePayload, permanent: true }), "utf8").toString("base64url");
    const tamperedRes = verifyOfflineLease(`${parts[0]}.${tamperedPayload}.${parts[2]}`, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 1000,
    });
    assert.strictEqual(tamperedRes.valid, false);
    assert.strictEqual(tamperedRes.reason, "INVALID_SIGNATURE");

    // Device mismatch
    const mismatchRes = verifyOfflineLease(validLease, {
      machineCode: DEVICE_B,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 1000,
    });
    assert.strictEqual(mismatchRes.valid, false);
    assert.strictEqual(mismatchRes.reason, "DEVICE_MISMATCH");

    // Grace expired (>24h)
    const expiredGraceRes = verifyOfflineLease(validLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 24 * 3600000 + 1000,
      maxObservedUtcMs: BASE_TIME,
    });
    assert.strictEqual(expiredGraceRes.valid, false);
    assert.strictEqual(expiredGraceRes.reason, "GRACE_EXPIRED");

    // Clock rollback (>5min behind maxObservedUtcMs)
    const rollbackRes = verifyOfflineLease(validLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 10 * 60000,
      maxObservedUtcMs: BASE_TIME + 20 * 60000,
    });
    assert.strictEqual(rollbackRes.valid, false);
    assert.strictEqual(rollbackRes.reason, "CLOCK_ROLLBACK");

    // Minor NTP jitter (-2min) allowed
    const jitterRes = verifyOfflineLease(validLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 18 * 60000,
      maxObservedUtcMs: BASE_TIME + 20 * 60000,
    });
    assert.strictEqual(jitterRes.valid, true);
    assert.strictEqual(jitterRes.entitled, true);

    // Subscription expired even within 24h grace
    const expiredPlanLease = signTestLease({
      ...basePayload,
      expiresAt: new Date(BASE_TIME + 2 * 3600000).toISOString(),
    }, testPrivKey);
    const expiredPlanRes = verifyOfflineLease(expiredPlanLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 3 * 3600000,
      maxObservedUtcMs: BASE_TIME,
    });
    assert.strictEqual(expiredPlanRes.valid, true);
    assert.strictEqual(expiredPlanRes.entitled, false);

    // Permanent lease within 24h grace
    const permLease = signTestLease({
      ...basePayload,
      planType: "permanent",
      permanent: true,
      expiresAt: null,
    }, testPrivKey);
    const permRes = verifyOfflineLease(permLease, {
      machineCode: DEVICE_A,
      publicKeyPem: testPubPem,
      nowMs: BASE_TIME + 12 * 3600000,
    });
    assert.strictEqual(permRes.valid, true);
    assert.strictEqual(permRes.permanent, true);
    assert.strictEqual(permRes.entitled, true);
  }
  console.log("[OK] Pure verifyOfflineLease tests passed");

  // 3. Full lifecycle tests with real local HTTP mock server
  let currentTimeMs = BASE_TIME;
  let serverOnline = true;
  let nextHeartbeatMode = "ok"; // "ok" | "kicked" | "banned" | "expired" | "503"
  let nextMigrateMode = "ok"; // "ok" | "plain1_disabled" | "already_claimed"
  let nextAnnouncementResponse = {
    status: 200,
    json: {
      ok: true,
      enabled: true,
      title: "云端更新公告",
      publishedAt: "2026-12-02",
      updatedAt: "2026-12-02 14:00",
      content: "第一行内容\n第二行内容",
    },
  };
  let nextUpdateAnnouncementResponse = {
    status: 200,
    json: {
      ok: true,
      enabled: false,
      version: "",
      title: "",
      publishedAt: "",
      updatedAt: "",
      content: "",
      releaseNotes: [],
    },
  };
  let nextOfflineGrantResponse = {
    status: 200,
    json: { ok: true, granted: false },
  };
  let currentUser = {
    id: "usr_test_1",
    email: "alice@example.com",
    planType: "none",
    activated: false,
    permanent: false,
    expiresAt: null,
    maxOnlineDevices: 1,
    status: "active",
  };
  let heartbeatCallCount = 0;
  let migrateCallCount = 0;

  function makeLeaseForUser(user, deviceId, sessionId = "sess_1") {
    return signTestLease({
      v: 1,
      product: "pdf-guard-remover",
      userId: user.id,
      email: user.email,
      sessionId,
      deviceId,
      planType: user.planType,
      activated: user.activated,
      permanent: user.permanent,
      expiresAt: user.expiresAt,
      maxOnlineDevices: user.maxOnlineDevices,
      issuedAt: new Date(currentTimeMs).toISOString(),
      graceUntil: new Date(currentTimeMs + 24 * 3600000).toISOString(),
    }, testPrivKey);
  }

  const mock = await startMockServer(({ method, url, headers, body }) => {
    if (!serverOnline) {
      return { status: 503, json: { ok: false, error: "Service unavailable" } };
    }
    if (method === "GET" && url === "/api/v1/announcement") {
      return nextAnnouncementResponse;
    }
    if (method === "GET" && url === "/api/v1/update-announcement") {
      return nextUpdateAnnouncementResponse;
    }
    if (method === "POST" && url === "/api/v1/offline-grant/claim") {
      return nextOfflineGrantResponse;
    }
    if (method === "POST" && url === "/api/v1/auth/register") {
      currentUser = {
        id: "usr_test_1",
        email: body.email,
        planType: "none",
        activated: false,
        permanent: false,
        expiresAt: null,
        maxOnlineDevices: 1,
        status: "active",
      };
      return {
        status: 200,
        json: {
          ok: true,
          token: "tok_reg_1",
          user: currentUser,
          session: { id: "sess_reg_1" },
          offlineLease: makeLeaseForUser(currentUser, body.deviceId, "sess_reg_1"),
        },
      };
    }
    if (method === "POST" && url === "/api/v1/auth/login") {
      return {
        status: 200,
        json: {
          ok: true,
          token: "tok_login_1",
          user: currentUser,
          session: { id: "sess_login_1" },
          offlineLease: makeLeaseForUser(currentUser, body.deviceId, "sess_login_1"),
          kickedCount: 1,
        },
      };
    }
    if (method === "POST" && url === "/api/v1/auth/logout") {
      return { status: 200, json: { ok: true } };
    }
    if (method === "POST" && url === "/api/v1/auth/forgot-password/send-code") {
      return { status: 200, json: { ok: true, devCode: "123456" } };
    }
    if (method === "POST" && url === "/api/v1/auth/forgot-password/reset") {
      if (body.code !== "123456") {
        return { status: 400, json: { ok: false, code: "INVALID_CODE", error: "验证码错误或已过期" } };
      }
      return { status: 200, json: { ok: true } };
    }
    if (method === "POST" && url === "/api/v1/license/redeem") {
      assert.ok(headers.authorization?.startsWith("Bearer "), "Must send Bearer token");
      if (body.code === "PDFG-MONTH-0001") {
        currentUser = {
          ...currentUser,
          planType: "monthly",
          activated: true,
          permanent: false,
          expiresAt: new Date(currentTimeMs + 30 * 86400000).toISOString(),
        };
        return {
          status: 200,
          json: {
            ok: true,
            user: currentUser,
            offlineLease: makeLeaseForUser(currentUser, body.deviceId),
            redeemed: { planType: "monthly", durationDays: 30 },
          },
        };
      }
      if (body.code === "PDFG-PERM-0001") {
        currentUser = {
          ...currentUser,
          planType: "permanent",
          activated: true,
          permanent: true,
          expiresAt: null,
        };
        return {
          status: 200,
          json: {
            ok: true,
            user: currentUser,
            offlineLease: makeLeaseForUser(currentUser, body.deviceId),
            redeemed: { planType: "permanent", durationDays: null },
          },
        };
      }
      return { status: 400, json: { ok: false, code: "INVALID_CARD_KEY", error: "卡密不存在或格式错误" } };
    }
    if (method === "POST" && url === "/api/v1/session/heartbeat") {
      heartbeatCallCount += 1;
      if (nextHeartbeatMode === "503") {
        return { status: 503, json: { ok: false, error: "Temporary outage" } };
      }
      if (nextHeartbeatMode === "kicked") {
        return {
          status: 401,
          json: { ok: false, code: "SESSION_KICKED", error: "您的账号已在其他设备登录，当前设备已下线" },
        };
      }
      if (nextHeartbeatMode === "banned") {
        return {
          status: 403,
          json: { ok: false, code: "USER_BANNED", error: "该账号已被停用，请联系客服" },
        };
      }
      if (nextHeartbeatMode === "expired") {
        return {
          status: 401,
          json: { ok: false, code: "SESSION_EXPIRED", error: "登录状态已失效，请重新登录" },
        };
      }
      return {
        status: 200,
        json: {
          ok: true,
          user: currentUser,
          session: { id: "sess_hb_1" },
          offlineLease: makeLeaseForUser(currentUser, body.deviceId, "sess_hb_1"),
        },
      };
    }
    if (method === "POST" && url === "/api/v1/legacy/migrate") {
      migrateCallCount += 1;
      if (nextMigrateMode === "plain1_disabled") {
        return { status: 403, json: { ok: false, code: "PLAIN1_DISABLED", error: "当前暂不支持该类型离线凭据迁移" } };
      }
      if (nextMigrateMode === "already_claimed") {
        return { status: 409, json: { ok: false, code: "LEGACY_ALREADY_CLAIMED", error: "该设备的存量离线激活已迁移过云端账号，无法重复认领" } };
      }
      if (currentUser.planType === "permanent") {
        currentUser = {
          ...currentUser,
          planType: "permanent",
          activated: true,
          permanent: true,
          expiresAt: null,
          maxOnlineDevices: Math.max(1, Number(currentUser.maxOnlineDevices) || 1),
        };
      } else {
        currentUser = {
          ...currentUser,
          planType: "yearly",
          activated: true,
          permanent: false,
          expiresAt: new Date(currentTimeMs + 365 * 86400000).toISOString(),
          maxOnlineDevices: 1,
        };
      }
      return {
        status: 200,
        json: {
          ok: true,
          user: currentUser,
          offlineLease: makeLeaseForUser(currentUser, body.deviceId),
          claimedLegacyCount: 1,
          addedDays: 365,
        },
      };
    }
    return { status: 404, json: { ok: false, error: "Not found" } };
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-cloud-auth-test-"));
  const sessionEvents = [];
  const stateUpdates = [];

  try {
    const activationManager = createActivationManager({
      getUserDataPath: () => tempDir,
      getInstallDir: () => path.join(tempDir, "install"),
      getBackupDir: () => path.join(tempDir, "backup"),
      getIdentity: async () => ({ machineCode: DEVICE_A, hardwareComplete: true }),
      enableRegistry: false,
    });

    const cloudAuth = createCloudAuthManager({
      activationManager,
      getUserDataPath: () => tempDir,
      getBackupDir: () => path.join(tempDir, "backup"),
      apiBaseUrl: mock.baseUrl,
      leasePublicKeyPem: testPubPem,
      now: () => currentTimeMs,
      heartbeatIntervalMs: 0, // disable background interval in test
      enableRegistry: false,
      onSessionEvent: (ev) => sessionEvents.push(ev),
      onStateChanged: (st) => stateUpdates.push(st),
    });

    // Test 3a: Initial unactivated trial state
    const initialState = await cloudAuth.getState();
    assert.strictEqual(initialState.authMode, "trial");
    assert.strictEqual(initialState.activated, false);
    assert.strictEqual(initialState.loggedIn, false);
    assert.strictEqual(initialState.trialRemaining, 1);
    assert.strictEqual(initialState.hasLegacyLicense, false);
    assert.strictEqual(initialState.networkVerificationRequired, false);
    const trialAccess = await cloudAuth.checkExportAccess();
    assert.strictEqual(trialAccess.allowed, false);
    assert.strictEqual(trialAccess.trialEligible, true);

    // Test 3b: Register + Redeem card key
    const regRes = await cloudAuth.register("alice@example.com", "secret123");
    assert.strictEqual(regRes.ok, true);
    assert.strictEqual(regRes.state.authMode, "cloud");
    assert.strictEqual(regRes.state.loggedIn, true);
    assert.strictEqual(regRes.state.activated, false);
    assert.strictEqual(regRes.state.user.email, "alice@example.com");

    const redeemRes = await cloudAuth.redeemCard("  pdfg-month-0001 ");
    assert.strictEqual(redeemRes.ok, true);
    assert.strictEqual(redeemRes.redeemed.planType, "monthly");
    assert.strictEqual(redeemRes.redeemed.durationDays, 30);
    assert.strictEqual(redeemRes.state.activated, true);
    assert.strictEqual(redeemRes.state.permanent, false);
    assert.strictEqual(redeemRes.state.user.planType, "monthly");

    // SILENT REQUIREMENT: no offline grace fields exposed to UI
    assert.strictEqual("offlineGraceRemaining" in redeemRes.state, false);
    assert.strictEqual("offlineMode" in redeemRes.state, false);
    assert.strictEqual("graceUntil" in redeemRes.state, false);
    assert.strictEqual("offlineLease" in redeemRes.state, false);

    // Test 3c: Silent 24h offline grace when server is unreachable (503 / network error)
    nextHeartbeatMode = "503";
    currentTimeMs = BASE_TIME + 23 * 3600000; // +23h offline
    const accessAt23h = await cloudAuth.checkExportAccess();
    assert.strictEqual(accessAt23h.allowed, true, "Export must succeed silently within 24h offline grace");
    assert.strictEqual(accessAt23h.state.activated, true);
    assert.strictEqual(accessAt23h.state.loggedIn, true, "Network error must NOT log user out");
    assert.strictEqual(accessAt23h.state.networkVerificationRequired, false);
    assert.strictEqual(sessionEvents.length, 0, "No session kick event on network error");

    // Test 3d: Past 24h offline -> networkVerificationRequired & export blocked with exact Chinese error
    currentTimeMs = BASE_TIME + 25 * 3600000; // +25h offline
    const accessAt25h = await cloudAuth.checkExportAccess();
    assert.strictEqual(accessAt25h.allowed, false, "Export must block after 24h offline grace expires");
    assert.strictEqual(accessAt25h.trialEligible, undefined, "Expired offline member must not silently burn trial");
    assert.strictEqual(accessAt25h.error, NETWORK_VERIFICATION_ERROR);
    assert.strictEqual(accessAt25h.state.activated, false);
    assert.strictEqual(accessAt25h.state.loggedIn, true, "Still logged in while offline");
    assert.strictEqual(accessAt25h.state.networkVerificationRequired, true);

    // Test 3e: Reconnect online -> refreshState restores activation seamlessly
    nextHeartbeatMode = "ok";
    const refreshed = await cloudAuth.refreshState();
    assert.strictEqual(refreshed.activated, true, "Reconnecting should refresh lease and restore activation");
    assert.strictEqual(refreshed.networkVerificationRequired, false);

    // Test 3f: Monotonic clock rollback detection (persists across new manager instance!)
    const syncedTime = currentTimeMs;
    currentTimeMs = syncedTime - 15 * 60000; // roll clock back 15 minutes
    nextHeartbeatMode = "503"; // offline during rollback
    const restartedCloudAuth = createCloudAuthManager({
      activationManager,
      getUserDataPath: () => tempDir,
      getBackupDir: () => path.join(tempDir, "backup"),
      apiBaseUrl: mock.baseUrl,
      leasePublicKeyPem: testPubPem,
      now: () => currentTimeMs,
      heartbeatIntervalMs: 0,
      enableRegistry: false,
    });
    const rollbackState = await restartedCloudAuth.getState();
    assert.strictEqual(rollbackState.activated, false, "Clock rollback must invalidate offline lease");
    assert.strictEqual(rollbackState.networkVerificationRequired, true);
    const rollbackAccess = await restartedCloudAuth.checkExportAccess();
    assert.strictEqual(rollbackAccess.allowed, false);
    assert.strictEqual(rollbackAccess.error, NETWORK_VERIFICATION_ERROR);

    // Restore forward time
    currentTimeMs = syncedTime + 3 * 60000;

    // Test 3g: Session kicked by new login on another device
    nextHeartbeatMode = "kicked";
    const kickedAccess = await cloudAuth.checkExportAccess();
    assert.strictEqual(kickedAccess.allowed, false);
    assert.strictEqual(kickedAccess.error, "您的账号已在其他设备登录，当前设备已下线");
    assert.strictEqual(kickedAccess.state.loggedIn, false);
    assert.strictEqual(kickedAccess.state.activated, false);
    assert.strictEqual(cloudAuth.readSession(), null, "Session must be cleared from disk when kicked");
    assert.strictEqual(sessionEvents.length, 1);
    assert.strictEqual(sessionEvents[0].type, "SESSION_KICKED");

    // Test 3h: Login again + USER_BANNED event
    nextHeartbeatMode = "ok";
    const loginRes = await cloudAuth.login("alice@example.com", "secret123");
    assert.strictEqual(loginRes.ok, true);
    assert.strictEqual(loginRes.kickedCount, 1);
    nextHeartbeatMode = "banned";
    const hbBanned = await cloudAuth.heartbeat({ force: true });
    assert.strictEqual(hbBanned.revoked, true);
    assert.strictEqual(hbBanned.code, "USER_BANNED");
    assert.strictEqual(sessionEvents[sessionEvents.length - 1].type, "USER_BANNED");
    assert.strictEqual(cloudAuth.readSession(), null);

    // Test 3i: Login again + SESSION_EXPIRED event
    nextHeartbeatMode = "ok";
    await cloudAuth.login("alice@example.com", "secret123");
    nextHeartbeatMode = "expired";
    const hbExpired = await cloudAuth.heartbeat({ force: true });
    assert.strictEqual(hbExpired.revoked, true);
    assert.strictEqual(hbExpired.code, "SESSION_EXPIRED");
    assert.strictEqual(sessionEvents[sessionEvents.length - 1].type, "SESSION_EXPIRED");
    assert.strictEqual(cloudAuth.readSession(), null);

    // Test 3j: Forgot password flow
    const sendCodeRes = await cloudAuth.sendResetCode("alice@example.com");
    assert.strictEqual(sendCodeRes.ok, true);
    assert.strictEqual(sendCodeRes.devCode, "123456");
    const badReset = await cloudAuth.resetPassword("alice@example.com", "000000", "newpass123");
    assert.strictEqual(badReset.ok, false);
    const okReset = await cloudAuth.resetPassword("alice@example.com", "123456", "newpass123");
    assert.strictEqual(okReset.ok, true);
    console.log("[OK] Cloud auth, 24h silent grace, clock rollback, kick/ban/expired, reset tests passed");

    // Test 4: Legacy offline permanent preservation & safe opt-in migration (signed PDFGR2; PLAIN1 rejected)
    const plainRejected = await activationManager.activate(makePlainLicense(DEVICE_A));
    assert.strictEqual(plainRejected.ok, false, "Unsigned PLAIN1 key must be rejected");

    const prevLegacyPubEnv = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
    process.env.PDF_GUARD_LEASE_PUBLIC_KEY = testPubPem;
    try {
      const legacySignedKey = makeSignedPdfgr2License(DEVICE_A, testPrivKey);
      const actLegacy = await activationManager.activate(legacySignedKey);
      assert.strictEqual(actLegacy.ok, true);

      // Not logged in -> works offline forever as legacy_offline!
      serverOnline = false;
      const legacyState = await cloudAuth.getState();
      assert.strictEqual(legacyState.authMode, "legacy_offline");
      assert.strictEqual(legacyState.activated, true);
      assert.strictEqual(legacyState.permanent, true);
      assert.strictEqual(legacyState.loggedIn, false);
      assert.strictEqual(legacyState.hasLegacyLicense, true);
      assert.strictEqual(legacyState.legacyKeyType, "PDFGR2");
      assert.strictEqual(legacyState.networkVerificationRequired, false);

      const legacyExportAccess = await cloudAuth.checkExportAccess();
      assert.strictEqual(legacyExportAccess.allowed, true, "Legacy offline user must export offline with zero login");

      // Bring server back online, login, test FAILED migration (must NOT consume local offline license!)
      serverOnline = true;
      nextHeartbeatMode = "ok";
      currentUser = {
        id: "usr_test_1",
        email: "alice@example.com",
        planType: "none",
        activated: false,
        permanent: false,
        expiresAt: null,
        maxOnlineDevices: 1,
        status: "active",
      };
      await cloudAuth.login("alice@example.com", "newpass123");
      nextMigrateMode = "plain1_disabled";
      const failMig = await cloudAuth.migrateLegacy();
      assert.strictEqual(failMig.ok, false);
      assert.strictEqual(failMig.code, "PLAIN1_DISABLED");
      assert.strictEqual(failMig.state.hasLegacyLicense, true, "Failed migration must NOT consume local legacy license!");

      // Logout -> still works as legacy_offline!
      await cloudAuth.logout();
      const stillLegacy = await cloudAuth.getState();
      assert.strictEqual(stillLegacy.authMode, "legacy_offline");
      assert.strictEqual(stillLegacy.activated, true);
      assert.strictEqual(stillLegacy.permanent, true);

      // Login again and succeed migration -> local legacy license IS consumed!
      await cloudAuth.login("alice@example.com", "newpass123");
      nextMigrateMode = "ok";
      const okMig = await cloudAuth.migrateLegacy();
      assert.strictEqual(okMig.ok, true);
      assert.strictEqual(okMig.addedDays, 365);
      assert.strictEqual(okMig.claimedLegacyCount, 1);
      assert.strictEqual(okMig.state.authMode, "cloud");
      assert.strictEqual(okMig.state.activated, true);
      assert.strictEqual(okMig.state.user.planType, "yearly");
      assert.strictEqual(okMig.state.hasLegacyLicense, false, "Local legacy license must be consumed after server ok:true");
      assert.strictEqual(okMig.state.legacyKeyType, null);
      console.log("[OK] Legacy offline preservation & opt-in migration safety tests passed");
    } finally {
      if (prevLegacyPubEnv === undefined) {
        delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
      } else {
        process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevLegacyPubEnv;
      }
    }

    // Test 5: API Base URL resolution precedence, allowOverrides lock, & friendly Chinese error
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-cloud-cfg-test-"));
    const prevApiEnv = process.env.PDF_GUARD_API_BASE_URL;
    const prevLeaseEnv5 = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
    try {
      const cfgAuth = createCloudAuthManager({
        activationManager,
        getUserDataPath: () => configDir,
        getBackupDir: () => path.join(configDir, "backup"),
        enableRegistry: false,
      });
      assert.strictEqual(DEFAULT_CLOUD_API_BASE_URL, "https://authpdf.curmaxx.com");
      assert.strictEqual(cfgAuth.resolveApiBaseUrl(), DEFAULT_CLOUD_API_BASE_URL);
      assert.strictEqual(cfgAuth.getApiBaseUrl(), DEFAULT_CLOUD_API_BASE_URL);

      fs.writeFileSync(
        path.join(configDir, "cloud-auth-config.json"),
        JSON.stringify({ apiBaseUrl: "https://custom.example.com/" }),
        "utf8",
      );
      assert.strictEqual(cfgAuth.resolveApiBaseUrl(), "https://custom.example.com");

      // Packaged lock (allowOverrides: false) must ignore apiBaseUrl, env vars, cloud-auth-config.json, and custom public keys
      process.env.PDF_GUARD_API_BASE_URL = "https://attacker-env.example.com";
      process.env.PDF_GUARD_LEASE_PUBLIC_KEY = testPubPem;
      const lockedAuth = createCloudAuthManager({
        activationManager,
        getUserDataPath: () => configDir,
        getBackupDir: () => path.join(configDir, "backup"),
        apiBaseUrl: "https://attacker-arg.example.com",
        leasePublicKeyPem: testPubPem,
        allowOverrides: false,
        enableRegistry: false,
      });
      assert.strictEqual(lockedAuth.resolveApiBaseUrl(), DEFAULT_CLOUD_API_BASE_URL);
      const lockedLease = signTestLease({
        v: 1,
        product: "pdf-guard-remover",
        userId: "usr_atk",
        email: "atk@example.com",
        sessionId: "sess_atk",
        deviceId: DEVICE_A,
        planType: "permanent",
        activated: true,
        permanent: true,
        expiresAt: null,
        maxOnlineDevices: 1,
        issuedAt: new Date(currentTimeMs).toISOString(),
        graceUntil: new Date(currentTimeMs + 24 * 3600000).toISOString(),
      }, testPrivKey);
      const lockedVerify = verifyOfflineLease(lockedLease, {
        machineCode: DEVICE_A,
        publicKeyPem: testPubPem,
        nowMs: currentTimeMs + 1000,
        allowOverrides: false,
      });
      assert.strictEqual(lockedVerify.valid, false, "allowOverrides: false must reject test-signed lease");
      assert.strictEqual(lockedVerify.reason, "INVALID_SIGNATURE");

      const failingFetchAuth = createCloudAuthManager({
        activationManager,
        getUserDataPath: () => configDir,
        getBackupDir: () => path.join(configDir, "backup"),
        apiBaseUrl: "http://127.0.0.1:1",
        fetchImpl: async () => {
          throw new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:1");
        },
        enableRegistry: false,
      });
      const netFailRes = await failingFetchAuth.login("alice@example.com", "pass123");
      assert.strictEqual(netFailRes.ok, false);
      assert.strictEqual(netFailRes.error, NETWORK_VERIFICATION_ERROR, "Raw English error must never leak");
    } finally {
      if (prevApiEnv === undefined) delete process.env.PDF_GUARD_API_BASE_URL;
      else process.env.PDF_GUARD_API_BASE_URL = prevApiEnv;
      if (prevLeaseEnv5 === undefined) delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
      else process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevLeaseEnv5;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
    console.log("[OK] Config precedence & friendly Chinese error sanitization tests passed");

    // Test 6: Cloud announcement fetching, disabled short-circuit, and graceful GitCode fallback
    serverOnline = true;
    let fallbackCalls = 0;
    const sampleFallback = async () => {
      fallbackCalls += 1;
      return {
        ok: true,
        title: "GitCode 备用公告",
        publishedAt: "2026-08-28",
        updatedAt: "2026-08-28",
        content: "来自备用源的公告内容",
      };
    };

    // 6a. Cloud enabled announcement returns immediately without touching fallback
    nextAnnouncementResponse = {
      status: 200,
      json: {
        ok: true,
        enabled: true,
        title: "云端更新公告",
        publishedAt: "2026-12-02",
        updatedAt: "2026-12-02 14:00",
        content: "第一行内容\n第二行内容",
      },
    };
    const annEnabled = await cloudAuth.fetchAnnouncement({ fallback: sampleFallback });
    assert.strictEqual(annEnabled.ok, true);
    assert.strictEqual(annEnabled.enabled, true);
    assert.strictEqual(annEnabled.title, "云端更新公告");
    assert.strictEqual(annEnabled.content, "第一行内容\n第二行内容");
    assert.strictEqual(annEnabled.publishedAt, "2026-12-02");
    assert.strictEqual(annEnabled.updatedAt, "2026-12-02 14:00");
    assert.strictEqual(fallbackCalls, 0, "Enabled cloud announcement must not call fallback");

    // 6b. Cloud disabled announcement MUST NOT fall back to GitCode!
    nextAnnouncementResponse = {
      status: 200,
      json: {
        ok: true,
        enabled: false,
        title: "已停用公告",
        publishedAt: "2026-12-02",
        updatedAt: "2026-12-02 14:05",
        content: "不应展示的旧内容",
      },
    };
    const annDisabled = await cloudAuth.fetchAnnouncement({ fallback: sampleFallback });
    assert.strictEqual(annDisabled.ok, true);
    assert.strictEqual(annDisabled.enabled, false);
    assert.strictEqual(annDisabled.content, "", "Disabled announcement must return empty content");
    assert.strictEqual(annDisabled.title, "已停用公告");
    assert.strictEqual(fallbackCalls, 0, "Disabled cloud announcement must NOT fall back to GitCode");

    // 6c. Cloud failure (503) falls back gracefully to GitCode with enabled: true
    serverOnline = false;
    const annFallback = await cloudAuth.fetchAnnouncement({ fallback: sampleFallback });
    assert.strictEqual(annFallback.ok, true);
    assert.strictEqual(annFallback.enabled, true);
    assert.strictEqual(annFallback.title, "GitCode 备用公告");
    assert.strictEqual(fallbackCalls, 1, "Fallback should be invoked once when cloud fails");

    // 6d. Both cloud and fallback fail -> clean Chinese error
    const annBothFail = await cloudAuth.fetchAnnouncement({
      fallback: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.strictEqual(annBothFail.ok, false);
    assert.strictEqual(annBothFail.message, "暂时无法获取公告");
    console.log("[OK] Cloud announcement & fallback tests passed");

    // Test 7: Remote offline-permanent grant claiming (PDFGR2)
    serverOnline = true;
    // 7a. Not granted
    nextOfflineGrantResponse = { status: 200, json: { ok: true, granted: false } };
    const claimNone = await cloudAuth.claimRemoteOfflineGrant(DEVICE_A);
    assert.strictEqual(claimNone.ok, true);
    assert.strictEqual(claimNone.granted, false);

    // 7b. Granted -> valid PDFGR2 key activates offline permanently
    const grantPayload = {
      v: 2,
      product: "pdf-guard-remover",
      license: "permanent",
      machineCode: DEVICE_A,
      grantId: "grant_cloud_1",
      issuedAt: new Date(currentTimeMs).toISOString(),
    };
    const grantPayloadBytes = Buffer.from(JSON.stringify(grantPayload), "utf8");
    const grantSigBytes = crypto.sign(null, grantPayloadBytes, testPrivKey);
    const pdfgr2Key = `PDFGR2.${grantPayloadBytes.toString("base64url")}.${grantSigBytes.toString("base64url")}`;
    nextOfflineGrantResponse = {
      status: 200,
      json: {
        ok: true,
        granted: true,
        licenseKey: pdfgr2Key,
        grantId: "grant_cloud_1",
        issuedAt: grantPayload.issuedAt,
      },
    };
    const claimOk = await cloudAuth.claimRemoteOfflineGrant(DEVICE_A);
    assert.strictEqual(claimOk.ok, true);
    assert.strictEqual(claimOk.granted, true);
    assert.strictEqual(claimOk.licenseKey, pdfgr2Key);
    assert.strictEqual(claimOk.grantId, "grant_cloud_1");

    // Verify activating the claimed PDFGR2 key works both when logged into an unactivated cloud account and when logged out
    const prevPubEnv = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
    try {
      process.env.PDF_GUARD_LEASE_PUBLIC_KEY = testPubPem;
      currentUser = {
        id: "usr_test_1",
        email: "alice@example.com",
        planType: "none",
        activated: false,
        permanent: false,
        expiresAt: null,
        maxOnlineDevices: 1,
        status: "active",
      };
      await cloudAuth.login("alice@example.com", "newpass123");
      const actGrant = await activationManager.activate(claimOk.licenseKey);
      assert.strictEqual(actGrant.ok, true, "Claimed PDFGR2 key must activate cleanly");

      const loggedInGrantState = await cloudAuth.refreshState();
      assert.strictEqual(loggedInGrantState.loggedIn, true, "Cloud session should remain signed in");
      assert.strictEqual(loggedInGrantState.authMode, "legacy_offline", "Unactivated cloud account must fall back to legacy_offline");
      assert.strictEqual(loggedInGrantState.activated, true, "Device must report activated=true after claiming offline grant while logged in");
      assert.strictEqual(loggedInGrantState.permanent, true);
      assert.strictEqual(loggedInGrantState.hasLegacyLicense, true);
      assert.strictEqual(loggedInGrantState.legacyKeyType, "PDFGR2");
      assert.strictEqual(loggedInGrantState.networkVerificationRequired, false);

      // Even after >24h offline while logged into an unactivated cloud account, offline permanent license must keep working
      serverOnline = false;
      currentTimeMs += 26 * 3600000;
      const offlineGrantAccess = await cloudAuth.checkExportAccess();
      assert.strictEqual(offlineGrantAccess.allowed, true, "Offline grant must keep working offline even with stale free cloud session");
      assert.strictEqual(offlineGrantAccess.state.activated, true);
      assert.strictEqual(offlineGrantAccess.state.authMode, "legacy_offline");
      assert.strictEqual(offlineGrantAccess.state.networkVerificationRequired, false);
      serverOnline = true;

      await cloudAuth.logout();
      const grantState = await cloudAuth.getState();
      assert.strictEqual(grantState.authMode, "legacy_offline");
      assert.strictEqual(grantState.activated, true);
      assert.strictEqual(grantState.permanent, true);
      assert.strictEqual(grantState.hasLegacyLicense, true);
      assert.strictEqual(grantState.legacyKeyType, "PDFGR2");

      // 7d. Redeeming a permanent card (or syncing an already-permanent cloud account) automatically reclaims local PDFGR2
      nextMigrateMode = "ok";
      const migrateBefore = migrateCallCount;
      await cloudAuth.login("alice@example.com", "newpass123");
      const permRedeem = await cloudAuth.redeemCard("PDFG-PERM-0001");
      assert.strictEqual(permRedeem.ok, true);
      assert.strictEqual(migrateCallCount, migrateBefore + 1, "Redeeming permanent card must auto-reclaim local PDFGR2");
      assert.strictEqual(permRedeem.state.authMode, "cloud");
      assert.strictEqual(permRedeem.state.activated, true);
      assert.strictEqual(permRedeem.state.permanent, true);
      assert.strictEqual(permRedeem.state.hasLegacyLicense, false, "Local PDFGR2 license must be consumed after permanent activation");

      // Logging out afterwards must leave device unactivated (no leftover offline permanent copy)
      await cloudAuth.logout();
      const afterLogoutState = await cloudAuth.getState();
      assert.strictEqual(afterLogoutState.activated, false);
      assert.strictEqual(afterLogoutState.authMode, "trial");
      assert.strictEqual(afterLogoutState.hasLegacyLicense, false);

      // Also test startupSync/heartbeat auto-reclaim when an already-permanent account already had a leftover PDFGR2 on disk (including LEGACY_ALREADY_CLAIMED cleanup)
      const actGrant2 = await activationManager.activate(claimOk.licenseKey);
      assert.strictEqual(actGrant2.ok, true);
      await cloudAuth.login("alice@example.com", "newpass123");
      const afterLoginPermState = await cloudAuth.getState();
      assert.strictEqual(afterLoginPermState.authMode, "cloud");
      assert.strictEqual(afterLoginPermState.permanent, true);
      assert.strictEqual(afterLoginPermState.hasLegacyLicense, false, "Login on permanent account must auto-reclaim local PDFGR2");

      // Simulate LEGACY_ALREADY_CLAIMED on server with leftover PDFGR2 on disk -> heartbeat cleans up local file
      const actGrant3 = await activationManager.activate(claimOk.licenseKey);
      assert.strictEqual(actGrant3.ok, true);
      nextMigrateMode = "already_claimed";
      const hbReclaim = await cloudAuth.heartbeat({ force: true });
      assert.strictEqual(hbReclaim.ok, true);
      assert.strictEqual(hbReclaim.state.hasLegacyLicense, false, "Heartbeat must clean up leftover PDFGR2 even when server returns LEGACY_ALREADY_CLAIMED");
      assert.strictEqual(hbReclaim.state.permanent, true);
      await cloudAuth.logout();
      nextMigrateMode = "ok";
    } finally {
      if (prevPubEnv === undefined) delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
      else process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevPubEnv;
    }

    // 7c. Network error / 503 swallows silently and returns { ok: false, granted: false }
    serverOnline = false;
    const claim503 = await cloudAuth.claimRemoteOfflineGrant(DEVICE_A);
    assert.strictEqual(claim503.ok, false);
    assert.strictEqual(claim503.granted, false);
    console.log("[OK] Remote offline-permanent grant claiming tests passed");

    // Test 8: Cloud update announcement (changelog) fetching
    serverOnline = true;
    nextUpdateAnnouncementResponse = {
      status: 200,
      json: {
        ok: true,
        enabled: true,
        version: "v0.3.2",
        title: "v0.3.2 更新日志",
        publishedAt: "2026-12-03",
        updatedAt: "2026-12-03 10:30",
        content: "1. 控制台支持编辑更新日志。\r\n2. 优化离线激活稳定性。",
        releaseNotes: ["控制台支持编辑更新日志。", "优化离线激活稳定性。"],
      },
    };
    const updAnnEnabled = await cloudAuth.fetchUpdateAnnouncement();
    assert.strictEqual(updAnnEnabled.ok, true);
    assert.strictEqual(updAnnEnabled.enabled, true);
    assert.strictEqual(updAnnEnabled.version, "0.3.2");
    assert.strictEqual(updAnnEnabled.title, "v0.3.2 更新日志");
    assert.strictEqual(updAnnEnabled.publishedAt, "2026-12-03");
    assert.strictEqual(updAnnEnabled.updatedAt, "2026-12-03 10:30");
    assert.strictEqual(updAnnEnabled.content, "1. 控制台支持编辑更新日志。\n2. 优化离线激活稳定性。");
    assert.deepStrictEqual(updAnnEnabled.releaseNotes, [
      "控制台支持编辑更新日志。",
      "优化离线激活稳定性。",
    ]);

    nextUpdateAnnouncementResponse = {
      status: 200,
      json: {
        ok: true,
        enabled: false,
        version: "",
        title: "",
        publishedAt: "",
        updatedAt: "2026-12-03 11:00",
        content: "",
        releaseNotes: [],
      },
    };
    const updAnnDisabled = await cloudAuth.fetchUpdateAnnouncement();
    assert.deepStrictEqual(updAnnDisabled, { ok: true, enabled: false });

    serverOnline = false;
    const updAnnOffline = await cloudAuth.fetchUpdateAnnouncement();
    assert.deepStrictEqual(updAnnOffline, { ok: false });
    console.log("[OK] Cloud update announcement (changelog) tests passed");
  } finally {
    await mock.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log("[OK] All cloud auth automated tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Cloud auth test failed:", err);
  process.exit(1);
});
