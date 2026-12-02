import {
  hashPassword,
  isValidMachineCode,
  normalizeMachineCode,
  PRODUCT_ID,
  randomNumericCode,
  randomTokenHex,
  sha256Hex,
  signRemoteOfflineLicense,
  timingSafeEqualStrings,
  verifyLegacyLicenseKey,
  verifyPassword,
} from "../crypto.js";
import {
  checkRedeemCardLock,
  checkRegisterIpLimit,
  checkResetCodeIpLimit,
  checkUserLoginLock,
  clearRateLimitScope,
  clearRedeemCardLocks,
  getClientIp,
  recordRedeemCardFailure,
  recordRegisterIpAttempt,
  recordResetCodeIpAttempt,
  recordUserLoginFailure,
} from "../rate-limit.js";
import {
  authenticateSession,
  buildAndSignOfflineLease,
  computeExtendedExpiry,
  errorResponse,
  getAnnouncementConfig,
  getBearerToken,
  getUpdateAnnouncementConfig,
  isValidCardCodeFormat,
  isValidEmail,
  jsonResponse,
  normalizeCardCode,
  normalizeEmail,
  readJsonBody,
  sendResendEmail,
  toPublicSession,
  toPublicUser,
} from "../helpers.js";
import type {
  CardKeyRow,
  OfflineGrantRow,
  PasswordResetCodeRow,
  PlanType,
  SessionRow,
  UserRow,
} from "../types.js";

const RESET_CODE_COOLDOWN_MS = 60 * 1000;
const RESET_CODE_HOURLY_LIMIT = 5;
const RESET_CODE_TTL_MS = 10 * 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;
const LEGACY_MIGRATION_DAYS = 365;

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
}

function sanitizeDeviceId(value: unknown): string {
  return String(value || "").trim().slice(0, 128);
}

function sanitizeDeviceName(value: unknown): string | null {
  const cleaned = String(value || "").trim().slice(0, 128);
  return cleaned || null;
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{
    email?: unknown;
    password?: unknown;
    deviceId?: unknown;
    deviceName?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const email = normalizeEmail(parsed.data.email);
  const password = String(parsed.data.password ?? "");
  const deviceId = sanitizeDeviceId(parsed.data.deviceId);
  const deviceName = sanitizeDeviceName(parsed.data.deviceName);

  if (!isValidEmail(email)) {
    return errorResponse(400, "INVALID_EMAIL", "请输入有效的电子邮箱地址");
  }
  if (password.length < 6 || password.length > 128) {
    return errorResponse(400, "INVALID_PASSWORD", "密码长度需在 6 至 128 位之间");
  }
  if (!deviceId) {
    return errorResponse(400, "INVALID_DEVICE_ID", "缺少有效的设备标识，请重启软件后重试");
  }

  const clientIp = getClientIp(request);
  const nowMs = Date.now();
  const registerLock = await checkRegisterIpLimit(env.DB, clientIp, nowMs);
  if (registerLock.locked) {
    return registerLock.response;
  }

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ? LIMIT 1")
    .bind(email)
    .first<{ id: string }>();
  if (existing) {
    return errorResponse(409, "EMAIL_EXISTS", "该邮箱已注册，请直接登录或使用找回密码功能");
  }

  const nowIso = new Date(nowMs).toISOString();
  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);

  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, plan_type, expires_at, max_online_devices, status, ban_reason, created_at, updated_at)
       VALUES (?, ?, ?, 'none', NULL, 1, 'active', NULL, ?, ?)`,
    )
      .bind(userId, email, passwordHash, nowIso, nowIso)
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return errorResponse(409, "EMAIL_EXISTS", "该邮箱已注册，请直接登录或使用找回密码功能");
    }
    throw err;
  }

  const sessionId = crypto.randomUUID();
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, device_id, device_name, token_hash, created_at, last_seen_at, revoked_at, revoked_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(sessionId, userId, deviceId, deviceName, tokenHash, nowIso, nowIso)
    .run();

  await recordRegisterIpAttempt(env.DB, clientIp, nowMs);

  const userRow: UserRow = {
    id: userId,
    email,
    password_hash: passwordHash,
    plan_type: "none",
    expires_at: null,
    max_online_devices: 1,
    status: "active",
    ban_reason: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const sessionRow: SessionRow = {
    id: sessionId,
    user_id: userId,
    device_id: deviceId,
    device_name: deviceName,
    token_hash: tokenHash,
    created_at: nowIso,
    last_seen_at: nowIso,
    revoked_at: null,
    revoked_reason: null,
  };

  const offlineLease = await buildAndSignOfflineLease(userRow, sessionRow, env, nowMs);

  return jsonResponse({
    ok: true,
    token,
    user: toPublicUser(userRow, nowMs),
    session: toPublicSession(sessionRow),
    offlineLease,
  });
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{
    email?: unknown;
    password?: unknown;
    deviceId?: unknown;
    deviceName?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const email = normalizeEmail(parsed.data.email);
  const password = String(parsed.data.password ?? "");
  const deviceId = sanitizeDeviceId(parsed.data.deviceId);
  const deviceName = sanitizeDeviceName(parsed.data.deviceName);

  if (!isValidEmail(email) || !password) {
    return errorResponse(400, "INVALID_CREDENTIALS", "请输入正确的邮箱和密码");
  }
  if (!deviceId) {
    return errorResponse(400, "INVALID_DEVICE_ID", "缺少有效的设备标识，请重启软件后重试");
  }

  const clientIp = getClientIp(request);
  const nowMs = Date.now();
  const lockCheck = await checkUserLoginLock(env.DB, clientIp, email, nowMs);
  if (lockCheck.locked) {
    return lockCheck.response;
  }

  const user = await env.DB.prepare(
    `SELECT id, email, password_hash, plan_type, expires_at, max_online_devices, status, ban_reason, created_at, updated_at
     FROM users WHERE email = ? LIMIT 1`,
  )
    .bind(email)
    .first<UserRow>();

  if (!user) {
    const failureState = await recordUserLoginFailure(env.DB, clientIp, email, nowMs);
    if (failureState.lockedUntilMs && failureState.lockedUntilMs > nowMs) {
      const minutes = Math.max(1, Math.ceil((failureState.lockedUntilMs - nowMs) / 60000));
      return errorResponse(
        429,
        "LOGIN_RATE_LIMITED",
        `登录失败次数过多，请约 ${minutes} 分钟后再试`,
      );
    }
    return errorResponse(401, "INVALID_CREDENTIALS", "邮箱或密码不正确，请检查后重试");
  }

  const passwordValid = await verifyPassword(password, user.password_hash);
  if (!passwordValid) {
    const failureState = await recordUserLoginFailure(env.DB, clientIp, email, nowMs);
    if (failureState.lockedUntilMs && failureState.lockedUntilMs > nowMs) {
      const minutes = Math.max(1, Math.ceil((failureState.lockedUntilMs - nowMs) / 60000));
      return errorResponse(
        429,
        "LOGIN_RATE_LIMITED",
        `登录失败次数过多，请约 ${minutes} 分钟后再试`,
      );
    }
    return errorResponse(401, "INVALID_CREDENTIALS", "邮箱或密码不正确，请检查后重试");
  }

  if (user.status === "banned") {
    return errorResponse(403, "USER_BANNED", "该账号已被停用，请联系客服");
  }

  await clearRateLimitScope(env.DB, `user_login:${clientIp}:${email}`);

  const nowIso = new Date(nowMs).toISOString();

  // 1. Revoke existing active session(s) on the SAME device
  await env.DB.prepare(
    `UPDATE sessions
     SET revoked_at = ?, revoked_reason = 'replaced_by_relogin'
     WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL`,
  )
    .bind(nowIso, user.id, deviceId)
    .run();

  // 2. Enforce max_online_devices by kicking oldest active session(s) on other devices
  const activeResult = await env.DB.prepare(
    `SELECT id FROM sessions
     WHERE user_id = ? AND revoked_at IS NULL
     ORDER BY last_seen_at ASC, created_at ASC`,
  )
    .bind(user.id)
    .all<{ id: string }>();

  const remainingActive = activeResult.results || [];
  const maxAllowed = Math.max(1, Number(user.max_online_devices) || 1);
  let kickedCount = 0;

  if (remainingActive.length >= maxAllowed) {
    const toKickCount = remainingActive.length - maxAllowed + 1;
    const kickTargets = remainingActive.slice(0, toKickCount);
    const statements = kickTargets.map((item) =>
      env.DB.prepare(
        `UPDATE sessions
         SET revoked_at = ?, revoked_reason = 'kicked_by_new_login'
         WHERE id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, item.id),
    );
    if (statements.length > 0) {
      const results = await env.DB.batch(statements);
      for (const res of results) {
        kickedCount += res.meta?.changes ?? 0;
      }
    }
  }

  // 3. Create new session
  const sessionId = crypto.randomUUID();
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, device_id, device_name, token_hash, created_at, last_seen_at, revoked_at, revoked_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(sessionId, user.id, deviceId, deviceName, tokenHash, nowIso, nowIso)
    .run();

  const sessionRow: SessionRow = {
    id: sessionId,
    user_id: user.id,
    device_id: deviceId,
    device_name: deviceName,
    token_hash: tokenHash,
    created_at: nowIso,
    last_seen_at: nowIso,
    revoked_at: null,
    revoked_reason: null,
  };

  const offlineLease = await buildAndSignOfflineLease(user, sessionRow, env, nowMs);

  return jsonResponse({
    ok: true,
    token,
    user: toPublicUser(user, nowMs),
    session: toPublicSession(sessionRow),
    offlineLease,
    kickedCount,
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = getBearerToken(request);
  if (!token) {
    return errorResponse(401, "SESSION_EXPIRED", "登录状态已失效，请重新登录");
  }
  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE sessions
     SET revoked_at = ?, revoked_reason = 'logout'
     WHERE token_hash = ? AND revoked_at IS NULL`,
  )
    .bind(nowIso, tokenHash)
    .run();
  return jsonResponse({ ok: true });
}

async function handleSendResetCode(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{ email?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const email = normalizeEmail(parsed.data.email);
  if (!isValidEmail(email)) {
    return errorResponse(400, "INVALID_EMAIL", "请输入有效的电子邮箱地址");
  }

  const resendApiKey = String(env.RESEND_API_KEY || "").trim();
  const devExpose = String(env.DEV_EXPOSE_RESET_CODE || "").trim().toLowerCase() === "true";

  if (!resendApiKey && !devExpose) {
    return errorResponse(
      503,
      "EMAIL_NOT_CONFIGURED",
      "邮件找回服务尚未完成配置，请联系客服协助重置密码",
    );
  }

  const clientIp = getClientIp(request);
  const nowMs = Date.now();
  const ipLock = await checkResetCodeIpLimit(env.DB, clientIp, nowMs);
  if (ipLock.locked) {
    return ipLock.response;
  }
  await recordResetCodeIpAttempt(env.DB, clientIp, nowMs);

  const user = await env.DB.prepare("SELECT id, status FROM users WHERE email = ? LIMIT 1")
    .bind(email)
    .first<{ id: string; status: string }>();

  if (!user || user.status === "banned") {
    return jsonResponse({
      ok: true,
      message: "如果该邮箱已注册，验证码已发送至邮箱，请在 10 分钟内查收",
    });
  }

  const nowIso = new Date(nowMs).toISOString();
  const cooldownSinceIso = new Date(nowMs - RESET_CODE_COOLDOWN_MS).toISOString();
  const hourSinceIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

  const recentCode = await env.DB.prepare(
    `SELECT id FROM password_reset_codes
     WHERE email = ? AND created_at > ?
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(email, cooldownSinceIso)
    .first<{ id: string }>();

  if (recentCode) {
    return errorResponse(429, "RATE_LIMITED", "验证码发送过于频繁，请 60 秒后再试");
  }

  const hourCountRow = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM password_reset_codes
     WHERE email = ? AND created_at > ?`,
  )
    .bind(email, hourSinceIso)
    .first<{ count: number }>();

  if ((hourCountRow?.count ?? 0) >= RESET_CODE_HOURLY_LIMIT) {
    return errorResponse(429, "RATE_LIMITED", "一小时内发送验证码次数已达上限，请稍后再试");
  }

  const code = randomNumericCode(6);
  const codeHash = await sha256Hex(`${email}:${code}`);
  const codeId = crypto.randomUUID();
  const expiresAtIso = new Date(nowMs + RESET_CODE_TTL_MS).toISOString();

  await env.DB.prepare(
    `INSERT INTO password_reset_codes (id, email, code_hash, attempts, expires_at, used_at, created_at)
     VALUES (?, ?, ?, 0, ?, NULL, ?)`,
  )
    .bind(codeId, email, codeHash, expiresAtIso, nowIso)
    .run();

  if (resendApiKey) {
    const emailResult = await sendResendEmail(env, {
      to: email,
      subject: "PDF Guard Remover 密码重置验证码",
      text: `您正在申请重置 PDF Guard Remover 账号密码。本次验证码为：${code}（10 分钟内有效）。如非本人操作，请忽略此邮件。`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #1f2937; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px;">
          <h2 style="margin: 0 0 12px; font-size: 18px; font-weight: 600; color: #111827;">密码重置验证码</h2>
          <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6;">您正在申请重置 <strong>PDF Guard Remover</strong> 账号密码，请在客户端输入以下 6 位数字验证码：</p>
          <div style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 28px; font-weight: 700; letter-spacing: 6px; padding: 14px 18px; background: #f3f4f6; border-radius: 6px; text-align: center; color: #111827; margin-bottom: 16px;">${code}</div>
          <p style="margin: 0; font-size: 13px; color: #6b7280; line-height: 1.6;">验证码 10 分钟内有效。如非本人操作，请直接忽略此邮件，您的账号密码不会被修改。</p>
        </div>
      `.trim(),
    });

    if (!emailResult.ok) {
      await env.DB.prepare("DELETE FROM password_reset_codes WHERE id = ?").bind(codeId).run();
      return errorResponse(502, "EMAIL_SEND_FAILED", "验证码邮件发送失败，请稍后重试或联系客服");
    }

    return jsonResponse({ ok: true });
  }

  return jsonResponse({ ok: true, devCode: code });
}

async function handleResetPassword(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{
    email?: unknown;
    code?: unknown;
    newPassword?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const email = normalizeEmail(parsed.data.email);
  const code = String(parsed.data.code || "").trim();
  const newPassword = String(parsed.data.newPassword ?? "");

  if (!isValidEmail(email)) {
    return errorResponse(400, "INVALID_EMAIL", "请输入有效的电子邮箱地址");
  }
  if (!/^\d{6}$/.test(code)) {
    return errorResponse(400, "RESET_CODE_INVALID", "请输入 6 位数字验证码");
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return errorResponse(400, "INVALID_PASSWORD", "新密码长度需在 6 至 128 位之间");
  }

  const user = await env.DB.prepare("SELECT id, status FROM users WHERE email = ? LIMIT 1")
    .bind(email)
    .first<{ id: string; status: string }>();

  if (!user) {
    return errorResponse(400, "RESET_CODE_INVALID", "验证码无效或已过期，请重新获取");
  }
  if (user.status === "banned") {
    return errorResponse(403, "USER_BANNED", "该账号已被停用，请联系客服");
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const latestCode = await env.DB.prepare(
    `SELECT id, email, code_hash, attempts, expires_at, used_at, created_at
     FROM password_reset_codes
     WHERE email = ? AND used_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(email, nowIso)
    .first<PasswordResetCodeRow>();

  if (!latestCode) {
    return errorResponse(400, "RESET_CODE_INVALID", "验证码无效或已过期，请重新获取");
  }

  if (latestCode.attempts >= RESET_CODE_MAX_ATTEMPTS) {
    return errorResponse(429, "RESET_CODE_ATTEMPTS_EXCEEDED", "验证码错误次数过多，请重新获取验证码");
  }

  const providedHash = await sha256Hex(`${email}:${code}`);
  const codeMatches = await timingSafeEqualStrings(providedHash, latestCode.code_hash);
  if (!codeMatches) {
    await env.DB.prepare("UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = ?")
      .bind(latestCode.id)
      .run();
    const remaining = Math.max(0, RESET_CODE_MAX_ATTEMPTS - (latestCode.attempts + 1));
    if (remaining === 0) {
      return errorResponse(
        429,
        "RESET_CODE_ATTEMPTS_EXCEEDED",
        "验证码错误次数过多，请重新获取验证码",
      );
    }
    return errorResponse(400, "RESET_CODE_INVALID", "验证码不正确，请核对后重试");
  }

  const newPasswordHash = await hashPassword(newPassword);

  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").bind(
      newPasswordHash,
      nowIso,
      user.id,
    ),
    env.DB.prepare(
      "UPDATE password_reset_codes SET used_at = ? WHERE email = ? AND used_at IS NULL",
    ).bind(nowIso, email),
    env.DB.prepare(
      `UPDATE sessions
       SET revoked_at = ?, revoked_reason = 'password_reset'
       WHERE user_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, user.id),
  ]);

  return jsonResponse({ ok: true });
}

async function handleHeartbeat(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{ deviceId?: unknown; deviceName?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const deviceId = sanitizeDeviceId(parsed.data.deviceId);
  const deviceName = sanitizeDeviceName(parsed.data.deviceName);
  if (!deviceId) {
    return errorResponse(400, "INVALID_DEVICE_ID", "缺少有效的设备标识，请重启软件后重试");
  }

  const authResult = await authenticateSession(request, env, { expectedDeviceId: deviceId });
  if (!authResult.ok) return authResult.response;

  const { user, session } = authResult.auth;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextDeviceName = deviceName ?? session.device_name;

  await env.DB.prepare("UPDATE sessions SET last_seen_at = ?, device_name = ? WHERE id = ?")
    .bind(nowIso, nextDeviceName, session.id)
    .run();

  const updatedSession: SessionRow = {
    ...session,
    last_seen_at: nowIso,
    device_name: nextDeviceName,
  };

  const offlineLease = await buildAndSignOfflineLease(user, updatedSession, env, nowMs);

  return jsonResponse({
    ok: true,
    user: toPublicUser(user, nowMs),
    session: toPublicSession(updatedSession),
    offlineLease,
  });
}

async function handleRedeemCard(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{ code?: unknown; deviceId?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const deviceId = sanitizeDeviceId(parsed.data.deviceId);
  const authResult = await authenticateSession(
    request,
    env,
    deviceId ? { expectedDeviceId: deviceId } : undefined,
  );
  if (!authResult.ok) return authResult.response;

  const { user, session } = authResult.auth;
  const clientIp = getClientIp(request);
  const nowMs = Date.now();

  const lockCheck = await checkRedeemCardLock(env.DB, user.id, clientIp, nowMs);
  if (lockCheck.locked) {
    return lockCheck.response;
  }

  const recordInvalidAndReply = async (status: number, codeStr: string, msg: string) => {
    const failure = await recordRedeemCardFailure(env.DB, user.id, clientIp, nowMs);
    if (failure.lockedUntilMs && failure.lockedUntilMs > nowMs) {
      const minutes = Math.max(1, Math.ceil((failure.lockedUntilMs - nowMs) / 60000));
      return errorResponse(
        429,
        "REDEEM_RATE_LIMITED",
        `卡密兑换失败次数过多，请约 ${minutes} 分钟后再试`,
      );
    }
    return errorResponse(status, codeStr, msg);
  };

  const code = normalizeCardCode(parsed.data.code);

  if (!isValidCardCodeFormat(code)) {
    return recordInvalidAndReply(400, "INVALID_CARD_KEY", "卡密格式不正确，请核对后重新输入");
  }

  const card = await env.DB.prepare(
    `SELECT id, code, plan_type, duration_days, batch_no, note, status, used_by_user_id, used_at, created_at
     FROM card_keys WHERE code = ? LIMIT 1`,
  )
    .bind(code)
    .first<CardKeyRow>();

  if (!card) {
    return recordInvalidAndReply(404, "INVALID_CARD_KEY", "卡密不存在，请检查是否输入有误");
  }
  if (card.status === "used") {
    return recordInvalidAndReply(409, "CARD_KEY_USED", "该卡密已被兑换使用");
  }
  if (card.status === "revoked") {
    return recordInvalidAndReply(400, "CARD_KEY_REVOKED", "该卡密已作废，无法使用");
  }

  if (user.plan_type === "permanent") {
    if (card.plan_type === "monthly" || card.plan_type === "yearly") {
      return errorResponse(
        400,
        "ALREADY_PERMANENT",
        "当前账号已是永久激活，无需重复兑换时长卡密，该卡密未被消耗",
      );
    }
    return errorResponse(
      400,
      "ALREADY_PERMANENT",
      "当前账号已是永久激活，无需重复兑换，该卡密未被消耗",
    );
  }

  const nowIso = new Date(nowMs).toISOString();

  // Atomically claim the unused card
  const consumeResult = await env.DB.prepare(
    `UPDATE card_keys
     SET status = 'used', used_by_user_id = ?, used_at = ?
     WHERE id = ? AND status = 'unused'`,
  )
    .bind(user.id, nowIso, card.id)
    .run();

  if ((consumeResult.meta?.changes ?? 0) !== 1) {
    return errorResponse(409, "CARD_KEY_USED", "该卡密已被兑换使用");
  }

  await clearRedeemCardLocks(env.DB, user.id, clientIp);

  let nextPlanType: PlanType;
  let nextExpiresAt: string | null;
  let effectiveDurationDays: number | null;

  if (card.plan_type === "permanent") {
    nextPlanType = "permanent";
    nextExpiresAt = null;
    effectiveDurationDays = null;
  } else {
    const durationDays =
      card.duration_days ?? (card.plan_type === "yearly" ? 365 : 30);
    effectiveDurationDays = durationDays;
    nextExpiresAt = computeExtendedExpiry(user.expires_at, durationDays, nowMs);
    const currentExpiresMs = user.expires_at ? Date.parse(user.expires_at) : Number.NaN;
    const isCurrentlyActiveYearly =
      user.plan_type === "yearly" && Number.isFinite(currentExpiresMs) && currentExpiresMs > nowMs;
    nextPlanType =
      card.plan_type === "yearly" || isCurrentlyActiveYearly ? "yearly" : card.plan_type;
  }

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET plan_type = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
    ).bind(nextPlanType, nextExpiresAt, nowIso, user.id),
    env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").bind(nowIso, session.id),
  ]);

  const updatedUser: UserRow = {
    ...user,
    plan_type: nextPlanType,
    expires_at: nextExpiresAt,
    updated_at: nowIso,
  };
  const updatedSession: SessionRow = {
    ...session,
    last_seen_at: nowIso,
  };

  const offlineLease = await buildAndSignOfflineLease(updatedUser, updatedSession, env, nowMs);

  return jsonResponse({
    ok: true,
    user: toPublicUser(updatedUser, nowMs),
    offlineLease,
    redeemed: {
      planType: card.plan_type,
      durationDays: effectiveDurationDays,
    },
  });
}

async function handleLegacyMigrate(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{
    licenseKey?: unknown;
    machineCode?: unknown;
    deviceId?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const licenseKey = String(parsed.data.licenseKey || "").trim();
  const rawMachineCode = String(parsed.data.machineCode || "").trim();
  const rawDeviceId = String(parsed.data.deviceId || "").trim();

  if (!licenseKey || !rawMachineCode || !rawDeviceId) {
    return errorResponse(400, "INVALID_LEGACY_REQUEST", "缺少离线激活密钥或设备机器码");
  }

  const normalizedMachineCode = normalizeMachineCode(rawMachineCode);
  const normalizedDeviceId = normalizeMachineCode(rawDeviceId);

  if (!normalizedMachineCode || normalizedMachineCode !== normalizedDeviceId) {
    return errorResponse(
      400,
      "MACHINE_CODE_MISMATCH",
      "提交的机器码与当前设备标识不一致，请在原已激活设备上操作迁移",
    );
  }

  const authResult = await authenticateSession(request, env);
  if (!authResult.ok) return authResult.response;

  const { user, session } = authResult.auth;
  if (normalizeMachineCode(session.device_id) !== normalizedDeviceId) {
    return errorResponse(
      400,
      "MACHINE_CODE_MISMATCH",
      "当前登录会话与迁移设备不一致，请在本机重新登录后重试",
    );
  }

  const verification = await verifyLegacyLicenseKey(
    licenseKey,
    normalizedMachineCode,
    false,
    String(env.LEASE_SIGNING_PRIVATE_KEY || ""),
  );
  if (!verification.valid || !verification.keyType) {
    const status = verification.code === "PLAIN1_DISABLED" ? 403 : 400;
    return errorResponse(
      status,
      verification.code || "INVALID_LEGACY_KEY",
      verification.error || "离线激活密钥校验失败",
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const claimId = crypto.randomUUID();
  const keyHash = await sha256Hex(licenseKey.replace(/\s+/g, ""));

  try {
    await env.DB.prepare(
      `INSERT INTO legacy_claims (id, machine_code, user_id, key_type, key_hash, claimed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(claimId, normalizedMachineCode, user.id, verification.keyType, keyHash, nowIso)
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return errorResponse(
        409,
        "LEGACY_ALREADY_CLAIMED",
        "该设备的存量离线激活已迁移过云端账号，无法重复认领",
      );
    }
    throw err;
  }

  const claimCountRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM legacy_claims WHERE user_id = ?",
  )
    .bind(user.id)
    .first<{ count: number }>();
  const claimedLegacyCount = Math.max(1, claimCountRow?.count ?? 1);

  const nextMaxOnlineDevices = Math.max(user.max_online_devices, claimedLegacyCount);
  let nextPlanType: PlanType = user.plan_type;
  let nextExpiresAt: string | null = user.expires_at;

  if (user.plan_type === "permanent") {
    nextPlanType = "permanent";
    nextExpiresAt = null;
  } else {
    nextPlanType = "yearly";
    nextExpiresAt = computeExtendedExpiry(user.expires_at, LEGACY_MIGRATION_DAYS, nowMs);
  }

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users
       SET plan_type = ?, expires_at = ?, max_online_devices = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(nextPlanType, nextExpiresAt, nextMaxOnlineDevices, nowIso, user.id),
    env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").bind(nowIso, session.id),
    env.DB.prepare(
      "UPDATE offline_grants SET status = 'migrated', updated_at = ? WHERE machine_code = ?",
    ).bind(nowIso, normalizedMachineCode),
  ]);

  const updatedUser: UserRow = {
    ...user,
    plan_type: nextPlanType,
    expires_at: nextExpiresAt,
    max_online_devices: nextMaxOnlineDevices,
    updated_at: nowIso,
  };
  const updatedSession: SessionRow = {
    ...session,
    last_seen_at: nowIso,
  };

  const offlineLease = await buildAndSignOfflineLease(updatedUser, updatedSession, env, nowMs);

  return jsonResponse({
    ok: true,
    user: toPublicUser(updatedUser, nowMs),
    offlineLease,
    claimedLegacyCount,
    addedDays: LEGACY_MIGRATION_DAYS,
  });
}

async function handleClaimOfflineGrant(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody<{ machineCode?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  if (!isValidMachineCode(parsed.data.machineCode)) {
    return errorResponse(400, "INVALID_MACHINE_CODE", "机器码格式不正确，应为 32 位十六进制字符");
  }
  const normalizedMachineCode = normalizeMachineCode(String(parsed.data.machineCode));

  const [grant, legacyClaim] = await Promise.all([
    env.DB.prepare(
      `SELECT id, machine_code, note, status, claimed_at, created_at, updated_at
       FROM offline_grants WHERE machine_code = ? LIMIT 1`,
    )
      .bind(normalizedMachineCode)
      .first<OfflineGrantRow>(),
    env.DB.prepare("SELECT id FROM legacy_claims WHERE machine_code = ? LIMIT 1")
      .bind(normalizedMachineCode)
      .first<{ id: string }>(),
  ]);

  if (!grant || grant.status === "revoked" || grant.status === "migrated" || legacyClaim) {
    return jsonResponse({ ok: true, granted: false });
  }

  const privateKeyPem = String(env.LEASE_SIGNING_PRIVATE_KEY || "").trim();
  if (!privateKeyPem) {
    return errorResponse(
      503,
      "LEASE_KEY_NOT_CONFIGURED",
      "服务端签名密钥尚未配置，请联系管理员处理",
    );
  }

  const nowIso = new Date().toISOString();
  const licenseKey = await signRemoteOfflineLicense(
    {
      v: 2,
      product: PRODUCT_ID,
      license: "permanent",
      machineCode: normalizedMachineCode,
      grantId: grant.id,
      issuedAt: nowIso,
    },
    privateKeyPem,
  );

  await env.DB.prepare(
    `UPDATE offline_grants
     SET status = 'claimed', claimed_at = COALESCE(claimed_at, ?), updated_at = ?
     WHERE id = ?`,
  )
    .bind(nowIso, nowIso, grant.id)
    .run();

  return jsonResponse({
    ok: true,
    granted: true,
    licenseKey,
    grantId: grant.id,
    issuedAt: nowIso,
  });
}

export async function handleClientApi(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const method = request.method.toUpperCase();

  if (pathname === "/api/v1/health" && method === "GET") {
    return jsonResponse({
      ok: true,
      service: "pdf-guard-auth",
      time: new Date().toISOString(),
    });
  }
  if (pathname === "/api/v1/announcement" && method === "GET") {
    const announcement = await getAnnouncementConfig(env.DB);
    return jsonResponse({
      ok: true,
      enabled: announcement.enabled,
      title: announcement.title,
      publishedAt: announcement.publishedAt,
      updatedAt: announcement.updatedAt,
      content: announcement.content,
    });
  }
  if (pathname === "/api/v1/update-announcement" && method === "GET") {
    const updateAnnouncement = await getUpdateAnnouncementConfig(env.DB);
    if (!updateAnnouncement.enabled) {
      return jsonResponse({
        ok: true,
        enabled: false,
        version: "",
        title: "",
        publishedAt: "",
        updatedAt: updateAnnouncement.updatedAt,
        content: "",
        releaseNotes: [],
      });
    }
    return jsonResponse({
      ok: true,
      enabled: true,
      version: updateAnnouncement.version,
      title: updateAnnouncement.title,
      publishedAt: updateAnnouncement.publishedAt,
      updatedAt: updateAnnouncement.updatedAt,
      content: updateAnnouncement.content,
      releaseNotes: updateAnnouncement.releaseNotes,
    });
  }
  if (pathname === "/api/v1/offline-grant/claim" && method === "POST") {
    return handleClaimOfflineGrant(request, env);
  }
  if (pathname === "/api/v1/auth/register" && method === "POST") {
    return handleRegister(request, env);
  }
  if (pathname === "/api/v1/auth/login" && method === "POST") {
    return handleLogin(request, env);
  }
  if (pathname === "/api/v1/auth/logout" && method === "POST") {
    return handleLogout(request, env);
  }
  if (pathname === "/api/v1/auth/forgot-password/send-code" && method === "POST") {
    return handleSendResetCode(request, env);
  }
  if (pathname === "/api/v1/auth/forgot-password/reset" && method === "POST") {
    return handleResetPassword(request, env);
  }
  if (pathname === "/api/v1/session/heartbeat" && method === "POST") {
    return handleHeartbeat(request, env);
  }
  if (pathname === "/api/v1/license/redeem" && method === "POST") {
    return handleRedeemCard(request, env);
  }
  if (pathname === "/api/v1/legacy/migrate" && method === "POST") {
    return handleLegacyMigrate(request, env);
  }

  return null;
}
