const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  activationBackupDir,
  activationBackupDirs,
  isPackagedApp,
  readWindowsRegistryValue,
  writeWindowsRegistryValue,
} = require("./activation.cjs");

const PRODUCT_ID = "pdf-guard-remover";
const LEASE_PREFIX = "LEASE1";
const DEFAULT_CLOUD_API_BASE_URL = "https://authpdf.curmaxx.com";
const DEFAULT_LEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+hmOcGnvXjRhtaQsT26p0N5ceOk33FQKBZrk6m0bRq0=
-----END PUBLIC KEY-----`;

const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_EXPORT_SYNC_STALE_MS = 2 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const NETWORK_VERIFICATION_ERROR = "无法连接激活服务器，请检查网络连接后重试";

const SESSION_EVENT_MESSAGES = {
  SESSION_KICKED: "您的账号已在其他设备登录，当前设备已下线",
  USER_BANNED: "该账号已被停用，请联系客服",
  SESSION_EXPIRED: "登录状态已失效，请重新登录",
};

function normalizePem(pem) {
  if (!pem || typeof pem !== "string") return "";
  return pem.replace(/\\n/g, "\n").trim();
}

function getEffectiveLeasePublicKeyPem(overridePem, options = {}) {
  const allowOverrides = options?.allowOverrides !== undefined
    ? Boolean(options.allowOverrides)
    : !isPackagedApp();
  if (!allowOverrides) {
    return DEFAULT_LEASE_PUBLIC_KEY_PEM;
  }
  const explicit = normalizePem(overridePem);
  if (explicit) return explicit;
  const fromEnv = normalizePem(process.env.PDF_GUARD_LEASE_PUBLIC_KEY);
  if (fromEnv) return fromEnv;
  return DEFAULT_LEASE_PUBLIC_KEY_PEM;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeDeviceId(value) {
  return String(value || "").trim().toUpperCase();
}

function defaultDeviceName() {
  const host = String(os.hostname() || "Desktop").trim();
  const platformLabel = process.platform === "win32"
    ? "Windows"
    : process.platform === "darwin"
      ? "macOS"
      : process.platform;
  return `${host} (${platformLabel})`.slice(0, 80);
}

function uniquePaths(paths) {
  const seen = new Set();
  return paths.filter((filePath) => {
    if (!filePath) return false;
    const normalized = path.normalize(filePath).toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function atomicWriteJson(targetPath, value) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value), "utf8");
  try {
    fs.renameSync(temporaryPath, targetPath);
  } catch (error) {
    if (!fs.existsSync(targetPath)) {
      try { fs.rmSync(temporaryPath, { force: true }); } catch {}
      throw error;
    }
    fs.rmSync(targetPath, { force: true });
    fs.renameSync(temporaryPath, targetPath);
  }
}

function safeWriteJson(targetPath, value, log = () => undefined) {
  try {
    atomicWriteJson(targetPath, value);
    return true;
  } catch (error) {
    log("cloud-auth:write-failed", { path: targetPath, error: error.message });
    return false;
  }
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function sanitizeChineseError(raw, fallback) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return fallback;
  // Never expose raw English technical errors or stack traces to the user
  if (/[\u4e00-\u9fff]/.test(text) && !/\b(Error|TypeError|SyntaxError|ECONN|ENOTFOUND|ETIMEDOUT|fetch failed)\b/i.test(text)) {
    return text;
  }
  return fallback;
}

function normalizePlanType(value) {
  if (value === "monthly" || value === "yearly" || value === "permanent") {
    return value;
  }
  return "none";
}

function normalizeCloudUser(rawUser) {
  if (!rawUser || typeof rawUser !== "object") return null;
  const planType = normalizePlanType(rawUser.planType);
  const permanent = Boolean(rawUser.permanent || planType === "permanent");
  const expiresAt = typeof rawUser.expiresAt === "string" && rawUser.expiresAt.trim()
    ? rawUser.expiresAt.trim()
    : null;
  const maxOnlineDevices = Math.max(1, Number.parseInt(String(rawUser.maxOnlineDevices ?? 1), 10) || 1);
  return {
    id: String(rawUser.id || ""),
    email: String(rawUser.email || ""),
    planType,
    activated: Boolean(rawUser.activated),
    permanent,
    expiresAt: permanent ? null : expiresAt,
    maxOnlineDevices,
    status: rawUser.status === "banned" ? "banned" : "active",
  };
}

function verifyOfflineLease(
  leaseToken,
  {
    machineCode,
    publicKeyPem,
    nowMs = Date.now(),
    maxObservedUtcMs = 0,
    clockRollbackToleranceMs = CLOCK_ROLLBACK_TOLERANCE_MS,
    allowOverrides,
  } = {},
) {
  const normalizedToken = String(leaseToken || "").trim();
  if (!normalizedToken) {
    return { valid: false, reason: "MISSING_LEASE" };
  }
  const parts = normalizedToken.split(".");
  if (parts.length !== 3 || parts[0] !== LEASE_PREFIX) {
    return { valid: false, reason: "INVALID_FORMAT" };
  }
  try {
    const payloadBytes = Buffer.from(parts[1], "base64url");
    const signatureBytes = Buffer.from(parts[2], "base64url");
    const pem = getEffectiveLeasePublicKeyPem(publicKeyPem, { allowOverrides });
    const sigValid = crypto.verify(null, payloadBytes, pem, signatureBytes);
    if (!sigValid) {
      return { valid: false, reason: "INVALID_SIGNATURE" };
    }
    const payload = JSON.parse(payloadBytes.toString("utf8"));
    if (!payload || typeof payload !== "object") {
      return { valid: false, reason: "INVALID_PAYLOAD" };
    }
    if (payload.v !== 1 || payload.product !== PRODUCT_ID) {
      return { valid: false, reason: "INVALID_PRODUCT" };
    }
    if (!machineCode || normalizeDeviceId(payload.deviceId) !== normalizeDeviceId(machineCode)) {
      return { valid: false, reason: "DEVICE_MISMATCH", payload };
    }

    const issuedAtMs = parseTimestampMs(payload.issuedAt);
    const graceUntilMs = parseTimestampMs(payload.graceUntil);
    const expiresAtMs = payload.expiresAt ? parseTimestampMs(payload.expiresAt) : null;

    if (issuedAtMs === null || graceUntilMs === null || graceUntilMs < issuedAtMs) {
      return { valid: false, reason: "INVALID_TIMESTAMPS", payload };
    }

    const watermark = Math.max(Number(maxObservedUtcMs) || 0, issuedAtMs);
    if (nowMs + clockRollbackToleranceMs < watermark) {
      return { valid: false, reason: "CLOCK_ROLLBACK", payload, issuedAtMs, graceUntilMs, expiresAtMs };
    }

    if (nowMs > graceUntilMs) {
      return { valid: false, reason: "GRACE_EXPIRED", payload, issuedAtMs, graceUntilMs, expiresAtMs };
    }

    const permanent = Boolean(payload.permanent === true || payload.planType === "permanent");
    const entitled = permanent || (expiresAtMs !== null && nowMs <= expiresAtMs);

    return {
      valid: true,
      reason: "OK",
      payload,
      issuedAtMs,
      graceUntilMs,
      expiresAtMs,
      permanent,
      entitled,
    };
  } catch {
    return { valid: false, reason: "MALFORMED_LEASE" };
  }
}

function createCloudAuthManager({
  activationManager,
  getUserDataPath,
  getBackupDir = () => activationBackupDir(),
  apiBaseUrl,
  leasePublicKeyPem,
  allowOverrides,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  exportSyncStaleMs = DEFAULT_EXPORT_SYNC_STALE_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  getDeviceName = defaultDeviceName,
  enableRegistry,
  onSessionEvent = () => undefined,
  onStateChanged = () => undefined,
  log = () => undefined,
}) {
  const effectiveAllowOverrides = allowOverrides !== undefined ? Boolean(allowOverrides) : !isPackagedApp();
  const isCustomBackup = Boolean(
    getBackupDir && getBackupDir !== activationBackupDir && getBackupDir() !== activationBackupDir(),
  );
  const backupDirs = isCustomBackup ? [getBackupDir()] : activationBackupDirs();
  const useRegistry = enableRegistry !== undefined ? Boolean(enableRegistry) : !isCustomBackup;

  let memoryMaxObservedUtcMs = 0;
  let heartbeatTimer = null;
  let heartbeatInFlight = null;
  let reclaimInFlight = null;

  function storagePaths(fileName) {
    const list = [path.join(getUserDataPath(), fileName)];
    for (const dir of backupDirs) {
      list.push(path.join(dir, fileName));
    }
    return uniquePaths(list);
  }

  const sessionPaths = () => storagePaths("cloud-auth-session.json");
  const clockGuardPaths = () => storagePaths("cloud-clock-guard.json");

  function resolveApiBaseUrl() {
    if (!effectiveAllowOverrides) {
      return DEFAULT_CLOUD_API_BASE_URL.replace(/\/+$/, "");
    }
    if (typeof apiBaseUrl === "string" && apiBaseUrl.trim()) {
      return apiBaseUrl.trim().replace(/\/+$/, "");
    }
    if (typeof process.env.PDF_GUARD_API_BASE_URL === "string" && process.env.PDF_GUARD_API_BASE_URL.trim()) {
      return process.env.PDF_GUARD_API_BASE_URL.trim().replace(/\/+$/, "");
    }
    try {
      const overridePath = path.join(getUserDataPath(), "cloud-auth-config.json");
      const cfg = readJsonFileSafe(overridePath);
      if (cfg && typeof cfg.apiBaseUrl === "string" && cfg.apiBaseUrl.trim()) {
        return cfg.apiBaseUrl.trim().replace(/\/+$/, "");
      }
    } catch {
      // Ignore override config errors
    }
    return DEFAULT_CLOUD_API_BASE_URL.replace(/\/+$/, "");
  }

  function readMaxObservedUtcMs() {
    let best = memoryMaxObservedUtcMs;
    for (const filePath of clockGuardPaths()) {
      const data = readJsonFileSafe(filePath);
      const candidate = Number(data?.maxObservedUtcMs);
      if (Number.isFinite(candidate) && candidate > best) {
        best = candidate;
      }
    }
    if (useRegistry && process.platform === "win32") {
      const regVal = readWindowsRegistryValue("LastCloudSyncMs");
      const regMs = parseTimestampMs(regVal);
      if (regMs !== null && regMs > best) {
        best = regMs;
      }
    }
    if (best > memoryMaxObservedUtcMs) {
      memoryMaxObservedUtcMs = best;
    }
    return best;
  }

  function updateMaxObservedUtcMs(candidates = []) {
    const prev = readMaxObservedUtcMs();
    let next = prev;
    for (const value of candidates) {
      const ms = parseTimestampMs(value);
      if (ms !== null && ms > next) {
        next = ms;
      }
    }
    const currentNow = Number(now());
    if (Number.isFinite(currentNow) && currentNow > next) {
      next = currentNow;
    }
    if (next > 0) {
      memoryMaxObservedUtcMs = next;
      const payload = {
        maxObservedUtcMs: next,
        updatedAt: new Date(next).toISOString(),
      };
      for (const filePath of clockGuardPaths()) {
        if (next > prev || !fs.existsSync(filePath)) {
          safeWriteJson(filePath, payload, log);
        }
      }
      if (useRegistry && process.platform === "win32" && next > prev) {
        writeWindowsRegistryValue("LastCloudSyncMs", String(next));
      }
    }
    return next;
  }

  function readSession() {
    const paths = sessionPaths();
    let bestSession = null;
    let bestTimestamp = -1;
    for (const filePath of paths) {
      const data = readJsonFileSafe(filePath);
      if (!data || typeof data.token !== "string" || !data.token.trim() || !data.user) {
        continue;
      }
      const ts = parseTimestampMs(data.updatedAt) ?? Number(data.lastOnlineSyncMs) ?? 0;
      if (!bestSession || ts > bestTimestamp) {
        bestSession = data;
        bestTimestamp = ts;
      }
    }
    if (bestSession) {
      for (const filePath of paths) {
        if (!fs.existsSync(filePath)) {
          safeWriteJson(filePath, bestSession, log);
        }
      }
    }
    return bestSession;
  }

  function writeSession(sessionData) {
    const normalized = {
      token: String(sessionData.token || ""),
      user: normalizeCloudUser(sessionData.user),
      sessionId: String(sessionData.sessionId || ""),
      offlineLease: typeof sessionData.offlineLease === "string" ? sessionData.offlineLease : "",
      lastOnlineSyncMs: Number(sessionData.lastOnlineSyncMs) || Number(now()),
      updatedAt: sessionData.updatedAt || new Date(Number(now())).toISOString(),
    };
    for (const filePath of sessionPaths()) {
      safeWriteJson(filePath, normalized, log);
    }
    return normalized;
  }

  function clearSession() {
    for (const filePath of sessionPaths()) {
      try {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
      } catch (error) {
        log("cloud-auth:clear-session-failed", { path: filePath, error: error.message });
      }
    }
  }

  function extractLeaseIssuedAtMs(leaseToken) {
    try {
      const parts = String(leaseToken || "").trim().split(".");
      if (parts.length !== 3 || parts[0] !== LEASE_PREFIX) return null;
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      return parseTimestampMs(payload?.issuedAt);
    } catch {
      return null;
    }
  }

  async function apiRequest(endpoint, { method = "POST", body, token } = {}) {
    if (typeof fetchImpl !== "function") {
      return { ok: false, networkError: true, error: NETWORK_VERIFICATION_ERROR };
    }
    const url = `${resolveApiBaseUrl()}${endpoint}`;
    const headers = {
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let response;
    try {
      const init = {
        method,
        headers,
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(requestTimeoutMs)
          : undefined,
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      response = await fetchImpl(url, init);
    } catch (error) {
      log("cloud-auth:network-error", { endpoint, message: error?.message || String(error) });
      return { ok: false, networkError: true, error: NETWORK_VERIFICATION_ERROR };
    }

    const dateHeaderMs = parseTimestampMs(response.headers?.get?.("date"));
    if (dateHeaderMs !== null) {
      updateMaxObservedUtcMs([dateHeaderMs]);
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      if (response.status >= 500) {
        return { ok: false, networkError: true, status: response.status, error: NETWORK_VERIFICATION_ERROR };
      }
      return { ok: false, networkError: true, status: response.status, error: NETWORK_VERIFICATION_ERROR };
    }

    if (response.status >= 500) {
      log("cloud-auth:server-5xx", { endpoint, status: response.status });
      return { ok: false, networkError: true, status: response.status, error: NETWORK_VERIFICATION_ERROR };
    }

    const leaseIssuedAtMs = data?.offlineLease ? extractLeaseIssuedAtMs(data.offlineLease) : null;
    const responseTimeMs = parseTimestampMs(data?.time);
    updateMaxObservedUtcMs([dateHeaderMs, leaseIssuedAtMs, responseTimeMs]);

    if (!response.ok || data?.ok === false) {
      const code = typeof data?.code === "string" ? data.code : undefined;
      const fallbackMsg = SESSION_EVENT_MESSAGES[code] || "操作失败，请稍后重试";
      return {
        ok: false,
        networkError: false,
        status: response.status,
        code,
        error: sanitizeChineseError(data?.error, fallbackMsg),
        data,
      };
    }

    return {
      ok: true,
      networkError: false,
      status: response.status,
      data,
    };
  }

  function isSessionRevocationCode(code) {
    return code === "SESSION_KICKED" || code === "USER_BANNED" || code === "SESSION_EXPIRED";
  }

  async function handleSessionRevocation(code, rawMessage) {
    const message = sanitizeChineseError(rawMessage, SESSION_EVENT_MESSAGES[code] || "登录状态已失效，请重新登录");
    clearSession();
    stopHeartbeatTimer();
    log("cloud-auth:session-revoked", { code });
    const nextState = await getState();
    try {
      onSessionEvent({ type: code, message });
    } catch (error) {
      log("cloud-auth:session-event-listener-error", { error: error?.message });
    }
    try {
      onStateChanged(nextState);
    } catch (error) {
      log("cloud-auth:state-listener-error", { error: error?.message });
    }
    return { code, message, state: nextState };
  }

  async function emitStateChanged(state) {
    const current = state || (await getState());
    try {
      onStateChanged(current);
    } catch (error) {
      log("cloud-auth:state-listener-error", { error: error?.message });
    }
    return current;
  }

  async function getState() {
    const localState = await activationManager.getState();
    const legacyInfo = await activationManager.getLegacyLicenseInfo();
    const session = readSession();
    const nowMs = Number(now());
    const maxObservedUtcMs = readMaxObservedUtcMs();

    // Advance monotonic clock guard when system clock moves forward (never backward)
    if (Number.isFinite(nowMs) && nowMs > maxObservedUtcMs) {
      updateMaxObservedUtcMs([nowMs]);
    }

    if (session && session.token && session.user) {
      const baseUser = normalizeCloudUser(session.user);
      const leaseCheck = verifyOfflineLease(session.offlineLease, {
        machineCode: localState.machineCode,
        publicKeyPem: leasePublicKeyPem,
        nowMs,
        maxObservedUtcMs,
        allowOverrides: effectiveAllowOverrides,
      });

      let leaseUser = null;
      let leaseActivated = false;
      let leasePermanent = false;
      if (leaseCheck.valid) {
        const payload = leaseCheck.payload;
        const planType = normalizePlanType(payload.planType ?? baseUser?.planType);
        leasePermanent = Boolean(leaseCheck.permanent);
        const expiresAt = leasePermanent
          ? null
          : (typeof payload.expiresAt === "string" ? payload.expiresAt : baseUser?.expiresAt ?? null);
        leaseActivated = Boolean(leaseCheck.entitled) && baseUser?.status !== "banned";
        const maxOnlineDevices = Math.max(
          1,
          Number.parseInt(String(payload.maxOnlineDevices ?? baseUser?.maxOnlineDevices ?? 1), 10) || 1,
        );
        leaseUser = {
          id: String(payload.userId || baseUser?.id || ""),
          email: String(payload.email || baseUser?.email || ""),
          planType,
          activated: leaseActivated,
          permanent: leasePermanent,
          expiresAt,
          maxOnlineDevices,
          status: baseUser?.status === "banned" ? "banned" : "active",
        };
      }

      if (leaseCheck.valid && leaseActivated) {
        return {
          activated: true,
          permanent: leasePermanent,
          authMode: "cloud",
          machineCode: localState.machineCode,
          hardwareComplete: localState.hardwareComplete,
          trialLimit: localState.trialLimit,
          trialUsed: localState.trialUsed,
          trialRemaining: localState.trialLimit,
          loggedIn: true,
          user: leaseUser,
          hasLegacyLicense: legacyInfo.hasLegacyLicense,
          legacyKeyType: legacyInfo.keyType,
          networkVerificationRequired: false,
        };
      }

      if (legacyInfo.hasLegacyLicense && baseUser?.status !== "banned") {
        const user = leaseUser
          ? { ...leaseUser, activated: false }
          : (baseUser ? { ...baseUser, activated: false } : null);
        return {
          activated: true,
          permanent: true,
          authMode: "legacy_offline",
          machineCode: localState.machineCode,
          hardwareComplete: localState.hardwareComplete,
          trialLimit: localState.trialLimit,
          trialUsed: localState.trialUsed,
          trialRemaining: localState.trialLimit,
          loggedIn: true,
          user,
          hasLegacyLicense: true,
          legacyKeyType: legacyInfo.keyType,
          networkVerificationRequired: false,
        };
      }

      if (leaseCheck.valid) {
        return {
          activated: false,
          permanent: leasePermanent,
          authMode: "cloud",
          machineCode: localState.machineCode,
          hardwareComplete: localState.hardwareComplete,
          trialLimit: localState.trialLimit,
          trialUsed: localState.trialUsed,
          trialRemaining: localState.trialRemaining,
          loggedIn: true,
          user: leaseUser,
          hasLegacyLicense: legacyInfo.hasLegacyLicense,
          legacyKeyType: legacyInfo.keyType,
          networkVerificationRequired: false,
        };
      }

      // Lease is invalid, expired (>24h offline), or clock rolled back.
      const cachedExpiresMs = parseTimestampMs(baseUser?.expiresAt);
      const cachedWouldBeActive = Boolean(
        baseUser
        && (baseUser.permanent
          || baseUser.planType === "permanent"
          || (cachedExpiresMs !== null && nowMs <= cachedExpiresMs)),
      );
      const networkVerificationRequired = cachedWouldBeActive;

      const user = baseUser
        ? {
            ...baseUser,
            activated: false,
          }
        : null;

      return {
        activated: false,
        permanent: false,
        authMode: "cloud",
        machineCode: localState.machineCode,
        hardwareComplete: localState.hardwareComplete,
        trialLimit: localState.trialLimit,
        trialUsed: localState.trialUsed,
        trialRemaining: localState.trialRemaining,
        loggedIn: true,
        user,
        hasLegacyLicense: legacyInfo.hasLegacyLicense,
        legacyKeyType: legacyInfo.keyType,
        networkVerificationRequired,
      };
    }

    if (legacyInfo.hasLegacyLicense) {
      return {
        activated: true,
        permanent: true,
        authMode: "legacy_offline",
        machineCode: localState.machineCode,
        hardwareComplete: localState.hardwareComplete,
        trialLimit: localState.trialLimit,
        trialUsed: localState.trialUsed,
        trialRemaining: localState.trialLimit,
        loggedIn: false,
        user: null,
        hasLegacyLicense: true,
        legacyKeyType: legacyInfo.keyType,
        networkVerificationRequired: false,
      };
    }

    return {
      activated: false,
      permanent: false,
      authMode: "trial",
      machineCode: localState.machineCode,
      hardwareComplete: localState.hardwareComplete,
      trialLimit: localState.trialLimit,
      trialUsed: localState.trialUsed,
      trialRemaining: localState.trialRemaining,
      loggedIn: false,
      user: null,
      hasLegacyLicense: false,
      legacyKeyType: null,
      networkVerificationRequired: false,
    };
  }

  async function register(email, password) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return { ok: false, code: "INVALID_EMAIL", error: "请输入有效的邮箱地址", state: await getState() };
    }
    if (rawPassword.length < 6) {
      return { ok: false, code: "WEAK_PASSWORD", error: "密码长度至少需要 6 位", state: await getState() };
    }

    const localState = await activationManager.getState();
    const res = await apiRequest("/api/v1/auth/register", {
      method: "POST",
      body: {
        email: normalizedEmail,
        password: rawPassword,
        deviceId: localState.machineCode,
        deviceName: getDeviceName(),
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
        state: await getState(),
      };
    }

    const { token, user, session, offlineLease } = res.data;
    writeSession({
      token,
      user,
      sessionId: session?.id || "",
      offlineLease,
      lastOnlineSyncMs: Number(now()),
    });
    startHeartbeatTimer();
    const nextState = await emitStateChanged();
    return { ok: true, state: nextState };
  }

  async function login(email, password) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");
    if (!normalizedEmail) {
      return { ok: false, code: "INVALID_EMAIL", error: "请输入账号邮箱", state: await getState() };
    }
    if (!rawPassword) {
      return { ok: false, code: "INVALID_PASSWORD", error: "请输入登录密码", state: await getState() };
    }

    const localState = await activationManager.getState();
    const res = await apiRequest("/api/v1/auth/login", {
      method: "POST",
      body: {
        email: normalizedEmail,
        password: rawPassword,
        deviceId: localState.machineCode,
        deviceName: getDeviceName(),
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
        state: await getState(),
      };
    }

    const { token, user, session, offlineLease, kickedCount } = res.data;
    writeSession({
      token,
      user,
      sessionId: session?.id || "",
      offlineLease,
      lastOnlineSyncMs: Number(now()),
    });
    startHeartbeatTimer();
    const reclaimedState = await reclaimRemoteOfflineGrantIfCloudPermanent(user);
    const nextState = reclaimedState || (await emitStateChanged());
    return {
      ok: true,
      kickedCount: Number(kickedCount) || 0,
      state: nextState,
    };
  }

  async function logout() {
    const session = readSession();
    if (session?.token) {
      await apiRequest("/api/v1/auth/logout", {
        method: "POST",
        token: session.token,
        body: {},
      }).catch(() => undefined);
    }
    clearSession();
    stopHeartbeatTimer();
    const nextState = await emitStateChanged();
    return { ok: true, state: nextState };
  }

  async function sendResetCode(email) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return { ok: false, code: "INVALID_EMAIL", error: "请输入有效的邮箱地址" };
    }
    const res = await apiRequest("/api/v1/auth/forgot-password/send-code", {
      method: "POST",
      body: { email: normalizedEmail },
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
      };
    }
    return {
      ok: true,
      ...(res.data?.devCode ? { devCode: String(res.data.devCode) } : {}),
    };
  }

  async function resetPassword(email, code, newPassword) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const normalizedCode = String(code || "").trim();
    const rawPassword = String(newPassword || "");
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return { ok: false, code: "INVALID_EMAIL", error: "请输入有效的邮箱地址" };
    }
    if (!/^\d{6}$/.test(normalizedCode)) {
      return { ok: false, code: "INVALID_CODE", error: "请输入 6 位数字验证码" };
    }
    if (rawPassword.length < 6) {
      return { ok: false, code: "WEAK_PASSWORD", error: "新密码长度至少需要 6 位" };
    }

    const res = await apiRequest("/api/v1/auth/forgot-password/reset", {
      method: "POST",
      body: {
        email: normalizedEmail,
        code: normalizedCode,
        newPassword: rawPassword,
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
      };
    }
    return { ok: true };
  }

  async function redeemCard(code) {
    const session = readSession();
    if (!session?.token) {
      return {
        ok: false,
        code: "NOT_LOGGED_IN",
        error: "请先登录云端账号后再兑换卡密",
        state: await getState(),
      };
    }
    const normalizedCode = String(code || "").replace(/\s+/g, "").toUpperCase();
    if (!normalizedCode) {
      return {
        ok: false,
        code: "INVALID_CARD_KEY",
        error: "请输入有效的卡密",
        state: await getState(),
      };
    }

    const localState = await activationManager.getState();
    const res = await apiRequest("/api/v1/license/redeem", {
      method: "POST",
      token: session.token,
      body: {
        code: normalizedCode,
        deviceId: localState.machineCode,
      },
    });
    if (!res.ok) {
      if (isSessionRevocationCode(res.code)) {
        const revoked = await handleSessionRevocation(res.code, res.error);
        return { ok: false, code: revoked.code, error: revoked.message, state: revoked.state };
      }
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
        state: await getState(),
      };
    }

    const verifiedUser = res.data.user || session.user;
    writeSession({
      ...session,
      user: verifiedUser,
      offlineLease: res.data.offlineLease || session.offlineLease,
      lastOnlineSyncMs: Number(now()),
    });
    const reclaimedState = await reclaimRemoteOfflineGrantIfCloudPermanent(verifiedUser);
    const nextState = reclaimedState || (await emitStateChanged());
    return {
      ok: true,
      redeemed: res.data.redeemed
        ? {
            planType: normalizePlanType(res.data.redeemed.planType),
            durationDays: res.data.redeemed.durationDays ?? null,
          }
        : undefined,
      state: nextState,
    };
  }

  async function migrateLegacy() {
    const session = readSession();
    if (!session?.token) {
      return {
        ok: false,
        code: "NOT_LOGGED_IN",
        error: "请先登录云端账号后再升级离线激活",
        state: await getState(),
      };
    }
    const legacyInfo = await activationManager.getLegacyLicenseInfo();
    if (!legacyInfo.hasLegacyLicense || !legacyInfo.licenseKey) {
      return {
        ok: false,
        code: "NO_LEGACY_LICENSE",
        error: "当前设备未检测到有效的存量离线永久激活凭据",
        state: await getState(),
      };
    }

    const res = await apiRequest("/api/v1/legacy/migrate", {
      method: "POST",
      token: session.token,
      body: {
        licenseKey: legacyInfo.licenseKey,
        machineCode: legacyInfo.machineCode,
        deviceId: legacyInfo.machineCode,
      },
    });
    if (!res.ok) {
      if (isSessionRevocationCode(res.code)) {
        const revoked = await handleSessionRevocation(res.code, res.error);
        return { ok: false, code: revoked.code, error: revoked.message, state: revoked.state };
      }
      return {
        ok: false,
        code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
        error: res.error,
        state: await getState(),
      };
    }

    // ONLY consume local offline license AFTER server confirms ok: true!
    await activationManager.consumeLegacyLicense();

    const verifiedUser = res.data.user || session.user;
    writeSession({
      ...session,
      user: verifiedUser,
      offlineLease: res.data.offlineLease || session.offlineLease,
      lastOnlineSyncMs: Number(now()),
    });
    const reclaimedState = await reclaimRemoteOfflineGrantIfCloudPermanent(verifiedUser);
    const nextState = reclaimedState || (await emitStateChanged());
    return {
      ok: true,
      addedDays: Number(res.data.addedDays ?? 365),
      claimedLegacyCount: Number(res.data.claimedLegacyCount ?? 1),
      state: nextState,
    };
  }

  async function reclaimRemoteOfflineGrantIfCloudPermanent(verifiedUser) {
    const normalizedUser = normalizeCloudUser(verifiedUser);
    if (
      !normalizedUser
      || normalizedUser.planType !== "permanent"
      || !normalizedUser.activated
      || normalizedUser.status === "banned"
    ) {
      return null;
    }
    const session = readSession();
    if (!session?.token) return null;

    if (reclaimInFlight) return reclaimInFlight;
    reclaimInFlight = (async () => {
      const legacyInfo = await activationManager.getLegacyLicenseInfo();
      if (!legacyInfo.hasLegacyLicense || legacyInfo.keyType !== "PDFGR2" || !legacyInfo.licenseKey) {
        return null;
      }

      const res = await apiRequest("/api/v1/legacy/migrate", {
        method: "POST",
        token: session.token,
        body: {
          licenseKey: legacyInfo.licenseKey,
          machineCode: legacyInfo.machineCode,
          deviceId: legacyInfo.machineCode,
        },
      });

      if (res.ok) {
        await activationManager.consumeLegacyLicense();
        const currentSession = readSession() || session;
        writeSession({
          ...currentSession,
          user: res.data.user || currentSession.user,
          offlineLease: res.data.offlineLease || currentSession.offlineLease,
          lastOnlineSyncMs: Number(now()),
        });
        log("cloud-auth:remote-offline-grant-reclaimed", {
          machineCode: legacyInfo.machineCode,
        });
        return await emitStateChanged();
      }

      if (res.code === "LEGACY_ALREADY_CLAIMED") {
        await activationManager.consumeLegacyLicense();
        log("cloud-auth:remote-offline-grant-cleaned-already-claimed", {
          machineCode: legacyInfo.machineCode,
        });
        return await emitStateChanged();
      }

      if (isSessionRevocationCode(res.code)) {
        const revoked = await handleSessionRevocation(res.code, res.error);
        return revoked.state;
      }

      return null;
    })().finally(() => {
      reclaimInFlight = null;
    });
    return reclaimInFlight;
  }

  async function performHeartbeat({ force = false } = {}) {
    const session = readSession();
    if (!session?.token) {
      return { ok: false, skipped: true, state: await getState() };
    }
    const nowMs = Number(now());
    if (!force && Number.isFinite(session.lastOnlineSyncMs) && nowMs - session.lastOnlineSyncMs < exportSyncStaleMs) {
      const currentState = await getState();
      if (!currentState.networkVerificationRequired) {
        return { ok: true, skipped: true, state: currentState };
      }
    }

    const localState = await activationManager.getState();
    const res = await apiRequest("/api/v1/session/heartbeat", {
      method: "POST",
      token: session.token,
      body: {
        deviceId: localState.machineCode,
        deviceName: getDeviceName(),
      },
    });

    if (res.ok) {
      const verifiedUser = res.data.user || session.user;
      writeSession({
        ...session,
        user: verifiedUser,
        sessionId: res.data.session?.id || session.sessionId,
        offlineLease: res.data.offlineLease || session.offlineLease,
        lastOnlineSyncMs: Number(now()),
      });
      const reclaimedState = await reclaimRemoteOfflineGrantIfCloudPermanent(verifiedUser);
      const nextState = reclaimedState || (await emitStateChanged());
      return { ok: true, synced: true, state: nextState };
    }

    if (isSessionRevocationCode(res.code)) {
      const revoked = await handleSessionRevocation(res.code, res.error);
      return {
        ok: false,
        revoked: true,
        code: revoked.code,
        error: revoked.message,
        state: revoked.state,
      };
    }

    // Network error or 5xx: DO NOT log user out; fall back silently to 24h signed offline lease.
    return {
      ok: false,
      networkError: Boolean(res.networkError),
      code: res.code || (res.networkError ? "NETWORK_ERROR" : undefined),
      error: res.error,
      state: await getState(),
    };
  }

  function heartbeat(options = {}) {
    if (heartbeatInFlight) return heartbeatInFlight;
    heartbeatInFlight = performHeartbeat(options).finally(() => {
      heartbeatInFlight = null;
    });
    return heartbeatInFlight;
  }

  async function refreshState() {
    const session = readSession();
    if (session?.token) {
      const result = await heartbeat({ force: true });
      return result.state;
    }
    return await getState();
  }

  async function checkExportAccess() {
    const session = readSession();
    if (session?.token) {
      const currentState = await getState();
      const nowMs = Number(now());
      const lastSync = Number(session.lastOnlineSyncMs) || 0;
      const isStale = nowMs - lastSync >= exportSyncStaleMs || nowMs < lastSync;
      if (isStale || currentState.networkVerificationRequired || !currentState.activated) {
        const hb = await heartbeat({ force: true });
        if (hb.revoked) {
          return {
            allowed: false,
            blockedReason: hb.code,
            error: hb.error,
            state: hb.state,
          };
        }
      }
    }

    const state = await getState();
    if (state.activated) {
      return { allowed: true, state };
    }
    if (state.networkVerificationRequired) {
      return {
        allowed: false,
        blockedReason: "NETWORK_VERIFICATION_REQUIRED",
        error: NETWORK_VERIFICATION_ERROR,
        state,
      };
    }
    return {
      allowed: false,
      trialEligible: true,
      state,
    };
  }

  function startHeartbeatTimer() {
    if (heartbeatTimer || !heartbeatIntervalMs || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      if (readSession()?.token) {
        void heartbeat({ force: true });
      } else {
        stopHeartbeatTimer();
      }
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function stopHeartbeatTimer() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  async function startupSync() {
    updateMaxObservedUtcMs([Number(now())]);
    const session = readSession();
    if (session?.token) {
      startHeartbeatTimer();
      return await heartbeat({ force: true });
    }
    return { ok: true, skipped: true, state: await getState() };
  }

  async function fetchAnnouncement({ fallback, timeoutMs = 8000 } = {}) {
    const cloudUrl = `${resolveApiBaseUrl()}/api/v1/announcement`;
    try {
      if (typeof fetchImpl !== "function") {
        throw new Error("fetch unavailable");
      }
      const init = {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined,
      };
      const response = await fetchImpl(cloudUrl, init);
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || typeof data !== "object" || data.ok !== true) {
        throw new Error("invalid cloud announcement payload");
      }
      if (data.enabled === false) {
        const result = {
          ok: true,
          enabled: false,
          title: typeof data.title === "string" ? data.title.trim() : "",
          publishedAt: typeof data.publishedAt === "string" ? data.publishedAt : "",
          updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
          content: "",
        };
        log("announcement:fetch", { source: "cloud", enabled: false, title: result.title });
        return result;
      }
      const title = typeof data.title === "string" ? data.title.trim() : "";
      const content = typeof data.content === "string" ? data.content.trim() : "";
      if (!title || !content) {
        throw new Error("incomplete cloud announcement payload");
      }
      const result = {
        ok: true,
        enabled: true,
        title,
        content,
        publishedAt: typeof data.publishedAt === "string" ? data.publishedAt : "",
        updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
      };
      log("announcement:fetch", { source: "cloud", enabled: true, title: result.title });
      return result;
    } catch (error) {
      log("announcement:cloud-fetch-failed", { url: cloudUrl, message: error?.message || String(error) });
    }

    if (typeof fallback === "function") {
      try {
        const fallbackResult = await fallback();
        if (fallbackResult && fallbackResult.ok) {
          return {
            enabled: true,
            ...fallbackResult,
          };
        }
        return fallbackResult || { ok: false, message: "暂时无法获取公告" };
      } catch (error) {
        log("announcement:fetch-error", { message: error?.message || String(error) });
        return { ok: false, message: "暂时无法获取公告" };
      }
    }
    return { ok: false, message: "暂时无法获取公告" };
  }

  function parseUpdateReleaseNotes(content) {
    return String(content || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim().replace(/^(?:\d+[.、)）]|[-*•·])\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 30);
  }

  async function fetchUpdateAnnouncement({ timeoutMs = 8000 } = {}) {
    const cloudUrl = `${resolveApiBaseUrl()}/api/v1/update-announcement`;
    try {
      if (typeof fetchImpl !== "function") {
        throw new Error("fetch unavailable");
      }
      const init = {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined,
      };
      const response = await fetchImpl(cloudUrl, init);
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || typeof data !== "object" || data.ok !== true) {
        throw new Error("invalid cloud update announcement payload");
      }
      if (data.enabled === false) {
        log("update-announcement:fetch", { source: "cloud", enabled: false });
        return { ok: true, enabled: false };
      }
      const version = typeof data.version === "string" ? data.version.trim().replace(/^v/i, "") : "";
      const title = typeof data.title === "string" ? data.title.trim() : "";
      const publishedAt = typeof data.publishedAt === "string" ? data.publishedAt.trim() : "";
      const updatedAt = typeof data.updatedAt === "string" ? data.updatedAt.trim() : "";
      const content = typeof data.content === "string" ? data.content.replace(/\r\n/g, "\n").trim() : "";
      const releaseNotes = Array.isArray(data.releaseNotes)
        ? data.releaseNotes
            .filter((item) => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 30)
        : parseUpdateReleaseNotes(content);
      if (!content && releaseNotes.length === 0) {
        return { ok: true, enabled: false };
      }
      const result = {
        ok: true,
        enabled: true,
        version,
        title,
        publishedAt,
        updatedAt,
        content: content || releaseNotes.join("\n"),
        releaseNotes: releaseNotes.length ? releaseNotes : parseUpdateReleaseNotes(content),
      };
      log("update-announcement:fetch", {
        source: "cloud",
        enabled: true,
        version: result.version || "*",
        notesCount: result.releaseNotes.length,
      });
      return result;
    } catch (error) {
      log("update-announcement:cloud-fetch-failed", { url: cloudUrl, message: error?.message || String(error) });
      return { ok: false };
    }
  }

  async function claimRemoteOfflineGrant(machineCode, { timeoutMs = 8000 } = {}) {
    const normalizedMachineCode = String(machineCode || "").trim().toUpperCase();
    if (!normalizedMachineCode) {
      return { ok: false, granted: false };
    }
    const url = `${resolveApiBaseUrl()}/api/v1/offline-grant/claim`;
    try {
      if (typeof fetchImpl !== "function") {
        return { ok: false, granted: false };
      }
      const response = await fetchImpl(url, {
        method: "POST",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
        body: JSON.stringify({ machineCode: normalizedMachineCode }),
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined,
      });
      if (response.status !== 200) {
        log("cloud-auth:offline-grant-claim-failed", { url, status: response.status });
        return { ok: false, granted: false };
      }
      const data = await response.json();
      if (!data || typeof data !== "object" || data.ok !== true) {
        return { ok: false, granted: false };
      }
      if (data.granted === true && typeof data.licenseKey === "string" && data.licenseKey.trim()) {
        return {
          ok: true,
          granted: true,
          licenseKey: data.licenseKey.trim(),
          ...(data.grantId ? { grantId: String(data.grantId) } : {}),
          ...(data.issuedAt ? { issuedAt: String(data.issuedAt) } : {}),
        };
      }
      return { ok: true, granted: false };
    } catch (error) {
      log("cloud-auth:offline-grant-claim-failed", { url, message: error?.message || String(error) });
      return { ok: false, granted: false };
    }
  }

  return {
    getState,
    refreshState,
    register,
    login,
    logout,
    sendResetCode,
    resetPassword,
    redeemCard,
    migrateLegacy,
    heartbeat,
    checkExportAccess,
    startHeartbeatTimer,
    stopHeartbeatTimer,
    startupSync,
    fetchAnnouncement,
    fetchUpdateAnnouncement,
    claimRemoteOfflineGrant,
    readSession,
    clearSession,
    readMaxObservedUtcMs,
    getApiBaseUrl: resolveApiBaseUrl,
    resolveApiBaseUrl,
  };
}

module.exports = {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  DEFAULT_CLOUD_API_BASE_URL,
  DEFAULT_EXPORT_SYNC_STALE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LEASE_PUBLIC_KEY_PEM,
  LEASE_PREFIX,
  NETWORK_VERIFICATION_ERROR,
  PRODUCT_ID,
  SESSION_EVENT_MESSAGES,
  createCloudAuthManager,
  getEffectiveLeasePublicKeyPem,
  parseTimestampMs,
  verifyOfflineLease,
};
