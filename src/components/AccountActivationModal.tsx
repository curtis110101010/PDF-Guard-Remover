import React, { useEffect, useRef, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Modal,
  Paper,
  PasswordInput,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  ThemeIcon,
} from "@mantine/core";
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldCheck,
  UserPlus,
} from "lucide-react";

export interface AccountActivationModalProps {
  opened: boolean;
  onClose: () => void;
  activationState: ActivationState | null;
  api: Window["pdfTool"];
  onActivationStateUpdate: (state: ActivationState) => void;
  onActivatedSuccess?: (info: { title: string; subtitle: string }) => void;
  sessionNotice?: SessionEvent | null;
  onDismissSessionNotice?: () => void;
}

type AuthTab = "login" | "register" | "reset";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function normalizeCardCode(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

function getPlanBadgeInfo(user: CloudUserInfo): { label: string; color: string } {
  if (user.permanent || user.planType === "permanent") {
    return { label: "永久激活", color: "teal" };
  }
  if (user.activated && user.planType === "yearly") {
    return { label: "年卡会员", color: "teal" };
  }
  if (user.activated && user.planType === "monthly") {
    return { label: "月卡会员", color: "teal" };
  }
  if (user.activated) {
    return { label: "已激活", color: "teal" };
  }
  return { label: "未激活", color: "gray" };
}

function getExpiryDisplay(user: CloudUserInfo): { text: string; dimmed?: boolean; expired?: boolean } {
  if (user.permanent || user.planType === "permanent") {
    return { text: "永久有效" };
  }
  const formatted = formatDateTime(user.expiresAt);
  if (!formatted) {
    return { text: "尚未激活", dimmed: true };
  }
  const ts = Date.parse(user.expiresAt || "");
  if (!user.activated && !Number.isNaN(ts) && ts <= Date.now()) {
    return { text: `已于 ${formatted} 到期`, expired: true };
  }
  return { text: formatted };
}

function getSessionNoticeTitle(type: SessionEvent["type"]): string {
  if (type === "SESSION_KICKED") return "账号已在其他设备登录";
  if (type === "USER_BANNED") return "账号状态受限";
  return "登录状态已失效";
}

function getRedeemErrorFallback(code?: string): string {
  switch (code) {
    case "INVALID_CARD_KEY":
      return "卡密格式无效或不存在，请核对后重新输入";
    case "CARD_KEY_USED":
      return "该卡密已被使用，无法重复兑换";
    case "CARD_KEY_REVOKED":
      return "该卡密已作废，请联系客服核实";
    case "ALREADY_PERMANENT":
      return "当前账号已是永久激活，无需重复兑换时长卡密，该卡密未被消耗";
    default:
      return "卡密兑换失败，请检查卡密或网络后重试";
  }
}

export function AccountActivationModal({
  opened,
  onClose,
  activationState,
  api,
  onActivationStateUpdate,
  onActivatedSuccess,
  sessionNotice,
  onDismissSessionNotice,
}: AccountActivationModalProps) {
  const [authTab, setAuthTab] = useState<AuthTab>("login");
  const [legacyAuthView, setLegacyAuthView] = useState(false);

  // Login form
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  // Register form
  const [regEmail, setRegEmail] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirmPassword, setRegConfirmPassword] = useState("");

  // Reset password form
  const [resetEmail, setResetEmail] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [resetConfirmPassword, setResetConfirmPassword] = useState("");
  const [resetCooldown, setResetCooldown] = useState(0);
  const [sendingCode, setSendingCode] = useState(false);

  // Shared auth form feedback
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authNotice, setAuthNotice] = useState("");

  // Logged-in actions
  const [cardCode, setCardCode] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState("");
  const [redeemSuccess, setRedeemSuccess] = useState("");

  const [legacyConfirmOpen, setLegacyConfirmOpen] = useState(false);
  const [migratingLegacy, setMigratingLegacy] = useState(false);
  const [legacyError, setLegacyError] = useState("");
  const [legacySuccess, setLegacySuccess] = useState("");

  const [loggingOut, setLoggingOut] = useState(false);
  const [refreshingState, setRefreshingState] = useState(false);
  const [accountNotice, setAccountNotice] = useState("");

  // Device machine code & remote offline grant refresh
  const [machineCodeCopied, setMachineCodeCopied] = useState(false);
  const [refreshingGrant, setRefreshingGrant] = useState(false);
  const [remoteGrantNotice, setRemoteGrantNotice] = useState<{
    message: string;
    tone: "success" | "info" | "error";
  } | null>(null);
  const autoRefreshTriggeredRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const isBusy =
    authSubmitting ||
    sendingCode ||
    redeeming ||
    migratingLegacy ||
    loggingOut ||
    refreshingState ||
    refreshingGrant;

  // Reset ephemeral views when modal opens
  useEffect(() => {
    if (!opened) {
      autoRefreshTriggeredRef.current = false;
      return;
    }
    setLegacyAuthView(false);
    setAuthError("");
    setAuthNotice("");
    setRedeemError("");
    setRedeemSuccess("");
    setLegacyError("");
    setLegacySuccess("");
    setLegacyConfirmOpen(false);
    setAccountNotice("");
    setRemoteGrantNotice(null);
    setMachineCodeCopied(false);
  }, [opened]);

  // Cleanup clipboard feedback timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Quietly refresh once on modal open when no local offline permanent license exists yet
  useEffect(() => {
    if (!opened || !activationState || activationState.hasLegacyLicense || activationState.blacklisted) {
      return undefined;
    }
    if (autoRefreshTriggeredRef.current) return undefined;
    autoRefreshTriggeredRef.current = true;

    let cancelled = false;
    const prevHasLegacy = Boolean(activationState.hasLegacyLicense);
    const prevActivated = Boolean(activationState.activated);
    void api
      .authRefreshState()
      .then((nextState) => {
        if (cancelled || !nextState) return;
        onActivationStateUpdate(nextState);
        if (!prevHasLegacy && nextState.hasLegacyLicense) {
          setLegacyAuthView(false);
          setRemoteGrantNotice({
            tone: "success",
            message: "已检测到远程下发的离线永久激活授权，当前设备已永久激活",
          });
          if (!prevActivated && nextState.activated) {
            onActivatedSuccess?.({
              title: "离线永久激活完成",
              subtitle: "已检测到远程下发的离线永久激活授权 · 全部功能已解锁",
            });
          }
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [opened, activationState, api, onActivationStateUpdate]);

  // Countdown timer for password reset code
  useEffect(() => {
    if (resetCooldown <= 0) return undefined;
    const timer = window.setInterval(() => {
      setResetCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resetCooldown]);

  const handleTabChange = (nextTab: string) => {
    if (authSubmitting || sendingCode) return;
    const tab = nextTab as AuthTab;
    setAuthTab(tab);
    setAuthError("");
    setAuthNotice("");
    if (tab === "reset" && !resetEmail && loginEmail.trim()) {
      setResetEmail(loginEmail.trim());
    }
  };

  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (authSubmitting) return;
    const email = loginEmail.trim();
    if (!EMAIL_PATTERN.test(email)) {
      setAuthError("请输入有效的邮箱地址");
      return;
    }
    if (!loginPassword) {
      setAuthError("请输入登录密码");
      return;
    }
    setAuthSubmitting(true);
    setAuthError("");
    setAuthNotice("");
    try {
      const res = await api.authLogin(email, loginPassword);
      if (res.state) {
        onActivationStateUpdate(res.state);
      }
      if (res.ok) {
        setLoginPassword("");
        setLegacyAuthView(false);
        onDismissSessionNotice?.();
        if (res.kickedCount && res.kickedCount > 0) {
          setAccountNotice(`登录成功，已自动下线 ${res.kickedCount} 台其他设备`);
        } else {
          setAccountNotice("");
        }
      } else {
        setAuthError(res.error || "登录失败，请检查邮箱和密码后重试");
      }
    } catch {
      setAuthError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleRegister = async (event: React.FormEvent) => {
    event.preventDefault();
    if (authSubmitting) return;
    const email = regEmail.trim();
    if (!EMAIL_PATTERN.test(email)) {
      setAuthError("请输入有效的邮箱地址");
      return;
    }
    if (regPassword.length < 6) {
      setAuthError("密码长度至少为 6 位");
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setAuthError("两次输入的密码不一致");
      return;
    }
    setAuthSubmitting(true);
    setAuthError("");
    setAuthNotice("");
    try {
      const res = await api.authRegister(email, regPassword);
      if (res.state) {
        onActivationStateUpdate(res.state);
      }
      if (res.ok) {
        setRegPassword("");
        setRegConfirmPassword("");
        setLegacyAuthView(false);
        onDismissSessionNotice?.();
        setAccountNotice("账号注册成功并已自动登录");
      } else {
        setAuthError(res.error || "注册失败，请稍后重试");
      }
    } catch {
      setAuthError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleSendResetCode = async () => {
    if (sendingCode || resetCooldown > 0) return;
    const email = resetEmail.trim();
    if (!EMAIL_PATTERN.test(email)) {
      setAuthError("请先输入有效的注册邮箱");
      return;
    }
    setSendingCode(true);
    setAuthError("");
    setAuthNotice("");
    try {
      const res = await api.authSendResetCode(email);
      if (res.ok) {
        setResetCooldown(60);
        setAuthNotice("如果该邮箱已注册，验证码已发送至邮箱，请在 10 分钟内查收并输入");
      } else {
        setAuthError(res.error || "验证码发送失败，请稍后重试");
      }
    } catch {
      setAuthError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setSendingCode(false);
    }
  };

  const handleResetPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (authSubmitting) return;
    const email = resetEmail.trim();
    const code = resetCode.trim();
    if (!EMAIL_PATTERN.test(email)) {
      setAuthError("请输入有效的注册邮箱");
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setAuthError("请输入 6 位数字邮箱验证码");
      return;
    }
    if (resetNewPassword.length < 6) {
      setAuthError("新密码长度至少为 6 位");
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setAuthError("两次输入的新密码不一致");
      return;
    }
    setAuthSubmitting(true);
    setAuthError("");
    setAuthNotice("");
    try {
      const res = await api.authResetPassword(email, code, resetNewPassword);
      if (res.ok) {
        setLoginEmail(email);
        setLoginPassword("");
        setResetCode("");
        setResetNewPassword("");
        setResetConfirmPassword("");
        setAuthTab("login");
        setAuthNotice("密码已重置，请使用新密码登录");
      } else {
        setAuthError(res.error || "密码重置失败，请核对验证码后重试");
      }
    } catch {
      setAuthError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setRedeemError("");
    setRedeemSuccess("");
    setLegacyError("");
    setLegacySuccess("");
    setAccountNotice("");
    try {
      const res = await api.authLogout();
      if (res.state) {
        onActivationStateUpdate(res.state);
      }
      setLegacyConfirmOpen(false);
      setLegacyAuthView(false);
    } catch {
      setAccountNotice("退出登录时发生网络异常，已尝试清理本地会话");
    } finally {
      setLoggingOut(false);
    }
  };

  const handleRefreshState = async () => {
    if (refreshingState) return;
    setRefreshingState(true);
    setAccountNotice("");
    try {
      const nextState = await api.authRefreshState();
      if (nextState) {
        onActivationStateUpdate(nextState);
        if (!nextState.networkVerificationRequired) {
          setAccountNotice("账号与会员状态已刷新");
        }
      }
    } catch {
      setAccountNotice("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setRefreshingState(false);
    }
  };

  const handleRedeemCard = async (event: React.FormEvent) => {
    event.preventDefault();
    if (redeeming) return;
    const normalized = normalizeCardCode(cardCode);
    if (!normalized) {
      setRedeemError("请输入需要兑换的卡密");
      return;
    }
    setRedeeming(true);
    setRedeemError("");
    setRedeemSuccess("");
    try {
      const res = await api.authRedeemCard(normalized);
      if (res.state) {
        onActivationStateUpdate(res.state);
      }
      if (res.ok) {
        setCardCode("");
        const planType = res.redeemed?.planType;
        const durationDays = res.redeemed?.durationDays;
        if (planType === "permanent") {
          setRedeemSuccess("兑换成功：当前账号已升级为永久激活，支持无限制批量导出。");
          onActivatedSuccess?.({
            title: "永久激活完成",
            subtitle: "云端账号已升级为永久激活 · 全部功能已解锁",
          });
        } else if (planType === "yearly") {
          const days = durationDays || 365;
          setRedeemSuccess(`兑换成功：已为当前账号增加 ${days} 天年卡有效期。`);
          onActivatedSuccess?.({
            title: "年卡激活完成",
            subtitle: `已增加 ${days} 天有效期 · 全部功能已解锁`,
          });
        } else if (planType === "monthly") {
          const days = durationDays || 30;
          setRedeemSuccess(`兑换成功：已为当前账号增加 ${days} 天月卡有效期。`);
          onActivatedSuccess?.({
            title: "月卡激活完成",
            subtitle: `已增加 ${days} 天有效期 · 全部功能已解锁`,
          });
        } else {
          const msg = durationDays
            ? `兑换成功：已为当前账号增加 ${durationDays} 天有效期。`
            : "卡密兑换成功，会员权益已生效。";
          setRedeemSuccess(msg);
          onActivatedSuccess?.({
            title: "激活完成",
            subtitle: "会员权益已生效 · 全部功能已解锁",
          });
        }
      } else {
        setRedeemError(res.error || getRedeemErrorFallback(res.code));
      }
    } catch {
      setRedeemError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setRedeeming(false);
    }
  };

  const handleMigrateLegacy = async () => {
    if (migratingLegacy) return;
    setMigratingLegacy(true);
    setLegacyError("");
    setLegacySuccess("");
    try {
      const res = await api.authMigrateLegacy();
      if (res.state) {
        onActivationStateUpdate(res.state);
      }
      if (res.ok) {
        setLegacyConfirmOpen(false);
        const days = res.addedDays || 365;
        const count = res.claimedLegacyCount || 1;
        const deviceNote =
          count > 1
            ? `，当前账号已支持 ${count} 台设备同时在线`
            : "，支持随时换机登录使用";
        setLegacySuccess(
          `升级成功：已消耗本机离线激活凭据，为当前账号增加 ${days} 天云端不锁设备会员有效期${deviceNote}。`,
        );
        onActivatedSuccess?.({
          title: "云端会员升级完成",
          subtitle: `已获赠 ${days} 天不锁设备云端会员权益`,
        });
      } else {
        setLegacyError(res.error || "存量离线凭据升级失败，请稍后重试");
      }
    } catch {
      setLegacyError("无法连接激活服务器，请检查网络连接后重试");
    } finally {
      setMigratingLegacy(false);
    }
  };

  const loggedIn = Boolean(activationState?.loggedIn && activationState?.user);
  const user = activationState?.user || null;
  const hasLegacyLicense = Boolean(activationState?.hasLegacyLicense);
  const isBlacklisted = Boolean(activationState?.blacklisted);
  const trialRemaining = activationState ? activationState.trialRemaining : 1;

  const modalTitle = (() => {
    if (!activationState) return "账号与激活";
    if (isBlacklisted) return "设备状态受限";
    if (loggedIn && user) return "账号与会员管理";
    if (hasLegacyLicense && !legacyAuthView) return "本机离线永久激活";
    return "账号登录与激活";
  })();

  const handleCopyMachineCode = async () => {
    const code = activationState?.machineCode?.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setMachineCodeCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setMachineCodeCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      setRemoteGrantNotice({
        tone: "error",
        message: "复制失败，请手动选中设备机器码进行复制",
      });
    }
  };

  const handleRefreshGrant = async () => {
    if (refreshingGrant) return;
    setRefreshingGrant(true);
    setRemoteGrantNotice(null);
    const prevHasLegacy = Boolean(activationState?.hasLegacyLicense);
    const prevActivated = Boolean(activationState?.activated);
    try {
      const nextState = await api.authRefreshState();
      if (nextState) {
        onActivationStateUpdate(nextState);
        if (!prevHasLegacy && nextState.hasLegacyLicense) {
          setLegacyAuthView(false);
          setRemoteGrantNotice({
            tone: "success",
            message: "已检测到远程下发的离线永久激活授权，当前设备已永久激活",
          });
          if (!prevActivated && nextState.activated) {
            onActivatedSuccess?.({
              title: "离线永久激活完成",
              subtitle: "已检测到远程下发的离线永久激活授权 · 全部功能已解锁",
            });
          }
        } else if (nextState.hasLegacyLicense) {
          setRemoteGrantNotice({
            tone: "info",
            message: "当前设备已具备离线永久激活授权",
          });
        } else if (nextState.loggedIn && !nextState.networkVerificationRequired) {
          setRemoteGrantNotice({
            tone: "info",
            message: "已刷新当前账号与设备授权状态",
          });
        } else {
          setRemoteGrantNotice({
            tone: "info",
            message: "已刷新授权状态，暂未检测到新的远程离线永久授权",
          });
        }
      }
    } catch {
      setRemoteGrantNotice({
        tone: "error",
        message: "无法连接激活服务器，请检查网络连接后重试",
      });
    } finally {
      setRefreshingGrant(false);
    }
  };

  const renderSessionNotice = () => {
    if (!sessionNotice) return null;
    return (
      <Alert
        color="orange"
        variant="light"
        withCloseButton={Boolean(onDismissSessionNotice)}
        onClose={onDismissSessionNotice}
        icon={<AlertCircle size={18} strokeWidth={1.75} />}
        title={getSessionNoticeTitle(sessionNotice.type)}
      >
        <Text size="sm">{sessionNotice.message}</Text>
      </Alert>
    );
  };

  const renderLegacyDefaultView = () => (
    <Stack gap="md">
      <Paper withBorder radius="md" p="md" className="account-surface-card">
        <Stack gap="xs">
          <Group justify="space-between" align="center">
            <Text size="sm" fw={600}>
              当前授权状态
            </Text>
            <Badge color="teal" variant="light" size="sm">
              离线永久激活
            </Badge>
          </Group>
          <Text size="sm">
            当前设备已离线永久激活（单设备永久有效，无需登录即可持续使用）。
          </Text>
          <Text size="xs" c="dimmed">
            所有 PDF 去权限锁、去水印、注释清理与批量导出功能均已解锁，您可继续在本机长期使用。
          </Text>
        </Stack>
      </Paper>

      <Paper withBorder radius="md" p="md" className="account-upgrade-card">
        <Stack gap="sm">
          <Group justify="space-between" align="center" gap="xs">
            <Text size="sm" fw={600}>
              可选升级：转为云端账号（赠送 1 年不锁设备会员）
            </Text>
          </Group>
          <Text size="xs" c="dimmed" lh={1.6}>
            可选择继续保持本机离线永久激活（推荐单机长期使用），或注册/登录云端账号将本机离线凭据升级为 1 年不锁设备云端会员（支持随时换机使用；若将两台已永久激活的老设备先后升级到同一账号，有效期自动叠加且允许 2 台设备同时在线）。
          </Text>
          <Group justify="flex-start" pt={2}>
            <Button
              size="xs"
              variant="light"
              color="teal"
              leftSection={<LogIn size={14} strokeWidth={1.75} />}
              onClick={() => {
                setAuthError("");
                setAuthNotice("");
                setLegacyAuthView(true);
              }}
            >
              注册或登录云端账号
            </Button>
          </Group>
        </Stack>
      </Paper>

      <Group justify="flex-end" pt={4}>
        <Button variant="subtle" color="gray" onClick={onClose}>
          完成
        </Button>
      </Group>
    </Stack>
  );

  const renderUnauthenticatedFormView = () => (
    <Stack gap="md">
      {hasLegacyLicense && legacyAuthView && (
        <Group justify="space-between" align="center">
          <Text size="xs" c="dimmed">
            登录或注册后，可在账号页自主确认是否升级本机离线凭据。
          </Text>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            onClick={() => setLegacyAuthView(false)}
            disabled={isBusy}
          >
            返回离线激活状态
          </Button>
        </Group>
      )}

      <SegmentedControl
        fullWidth
        value={authTab}
        onChange={handleTabChange}
        disabled={authSubmitting || sendingCode}
        data={[
          { value: "login", label: "账号登录" },
          { value: "register", label: "注册账号" },
          { value: "reset", label: "找回密码" },
        ]}
      />

      {authError && (
        <Alert color="red" variant="light" icon={<AlertCircle size={16} strokeWidth={1.75} />}>
          <Text size="sm">{authError}</Text>
        </Alert>
      )}

      {authNotice && (
        <Alert color="teal" variant="light" icon={<CheckCircle2 size={16} strokeWidth={1.75} />}>
          <Text size="sm">{authNotice}</Text>
        </Alert>
      )}

      {authTab === "login" && (
        <form onSubmit={(e) => void handleLogin(e)}>
          <Stack gap="sm">
            <TextInput
              label="邮箱地址"
              placeholder="请输入注册邮箱"
              type="email"
              autoComplete="email"
              value={loginEmail}
              onChange={(e) => {
                setLoginEmail(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <PasswordInput
              label="登录密码"
              placeholder="请输入登录密码"
              autoComplete="current-password"
              value={loginPassword}
              onChange={(e) => {
                setLoginPassword(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <Group justify="space-between" align="center" pt={4}>
              <Button
                variant="subtle"
                size="compact-xs"
                color="gray"
                type="button"
                onClick={() => handleTabChange("reset")}
                disabled={authSubmitting}
              >
                忘记密码？
              </Button>
              <Button
                type="submit"
                color="teal"
                loading={authSubmitting}
                leftSection={<LogIn size={15} strokeWidth={1.75} />}
              >
                登录
              </Button>
            </Group>
          </Stack>
        </form>
      )}

      {authTab === "register" && (
        <form onSubmit={(e) => void handleRegister(e)}>
          <Stack gap="sm">
            <TextInput
              label="邮箱地址"
              placeholder="请输入常用邮箱（用于登录及找回密码）"
              type="email"
              autoComplete="email"
              value={regEmail}
              onChange={(e) => {
                setRegEmail(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <PasswordInput
              label="设置密码"
              description="至少 6 位字符"
              placeholder="请输入至少 6 位密码"
              autoComplete="new-password"
              value={regPassword}
              onChange={(e) => {
                setRegPassword(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <PasswordInput
              label="确认密码"
              placeholder="请再次输入密码"
              autoComplete="new-password"
              value={regConfirmPassword}
              onChange={(e) => {
                setRegConfirmPassword(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <Group justify="flex-end" pt={4}>
              <Button
                type="submit"
                color="teal"
                fullWidth
                loading={authSubmitting}
                leftSection={<UserPlus size={15} strokeWidth={1.75} />}
              >
                注册并登录
              </Button>
            </Group>
          </Stack>
        </form>
      )}

      {authTab === "reset" && (
        <form onSubmit={(e) => void handleResetPassword(e)}>
          <Stack gap="sm">
            <TextInput
              label="注册邮箱"
              placeholder="请输入注册时使用的邮箱"
              type="email"
              autoComplete="email"
              value={resetEmail}
              onChange={(e) => {
                setResetEmail(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting || sendingCode}
              required
            />
            <Group align="flex-end" gap="xs" wrap="nowrap">
              <TextInput
                label="邮箱验证码"
                placeholder="6 位数字验证码"
                maxLength={6}
                style={{ flex: 1 }}
                classNames={{ input: "account-tabular-input" }}
                value={resetCode}
                onChange={(e) => {
                  const digits = e.currentTarget.value.replace(/\D+/g, "").slice(0, 6);
                  setResetCode(digits);
                  if (authError) setAuthError("");
                }}
                disabled={authSubmitting}
                required
              />
              <Button
                type="button"
                variant="light"
                color="teal"
                loading={sendingCode}
                disabled={resetCooldown > 0 || authSubmitting}
                onClick={() => void handleSendResetCode()}
                className="account-tabular-text"
              >
                {resetCooldown > 0 ? `重新发送 (${resetCooldown}s)` : "发送验证码"}
              </Button>
            </Group>
            <PasswordInput
              label="新密码"
              description="至少 6 位字符"
              placeholder="请输入新密码"
              autoComplete="new-password"
              value={resetNewPassword}
              onChange={(e) => {
                setResetNewPassword(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <PasswordInput
              label="确认新密码"
              placeholder="请再次输入新密码"
              autoComplete="new-password"
              value={resetConfirmPassword}
              onChange={(e) => {
                setResetConfirmPassword(e.currentTarget.value);
                if (authError) setAuthError("");
              }}
              disabled={authSubmitting}
              required
            />
            <Group justify="flex-end" pt={4}>
              <Button
                type="submit"
                color="teal"
                fullWidth
                loading={authSubmitting}
                leftSection={<KeyRound size={15} strokeWidth={1.75} />}
              >
                重置密码
              </Button>
            </Group>
          </Stack>
        </form>
      )}

      {!activationState?.activated && (
        <>
          <Divider />
          <Text size="xs" c="dimmed" className="account-tabular-text">
            {trialRemaining > 0
              ? `当前设备剩余 ${trialRemaining} 次免费试用导出，也可直接登录并兑换卡密激活。`
              : "当前设备免费试用导出额度已用完，登录后兑换卡密即可解锁全部批量导出功能。"}
          </Text>
        </>
      )}
    </Stack>
  );

  const renderLoggedInView = (currentUser: CloudUserInfo) => {
    const planBadge = getPlanBadgeInfo(currentUser);
    const expiry = getExpiryDisplay(currentUser);
    const isPermanent = Boolean(currentUser.permanent || currentUser.planType === "permanent");
    const maxDevices = Math.max(1, Number(currentUser.maxOnlineDevices) || 1);
    const deviceLimitText = maxDevices > 1 ? `${maxDevices} 台设备同时在线` : "1 台设备";

    return (
      <Stack gap="md">
        {activationState?.networkVerificationRequired && (
          <Alert
            color="orange"
            variant="light"
            icon={<AlertCircle size={18} strokeWidth={1.75} />}
            title="无法连接激活服务器"
          >
            <Stack gap="xs">
              <Text size="sm">
                无法连接激活服务器，请检查网络连接后点击刷新重试。
              </Text>
              <Group justify="flex-start">
                <Button
                  size="xs"
                  variant="light"
                  color="orange"
                  loading={refreshingState}
                  leftSection={<RefreshCw size={14} strokeWidth={1.75} />}
                  onClick={() => void handleRefreshState()}
                >
                  重新连接验证
                </Button>
              </Group>
            </Stack>
          </Alert>
        )}

        {currentUser.status === "banned" && (
          <Alert
            color="red"
            variant="light"
            icon={<AlertCircle size={18} strokeWidth={1.75} />}
            title="当前账号已停用"
          >
            <Text size="sm">该账号已被停用，无法继续导出文件，请联系客服协助处理。</Text>
          </Alert>
        )}

        {accountNotice && (
          <Alert
            color="teal"
            variant="light"
            withCloseButton
            onClose={() => setAccountNotice("")}
          >
            <Text size="sm">{accountNotice}</Text>
          </Alert>
        )}

        <Paper withBorder radius="md" p="md" className="account-surface-card">
          <Stack gap="sm">
            <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
              <div style={{ minWidth: 0 }}>
                <Text size="xs" c="dimmed">
                  当前登录账号
                </Text>
                <Text size="sm" fw={600} className="account-email-text">
                  {currentUser.email}
                </Text>
              </div>
              <Group gap={6} wrap="nowrap">
                <Button
                  size="xs"
                  variant="subtle"
                  color="gray"
                  loading={refreshingState}
                  onClick={() => void handleRefreshState()}
                  disabled={isBusy && !refreshingState}
                >
                  刷新
                </Button>
                <Button
                  size="xs"
                  variant="subtle"
                  color="gray"
                  loading={loggingOut}
                  leftSection={<LogOut size={14} strokeWidth={1.75} />}
                  onClick={() => void handleLogout()}
                  disabled={isBusy && !loggingOut}
                >
                  退出登录
                </Button>
              </Group>
            </Group>

            <Divider />

            <Stack gap={8}>
              {hasLegacyLicense && !currentUser.activated && (
                <Group justify="space-between" align="center">
                  <Text size="xs" c="dimmed">
                    本机离线授权
                  </Text>
                  <Badge color="teal" variant="light" size="sm">
                    离线永久激活（已生效）
                  </Badge>
                </Group>
              )}
              <Group justify="space-between" align="center">
                <Text size="xs" c="dimmed">
                  {hasLegacyLicense ? "云端会员状态" : "会员状态"}
                </Text>
                <Badge color={planBadge.color} variant="light" size="sm">
                  {planBadge.label}
                </Badge>
              </Group>
              <Group justify="space-between" align="center">
                <Text size="xs" c="dimmed">
                  到期时间
                </Text>
                <Text
                  size="sm"
                  fw={expiry.dimmed ? 400 : 500}
                  c={expiry.expired ? "orange" : expiry.dimmed ? "dimmed" : undefined}
                  className="account-tabular-text"
                >
                  {expiry.text}
                </Text>
              </Group>
              <Group justify="space-between" align="center">
                <Text size="xs" c="dimmed">
                  同时在线设备上限
                </Text>
                <Text size="sm" fw={500} className="account-tabular-text">
                  {deviceLimitText}
                </Text>
              </Group>
            </Stack>
          </Stack>
        </Paper>

        <Paper withBorder radius="md" p="md" className="account-surface-card">
          <Stack gap="sm">
            <Text size="sm" fw={600}>
              卡密兑换
            </Text>

            {isPermanent ? (
              <Text size="sm" c="dimmed">
                当前账号已是永久激活，无需再兑换卡密。
              </Text>
            ) : (
              <form onSubmit={(e) => void handleRedeemCard(e)}>
                <Stack gap="xs">
                  <Text size="xs" c="dimmed">
                    支持兑换月卡（+30 天）、年卡（+365 天）与永久激活卡密，有效期内续费将自动累加时长。
                  </Text>
                  <Group align="flex-start" gap="xs" wrap="nowrap">
                    <TextInput
                      placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
                      style={{ flex: 1 }}
                      classNames={{ input: "account-card-input" }}
                      value={cardCode}
                      onChange={(e) => {
                        setCardCode(normalizeCardCode(e.currentTarget.value));
                        if (redeemError) setRedeemError("");
                        if (redeemSuccess) setRedeemSuccess("");
                      }}
                      disabled={redeeming}
                      aria-label="卡密输入框"
                    />
                    <Button
                      type="submit"
                      color="teal"
                      loading={redeeming}
                      disabled={!cardCode.trim() || (isBusy && !redeeming)}
                      leftSection={<KeyRound size={14} strokeWidth={1.75} />}
                    >
                      立即兑换
                    </Button>
                  </Group>
                  {redeemError && (
                    <Alert color="red" variant="light" py="xs">
                      <Text size="xs">{redeemError}</Text>
                    </Alert>
                  )}
                  {redeemSuccess && (
                    <Alert color="teal" variant="light" py="xs">
                      <Text size="xs">{redeemSuccess}</Text>
                    </Alert>
                  )}
                </Stack>
              </form>
            )}
          </Stack>
        </Paper>

        {legacySuccess && (
          <Alert
            color="teal"
            variant="light"
            withCloseButton
            onClose={() => setLegacySuccess("")}
            icon={<CheckCircle2 size={16} strokeWidth={1.75} />}
          >
            <Text size="sm">{legacySuccess}</Text>
          </Alert>
        )}

        {hasLegacyLicense && (
          <Paper withBorder radius="md" p="md" className="account-upgrade-card">
            <Stack gap="sm">
              <Group justify="space-between" align="center">
                <Text size="sm" fw={600}>
                  检测到本机存在存量离线永久激活
                </Text>
                <Badge size="xs" color="teal" variant="light">
                  可选升级
                </Badge>
              </Group>

              <Text size="xs" c="dimmed" lh={1.6}>
                升级后将消耗本机离线激活凭据，为当前账号增加 1 年云端不锁设备有效期；若两台存量设备迁入同一账号，有效期叠加且支持 2 台设备同时在线。此操作不可撤销。
              </Text>

              {legacyError && (
                <Alert color="red" variant="light" py="xs">
                  <Text size="xs">{legacyError}</Text>
                </Alert>
              )}

              {!legacyConfirmOpen ? (
                <Group justify="flex-start" pt={2}>
                  <Button
                    size="xs"
                    variant="light"
                    color="teal"
                    onClick={() => {
                      setLegacyError("");
                      setLegacyConfirmOpen(true);
                    }}
                    disabled={isBusy}
                  >
                    升级为云端 1 年会员
                  </Button>
                </Group>
              ) : (
                <Stack gap="xs" pt={2}>
                  <Divider />
                  <Text size="xs" fw={500}>
                    请二次确认：执行后将移除本机离线永久激活凭据，并为当前账号（{currentUser.email}）增加 1 年不锁设备云端会员，操作不可撤销。
                  </Text>
                  <Group justify="flex-end" gap="xs">
                    <Button
                      size="xs"
                      variant="subtle"
                      color="gray"
                      onClick={() => setLegacyConfirmOpen(false)}
                      disabled={migratingLegacy}
                    >
                      取消
                    </Button>
                    <Button
                      size="xs"
                      color="teal"
                      loading={migratingLegacy}
                      onClick={() => void handleMigrateLegacy()}
                    >
                      确认升级为云端 1 年会员
                    </Button>
                  </Group>
                </Stack>
              )}
            </Stack>
          </Paper>
        )}

        <Group justify="flex-end" pt={2}>
          <Button variant="subtle" color="gray" onClick={onClose} disabled={isBusy}>
            关闭
          </Button>
        </Group>
      </Stack>
    );
  };

  return (
    <Modal
      opened={opened}
      onClose={() => {
        if (!isBusy) onClose();
      }}
      title={
        <Group gap="xs">
          <ThemeIcon
            size={28}
            radius="md"
            color={isBlacklisted ? "red" : activationState?.activated ? "teal" : "gray"}
            variant="light"
          >
            {activationState?.activated && !isBlacklisted ? (
              <ShieldCheck size={16} strokeWidth={1.75} />
            ) : (
              <KeyRound size={16} strokeWidth={1.75} />
            )}
          </ThemeIcon>
          <Text fw={600} size="md">
            {modalTitle}
          </Text>
        </Group>
      }
      centered
      size={480}
      closeOnClickOutside={!isBusy}
      closeOnEscape={!isBusy}
    >
      <Stack gap="md">
        {renderSessionNotice()}

        {remoteGrantNotice && (
          <Alert
            color={
              remoteGrantNotice.tone === "success"
                ? "teal"
                : remoteGrantNotice.tone === "error"
                  ? "red"
                  : "gray"
            }
            variant="light"
            withCloseButton
            onClose={() => setRemoteGrantNotice(null)}
            icon={
              remoteGrantNotice.tone === "success" ? (
                <CheckCircle2 size={16} strokeWidth={1.75} />
              ) : remoteGrantNotice.tone === "error" ? (
                <AlertCircle size={16} strokeWidth={1.75} />
              ) : undefined
            }
          >
            <Text size="xs">{remoteGrantNotice.message}</Text>
          </Alert>
        )}

        {!activationState ? (
          <Center py="xl">
            <Stack align="center" gap="xs">
              <Loader size="sm" color="teal" />
              <Text size="xs" c="dimmed">
                正在读取账号与激活状态...
              </Text>
            </Stack>
          </Center>
        ) : isBlacklisted ? (
          <Stack gap="md">
            <Alert
              color="red"
              variant="light"
              icon={<AlertCircle size={18} strokeWidth={1.75} />}
              title="当前设备已被封禁"
            >
              <Text size="sm">
                {activationState.blacklistReason || "当前设备已被封禁，无法继续处理或导出 PDF 文件，请联系客服核实。"}
              </Text>
            </Alert>
            <Group justify="flex-end">
              <Button variant="subtle" color="gray" onClick={onClose}>
                关闭
              </Button>
            </Group>
          </Stack>
        ) : loggedIn && user ? (
          renderLoggedInView(user)
        ) : hasLegacyLicense && !legacyAuthView ? (
          renderLegacyDefaultView()
        ) : (
          renderUnauthenticatedFormView()
        )}

        {activationState && (
          <div className="account-machine-footer">
            <Group justify="space-between" align="center" gap="xs" wrap="nowrap">
              <Text size="xs" c="dimmed" className="account-machine-label">
                设备机器码：
                <span className="account-machine-code" title={activationState.machineCode || ""}>
                  {activationState.machineCode || "读取中..."}
                </span>
              </Text>
              <Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color={machineCodeCopied ? "teal" : "gray"}
                  onClick={() => void handleCopyMachineCode()}
                  disabled={!activationState.machineCode}
                >
                  {machineCodeCopied ? "已复制" : "复制"}
                </Button>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  loading={refreshingGrant}
                  onClick={() => void handleRefreshGrant()}
                  disabled={isBusy && !refreshingGrant}
                >
                  刷新授权
                </Button>
              </Group>
            </Group>
          </div>
        )}
      </Stack>
    </Modal>
  );
}
