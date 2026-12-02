import { errorResponse } from "./helpers.js";

const MINUTE_MS = 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;
const SIXTY_MINUTES_MS = 60 * MINUTE_MS;

export interface LoginRateLimitRow {
  scope: string;
  failures: number;
  first_failure_at: string;
  locked_until: string | null;
  updated_at: string;
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp.slice(0, 64);
  const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (xff) return xff.slice(0, 64);
  return "unknown";
}

export async function sleepRandomDelayMs(minMs: number, maxMs: number): Promise<void> {
  const span = Math.max(1, maxMs - minMs + 1);
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const delayMs = minMs + (buf[0] % span);
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

function formatWaitMinutes(lockedUntilMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((lockedUntilMs - nowMs) / MINUTE_MS));
}

async function getRateLimitRow(db: D1Database, scope: string): Promise<LoginRateLimitRow | null> {
  return db
    .prepare(
      `SELECT scope, failures, first_failure_at, locked_until, updated_at
       FROM login_rate_limits WHERE scope = ? LIMIT 1`,
    )
    .bind(scope)
    .first<LoginRateLimitRow>();
}

async function upsertRateLimitRow(
  db: D1Database,
  scope: string,
  failures: number,
  firstFailureAt: string,
  lockedUntil: string | null,
  updatedAt: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO login_rate_limits (scope, failures, first_failure_at, locked_until, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         failures = excluded.failures,
         first_failure_at = excluded.first_failure_at,
         locked_until = excluded.locked_until,
         updated_at = excluded.updated_at`,
    )
    .bind(scope, failures, firstFailureAt, lockedUntil, updatedAt)
    .run();
}

export async function clearRateLimitScope(db: D1Database, scope: string): Promise<void> {
  await db.prepare("DELETE FROM login_rate_limits WHERE scope = ?").bind(scope).run();
}

export async function checkAdminLoginLock(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ locked: false; globalUnderAttack: boolean } | { locked: true; response: Response }> {
  const ipScope = `admin_ip:${ip}`;
  const globalScope = "admin_global";

  const [ipRow, globalRow] = await Promise.all([
    getRateLimitRow(db, ipScope),
    getRateLimitRow(db, globalScope),
  ]);

  if (ipRow?.locked_until) {
    const lockedMs = Date.parse(ipRow.locked_until);
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      const minutes = formatWaitMinutes(lockedMs, nowMs);
      return {
        locked: true,
        response: errorResponse(
          429,
          "ADMIN_LOGIN_LOCKED",
          `后台登录失败次数过多，已触发安全锁定，请约 ${minutes} 分钟后再试`,
        ),
      };
    }
  }

  const globalFirstMs = globalRow ? Date.parse(globalRow.first_failure_at) : Number.NaN;
  const globalFailures = globalRow ? Number(globalRow.failures) || 0 : 0;
  const globalUnderAttack =
    Number.isFinite(globalFirstMs) &&
    nowMs - globalFirstMs <= FIFTEEN_MINUTES_MS &&
    globalFailures >= 20;

  return { locked: false, globalUnderAttack };
}

export async function recordAdminLoginFailure(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ lockedUntilMs: number | null; globalThrottled: boolean }> {
  const nowIso = new Date(nowMs).toISOString();
  const ipScope = `admin_ip:${ip}`;
  const globalScope = "admin_global";

  const [ipRow, globalRow] = await Promise.all([
    getRateLimitRow(db, ipScope),
    getRateLimitRow(db, globalScope),
  ]);

  // 1. Global tracking: 20 failures within 15 min across all IPs signals distributed attack
  // Never globally lock out clean IPs supplying the valid password (prevents self-DoS).
  let globalFirstMs = globalRow ? Date.parse(globalRow.first_failure_at) : Number.NaN;
  let globalFailures = globalRow ? Number(globalRow.failures) || 0 : 0;
  if (!Number.isFinite(globalFirstMs) || nowMs - globalFirstMs > FIFTEEN_MINUTES_MS) {
    globalFirstMs = nowMs;
    globalFailures = 0;
  }
  globalFailures += 1;
  const globalThrottled = globalFailures >= 20;

  // 2. Per-IP tracking: 5 failures within 15 min -> lock 15 min; 10 failures within 60 min -> lock 60 min
  // Under active distributed attack, lock offending IPs after 2 failures.
  let ipFirstMs = ipRow ? Date.parse(ipRow.first_failure_at) : Number.NaN;
  let ipFailures = ipRow ? Number(ipRow.failures) || 0 : 0;
  if (!Number.isFinite(ipFirstMs) || nowMs - ipFirstMs > SIXTY_MINUTES_MS) {
    ipFirstMs = nowMs;
    ipFailures = 0;
  }
  ipFailures += 1;

  let ipLockedUntilMs: number | null = null;
  if (ipFailures >= 10) {
    ipLockedUntilMs = nowMs + SIXTY_MINUTES_MS;
  } else if (ipFailures >= 5 && nowMs - ipFirstMs <= FIFTEEN_MINUTES_MS) {
    ipLockedUntilMs = nowMs + FIFTEEN_MINUTES_MS;
  } else if (globalThrottled && ipFailures >= 2) {
    ipLockedUntilMs = nowMs + FIFTEEN_MINUTES_MS;
  }

  await Promise.all([
    upsertRateLimitRow(
      db,
      ipScope,
      ipFailures,
      new Date(ipFirstMs).toISOString(),
      ipLockedUntilMs ? new Date(ipLockedUntilMs).toISOString() : null,
      nowIso,
    ),
    upsertRateLimitRow(
      db,
      globalScope,
      globalFailures,
      new Date(globalFirstMs).toISOString(),
      null,
      nowIso,
    ),
  ]);

  return { lockedUntilMs: ipLockedUntilMs, globalThrottled };
}

export async function checkUserLoginLock(
  db: D1Database,
  ip: string,
  email: string,
  nowMs = Date.now(),
): Promise<{ locked: false } | { locked: true; response: Response }> {
  const scope = `user_login:${ip}:${email}`;
  const row = await getRateLimitRow(db, scope);
  if (row?.locked_until) {
    const lockedMs = Date.parse(row.locked_until);
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      const minutes = formatWaitMinutes(lockedMs, nowMs);
      return {
        locked: true,
        response: errorResponse(
          429,
          "LOGIN_RATE_LIMITED",
          `登录失败次数过多，请约 ${minutes} 分钟后再试`,
        ),
      };
    }
  }
  return { locked: false };
}

export async function recordUserLoginFailure(
  db: D1Database,
  ip: string,
  email: string,
  nowMs = Date.now(),
): Promise<{ lockedUntilMs: number | null }> {
  const nowIso = new Date(nowMs).toISOString();
  const scope = `user_login:${ip}:${email}`;
  const row = await getRateLimitRow(db, scope);

  let firstMs = row ? Date.parse(row.first_failure_at) : Number.NaN;
  let failures = row ? Number(row.failures) || 0 : 0;
  if (!Number.isFinite(firstMs) || nowMs - firstMs > FIFTEEN_MINUTES_MS) {
    firstMs = nowMs;
    failures = 0;
  }
  failures += 1;

  const lockedUntilMs = failures >= 10 ? nowMs + FIFTEEN_MINUTES_MS : null;

  await upsertRateLimitRow(
    db,
    scope,
    failures,
    new Date(firstMs).toISOString(),
    lockedUntilMs ? new Date(lockedUntilMs).toISOString() : null,
    nowIso,
  );

  return { lockedUntilMs };
}
export async function checkRedeemCardLock(
  db: D1Database,
  userId: string,
  ip: string,
  nowMs = Date.now(),
): Promise<{ locked: false } | { locked: true; response: Response }> {
  const userScope = `redeem_user:${userId}`;
  const ipScope = `redeem_ip:${ip}`;

  const [userRow, ipRow] = await Promise.all([
    getRateLimitRow(db, userScope),
    getRateLimitRow(db, ipScope),
  ]);

  let maxLockedUntilMs = 0;
  for (const row of [userRow, ipRow]) {
    if (!row?.locked_until) continue;
    const lockedMs = Date.parse(row.locked_until);
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      maxLockedUntilMs = Math.max(maxLockedUntilMs, lockedMs);
    }
  }

  if (maxLockedUntilMs > nowMs) {
    const minutes = formatWaitMinutes(maxLockedUntilMs, nowMs);
    return {
      locked: true,
      response: errorResponse(
        429,
        "REDEEM_RATE_LIMITED",
        `卡密兑换失败次数过多，请约 ${minutes} 分钟后再试`,
      ),
    };
  }

  return { locked: false };
}

export async function recordRedeemCardFailure(
  db: D1Database,
  userId: string,
  ip: string,
  nowMs = Date.now(),
): Promise<{ lockedUntilMs: number | null }> {
  const nowIso = new Date(nowMs).toISOString();
  const userScope = `redeem_user:${userId}`;
  const ipScope = `redeem_ip:${ip}`;

  const [userRow, ipRow] = await Promise.all([
    getRateLimitRow(db, userScope),
    getRateLimitRow(db, ipScope),
  ]);

  const computeNext = (row: LoginRateLimitRow | null) => {
    let firstMs = row ? Date.parse(row.first_failure_at) : Number.NaN;
    let failures = row ? Number(row.failures) || 0 : 0;
    if (!Number.isFinite(firstMs) || nowMs - firstMs > FIFTEEN_MINUTES_MS) {
      firstMs = nowMs;
      failures = 0;
    }
    failures += 1;
    const lockedUntilMs = failures >= 10 ? nowMs + FIFTEEN_MINUTES_MS : null;
    return { firstMs, failures, lockedUntilMs };
  };

  const nextUser = computeNext(userRow);
  const nextIp = computeNext(ipRow);

  await Promise.all([
    upsertRateLimitRow(
      db,
      userScope,
      nextUser.failures,
      new Date(nextUser.firstMs).toISOString(),
      nextUser.lockedUntilMs ? new Date(nextUser.lockedUntilMs).toISOString() : null,
      nowIso,
    ),
    upsertRateLimitRow(
      db,
      ipScope,
      nextIp.failures,
      new Date(nextIp.firstMs).toISOString(),
      nextIp.lockedUntilMs ? new Date(nextIp.lockedUntilMs).toISOString() : null,
      nowIso,
    ),
  ]);

  const maxLocked =
    nextUser.lockedUntilMs || nextIp.lockedUntilMs
      ? Math.max(nextUser.lockedUntilMs || 0, nextIp.lockedUntilMs || 0)
      : null;

  return { lockedUntilMs: maxLocked };
}

export async function clearRedeemCardLocks(
  db: D1Database,
  userId: string,
  ip: string,
): Promise<void> {
  await Promise.all([
    clearRateLimitScope(db, `redeem_user:${userId}`),
    clearRateLimitScope(db, `redeem_ip:${ip}`),
  ]);
}

export async function checkRegisterIpLimit(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ locked: false } | { locked: true; response: Response }> {
  const scope = `register_ip:${ip}`;
  const row = await getRateLimitRow(db, scope);
  if (row?.locked_until) {
    const lockedMs = Date.parse(row.locked_until);
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      const minutes = formatWaitMinutes(lockedMs, nowMs);
      return {
        locked: true,
        response: errorResponse(
          429,
          "REGISTER_RATE_LIMITED",
          `当前网络注册过于频繁，请约 ${minutes} 分钟后再试`,
        ),
      };
    }
  }
  return { locked: false };
}

export async function recordRegisterIpAttempt(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ lockedUntilMs: number | null }> {
  const nowIso = new Date(nowMs).toISOString();
  const scope = `register_ip:${ip}`;
  const row = await getRateLimitRow(db, scope);

  let firstMs = row ? Date.parse(row.first_failure_at) : Number.NaN;
  let attempts = row ? Number(row.failures) || 0 : 0;
  if (!Number.isFinite(firstMs) || nowMs - firstMs > SIXTY_MINUTES_MS) {
    firstMs = nowMs;
    attempts = 0;
  }
  attempts += 1;

  const lockedUntilMs = attempts >= 5 ? nowMs + SIXTY_MINUTES_MS : null;

  await upsertRateLimitRow(
    db,
    scope,
    attempts,
    new Date(firstMs).toISOString(),
    lockedUntilMs ? new Date(lockedUntilMs).toISOString() : null,
    nowIso,
  );

  return { lockedUntilMs };
}
export async function checkResetCodeIpLimit(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ locked: false } | { locked: true; response: Response }> {
  const scope = `reset_code_ip:${ip}`;
  const row = await getRateLimitRow(db, scope);
  if (row?.locked_until) {
    const lockedMs = Date.parse(row.locked_until);
    if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
      const minutes = formatWaitMinutes(lockedMs, nowMs);
      return {
        locked: true,
        response: errorResponse(
          429,
          "RATE_LIMITED",
          `当前网络发送验证码过于频繁，请约 ${minutes} 分钟后再试`,
        ),
      };
    }
  }
  return { locked: false };
}

export async function recordResetCodeIpAttempt(
  db: D1Database,
  ip: string,
  nowMs = Date.now(),
): Promise<{ lockedUntilMs: number | null }> {
  const nowIso = new Date(nowMs).toISOString();
  const scope = `reset_code_ip:${ip}`;
  const row = await getRateLimitRow(db, scope);

  let firstMs = row ? Date.parse(row.first_failure_at) : Number.NaN;
  let attempts = row ? Number(row.failures) || 0 : 0;
  if (!Number.isFinite(firstMs) || nowMs - firstMs > SIXTY_MINUTES_MS) {
    firstMs = nowMs;
    attempts = 0;
  }
  attempts += 1;

  const lockedUntilMs = attempts >= 10 ? nowMs + SIXTY_MINUTES_MS : null;

  await upsertRateLimitRow(
    db,
    scope,
    attempts,
    new Date(firstMs).toISOString(),
    lockedUntilMs ? new Date(lockedUntilMs).toISOString() : null,
    nowIso,
  );

  return { lockedUntilMs };
}
