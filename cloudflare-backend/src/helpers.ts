import {
  PRODUCT_ID,
  sha256Hex,
  signOfflineLease,
  verifyAdminCookieToken,
} from "./crypto.js";
import type {
  AnnouncementConfig,
  OfflineLeasePayload,
  PublicSession,
  PublicUser,
  SessionRow,
  UpdateAnnouncementConfig,
  UserRow,
} from "./types.js";

export const ADMIN_COOKIE_NAME = "pdfg_admin_session";
export const OFFLINE_LEASE_GRACE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
): Response {
  return jsonResponse({ ok: false, code, error, ...(extra || {}) }, status);
}

export async function readJsonBody<T extends Record<string, unknown>>(
  request: Request,
  maxBytes = 65536,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const length = Number(contentLengthHeader);
    if (Number.isFinite(length) && length > maxBytes) {
      return {
        ok: false,
        response: errorResponse(413, "PAYLOAD_TOO_LARGE", "请求内容过大，请精简后重试"),
      };
    }
  }

  try {
    const raw = await request.text();
    if (raw.length > maxBytes) {
      return {
        ok: false,
        response: errorResponse(413, "PAYLOAD_TOO_LARGE", "请求内容过大，请精简后重试"),
      };
    }
    if (!raw.trim()) {
      return { ok: true, data: {} as T };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: errorResponse(400, "INVALID_JSON", "请求参数格式不正确"),
      };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_JSON", "请求数据不是有效的 JSON 格式"),
    };
  }
}

export function normalizeEmail(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  if (!email || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export function normalizeCardCode(value: unknown): string {
  const raw = String(value || "").trim().toUpperCase();
  const compact = raw.replace(/[\s-]+/g, "");
  if (/^[0-9A-Z]{20}$/.test(compact)) {
    return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}`;
  }
  // Backward compatibility for existing legacy 4-segment PDFG-XXXX-XXXX-XXXX cards
  if (/^PDFG[0-9A-Z]{12}$/.test(compact)) {
    return `PDFG-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
  }
  return raw.replace(/\s+/g, "");
}

export function isValidCardCodeFormat(code: string): boolean {
  const isFiveSegment =
    /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){4}$/.test(
      code,
    );
  const isLegacyFourSegment =
    /^PDFG-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/.test(
      code,
    );
  return isFiveSegment || isLegacyFourSegment;
}

export function toPublicUser(row: UserRow, nowMs = Date.now()): PublicUser {
  const permanent = row.plan_type === "permanent";
  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : Number.NaN;
  const activated =
    row.status === "active" &&
    (permanent || (Number.isFinite(expiresMs) && expiresMs > nowMs));
  return {
    id: row.id,
    email: row.email,
    planType: row.plan_type,
    activated,
    permanent,
    expiresAt: permanent ? null : row.expires_at,
    maxOnlineDevices: row.max_online_devices,
    status: row.status,
  };
}

export function toPublicSession(row: SessionRow): PublicSession {
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function computeExtendedExpiry(
  currentExpiresAt: string | null,
  durationDays: number,
  nowMs: number,
): string {
  const currentMs = currentExpiresAt ? Date.parse(currentExpiresAt) : Number.NaN;
  const baseMs = Number.isFinite(currentMs) && currentMs > nowMs ? currentMs : nowMs;
  return new Date(baseMs + durationDays * DAY_MS).toISOString();
}

export async function buildAndSignOfflineLease(
  user: UserRow,
  session: SessionRow,
  env: Env,
  nowMs = Date.now(),
): Promise<string> {
  const privateKeyPem = String(env.LEASE_SIGNING_PRIVATE_KEY || "").trim();
  if (!privateKeyPem) {
    throw new Error("LEASE_SIGNING_PRIVATE_KEY is not configured");
  }
  const publicUser = toPublicUser(user, nowMs);
  const issuedAt = new Date(nowMs).toISOString();
  const graceUntil = new Date(nowMs + OFFLINE_LEASE_GRACE_MS).toISOString();
  const payload: OfflineLeasePayload = {
    v: 1,
    product: PRODUCT_ID,
    userId: publicUser.id,
    email: publicUser.email,
    sessionId: session.id,
    deviceId: session.device_id,
    planType: publicUser.planType,
    activated: publicUser.activated,
    permanent: publicUser.permanent,
    expiresAt: publicUser.expiresAt,
    maxOnlineDevices: publicUser.maxOnlineDevices,
    issuedAt,
    graceUntil,
  };
  return signOfflineLease(payload, privateKeyPem);
}

export function getBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

export interface AuthenticatedSession {
  user: UserRow;
  session: SessionRow;
}

export async function authenticateSession(
  request: Request,
  env: Env,
  options?: { expectedDeviceId?: string },
): Promise<{ ok: true; auth: AuthenticatedSession } | { ok: false; response: Response }> {
  const token = getBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: errorResponse(401, "SESSION_EXPIRED", "登录状态已失效，请重新登录"),
    };
  }

  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    `SELECT id, user_id, device_id, device_name, token_hash, created_at, last_seen_at, revoked_at, revoked_reason
     FROM sessions WHERE token_hash = ? LIMIT 1`,
  )
    .bind(tokenHash)
    .first<SessionRow>();

  if (!session) {
    return {
      ok: false,
      response: errorResponse(401, "SESSION_EXPIRED", "登录状态已失效，请重新登录"),
    };
  }

  const user = await env.DB.prepare(
    `SELECT id, email, password_hash, plan_type, expires_at, max_online_devices, status, ban_reason, created_at, updated_at
     FROM users WHERE id = ? LIMIT 1`,
  )
    .bind(session.user_id)
    .first<UserRow>();

  if (!user) {
    return {
      ok: false,
      response: errorResponse(401, "SESSION_EXPIRED", "登录状态已失效，请重新登录"),
    };
  }

  if (user.status === "banned" || session.revoked_reason === "user_banned") {
    return {
      ok: false,
      response: errorResponse(403, "USER_BANNED", "该账号已被停用，请联系客服"),
    };
  }

  if (session.revoked_at) {
    if (session.revoked_reason === "kicked_by_new_login") {
      return {
        ok: false,
        response: errorResponse(401, "SESSION_KICKED", "您的账号已在其他设备登录，当前设备已下线"),
      };
    }
    return {
      ok: false,
      response: errorResponse(401, "SESSION_EXPIRED", "登录状态已失效，请重新登录"),
    };
  }

  if (options?.expectedDeviceId && session.device_id !== options.expectedDeviceId) {
    return {
      ok: false,
      response: errorResponse(401, "SESSION_EXPIRED", "设备登录状态校验失败，请重新登录"),
    };
  }

  return { ok: true, auth: { user, session } };
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

export function isSecureRequest(request: Request): boolean {
  try {
    const url = new URL(request.url);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

export function getAdminSessionSecret(env: Env): string {
  return String(env.ADMIN_SESSION_SECRET || env.ADMIN_PASSWORD || "").trim();
}

export async function requireAdminAuth(
  request: Request,
  env: Env,
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const secret = getAdminSessionSecret(env);
  if (!secret) {
    return {
      ok: false,
      response: errorResponse(503, "ADMIN_NOT_CONFIGURED", "后台管理员密钥尚未配置，请先在环境变量中设置"),
    };
  }
  const cookies = parseCookies(request.headers.get("Cookie"));
  const token = cookies[ADMIN_COOKIE_NAME];
  if (!token) {
    return {
      ok: false,
      response: errorResponse(401, "ADMIN_UNAUTHORIZED", "请先登录管理后台"),
    };
  }
  const valid = await verifyAdminCookieToken(token, secret);
  if (!valid) {
    return {
      ok: false,
      response: errorResponse(401, "ADMIN_UNAUTHORIZED", "后台登录已过期，请重新登录"),
    };
  }
  return { ok: true };
}

export async function getSystemSetting(
  db: D1Database,
  key: string,
  defaultValue: string,
): Promise<string> {
  const row = await db
    .prepare("SELECT value FROM system_settings WHERE key = ? LIMIT 1")
    .bind(key)
    .first<{ value: string }>();
  return row ? row.value : defaultValue;
}

export const ANNOUNCEMENT_SETTING_KEY = "announcement_config";
export const UPDATE_ANNOUNCEMENT_SETTING_KEY = "update_announcement_config";

export const DEFAULT_ANNOUNCEMENT: AnnouncementConfig = {
  enabled: true,
  title: "软件使用须知与更新公告",
  publishedAt: "2026-08-28",
  updatedAt: "2026-08-28",
  content:
    "1. 欢迎使用 PDF Guard Remover（PDF 批量解锁与清理工具）！\n2. 本软件支持批量去权限锁、去浮水印/盖章、清理批注与页眉页脚。\n3. 请确保处理前已备份好重要文档，避免误操作导致源文件覆盖。\n4. 如遇到处理异常或新类型水印无法清除，欢迎前往 GitCode 仓库或群内反馈。\n5. 祝您使用愉快！",
};

export const DEFAULT_UPDATE_ANNOUNCEMENT: UpdateAnnouncementConfig = {
  enabled: false,
  version: "",
  title: "",
  publishedAt: "",
  updatedAt: "",
  content: "",
  releaseNotes: [],
};

export function normalizeVersionInput(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^v/i, "");
}

export function isValidSemverVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);
}

export function parseUpdateReleaseNotes(content: string): string[] {
  return String(content || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim().replace(/^(?:\d+[.、)）]|[-*•·])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 30);
}

export function formatUtc8Date(nowMs = Date.now()): string {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatUtc8DateTime(nowMs = Date.now()): string {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export async function getAnnouncementConfig(db: D1Database): Promise<AnnouncementConfig> {
  const raw = await getSystemSetting(db, ANNOUNCEMENT_SETTING_KEY, "");
  if (!raw) {
    return { ...DEFAULT_ANNOUNCEMENT };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AnnouncementConfig>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      title: typeof parsed.title === "string" ? parsed.title : DEFAULT_ANNOUNCEMENT.title,
      publishedAt:
        typeof parsed.publishedAt === "string"
          ? parsed.publishedAt
          : DEFAULT_ANNOUNCEMENT.publishedAt,
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : DEFAULT_ANNOUNCEMENT.updatedAt,
      content: typeof parsed.content === "string" ? parsed.content : DEFAULT_ANNOUNCEMENT.content,
    };
  } catch {
    return { ...DEFAULT_ANNOUNCEMENT };
  }
}

export async function getUpdateAnnouncementConfig(
  db: D1Database,
): Promise<UpdateAnnouncementConfig> {
  const raw = await getSystemSetting(db, UPDATE_ANNOUNCEMENT_SETTING_KEY, "");
  if (!raw) {
    return { ...DEFAULT_UPDATE_ANNOUNCEMENT, releaseNotes: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<UpdateAnnouncementConfig>;
    const content = typeof parsed.content === "string" ? parsed.content : "";
    const releaseNotes = Array.isArray(parsed.releaseNotes)
      ? parsed.releaseNotes
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 30)
      : parseUpdateReleaseNotes(content);
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      version: typeof parsed.version === "string" ? normalizeVersionInput(parsed.version) : "",
      title: typeof parsed.title === "string" ? parsed.title : "",
      publishedAt: typeof parsed.publishedAt === "string" ? parsed.publishedAt : "",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      content,
      releaseNotes,
    };
  } catch {
    return { ...DEFAULT_UPDATE_ANNOUNCEMENT, releaseNotes: [] };
  }
}

export async function sendResendEmail(
  env: Env,
  params: { to: string; subject: string; html: string; text: string },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const apiKey = String(env.RESEND_API_KEY || "").trim();
  const from = String(env.RESEND_FROM_EMAIL || "").trim() || "noreply@example.com";
  if (!apiKey) {
    return { ok: false, error: "邮件发件服务尚未配置 API Key" };
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text,
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error(
        JSON.stringify({
          message: "resend email failed",
          status: response.status,
          detail: detail.slice(0, 400),
        }),
      );
      return { ok: false, error: "邮件服务返回发送失败，请检查发件域名与密钥配置" };
    }

    const data = (await response.json().catch(() => ({}))) as { id?: string };
    return { ok: true, id: data.id || "" };
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "resend network error",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { ok: false, error: "连接邮件发送服务超时或失败，请稍后重试" };
  }
}
