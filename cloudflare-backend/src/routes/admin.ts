import {
  createAdminCookieToken,
  generateCardCode,
  hashPassword,
  isValidMachineCode,
  normalizeMachineCode,
  timingSafeEqualStrings,
} from "../crypto.js";
import {
  checkAdminLoginLock,
  clearRateLimitScope,
  getClientIp,
  recordAdminLoginFailure,
  sleepRandomDelayMs,
} from "../rate-limit.js";
import {
  ADMIN_COOKIE_NAME,
  ANNOUNCEMENT_SETTING_KEY,
  UPDATE_ANNOUNCEMENT_SETTING_KEY,
  computeExtendedExpiry,
  errorResponse,
  formatUtc8Date,
  formatUtc8DateTime,
  getAdminSessionSecret,
  getAnnouncementConfig,
  getUpdateAnnouncementConfig,
  isSecureRequest,
  isValidEmail,
  isValidSemverVersion,
  jsonResponse,
  normalizeEmail,
  normalizeVersionInput,
  parseUpdateReleaseNotes,
  readJsonBody,
  requireAdminAuth,
  sendResendEmail,
  toPublicUser,
} from "../helpers.js";
import type {
  AnnouncementConfig,
  CardPlanType,
  OfflineGrantRow,
  OfflineGrantStatus,
  PlanType,
  PublicOfflineGrant,
  UpdateAnnouncementConfig,
  UserRow,
  UserStatus,
} from "../types.js";

const VALID_CARD_PLANS = new Set<CardPlanType>(["monthly", "yearly", "permanent"]);
const VALID_USER_PLANS = new Set<PlanType>(["none", "monthly", "yearly", "permanent"]);
const VALID_USER_STATUSES = new Set<UserStatus>(["active", "banned"]);
const VALID_CARD_STATUSES = new Set(["unused", "used", "revoked"]);
const VALID_OFFLINE_GRANT_STATUSES = new Set<OfflineGrantStatus>([
  "pending",
  "claimed",
  "migrated",
  "revoked",
]);

function toPublicOfflineGrant(row: OfflineGrantRow): PublicOfflineGrant {
  return {
    id: row.id,
    machineCode: row.machine_code,
    note: row.note,
    status: row.status,
    claimedAt: row.claimed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parsePageParam(value: string | null, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min) return fallback;
  return Math.min(max, num);
}

function defaultBatchNo(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `BATCH-${stamp}`;
}

function buildAdminSetCookie(token: string, request: Request, maxAgeSeconds: number): string {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecureRequest(request)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

async function handleAdminLogin(request: Request, env: Env): Promise<Response> {
  const configuredPassword = String(env.ADMIN_PASSWORD || "");
  if (!configuredPassword) {
    return errorResponse(503, "ADMIN_NOT_CONFIGURED", "后台管理员密码尚未配置，请先在环境变量中设置");
  }
  const secret = getAdminSessionSecret(env);
  if (!secret) {
    return errorResponse(503, "ADMIN_NOT_CONFIGURED", "后台会话密钥尚未配置");
  }

  const clientIp = getClientIp(request);
  const nowMs = Date.now();
  const lockCheck = await checkAdminLoginLock(env.DB, clientIp, nowMs);
  if (lockCheck.locked) {
    return lockCheck.response;
  }

  const parsed = await readJsonBody<{ password?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const providedPassword = String(parsed.data.password ?? "");
  if (!providedPassword) {
    return errorResponse(400, "INVALID_PASSWORD", "请输入管理员密码");
  }

  const matched = await timingSafeEqualStrings(providedPassword, configuredPassword);
  if (!matched) {
    const failureState = await recordAdminLoginFailure(env.DB, clientIp, nowMs);
    if (lockCheck.globalUnderAttack || failureState.globalThrottled) {
      await sleepRandomDelayMs(800, 1400);
    } else {
      await sleepRandomDelayMs(400, 700);
    }
    if (failureState.lockedUntilMs && failureState.lockedUntilMs > nowMs) {
      const minutes = Math.max(1, Math.ceil((failureState.lockedUntilMs - nowMs) / 60000));
      return errorResponse(
        429,
        "ADMIN_LOGIN_LOCKED",
        `后台登录失败次数过多，已触发安全锁定，请约 ${minutes} 分钟后再试`,
      );
    }
    if (failureState.globalThrottled) {
      return errorResponse(
        429,
        "ADMIN_LOGIN_LOCKED",
        "检测到高频异常登录尝试，当前错误请求已受限，请稍后再试",
      );
    }
    return errorResponse(401, "INVALID_CREDENTIALS", "管理员密码不正确，请检查后重试");
  }

  await clearRateLimitScope(env.DB, `admin_ip:${clientIp}`);

  const token = await createAdminCookieToken(secret);
  const setCookie = buildAdminSetCookie(token, request, 12 * 60 * 60);

  return jsonResponse({ ok: true }, 200, { "Set-Cookie": setCookie });
}

function handleAdminLogout(request: Request): Response {
  const clearCookie = buildAdminSetCookie("", request, 0);
  return jsonResponse({ ok: true }, 200, { "Set-Cookie": clearCookie });
}

async function handleAdminMe(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;
  return jsonResponse({ ok: true, authenticated: true });
}

async function handleAdminStats(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const nowIso = new Date().toISOString();

  const [
    userCounts,
    onlineSessionsRow,
    cardGroupRows,
    legacyClaimsRow,
    offlineGrantRows,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT
        COUNT(*) AS total_users,
        SUM(CASE WHEN status = 'banned' THEN 1 ELSE 0 END) AS banned_users,
        SUM(CASE WHEN status = 'active' AND plan_type = 'permanent' THEN 1 ELSE 0 END) AS permanent_users,
        SUM(CASE WHEN status = 'active' AND (plan_type = 'permanent' OR (expires_at IS NOT NULL AND expires_at > ?)) THEN 1 ELSE 0 END) AS active_users
       FROM users`,
    )
      .bind(nowIso)
      .first<{
        total_users: number | null;
        banned_users: number | null;
        permanent_users: number | null;
        active_users: number | null;
      }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL").first<{
      count: number | null;
    }>(),
    env.DB.prepare(
      `SELECT plan_type, status, COUNT(*) AS count
       FROM card_keys
       GROUP BY plan_type, status`,
    ).all<{ plan_type: CardPlanType; status: "unused" | "used" | "revoked"; count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM legacy_claims").first<{
      count: number | null;
    }>(),
    env.DB.prepare(
      `SELECT status, COUNT(*) AS count
       FROM offline_grants
       GROUP BY status`,
    ).all<{ status: OfflineGrantStatus; count: number }>(),
  ]);

  let offlineGrantsPending = 0;
  let offlineGrantsClaimed = 0;
  for (const row of offlineGrantRows.results || []) {
    if (row.status === "pending") offlineGrantsPending = Number(row.count) || 0;
    else if (row.status === "claimed") offlineGrantsClaimed = Number(row.count) || 0;
  }

  const byPlan = {
    monthly: { unused: 0, used: 0, revoked: 0 },
    yearly: { unused: 0, used: 0, revoked: 0 },
    permanent: { unused: 0, used: 0, revoked: 0 },
  };
  let unused = 0;
  let used = 0;
  let revoked = 0;

  for (const row of cardGroupRows.results || []) {
    const count = Number(row.count) || 0;
    if (row.status === "unused") unused += count;
    else if (row.status === "used") used += count;
    else if (row.status === "revoked") revoked += count;

    if (byPlan[row.plan_type] && row.status in byPlan[row.plan_type]) {
      byPlan[row.plan_type][row.status] = count;
    }
  }

  return jsonResponse({
    ok: true,
    stats: {
      totalUsers: Number(userCounts?.total_users) || 0,
      activeUsers: Number(userCounts?.active_users) || 0,
      permanentUsers: Number(userCounts?.permanent_users) || 0,
      bannedUsers: Number(userCounts?.banned_users) || 0,
      onlineSessions: Number(onlineSessionsRow?.count) || 0,
      cards: {
        unused,
        used,
        revoked,
        byPlan,
      },
      legacyClaims: Number(legacyClaimsRow?.count) || 0,
      offlineGrantsPending,
      offlineGrantsClaimed,
      allowPlain1Migration: false,
      resendConfigured: Boolean(String(env.RESEND_API_KEY || "").trim()),
      leaseKeyConfigured: Boolean(String(env.LEASE_SIGNING_PRIVATE_KEY || "").trim()),
    },
  });
}

async function handleGenerateCards(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{
    planType?: unknown;
    count?: unknown;
    batchNo?: unknown;
    note?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const planType = String(parsed.data.planType || "").trim() as CardPlanType;
  const count = Number(parsed.data.count);
  if (!VALID_CARD_PLANS.has(planType)) {
    return errorResponse(400, "INVALID_PLAN_TYPE", "卡密类型无效，仅支持月卡、年卡或永久激活");
  }
  if (!Number.isInteger(count) || count < 1 || count > 500) {
    return errorResponse(400, "INVALID_COUNT", "单次生成数量必须为 1 至 500 之间的整数");
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const batchNo = String(parsed.data.batchNo || "").trim().slice(0, 64) || defaultBatchNo(nowMs);
  const noteRaw = String(parsed.data.note || "").trim().slice(0, 200);
  const note = noteRaw || null;
  const durationDays =
    planType === "permanent" ? null : planType === "yearly" ? 365 : 30;

  const generatedSet = new Set<string>();
  while (generatedSet.size < count) {
    generatedSet.add(generateCardCode());
  }

  const cards = Array.from(generatedSet).map((code) => ({
    id: crypto.randomUUID(),
    code,
    planType,
    durationDays,
    batchNo,
    note,
    status: "unused" as const,
    createdAt: nowIso,
  }));

  // Insert in chunks of 100 to stay well within D1 batch limits
  const chunkSize = 100;
  for (let i = 0; i < cards.length; i += chunkSize) {
    const chunk = cards.slice(i, i + chunkSize);
    const statements = chunk.map((card) =>
      env.DB.prepare(
        `INSERT INTO card_keys (id, code, plan_type, duration_days, batch_no, note, status, used_by_user_id, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unused', NULL, NULL, ?)`,
      ).bind(
        card.id,
        card.code,
        card.planType,
        card.durationDays,
        card.batchNo,
        card.note,
        card.createdAt,
      ),
    );
    await env.DB.batch(statements);
  }

  return jsonResponse({
    ok: true,
    batchNo,
    cards,
  });
}

async function handleListCards(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const status = (url.searchParams.get("status") || "").trim();
  const planType = (url.searchParams.get("planType") || "").trim();
  const batchNo = (url.searchParams.get("batchNo") || "").trim();
  const q = (url.searchParams.get("q") || "").trim();
  const page = parsePageParam(url.searchParams.get("page"), 1, 1, 10000);
  const pageSize = parsePageParam(url.searchParams.get("pageSize"), 50, 1, 200);
  const offset = (page - 1) * pageSize;

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (status && VALID_CARD_STATUSES.has(status)) {
    whereClauses.push("c.status = ?");
    params.push(status);
  }
  if (planType && VALID_CARD_PLANS.has(planType as CardPlanType)) {
    whereClauses.push("c.plan_type = ?");
    params.push(planType);
  }
  if (batchNo) {
    whereClauses.push("c.batch_no = ?");
    params.push(batchNo);
  }
  if (q) {
    const likePattern = `%${q}%`;
    whereClauses.push(
      "(c.code LIKE ? OR c.batch_no LIKE ? OR COALESCE(c.note, '') LIKE ? OR COALESCE(u.email, '') LIKE ?)",
    );
    params.push(likePattern, likePattern, likePattern, likePattern);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total
     FROM card_keys c
     LEFT JOIN users u ON u.id = c.used_by_user_id
     ${whereSql}`,
  )
    .bind(...params)
    .first<{ total: number }>();

  const rows = await env.DB.prepare(
    `SELECT
      c.id,
      c.code,
      c.plan_type,
      c.duration_days,
      c.batch_no,
      c.note,
      c.status,
      c.used_by_user_id,
      u.email AS used_by_email,
      c.used_at,
      c.created_at
     FROM card_keys c
     LEFT JOIN users u ON u.id = c.used_by_user_id
     ${whereSql}
     ORDER BY c.created_at DESC, c.code ASC
     LIMIT ? OFFSET ?`,
  )
    .bind(...params, pageSize, offset)
    .all<{
      id: string;
      code: string;
      plan_type: CardPlanType;
      duration_days: number | null;
      batch_no: string;
      note: string | null;
      status: "unused" | "used" | "revoked";
      used_by_user_id: string | null;
      used_by_email: string | null;
      used_at: string | null;
      created_at: string;
    }>();

  const items = (rows.results || []).map((row) => ({
    id: row.id,
    code: row.code,
    planType: row.plan_type,
    durationDays: row.duration_days,
    batchNo: row.batch_no,
    note: row.note,
    status: row.status,
    usedByUserId: row.used_by_user_id,
    usedByEmail: row.used_by_email,
    usedAt: row.used_at,
    createdAt: row.created_at,
  }));

  return jsonResponse({
    ok: true,
    items,
    total: Number(countRow?.total) || 0,
    page,
    pageSize,
  });
}

async function handleRevokeCards(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{ ids?: unknown; batchNo?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const rawIds = Array.isArray(parsed.data.ids)
    ? parsed.data.ids.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  const batchNo = String(parsed.data.batchNo || "").trim();

  if (rawIds.length === 0 && !batchNo) {
    return errorResponse(400, "INVALID_REVOKE_TARGET", "请指定需要作废的卡密或批次号");
  }

  let revokedCount = 0;

  if (rawIds.length > 0) {
    const chunkSize = 100;
    for (let i = 0; i < rawIds.length; i += chunkSize) {
      const chunk = rawIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const res = await env.DB.prepare(
        `UPDATE card_keys SET status = 'revoked' WHERE status = 'unused' AND id IN (${placeholders})`,
      )
        .bind(...chunk)
        .run();
      revokedCount += res.meta?.changes ?? 0;
    }
  } else if (batchNo) {
    const res = await env.DB.prepare(
      `UPDATE card_keys SET status = 'revoked' WHERE status = 'unused' AND batch_no = ?`,
    )
      .bind(batchNo)
      .run();
    revokedCount += res.meta?.changes ?? 0;
  }

  return jsonResponse({
    ok: true,
    revokedCount,
  });
}

async function handleListUsers(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  const planType = (url.searchParams.get("planType") || "").trim();
  const status = (url.searchParams.get("status") || "").trim();
  const page = parsePageParam(url.searchParams.get("page"), 1, 1, 10000);
  const pageSize = parsePageParam(url.searchParams.get("pageSize"), 50, 1, 200);
  const offset = (page - 1) * pageSize;

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (q) {
    whereClauses.push("u.email LIKE ?");
    params.push(`%${q}%`);
  }
  if (planType && VALID_USER_PLANS.has(planType as PlanType)) {
    whereClauses.push("u.plan_type = ?");
    params.push(planType);
  }
  if (status && VALID_USER_STATUSES.has(status as UserStatus)) {
    whereClauses.push("u.status = ?");
    params.push(status);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM users u ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const rows = await env.DB.prepare(
    `SELECT
      u.id,
      u.email,
      u.password_hash,
      u.plan_type,
      u.expires_at,
      u.max_online_devices,
      u.status,
      u.ban_reason,
      u.created_at,
      u.updated_at,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL) AS active_sessions,
      (SELECT COUNT(*) FROM legacy_claims l WHERE l.user_id = u.id) AS legacy_claims_count
     FROM users u
     ${whereSql}
     ORDER BY u.created_at DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...params, pageSize, offset)
    .all<UserRow & { active_sessions: number; legacy_claims_count: number }>();

  const nowMs = Date.now();
  const items = (rows.results || []).map((row) => ({
    ...toPublicUser(row, nowMs),
    banReason: row.ban_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeSessions: Number(row.active_sessions) || 0,
    legacyClaimsCount: Number(row.legacy_claims_count) || 0,
  }));

  return jsonResponse({
    ok: true,
    items,
    total: Number(countRow?.total) || 0,
    page,
    pageSize,
  });
}

async function handlePatchUser(
  request: Request,
  env: Env,
  userId: string,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const user = await env.DB.prepare(
    `SELECT id, email, password_hash, plan_type, expires_at, max_online_devices, status, ban_reason, created_at, updated_at
     FROM users WHERE id = ? LIMIT 1`,
  )
    .bind(userId)
    .first<UserRow>();

  if (!user) {
    return errorResponse(404, "USER_NOT_FOUND", "未找到该用户账号");
  }

  const parsed = await readJsonBody<{
    email?: unknown;
    newPassword?: unknown;
    planType?: unknown;
    expiresAt?: unknown;
    addDays?: unknown;
    maxOnlineDevices?: unknown;
    status?: unknown;
    banReason?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let nextEmail = user.email;
  let emailChanged = false;
  let nextPasswordHash = user.password_hash;
  let passwordReset = false;
  let nextPlanType: PlanType = user.plan_type;
  let nextExpiresAt: string | null = user.expires_at;
  let nextMaxDevices = user.max_online_devices;
  let nextStatus: UserStatus = user.status;
  let nextBanReason: string | null = user.ban_reason;

  if (parsed.data.email !== undefined && parsed.data.email !== null) {
    const rawEmail = String(parsed.data.email).trim();
    if (rawEmail.length > 0) {
      const normalized = normalizeEmail(rawEmail);
      if (!isValidEmail(normalized)) {
        return errorResponse(400, "INVALID_EMAIL", "邮箱格式不正确");
      }
      if (normalized !== user.email) {
        const conflict = await env.DB.prepare(
          "SELECT id FROM users WHERE email = ? AND id != ? LIMIT 1",
        )
          .bind(normalized, user.id)
          .first<{ id: string }>();
        if (conflict) {
          return errorResponse(409, "EMAIL_ALREADY_EXISTS", "该邮箱已被其他账号注册");
        }
        nextEmail = normalized;
        emailChanged = true;
      }
    }
  }

  if (parsed.data.newPassword !== undefined && parsed.data.newPassword !== null) {
    const rawPassword = String(parsed.data.newPassword);
    if (rawPassword.length > 0) {
      if (rawPassword.length < 6) {
        return errorResponse(400, "WEAK_PASSWORD", "新密码长度不能少于 6 位");
      }
      if (rawPassword.length > 128) {
        return errorResponse(400, "WEAK_PASSWORD", "新密码长度不能超过 128 位");
      }
      nextPasswordHash = await hashPassword(rawPassword);
      passwordReset = true;
    }
  }

  const hasPlanType = parsed.data.planType !== undefined;
  const hasExpiresAt = parsed.data.expiresAt !== undefined;
  const hasAddDays = parsed.data.addDays !== undefined && parsed.data.addDays !== null && parsed.data.addDays !== "";

  if (hasPlanType) {
    const pt = String(parsed.data.planType || "").trim() as PlanType;
    if (!VALID_USER_PLANS.has(pt)) {
      return errorResponse(400, "INVALID_PLAN_TYPE", "会员类型参数无效");
    }
    nextPlanType = pt;
    if (pt === "permanent" || pt === "none") {
      nextExpiresAt = null;
    }
  }

  if (hasExpiresAt && nextPlanType !== "permanent" && nextPlanType !== "none") {
    if (parsed.data.expiresAt === null || parsed.data.expiresAt === "") {
      nextExpiresAt = null;
    } else {
      const ts = Date.parse(String(parsed.data.expiresAt));
      if (!Number.isFinite(ts)) {
        return errorResponse(400, "INVALID_EXPIRES_AT", "到期时间格式不正确");
      }
      nextExpiresAt = new Date(ts).toISOString();
    }
  }

  if (hasAddDays) {
    const addDays = Number(parsed.data.addDays);
    if (!Number.isInteger(addDays) || addDays <= 0 || addDays > 36500) {
      return errorResponse(400, "INVALID_ADD_DAYS", "增加天数必须为 1 至 36500 之间的正整数");
    }
    if (nextPlanType !== "permanent") {
      nextExpiresAt = computeExtendedExpiry(nextExpiresAt, addDays, nowMs);
      if (nextPlanType === "none") {
        nextPlanType = addDays >= 365 ? "yearly" : "monthly";
      }
    }
  }

  if (parsed.data.maxOnlineDevices !== undefined) {
    const maxDev = Number(parsed.data.maxOnlineDevices);
    if (!Number.isInteger(maxDev) || maxDev < 1 || maxDev > 100) {
      return errorResponse(400, "INVALID_MAX_DEVICES", "最大同时在线设备数必须为 1 至 100 之间的整数");
    }
    nextMaxDevices = maxDev;
  }

  if (parsed.data.status !== undefined) {
    const st = String(parsed.data.status || "").trim() as UserStatus;
    if (!VALID_USER_STATUSES.has(st)) {
      return errorResponse(400, "INVALID_STATUS", "账号状态参数无效");
    }
    nextStatus = st;
    if (st === "active" && parsed.data.banReason === undefined) {
      nextBanReason = null;
    }
  }

  if (parsed.data.banReason !== undefined) {
    const reason = String(parsed.data.banReason || "").trim().slice(0, 200);
    nextBanReason = reason || null;
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE users
       SET email = ?, password_hash = ?, plan_type = ?, expires_at = ?, max_online_devices = ?, status = ?, ban_reason = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(
      nextEmail,
      nextPasswordHash,
      nextPlanType,
      nextExpiresAt,
      nextMaxDevices,
      nextStatus,
      nextBanReason,
      nowIso,
      user.id,
    ),
  ];

  if (nextStatus === "banned") {
    statements.push(
      env.DB.prepare(
        `UPDATE sessions
         SET revoked_at = ?, revoked_reason = 'user_banned'
         WHERE user_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, user.id),
    );
  } else if (passwordReset) {
    statements.push(
      env.DB.prepare(
        `UPDATE sessions
         SET revoked_at = ?, revoked_reason = 'password_reset'
         WHERE user_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, user.id),
    );
  }

  try {
    await env.DB.batch(statements);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(message)) {
      return errorResponse(409, "EMAIL_ALREADY_EXISTS", "该邮箱已被其他账号注册");
    }
    throw err;
  }

  const [activeSessionsRow, legacyClaimsRow] = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND revoked_at IS NULL",
    )
      .bind(user.id)
      .first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM legacy_claims WHERE user_id = ?")
      .bind(user.id)
      .first<{ count: number }>(),
  ]);

  const updatedRow: UserRow = {
    ...user,
    email: nextEmail,
    password_hash: nextPasswordHash,
    plan_type: nextPlanType,
    expires_at: nextExpiresAt,
    max_online_devices: nextMaxDevices,
    status: nextStatus,
    ban_reason: nextBanReason,
    updated_at: nowIso,
  };

  return jsonResponse({
    ok: true,
    user: {
      ...toPublicUser(updatedRow, nowMs),
      banReason: updatedRow.ban_reason,
      createdAt: updatedRow.created_at,
      updatedAt: updatedRow.updated_at,
      activeSessions: Number(activeSessionsRow?.count) || 0,
      legacyClaimsCount: Number(legacyClaimsRow?.count) || 0,
    },
    passwordReset,
    emailChanged,
  });
}

async function handleKickUser(
  request: Request,
  env: Env,
  userId: string,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const user = await env.DB.prepare("SELECT id FROM users WHERE id = ? LIMIT 1")
    .bind(userId)
    .first<{ id: string }>();

  if (!user) {
    return errorResponse(404, "USER_NOT_FOUND", "未找到该用户账号");
  }

  const nowIso = new Date().toISOString();
  const res = await env.DB.prepare(
    `UPDATE sessions
     SET revoked_at = ?, revoked_reason = 'admin_kicked'
     WHERE user_id = ? AND revoked_at IS NULL`,
  )
    .bind(nowIso, userId)
    .run();

  return jsonResponse({
    ok: true,
    kickedCount: res.meta?.changes ?? 0,
  });
}

async function buildSettingsPayload(env: Env) {
  return {
    allowPlain1Migration: false,
    resendConfigured: Boolean(String(env.RESEND_API_KEY || "").trim()),
    resendFromEmail: String(env.RESEND_FROM_EMAIL || "").trim() || "noreply@example.com",
    leaseKeyConfigured: Boolean(String(env.LEASE_SIGNING_PRIVATE_KEY || "").trim()),
  };
}

async function handleGetSettings(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const settings = await buildSettingsPayload(env);
  return jsonResponse({ ok: true, settings });
}

async function handlePatchSettings(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{ allowPlain1Migration?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  if (parsed.data.allowPlain1Migration !== undefined) {
    if (typeof parsed.data.allowPlain1Migration !== "boolean") {
      return errorResponse(400, "INVALID_SETTING", "allowPlain1Migration 必须为布尔值");
    }
    if (parsed.data.allowPlain1Migration === true) {
      return errorResponse(
        400,
        "PLAIN1_PERMANENTLY_DISABLED",
        "出于安全策略，无签名 PLAIN1 密钥自助迁移已永久停用，请通过远程离线永久授权或发卡为老用户处理",
      );
    }
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ('allow_plain1_migration', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(nowIso)
      .run();
  }

  const settings = await buildSettingsPayload(env);
  return jsonResponse({ ok: true, settings });
}

async function handleTestEmail(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{ to?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const to = normalizeEmail(parsed.data.to);
  if (!isValidEmail(to)) {
    return errorResponse(400, "INVALID_EMAIL", "请输入有效的收件人邮箱地址");
  }

  if (!String(env.RESEND_API_KEY || "").trim()) {
    return errorResponse(
      503,
      "EMAIL_NOT_CONFIGURED",
      "尚未配置 Resend API Key，请先通过 wrangler secret put RESEND_API_KEY 完成设置",
    );
  }

  const sendResult = await sendResendEmail(env, {
    to,
    subject: "PDF Guard Remover 邮件服务测试",
    text: "这是一封来自 PDF Guard Remover 后台管理系统的测试邮件。收到此邮件说明 Resend 邮件服务配置正常。",
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #1f2937; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="margin: 0 0 12px; font-size: 18px; font-weight: 600; color: #111827;">邮件服务连通测试</h2>
        <p style="margin: 0; font-size: 14px; line-height: 1.6;">这是一封来自 <strong>PDF Guard Remover</strong> 后台管理系统的测试邮件。收到此邮件表明 Resend 邮件服务与发件域名配置正常，找回密码验证码功能可正常投入使用。</p>
      </div>
    `.trim(),
  });

  if (!sendResult.ok) {
    return errorResponse(502, "EMAIL_SEND_FAILED", sendResult.error);
  }

  return jsonResponse({ ok: true, messageId: sendResult.id });
}

async function handleGetAnnouncement(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const announcement = await getAnnouncementConfig(env.DB);
  return jsonResponse({ ok: true, announcement });
}

async function handlePutAnnouncement(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{
    enabled?: unknown;
    title?: unknown;
    publishedAt?: unknown;
    content?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  if (typeof parsed.data.enabled !== "boolean") {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "请明确指定是否启用公告展示");
  }
  if (typeof parsed.data.title !== "string") {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "公告标题格式不正确");
  }
  if (typeof parsed.data.content !== "string") {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "公告正文格式不正确");
  }

  const enabled = parsed.data.enabled;
  const title = parsed.data.title.trim();
  const content = parsed.data.content.replace(/\r\n/g, "\n").trim();
  const rawPublishedAt =
    parsed.data.publishedAt === undefined || parsed.data.publishedAt === null
      ? ""
      : String(parsed.data.publishedAt).trim();

  if (title.length > 120) {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "公告标题长度不能超过 120 个字符");
  }
  if (content.length > 10000) {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "公告正文长度不能超过 10000 个字符");
  }
  if (rawPublishedAt.length > 32) {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "发布日期长度不能超过 32 个字符");
  }
  if (enabled && (!title || !content)) {
    return errorResponse(400, "INVALID_ANNOUNCEMENT", "启用公告展示时，公告标题和公告正文不能为空");
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const announcement: AnnouncementConfig = {
    enabled,
    title,
    publishedAt: rawPublishedAt || formatUtc8Date(nowMs),
    updatedAt: formatUtc8DateTime(nowMs),
    content,
  };

  await env.DB.prepare(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(ANNOUNCEMENT_SETTING_KEY, JSON.stringify(announcement), nowIso)
    .run();

  return jsonResponse({ ok: true, announcement });
}

async function handleGetUpdateAnnouncement(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const updateAnnouncement = await getUpdateAnnouncementConfig(env.DB);
  return jsonResponse({ ok: true, updateAnnouncement });
}

async function handlePutUpdateAnnouncement(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{
    enabled?: unknown;
    version?: unknown;
    title?: unknown;
    publishedAt?: unknown;
    content?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  if (typeof parsed.data.enabled !== "boolean") {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "请明确指定是否启用软件更新日志");
  }
  if (
    parsed.data.version !== undefined &&
    parsed.data.version !== null &&
    typeof parsed.data.version !== "string"
  ) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "版本号格式不正确，请输入如 0.3.2 或 v0.3.2 格式");
  }
  if (
    parsed.data.title !== undefined &&
    parsed.data.title !== null &&
    typeof parsed.data.title !== "string"
  ) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "更新标题格式不正确");
  }
  if (
    parsed.data.publishedAt !== undefined &&
    parsed.data.publishedAt !== null &&
    typeof parsed.data.publishedAt !== "string"
  ) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "发布日期格式不正确");
  }
  if (typeof parsed.data.content !== "string") {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "更新日志正文格式不正确");
  }

  const enabled = parsed.data.enabled;
  const version =
    parsed.data.version === undefined || parsed.data.version === null
      ? ""
      : normalizeVersionInput(parsed.data.version);
  const title =
    parsed.data.title === undefined || parsed.data.title === null
      ? ""
      : parsed.data.title.trim();
  const rawPublishedAt =
    parsed.data.publishedAt === undefined || parsed.data.publishedAt === null
      ? ""
      : parsed.data.publishedAt.trim();
  const content = parsed.data.content.replace(/\r\n/g, "\n").trim();

  if (version && (version.length > 32 || !isValidSemverVersion(version))) {
    return errorResponse(
      400,
      "INVALID_UPDATE_ANNOUNCEMENT",
      "版本号格式不正确，请输入如 0.3.2 或 v0.3.2 格式",
    );
  }
  if (title.length > 120) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "更新标题长度不能超过 120 个字符");
  }
  if (rawPublishedAt.length > 32) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "发布日期长度不能超过 32 个字符");
  }
  if (content.length > 10000) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "更新日志正文长度不能超过 10000 个字符");
  }
  if (enabled && !content) {
    return errorResponse(400, "INVALID_UPDATE_ANNOUNCEMENT", "启用软件更新日志时，更新日志正文不能为空");
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const releaseNotes = parseUpdateReleaseNotes(content);
  const updateAnnouncement: UpdateAnnouncementConfig = {
    enabled,
    version,
    title,
    publishedAt: rawPublishedAt || (enabled ? formatUtc8Date(nowMs) : ""),
    updatedAt: formatUtc8DateTime(nowMs),
    content,
    releaseNotes,
  };

  await env.DB.prepare(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(UPDATE_ANNOUNCEMENT_SETTING_KEY, JSON.stringify(updateAnnouncement), nowIso)
    .run();

  return jsonResponse({ ok: true, updateAnnouncement });
}

async function handleListOfflineGrants(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const q = (url.searchParams.get("q") || "").trim();
  const status = (url.searchParams.get("status") || "").trim();
  const page = parsePageParam(url.searchParams.get("page"), 1, 1, 10000);
  const pageSize = parsePageParam(url.searchParams.get("pageSize"), 50, 1, 200);
  const offset = (page - 1) * pageSize;

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (status && VALID_OFFLINE_GRANT_STATUSES.has(status as OfflineGrantStatus)) {
    whereClauses.push("status = ?");
    params.push(status);
  }
  if (q) {
    const likePattern = `%${q}%`;
    const normalizedQ = normalizeMachineCode(q);
    if (normalizedQ && normalizedQ !== q.toUpperCase()) {
      whereClauses.push("(machine_code LIKE ? OR machine_code LIKE ? OR note LIKE ?)");
      params.push(likePattern, `%${normalizedQ}%`, likePattern);
    } else {
      whereClauses.push("(machine_code LIKE ? OR note LIKE ?)");
      params.push(likePattern, likePattern);
    }
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM offline_grants ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const rows = await env.DB.prepare(
    `SELECT id, machine_code, note, status, claimed_at, created_at, updated_at
     FROM offline_grants
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...params, pageSize, offset)
    .all<OfflineGrantRow>();

  return jsonResponse({
    ok: true,
    items: (rows.results || []).map(toPublicOfflineGrant),
    total: Number(countRow?.total) || 0,
    page,
    pageSize,
  });
}

async function handleCreateOfflineGrant(request: Request, env: Env): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody<{ machineCode?: unknown; note?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  if (!isValidMachineCode(parsed.data.machineCode)) {
    return errorResponse(400, "INVALID_MACHINE_CODE", "机器码格式不正确，应为 32 位十六进制字符");
  }

  const normalizedMachineCode = normalizeMachineCode(String(parsed.data.machineCode));
  const note = String(parsed.data.note || "").trim().slice(0, 200);

  const [legacyClaim, existing] = await Promise.all([
    env.DB.prepare("SELECT id FROM legacy_claims WHERE machine_code = ? LIMIT 1")
      .bind(normalizedMachineCode)
      .first<{ id: string }>(),
    env.DB.prepare(
      `SELECT id, machine_code, note, status, claimed_at, created_at, updated_at
       FROM offline_grants WHERE machine_code = ? LIMIT 1`,
    )
      .bind(normalizedMachineCode)
      .first<OfflineGrantRow>(),
  ]);

  if (legacyClaim) {
    return errorResponse(
      409,
      "ALREADY_MIGRATED",
      "该机器码已升级迁移为云端账号，无法再下发离线永久授权",
    );
  }

  const nowIso = new Date().toISOString();

  if (existing) {
    if (existing.status === "migrated") {
      return errorResponse(
        409,
        "ALREADY_MIGRATED",
        "该机器码已升级迁移为云端账号，无法再下发离线永久授权",
      );
    }
    if (existing.status === "pending" || existing.status === "claimed") {
      return errorResponse(409, "ALREADY_GRANTED", "该机器码已存在有效的离线永久授权记录");
    }
    // Reactivate revoked grant back to pending
    await env.DB.prepare(
      `UPDATE offline_grants
       SET status = 'pending', note = ?, claimed_at = NULL, updated_at = ?
       WHERE id = ?`,
    )
      .bind(note, nowIso, existing.id)
      .run();

    const reactivated: OfflineGrantRow = {
      ...existing,
      status: "pending",
      note,
      claimed_at: null,
      updated_at: nowIso,
    };
    return jsonResponse({ ok: true, grant: toPublicOfflineGrant(reactivated) });
  }

  const grantId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO offline_grants (id, machine_code, note, status, claimed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', NULL, ?, ?)`,
  )
    .bind(grantId, normalizedMachineCode, note, nowIso, nowIso)
    .run();

  const created: OfflineGrantRow = {
    id: grantId,
    machine_code: normalizedMachineCode,
    note,
    status: "pending",
    claimed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
  return jsonResponse({ ok: true, grant: toPublicOfflineGrant(created) });
}

async function handleRevokeOfflineGrant(
  request: Request,
  env: Env,
  grantId: string,
): Promise<Response> {
  const auth = await requireAdminAuth(request, env);
  if (!auth.ok) return auth.response;

  const existing = await env.DB.prepare(
    `SELECT id, machine_code, note, status, claimed_at, created_at, updated_at
     FROM offline_grants WHERE id = ? LIMIT 1`,
  )
    .bind(grantId)
    .first<OfflineGrantRow>();

  if (!existing) {
    return errorResponse(404, "GRANT_NOT_FOUND", "未找到对应的离线授权记录");
  }
  if (existing.status === "migrated") {
    return errorResponse(409, "ALREADY_MIGRATED", "该授权已转为云端账号，无需撤销");
  }

  const nowIso = new Date().toISOString();
  await env.DB.prepare("UPDATE offline_grants SET status = 'revoked', updated_at = ? WHERE id = ?")
    .bind(nowIso, existing.id)
    .run();

  const updated: OfflineGrantRow = {
    ...existing,
    status: "revoked",
    updated_at: nowIso,
  };
  return jsonResponse({ ok: true, grant: toPublicOfflineGrant(updated) });
}

export async function handleAdminApi(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (pathname === "/api/admin/login" && method === "POST") {
    return handleAdminLogin(request, env);
  }
  if (pathname === "/api/admin/logout" && method === "POST") {
    return handleAdminLogout(request);
  }
  if (pathname === "/api/admin/me" && method === "GET") {
    return handleAdminMe(request, env);
  }
  if (pathname === "/api/admin/stats" && method === "GET") {
    return handleAdminStats(request, env);
  }
  if (pathname === "/api/admin/cards/generate" && method === "POST") {
    return handleGenerateCards(request, env);
  }
  if (pathname === "/api/admin/cards" && method === "GET") {
    return handleListCards(request, env, url);
  }
  if (pathname === "/api/admin/cards/revoke" && method === "POST") {
    return handleRevokeCards(request, env);
  }
  if (pathname === "/api/admin/users" && method === "GET") {
    return handleListUsers(request, env, url);
  }
  if (pathname === "/api/admin/settings" && method === "GET") {
    return handleGetSettings(request, env);
  }
  if (pathname === "/api/admin/settings" && method === "PATCH") {
    return handlePatchSettings(request, env);
  }
  if (pathname === "/api/admin/announcement" && method === "GET") {
    return handleGetAnnouncement(request, env);
  }
  if (pathname === "/api/admin/announcement" && method === "PUT") {
    return handlePutAnnouncement(request, env);
  }
  if (pathname === "/api/admin/update-announcement" && method === "GET") {
    return handleGetUpdateAnnouncement(request, env);
  }
  if (pathname === "/api/admin/update-announcement" && method === "PUT") {
    return handlePutUpdateAnnouncement(request, env);
  }
  if (pathname === "/api/admin/offline-grants" && method === "GET") {
    return handleListOfflineGrants(request, env, url);
  }
  if (pathname === "/api/admin/offline-grants" && method === "POST") {
    return handleCreateOfflineGrant(request, env);
  }
  if (pathname === "/api/admin/test-email" && method === "POST") {
    return handleTestEmail(request, env);
  }

  const grantRevokeMatch = pathname.match(/^\/api\/admin\/offline-grants\/([^/]+)\/revoke$/);
  if (grantRevokeMatch && method === "POST") {
    return handleRevokeOfflineGrant(request, env, decodeURIComponent(grantRevokeMatch[1]));
  }

  const userKickMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/kick$/);
  if (userKickMatch && method === "POST") {
    return handleKickUser(request, env, decodeURIComponent(userKickMatch[1]));
  }

  const userPatchMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (userPatchMatch && method === "PATCH") {
    return handlePatchUser(request, env, decodeURIComponent(userPatchMatch[1]));
  }

  return null;
}
