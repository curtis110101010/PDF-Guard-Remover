export type PlanType = "none" | "monthly" | "yearly" | "permanent";
export type CardPlanType = "monthly" | "yearly" | "permanent";
export type UserStatus = "active" | "banned";
export type CardStatus = "unused" | "used" | "revoked";
export type LegacyKeyType = "PDFGR1" | "PDFGR2" | "PLAIN1";
export type OfflineGrantStatus = "pending" | "claimed" | "migrated" | "revoked";

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  plan_type: PlanType;
  expires_at: string | null;
  max_online_devices: number;
  status: UserStatus;
  ban_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  user_id: string;
  device_id: string;
  device_name: string | null;
  token_hash: string;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export interface CardKeyRow {
  id: string;
  code: string;
  plan_type: CardPlanType;
  duration_days: number | null;
  batch_no: string;
  note: string | null;
  status: CardStatus;
  used_by_user_id: string | null;
  used_at: string | null;
  created_at: string;
}

export interface PasswordResetCodeRow {
  id: string;
  email: string;
  code_hash: string;
  attempts: number;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

export interface LegacyClaimRow {
  id: string;
  machine_code: string;
  user_id: string;
  key_type: LegacyKeyType;
  key_hash: string;
  claimed_at: string;
}

export interface PublicUser {
  id: string;
  email: string;
  planType: PlanType;
  activated: boolean;
  permanent: boolean;
  expiresAt: string | null;
  maxOnlineDevices: number;
  status: UserStatus;
}

export interface PublicSession {
  id: string;
  deviceId: string;
  deviceName: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface OfflineLeasePayload {
  v: 1;
  product: "pdf-guard-remover";
  userId: string;
  email: string;
  sessionId: string;
  deviceId: string;
  planType: PlanType;
  activated: boolean;
  permanent: boolean;
  expiresAt: string | null;
  maxOnlineDevices: number;
  issuedAt: string;
  graceUntil: string;
}

export interface AnnouncementConfig {
  enabled: boolean;
  title: string;
  publishedAt: string;
  updatedAt: string;
  content: string;
}

export interface UpdateAnnouncementConfig {
  enabled: boolean;
  version: string;
  title: string;
  publishedAt: string;
  updatedAt: string;
  content: string;
  releaseNotes: string[];
}

export interface OfflineGrantRow {
  id: string;
  machine_code: string;
  note: string;
  status: OfflineGrantStatus;
  claimed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicOfflineGrant {
  id: string;
  machineCode: string;
  note: string;
  status: OfflineGrantStatus;
  claimedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteOfflineLicensePayload {
  v: 2;
  product: "pdf-guard-remover";
  license: "permanent";
  machineCode: string;
  grantId: string;
  issuedAt: string;
}
