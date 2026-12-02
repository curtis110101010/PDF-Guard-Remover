(() => {
  "use strict";

  const PAGE_SIZE = 50;

  const TAB_META = {
    overview: {
      title: "数据概览",
      subtitle: "实时查看账号规模、卡密库存与服务端运行状态",
    },
    cards: {
      title: "卡密管理",
      subtitle: "批量制卡、筛选查询、按批次作废未使用卡密及 CSV 导出",
    },
    users: {
      title: "用户管理",
      subtitle: "调整用户会员权益与设备上限、强制下线或封禁账号",
    },
    "offline-grants": {
      title: "离线授权",
      subtitle: "按设备机器码远程下发离线永久激活授权并追踪领取状态",
    },
    announcement: {
      title: "公告管理",
      subtitle: "统一编辑并实时发布客户端公告与软件更新日志，支持随时暂停或回退默认说明",
    },
    settings: {
      title: "系统设置",
      subtitle: "查看服务密钥配置状态与 Resend 找回密码邮件服务测试",
    },
  };

  const PLAN_LABELS = {
    none: "未激活",
    monthly: "月卡（30天）",
    yearly: "年卡（365天）",
    permanent: "永久激活",
  };

  const PLAN_SHORT_LABELS = {
    none: "未激活",
    monthly: "月卡",
    yearly: "年卡",
    permanent: "永久激活",
  };

  const CARD_STATUS_LABELS = {
    unused: "未使用",
    used: "已使用",
    revoked: "已作废",
  };

  const state = {
    authenticated: false,
    activeTab: "overview",
    overviewLoading: false,
    stats: null,
    cards: {
      loading: false,
      items: [],
      total: 0,
      page: 1,
      pageSize: PAGE_SIZE,
      filters: {
        status: "",
        planType: "",
        batchNo: "",
        q: "",
      },
    },
    lastGenerated: null,
    users: {
      loading: false,
      items: [],
      total: 0,
      page: 1,
      pageSize: PAGE_SIZE,
      filters: {
        q: "",
        planType: "",
        status: "",
      },
    },
    editingUser: null,
    offlineGrants: {
      loading: false,
      items: [],
      total: 0,
      page: 1,
      pageSize: PAGE_SIZE,
      filters: {
        q: "",
        status: "",
      },
    },
    announcement: {
      subTab: "client",
      loading: false,
      data: null,
    },
    updateAnnouncement: {
      loading: false,
      data: null,
    },
    settings: {
      loading: false,
      data: null,
    },
    confirmHandler: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const els = {
    bootView: $("boot-view"),
    loginView: $("login-view"),
    loginForm: $("login-form"),
    loginPassword: $("login-password"),
    loginSubmit: $("login-submit"),
    loginError: $("login-error"),

    appShell: $("app-shell"),
    sidebar: $("sidebar"),
    sidebarBackdrop: $("sidebar-backdrop"),
    mobileMenuBtn: $("mobile-menu-btn"),
    logoutBtn: $("logout-btn"),
    topbarTitle: $("topbar-title"),
    topbarSubtitle: $("topbar-subtitle"),
    lastUpdatedLabel: $("last-updated-label"),
    refreshCurrentBtn: $("refresh-current-btn"),

    tabOverview: $("tab-overview"),
    tabCards: $("tab-cards"),
    tabUsers: $("tab-users"),
    tabOfflineGrants: $("tab-offline-grants"),
    tabAnnouncement: $("tab-announcement"),
    tabSettings: $("tab-settings"),

    overviewMetrics: $("overview-metrics"),
    overviewHealthList: $("overview-health-list"),
    overviewBreakdownList: $("overview-breakdown-list"),
    gotoSettingsBtn: $("goto-settings-btn"),
    gotoCardsBtn: $("goto-cards-btn"),

    genForm: $("generate-cards-form"),
    genPlanType: $("gen-plan-type"),
    genCount: $("gen-count"),
    genBatchNo: $("gen-batch-no"),
    genNote: $("gen-note"),
    genSubmitBtn: $("gen-submit-btn"),

    cardsFilterForm: $("cards-filter-form"),
    cardsFilterStatus: $("cards-filter-status"),
    cardsFilterPlan: $("cards-filter-plan"),
    cardsFilterBatch: $("cards-filter-batch"),
    cardsFilterQ: $("cards-filter-q"),
    cardsFilterReset: $("cards-filter-reset"),
    revokeBatchBtn: $("revoke-batch-btn"),
    exportCardsCsvBtn: $("export-cards-csv-btn"),
    cardsTbody: $("cards-tbody"),
    cardsPagination: $("cards-pagination"),

    usersFilterForm: $("users-filter-form"),
    usersFilterQ: $("users-filter-q"),
    usersFilterPlan: $("users-filter-plan"),
    usersFilterStatus: $("users-filter-status"),
    usersFilterReset: $("users-filter-reset"),
    usersTbody: $("users-tbody"),
    usersPagination: $("users-pagination"),

    offlineGrantForm: $("offline-grant-form"),
    ogMachineCode: $("og-machine-code"),
    ogNote: $("og-note"),
    ogError: $("og-error"),
    ogSubmitBtn: $("og-submit-btn"),
    ogFilterForm: $("og-filter-form"),
    ogFilterQ: $("og-filter-q"),
    ogFilterStatus: $("og-filter-status"),
    ogFilterReset: $("og-filter-reset"),
    ogFilterRefresh: $("og-filter-refresh"),
    ogTbody: $("og-tbody"),
    ogPagination: $("og-pagination"),

    annSubtabClient: $("ann-subtab-client"),
    annSubtabUpdate: $("ann-subtab-update"),
    annSubtabClientBadge: $("ann-subtab-client-badge"),
    annSubtabUpdateBadge: $("ann-subtab-update-badge"),
    annPanelClient: $("ann-panel-client"),
    annPanelUpdate: $("ann-panel-update"),

    announcementForm: $("announcement-form"),
    annEnabled: $("ann-enabled"),
    annEnabledBadge: $("ann-enabled-badge"),
    annTitle: $("ann-title"),
    annTitleCount: $("ann-title-count"),
    annPublishedAt: $("ann-published-at"),
    annSetToday: $("ann-set-today"),
    annContent: $("ann-content"),
    annContentCount: $("ann-content-count"),
    annUpdatedAt: $("ann-updated-at"),
    annError: $("ann-error"),
    annSubmitBtn: $("ann-submit-btn"),
    annPreviewStatus: $("ann-preview-status"),
    annPreviewPausedNote: $("ann-preview-paused-note"),
    annPreviewTitle: $("ann-preview-title"),
    annPreviewPublished: $("ann-preview-published"),
    annPreviewUpdated: $("ann-preview-updated"),
    annPreviewContent: $("ann-preview-content"),

    updateAnnouncementForm: $("update-announcement-form"),
    updAnnEnabled: $("upd-ann-enabled"),
    updAnnEnabledBadge: $("upd-ann-enabled-badge"),
    updAnnVersion: $("upd-ann-version"),
    updAnnTitle: $("upd-ann-title"),
    updAnnTitleCount: $("upd-ann-title-count"),
    updAnnPublishedAt: $("upd-ann-published-at"),
    updAnnSetToday: $("upd-ann-set-today"),
    updAnnContent: $("upd-ann-content"),
    updAnnContentCount: $("upd-ann-content-count"),
    updAnnUpdatedAt: $("upd-ann-updated-at"),
    updAnnError: $("upd-ann-error"),
    updAnnSubmitBtn: $("upd-ann-submit-btn"),
    updAnnPreviewStatus: $("upd-ann-preview-status"),
    updAnnPreviewPausedNote: $("upd-ann-preview-paused-note"),
    updAnnPreviewTitle: $("upd-ann-preview-title"),
    updAnnPreviewVersion: $("upd-ann-preview-version"),
    updAnnPreviewPublished: $("upd-ann-preview-published"),
    updAnnPreviewUpdated: $("upd-ann-preview-updated"),
    updAnnPreviewSummary: $("upd-ann-preview-summary"),
    updAnnPreviewContent: $("upd-ann-preview-content"),

    settingsEmailStatus: $("settings-email-status"),
    testEmailForm: $("test-email-form"),
    testEmailTo: $("test-email-to"),
    testEmailSubmit: $("test-email-submit"),
    testEmailFeedback: $("test-email-feedback"),

    modalGeneratedCards: $("modal-generated-cards"),
    genModalSubtitle: $("gen-modal-subtitle"),
    genModalMeta: $("gen-modal-meta"),
    genModalTextarea: $("gen-modal-textarea"),
    genCopyAllBtn: $("gen-copy-all-btn"),
    genExportTxtBtn: $("gen-export-txt-btn"),
    genExportCsvBtn: $("gen-export-csv-btn"),

    modalEditUser: $("modal-edit-user"),
    editUserForm: $("edit-user-form"),
    editUserEmailSubtitle: $("edit-user-email-subtitle"),
    editUserEmail: $("edit-user-email"),
    editUserNewPassword: $("edit-user-new-password"),
    editUserGenPassword: $("edit-user-gen-password"),
    editUserCopyPassword: $("edit-user-copy-password"),
    editUserPlan: $("edit-user-plan"),
    editUserExpiryGroup: $("edit-user-expiry-group"),
    editUserExpires: $("edit-user-expires"),
    editUserAdd30: $("edit-user-add-30"),
    editUserAdd365: $("edit-user-add-365"),
    editUserMaxDevices: $("edit-user-max-devices"),
    editUserError: $("edit-user-error"),
    editUserSubmit: $("edit-user-submit"),

    modalConfirm: $("modal-confirm"),
    confirmTitle: $("confirm-title"),
    confirmMessage: $("confirm-message"),
    confirmForm: $("confirm-form"),
    confirmInputGroup: $("confirm-input-group"),
    confirmInputLabel: $("confirm-input-label"),
    confirmInput: $("confirm-input"),
    confirmError: $("confirm-error"),
    confirmSubmitBtn: $("confirm-submit-btn"),

    toastContainer: $("toast-container"),
  };

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatNumber(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return "0";
    return num.toLocaleString("zh-CN");
  }

  function formatDateTime(input) {
    if (!input) return "-";
    const d = new Date(input);
    if (Number.isNaN(d.getTime())) return String(input);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }

  function formatTimeOnly(date) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    return `${hh}:${mi}:${ss}`;
  }

  function toDatetimeLocalValue(isoString) {
    if (!isoString) return "";
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return "";
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
  }

  function markUpdatedNow() {
    els.lastUpdatedLabel.textContent = `最近同步 ${formatTimeOnly(new Date())}`;
  }

  // Toast notifications (pure text tags, zero emoji)
  function showToast(message, type = "info") {
    const tagMap = {
      success: "[成功]",
      danger: "[错误]",
      info: "[提示]",
    };
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `<span class="toast-tag">${tagMap[type] || "[提示]"}</span><span>${escapeHtml(message)}</span>`;
    els.toastContainer.appendChild(toast);

    window.setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.16s ease";
      window.setTimeout(() => toast.remove(), 180);
    }, 3200);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function csvEscape(value) {
    const str = value === null || value === undefined ? "" : String(value);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Data normalizers (handle camelCase & snake_case cleanly)
  function normalizeCard(raw) {
    return {
      id: raw.id,
      code: raw.code || "",
      planType: raw.planType ?? raw.plan_type ?? "monthly",
      durationDays: raw.durationDays ?? raw.duration_days ?? null,
      batchNo: raw.batchNo ?? raw.batch_no ?? "",
      note: raw.note ?? "",
      status: raw.status ?? "unused",
      usedByUserId: raw.usedByUserId ?? raw.used_by_user_id ?? null,
      usedByEmail: raw.usedByEmail ?? raw.used_by_email ?? raw.usedByUserEmail ?? null,
      usedAt: raw.usedAt ?? raw.used_at ?? null,
      createdAt: raw.createdAt ?? raw.created_at ?? null,
    };
  }

  function normalizeUser(raw) {
    return {
      id: raw.id,
      email: raw.email || "",
      planType: raw.planType ?? raw.plan_type ?? "none",
      activated: Boolean(raw.activated),
      permanent: Boolean(raw.permanent ?? (raw.planType ?? raw.plan_type) === "permanent"),
      expiresAt: raw.expiresAt ?? raw.expires_at ?? null,
      maxOnlineDevices: Number(raw.maxOnlineDevices ?? raw.max_online_devices ?? 1),
      activeSessions: Number(raw.activeSessions ?? raw.active_sessions ?? 0),
      legacyClaimsCount: Number(raw.legacyClaimsCount ?? raw.legacy_claims_count ?? 0),
      status: raw.status ?? "active",
      banReason: raw.banReason ?? raw.ban_reason ?? null,
      createdAt: raw.createdAt ?? raw.created_at ?? null,
      updatedAt: raw.updatedAt ?? raw.updated_at ?? null,
    };
  }

  // Unified API client
  async function apiRequest(path, options = {}) {
    const fetchOpts = {
      method: options.method || "GET",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    };
    if (options.body !== undefined) {
      fetchOpts.body = JSON.stringify(options.body);
    }

    let res;
    try {
      res = await fetch(path, fetchOpts);
    } catch {
      const err = new Error("无法连接后台服务，请检查网络或服务运行状态");
      err.status = 0;
      throw err;
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (res.status === 401 && !options.ignoreUnauthorized) {
      handleUnauthorized("登录状态已失效，请重新输入管理员密码登录");
      const err = new Error((data && data.error) || "登录状态已失效，请重新登录");
      err.status = 401;
      throw err;
    }

    if (!res.ok || (data && data.ok === false)) {
      const msg =
        (data && typeof data.error === "string" && data.error.trim()) ||
        `请求失败（状态码 ${res.status}），请稍后重试`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return data || { ok: true };
  }

  // Auth views
  function showLoginView(message = "") {
    state.authenticated = false;
    els.bootView.hidden = true;
    els.appShell.hidden = true;
    els.loginView.hidden = false;
    closeAllModals();

    if (message) {
      els.loginError.textContent = message;
      els.loginError.hidden = false;
    } else {
      els.loginError.hidden = true;
      els.loginError.textContent = "";
    }
    els.loginPassword.value = "";
    window.setTimeout(() => els.loginPassword.focus(), 30);
  }

  function showAppShell() {
    state.authenticated = true;
    els.bootView.hidden = true;
    els.loginView.hidden = true;
    els.appShell.hidden = false;
  }

  function handleUnauthorized(message) {
    if (state.authenticated) {
      showLoginView(message);
    }
  }

  async function checkSessionOnBoot() {
    try {
      const data = await apiRequest("/api/admin/me", { ignoreUnauthorized: true });
      if (data && data.authenticated) {
        showAppShell();
        await switchTab("overview");
        return;
      }
      showLoginView();
    } catch {
      showLoginView();
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const password = els.loginPassword.value;
    if (!password || !password.trim()) {
      els.loginError.textContent = "请输入管理员密码";
      els.loginError.hidden = false;
      els.loginPassword.focus();
      return;
    }

    els.loginError.hidden = true;
    els.loginSubmit.disabled = true;
    const labelSpan = els.loginSubmit.querySelector(".btn-label");
    if (labelSpan) labelSpan.textContent = "正在验证...";

    try {
      await apiRequest("/api/admin/login", {
        method: "POST",
        body: { password },
        ignoreUnauthorized: true,
      });
      showAppShell();
      showToast("管理员登录成功", "success");
      await switchTab("overview");
    } catch (err) {
      els.loginError.textContent = err.message || "管理员密码错误，请重试";
      els.loginError.hidden = false;
      els.loginPassword.select();
    } finally {
      els.loginSubmit.disabled = false;
      if (labelSpan) labelSpan.textContent = "登录后台";
    }
  }

  async function handleLogout() {
    els.logoutBtn.disabled = true;
    try {
      await apiRequest("/api/admin/logout", {
        method: "POST",
        ignoreUnauthorized: true,
      });
    } catch {
      // Ignore logout network error and clear UI anyway
    } finally {
      els.logoutBtn.disabled = false;
      closeMobileSidebar();
      showLoginView();
      showToast("已安全退出后台登录", "info");
    }
  }

  // Navigation
  function closeMobileSidebar() {
    els.sidebar.classList.remove("is-open");
    els.sidebarBackdrop.hidden = true;
  }

  function openMobileSidebar() {
    els.sidebar.classList.add("is-open");
    els.sidebarBackdrop.hidden = false;
  }

  async function switchTab(tabName) {
    if (!TAB_META[tabName]) return;
    state.activeTab = tabName;

    document.querySelectorAll(".sidebar-nav .nav-item").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.tab === tabName);
    });

    els.tabOverview.hidden = tabName !== "overview";
    els.tabCards.hidden = tabName !== "cards";
    els.tabUsers.hidden = tabName !== "users";
    els.tabOfflineGrants.hidden = tabName !== "offline-grants";
    els.tabAnnouncement.hidden = tabName !== "announcement";
    els.tabSettings.hidden = tabName !== "settings";

    els.topbarTitle.textContent = TAB_META[tabName].title;
    els.topbarSubtitle.textContent = TAB_META[tabName].subtitle;

    closeMobileSidebar();
    await refreshActiveTab();
  }

  async function refreshActiveTab() {
    if (state.activeTab === "overview") {
      await loadOverview();
    } else if (state.activeTab === "cards") {
      await loadCards();
    } else if (state.activeTab === "users") {
      await loadUsers();
    } else if (state.activeTab === "offline-grants") {
      await loadOfflineGrants();
    } else if (state.activeTab === "announcement") {
      await loadAnnouncement();
    } else if (state.activeTab === "settings") {
      await loadSettings();
    }
  }

  // =========================================================================
  // Tab 1: Overview
  // =========================================================================
  function renderOverviewSkeleton() {
    const cardsHtml = Array.from({ length: 7 })
      .map(
        () => `
        <div class="metric-card">
          <div class="skeleton" style="width: 84px; height: 14px;"></div>
          <div class="skeleton" style="width: 72px; height: 32px; margin-top: 4px;"></div>
          <div class="skeleton" style="width: 112px; height: 12px;"></div>
        </div>
      `
      )
      .join("");
    els.overviewMetrics.innerHTML = cardsHtml;

    const rowsHtml = Array.from({ length: 3 })
      .map(
        () => `
        <div class="setting-row">
          <div class="setting-info">
            <div class="skeleton" style="width: 160px; height: 15px;"></div>
            <div class="skeleton" style="width: 240px; height: 12px; margin-top: 6px;"></div>
          </div>
          <div class="skeleton" style="width: 56px; height: 22px; border-radius: 999px;"></div>
        </div>
      `
      )
      .join("");
    els.overviewHealthList.innerHTML = rowsHtml;
    els.overviewBreakdownList.innerHTML = rowsHtml;
  }

  function renderOverview(stats) {
    const cards = stats.cards || {};
    const metrics = [
      {
        label: "总注册用户",
        value: stats.totalUsers ?? 0,
        foot: `已封禁 ${formatNumber(stats.bannedUsers ?? 0)} 人`,
      },
      {
        label: "有效会员数",
        value: stats.activeUsers ?? 0,
        foot: "含永久会员与未到期限时会员",
      },
      {
        label: "永久会员数",
        value: stats.permanentUsers ?? 0,
        foot: "全功能永久有效账号",
      },
      {
        label: "当前在线会话",
        value: stats.onlineSessions ?? 0,
        foot: "未注销且未过期的活跃设备",
      },
      {
        label: "未使用卡密",
        value: cards.unused ?? 0,
        foot: "当前可发放库存",
      },
      {
        label: "已兑换卡密",
        value: cards.used ?? 0,
        foot: `已作废 ${formatNumber(cards.revoked ?? 0)} 张`,
      },
      {
        label: "存量迁移设备数",
        value: stats.legacyClaims ?? 0,
        foot: "已完成离线转云端认领设备",
      },
    ];

    els.overviewMetrics.innerHTML = metrics
      .map(
        (m) => `
        <div class="metric-card">
          <div class="metric-label">${escapeHtml(m.label)}</div>
          <div class="metric-value">${escapeHtml(formatNumber(m.value))}</div>
          <div class="metric-foot">${escapeHtml(m.foot)}</div>
        </div>
      `
      )
      .join("");

    const healthRows = [
      {
        title: "Resend 邮件找回服务",
        desc: "用于发送 6 位邮箱重置密码验证码与发信连通性测试",
        badgeText: stats.resendConfigured ? "已配置" : "未配置",
        badgeClass: stats.resendConfigured ? "badge-success" : "badge-warning",
      },
      {
        title: "离线凭据签名密钥（Ed25519）",
        desc: "用于签发客户端静默离线授权凭据（LEASE1）",
        badgeText: stats.leaseKeyConfigured ? "已配置" : "未配置",
        badgeClass: stats.leaseKeyConfigured ? "badge-success" : "badge-danger",
      },
    ];

    els.overviewHealthList.innerHTML = healthRows
      .map(
        (row) => `
        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">${escapeHtml(row.title)}</div>
            <p class="setting-desc">${escapeHtml(row.desc)}</p>
          </div>
          <span class="badge ${row.badgeClass}">${escapeHtml(row.badgeText)}</span>
        </div>
      `
      )
      .join("");

    // Breakdown by card plan
    const byPlan = cards.byPlan || {};
    const formatPlanSummary = (planKey, label) => {
      const entry = byPlan[planKey];
      if (entry && typeof entry === "object") {
        const unused = entry.unused ?? 0;
        const used = entry.used ?? 0;
        const revoked = entry.revoked ?? 0;
        return {
          title: label,
          desc: `未使用 ${formatNumber(unused)} / 已兑换 ${formatNumber(used)} / 已作废 ${formatNumber(revoked)}`,
          value: `共 ${formatNumber(unused + used + revoked)} 张`,
        };
      }
      const total = Number(entry || 0);
      return {
        title: label,
        desc: "累计生成总量",
        value: `${formatNumber(total)} 张`,
      };
    };

    const breakdownRows = [
      formatPlanSummary("monthly", "月卡（30天）卡密分布"),
      formatPlanSummary("yearly", "年卡（365天）卡密分布"),
      formatPlanSummary("permanent", "永久激活卡密分布"),
    ];

    els.overviewBreakdownList.innerHTML = breakdownRows
      .map(
        (row) => `
        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-title">${escapeHtml(row.title)}</div>
            <p class="setting-desc tabular-nums">${escapeHtml(row.desc)}</p>
          </div>
          <span class="setting-value">${escapeHtml(row.value)}</span>
        </div>
      `
      )
      .join("");
  }

  async function loadOverview() {
    state.overviewLoading = true;
    renderOverviewSkeleton();
    try {
      const res = await apiRequest("/api/admin/stats");
      state.stats = res.stats || {};
      renderOverview(state.stats);
      markUpdatedNow();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载数据概览失败", "danger");
        els.overviewMetrics.innerHTML = `
          <div class="metric-card" style="grid-column: 1 / -1;">
            <div class="empty-title">数据加载失败</div>
            <div class="empty-desc">${escapeHtml(err.message || "请点击右上角刷新重试")}</div>
          </div>
        `;
      }
    } finally {
      state.overviewLoading = false;
    }
  }

  // =========================================================================
  // Tab 2: Cards Management
  // =========================================================================
  function renderTableSkeleton(tbody, colCount, rows = 6) {
    tbody.innerHTML = Array.from({ length: rows })
      .map(
        () => `
        <tr>
          ${Array.from({ length: colCount })
            .map(
              (_, i) =>
                `<td><div class="skeleton" style="width: ${i === 0 ? "140px" : i === colCount - 1 ? "64px" : "80px"}; height: 16px;"></div></td>`
            )
            .join("")}
        </tr>
      `
      )
      .join("");
  }

  function planBadge(planType) {
    if (planType === "permanent") {
      return `<span class="badge badge-info">永久激活</span>`;
    }
    if (planType === "yearly") {
      return `<span class="badge badge-success">年卡</span>`;
    }
    if (planType === "monthly") {
      return `<span class="badge badge-neutral">月卡</span>`;
    }
    return `<span class="badge badge-neutral">未激活</span>`;
  }

  function cardStatusBadge(status) {
    if (status === "unused") {
      return `<span class="badge badge-success">未使用</span>`;
    }
    if (status === "used") {
      return `<span class="badge badge-info">已使用</span>`;
    }
    if (status === "revoked") {
      return `<span class="badge badge-danger">已作废</span>`;
    }
    return `<span class="badge badge-neutral">${escapeHtml(status || "未知")}</span>`;
  }

  function renderCardsTable() {
    const { items } = state.cards;
    if (!items.length) {
      els.cardsTbody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-cell">
            <div class="empty-title">暂无符合条件的卡密记录</div>
            <div class="empty-desc">可在上方批量制卡，或调整筛选条件重新查询</div>
          </td>
        </tr>
      `;
      return;
    }

    els.cardsTbody.innerHTML = items
      .map((card) => {
        const planLabel = PLAN_LABELS[card.planType] || card.planType;
        const emailText = card.usedByEmail || (card.usedByUserId ? `用户ID: ${card.usedByUserId}` : "-");
        const createdText = formatDateTime(card.createdAt);
        const usedText = card.usedAt ? formatDateTime(card.usedAt) : "-";
        const actionHtml =
          card.status === "unused"
            ? `<button type="button" class="btn btn-danger-outline btn-xs" data-action="revoke-card" data-card-id="${escapeHtml(card.id)}" data-card-code="${escapeHtml(card.code)}">作废</button>`
            : `<span class="muted-meta">-</span>`;

        return `
          <tr>
            <td>
              <button type="button" class="code-copy-btn" data-copy-code="${escapeHtml(card.code)}" title="点击复制卡密">
                <span>${escapeHtml(card.code)}</span>
              </button>
            </td>
            <td>${escapeHtml(planLabel)}</td>
            <td>${cardStatusBadge(card.status)}</td>
            <td>
              ${
                card.batchNo
                  ? `<button type="button" class="batch-link-btn" data-filter-batch="${escapeHtml(card.batchNo)}" title="点击按此批次筛选">${escapeHtml(card.batchNo)}</button>`
                  : `<span class="muted-meta">-</span>`
              }
            </td>
            <td><div class="cell-ellipsis" title="${escapeHtml(card.note || "")}">${escapeHtml(card.note || "-")}</div></td>
            <td><div class="cell-ellipsis" title="${escapeHtml(emailText)}">${escapeHtml(emailText)}</div></td>
            <td>
              <div class="cell-stack tabular-nums">
                <span>创建：${escapeHtml(createdText)}</span>
                <span class="cell-sub">使用：${escapeHtml(usedText)}</span>
              </div>
            </td>
            <td class="col-actions">
              <div class="row-actions">${actionHtml}</div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  function renderPagination(container, page, pageSize, total, onPageChange) {
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    container.innerHTML = `
      <div>共 <strong>${escapeHtml(formatNumber(total))}</strong> 条记录，当前第 ${escapeHtml(page)} / ${escapeHtml(totalPages)} 页</div>
      <div class="pagination-controls">
        <button type="button" class="btn btn-secondary btn-sm" data-page-prev ${page <= 1 ? "disabled" : ""}>上一页</button>
        <button type="button" class="btn btn-secondary btn-sm" data-page-next ${page >= totalPages ? "disabled" : ""}>下一页</button>
      </div>
    `;

    const prevBtn = container.querySelector("[data-page-prev]");
    const nextBtn = container.querySelector("[data-page-next]");
    if (prevBtn) prevBtn.addEventListener("click", () => onPageChange(page - 1));
    if (nextBtn) nextBtn.addEventListener("click", () => onPageChange(page + 1));
  }

  function buildCardsQueryParams(page, pageSize = PAGE_SIZE) {
    const params = new URLSearchParams();
    const f = state.cards.filters;
    if (f.status) params.set("status", f.status);
    if (f.planType) params.set("planType", f.planType);
    if (f.batchNo) params.set("batchNo", f.batchNo);
    if (f.q) params.set("q", f.q);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    return params.toString();
  }

  async function loadCards() {
    state.cards.loading = true;
    renderTableSkeleton(els.cardsTbody, 8, 6);

    try {
      const qs = buildCardsQueryParams(state.cards.page, state.cards.pageSize);
      const res = await apiRequest(`/api/admin/cards?${qs}`);
      const rawItems = Array.isArray(res.items) ? res.items : [];
      state.cards.items = rawItems.map(normalizeCard);
      state.cards.total = Number(res.total ?? rawItems.length);
      state.cards.page = Number(res.page ?? state.cards.page);
      state.cards.pageSize = Number(res.pageSize ?? PAGE_SIZE);

      renderCardsTable();
      renderPagination(
        els.cardsPagination,
        state.cards.page,
        state.cards.pageSize,
        state.cards.total,
        (nextPage) => {
          state.cards.page = nextPage;
          loadCards();
        }
      );
      markUpdatedNow();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载卡密列表失败", "danger");
        els.cardsTbody.innerHTML = `
          <tr>
            <td colspan="8" class="empty-cell">
              <div class="empty-title">卡密列表加载失败</div>
              <div class="empty-desc">${escapeHtml(err.message || "请稍后重试")}</div>
            </td>
          </tr>
        `;
      }
    } finally {
      state.cards.loading = false;
    }
  }

  async function handleGenerateCards(event) {
    event.preventDefault();
    const planType = els.genPlanType.value;
    const count = Number.parseInt(els.genCount.value, 10);
    const batchNo = els.genBatchNo.value.trim();
    const note = els.genNote.value.trim();

    if (!Number.isInteger(count) || count < 1 || count > 500) {
      showToast("生成数量必须为 1 至 500 之间的整数", "danger");
      els.genCount.focus();
      return;
    }

    els.genSubmitBtn.disabled = true;
    try {
      const payload = { planType, count };
      if (batchNo) payload.batchNo = batchNo;
      if (note) payload.note = note;

      const res = await apiRequest("/api/admin/cards/generate", {
        method: "POST",
        body: payload,
      });

      const rawCards = Array.isArray(res.cards) ? res.cards : [];
      const codes = rawCards.map((item) => (typeof item === "string" ? item : item.code || "")).filter(Boolean);
      const resolvedBatchNo = res.batchNo || (rawCards[0] && rawCards[0].batchNo) || batchNo || "-";

      state.lastGenerated = {
        batchNo: resolvedBatchNo,
        planType,
        note,
        codes,
        createdAt: new Date().toISOString(),
      };

      openGeneratedCardsModal(state.lastGenerated);
      showToast(`已成功生成 ${codes.length} 张${PLAN_SHORT_LABELS[planType] || ""}卡密`, "success");

      // Refresh table to page 1 so newly generated cards appear immediately
      state.cards.page = 1;
      await loadCards();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "批量生成卡密失败", "danger");
      }
    } finally {
      els.genSubmitBtn.disabled = false;
    }
  }

  function openGeneratedCardsModal(info) {
    els.genModalSubtitle.textContent = "请及时复制或导出保存，随后也可在卡密列表中按批次检索";
    els.genModalMeta.innerHTML = `
      <span>批次号：<strong class="mono">${escapeHtml(info.batchNo)}</strong></span>
      <span>类型：<strong>${escapeHtml(PLAN_LABELS[info.planType] || info.planType)}</strong></span>
      <span>数量：<strong>${escapeHtml(formatNumber(info.codes.length))} 张</strong></span>
      ${info.note ? `<span>备注：<strong>${escapeHtml(info.note)}</strong></span>` : ""}
    `;
    els.genModalTextarea.value = info.codes.join("\n");
    openModal(els.modalGeneratedCards);
  }

  async function handleExportFilteredCardsCsv() {
    els.exportCardsCsvBtn.disabled = true;
    try {
      // Fetch all matching pages (up to 40 pages = 2000 rows safely)
      const allItems = [];
      let page = 1;
      const maxPages = 40;

      while (page <= maxPages) {
        const qs = buildCardsQueryParams(page, 100);
        const res = await apiRequest(`/api/admin/cards?${qs}`);
        const batch = (Array.isArray(res.items) ? res.items : []).map(normalizeCard);
        allItems.push(...batch);
        const total = Number(res.total ?? allItems.length);
        if (allItems.length >= total || batch.length === 0) {
          break;
        }
        page += 1;
      }

      if (!allItems.length) {
        showToast("当前筛选条件下没有可导出的卡密", "info");
        return;
      }

      const header = ["卡密", "类型", "状态", "批次号", "备注", "兑换用户邮箱", "创建时间", "使用时间"];
      const lines = [header.map(csvEscape).join(",")];
      for (const c of allItems) {
        lines.push(
          [
            c.code,
            PLAN_LABELS[c.planType] || c.planType,
            CARD_STATUS_LABELS[c.status] || c.status,
            c.batchNo,
            c.note,
            c.usedByEmail || "",
            formatDateTime(c.createdAt),
            c.usedAt ? formatDateTime(c.usedAt) : "",
          ]
            .map(csvEscape)
            .join(",")
        );
      }

      const stamp = new Date().toISOString().slice(0, 10);
      const batchSuffix = state.cards.filters.batchNo ? `_${state.cards.filters.batchNo}` : "";
      downloadFile(
        `pdf-guard-cards${batchSuffix}_${stamp}.csv`,
        `\uFEFF${lines.join("\r\n")}`,
        "text/csv;charset=utf-8;"
      );
      showToast(`已导出 ${allItems.length} 条卡密记录（CSV）`, "success");
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "导出 CSV 失败", "danger");
      }
    } finally {
      els.exportCardsCsvBtn.disabled = false;
    }
  }

  function promptRevokeSingleCard(cardId, cardCode) {
    openConfirmModal({
      title: "作废未使用卡密",
      message: `确认作废卡密「${cardCode}」吗？作废后该卡密将立即失效且无法恢复，不影响已使用的其他卡密。`,
      confirmText: "确认作废",
      danger: true,
      onConfirm: async () => {
        const res = await apiRequest("/api/admin/cards/revoke", {
          method: "POST",
          body: { ids: [cardId] },
        });
        const count = Number(res.revokedCount ?? 1);
        showToast(count > 0 ? "卡密已作废" : "该卡密状态已变更，未执行作废", count > 0 ? "success" : "info");
        await loadCards();
      },
    });
  }

  function promptRevokeBatchCards() {
    const currentBatch = els.cardsFilterBatch.value.trim() || state.cards.filters.batchNo;
    openConfirmModal({
      title: "按批次作废未使用卡密",
      message: "仅作废指定批次下状态为「未使用」的卡密，已被用户兑换的卡密不受影响。此操作不可撤销。",
      confirmText: "确认批量作废",
      danger: true,
      input: {
        label: "目标批次号",
        placeholder: "请输入要作废的批次号",
        value: currentBatch,
        required: true,
      },
      onConfirm: async (inputValue) => {
        const targetBatch = (inputValue || "").trim();
        if (!targetBatch) {
          throw new Error("请输入目标批次号");
        }
        const res = await apiRequest("/api/admin/cards/revoke", {
          method: "POST",
          body: { batchNo: targetBatch },
        });
        const count = Number(res.revokedCount ?? 0);
        showToast(
          count > 0
            ? `已作废批次 ${targetBatch} 下 ${count} 张未使用卡密`
            : `批次 ${targetBatch} 下没有可作废的未使用卡密`,
          count > 0 ? "success" : "info"
        );
        await loadCards();
      },
    });
  }

  // =========================================================================
  // Tab 3: Users Management
  // =========================================================================
  function renderUserExpiryCell(user) {
    if (user.permanent || user.planType === "permanent") {
      return `<span class="cell-primary">永久有效</span>`;
    }
    if (!user.expiresAt) {
      return `<span class="muted-meta">-</span>`;
    }
    const ts = Date.parse(user.expiresAt);
    const expired = Number.isFinite(ts) && ts < Date.now();
    return `
      <div class="cell-stack tabular-nums">
        <span>${escapeHtml(formatDateTime(user.expiresAt))}</span>
        ${expired ? `<span class="cell-sub" style="color: var(--danger-text);">已过期</span>` : ""}
      </div>
    `;
  }

  function renderUsersTable() {
    const { items } = state.users;
    if (!items.length) {
      els.usersTbody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-cell">
            <div class="empty-title">暂无符合条件的用户记录</div>
            <div class="empty-desc">可尝试清空筛选条件或更换搜索关键词</div>
          </td>
        </tr>
      `;
      return;
    }

    els.usersTbody.innerHTML = items
      .map((user) => {
        const isBanned = user.status === "banned";
        const statusHtml = isBanned
          ? `<div class="cell-stack">
               <div><span class="badge badge-danger">已封禁</span></div>
               ${user.banReason ? `<span class="cell-sub cell-ellipsis" title="${escapeHtml(user.banReason)}">${escapeHtml(user.banReason)}</span>` : ""}
             </div>`
          : `<span class="badge badge-success">正常</span>`;

        return `
          <tr>
            <td>
              <div class="cell-primary">${escapeHtml(user.email)}</div>
            </td>
            <td>${planBadge(user.planType)}</td>
            <td>${renderUserExpiryCell(user)}</td>
            <td class="tabular-nums">${escapeHtml(user.activeSessions)} / ${escapeHtml(user.maxOnlineDevices)}</td>
            <td class="tabular-nums">${escapeHtml(user.legacyClaimsCount)}</td>
            <td>${statusHtml}</td>
            <td class="tabular-nums">${escapeHtml(formatDateTime(user.createdAt))}</td>
            <td class="col-actions">
              <div class="row-actions">
                <button type="button" class="btn btn-secondary btn-xs" data-action="edit-user" data-user-id="${escapeHtml(user.id)}">编辑权益</button>
                <button type="button" class="btn btn-ghost btn-xs" data-action="kick-user" data-user-id="${escapeHtml(user.id)}">强制下线</button>
                ${
                  isBanned
                    ? `<button type="button" class="btn btn-secondary btn-xs" data-action="unban-user" data-user-id="${escapeHtml(user.id)}">解封</button>`
                    : `<button type="button" class="btn btn-danger-outline btn-xs" data-action="ban-user" data-user-id="${escapeHtml(user.id)}">封禁</button>`
                }
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  async function loadUsers() {
    state.users.loading = true;
    renderTableSkeleton(els.usersTbody, 8, 6);

    try {
      const params = new URLSearchParams();
      const f = state.users.filters;
      if (f.q) params.set("q", f.q);
      if (f.planType) params.set("planType", f.planType);
      if (f.status) params.set("status", f.status);
      params.set("page", String(state.users.page));
      params.set("pageSize", String(state.users.pageSize));

      const res = await apiRequest(`/api/admin/users?${params.toString()}`);
      const rawItems = Array.isArray(res.items) ? res.items : [];
      state.users.items = rawItems.map(normalizeUser);
      state.users.total = Number(res.total ?? rawItems.length);
      state.users.page = Number(res.page ?? state.users.page);
      state.users.pageSize = Number(res.pageSize ?? PAGE_SIZE);

      renderUsersTable();
      renderPagination(
        els.usersPagination,
        state.users.page,
        state.users.pageSize,
        state.users.total,
        (nextPage) => {
          state.users.page = nextPage;
          loadUsers();
        }
      );
      markUpdatedNow();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载用户列表失败", "danger");
        els.usersTbody.innerHTML = `
          <tr>
            <td colspan="8" class="empty-cell">
              <div class="empty-title">用户列表加载失败</div>
              <div class="empty-desc">${escapeHtml(err.message || "请稍后重试")}</div>
            </td>
          </tr>
        `;
      }
    } finally {
      state.users.loading = false;
    }
  }

  function syncEditUserExpiryVisibility(autoPrefill = false) {
    const plan = els.editUserPlan.value;
    const needsExpiry = plan === "monthly" || plan === "yearly";
    els.editUserExpiryGroup.hidden = !needsExpiry;
    if (autoPrefill && needsExpiry && !els.editUserExpires.value) {
      const days = plan === "yearly" ? 365 : 30;
      const nextDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      els.editUserExpires.value = toDatetimeLocalValue(nextDate.toISOString());
    }
  }

  function generateRandomPassword(length = 10) {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
    const digits = "23456789";
    const uppers = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    const lowers = "abcdefghijkmnpqrstuvwxyz";

    const randomIndex = (max) => {
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const limit = Math.floor(256 / max) * max;
        const buf = new Uint8Array(1);
        let val = 256;
        while (val >= limit) {
          window.crypto.getRandomValues(buf);
          val = buf[0];
        }
        return val % max;
      }
      return Math.floor(Math.random() * max);
    };

    const chars = [
      uppers[randomIndex(uppers.length)],
      lowers[randomIndex(lowers.length)],
      digits[randomIndex(digits.length)],
    ];
    while (chars.length < length) {
      chars.push(alphabet[randomIndex(alphabet.length)]);
    }
    for (let i = chars.length - 1; i > 0; i -= 1) {
      const j = randomIndex(i + 1);
      const tmp = chars[i];
      chars[i] = chars[j];
      chars[j] = tmp;
    }
    return chars.join("");
  }

  function openEditUserModal(user) {
    state.editingUser = user;
    els.editUserEmailSubtitle.textContent = `当前账号：${user.email}`;
    els.editUserEmail.value = user.email || "";
    els.editUserNewPassword.value = "";
    els.editUserPlan.value = user.planType || "none";
    els.editUserExpires.value = toDatetimeLocalValue(user.expiresAt);
    els.editUserMaxDevices.value = String(user.maxOnlineDevices || 1);
    els.editUserError.hidden = true;
    els.editUserError.textContent = "";
    syncEditUserExpiryVisibility(false);
    openModal(els.modalEditUser);
  }

  function extendEditUserDays(days) {
    if (els.editUserPlan.value === "none" || els.editUserPlan.value === "permanent") {
      els.editUserPlan.value = days >= 365 ? "yearly" : "monthly";
      syncEditUserExpiryVisibility();
    }

    const nowMs = Date.now();
    let baseMs = nowMs;
    if (els.editUserExpires.value) {
      const parsed = Date.parse(els.editUserExpires.value);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        baseMs = parsed;
      }
    }
    const nextDate = new Date(baseMs + days * 24 * 60 * 60 * 1000);
    els.editUserExpires.value = toDatetimeLocalValue(nextDate.toISOString());
  }

  async function handleEditUserSubmit(event) {
    event.preventDefault();
    const user = state.editingUser;
    if (!user) return;

    const rawEmail = els.editUserEmail.value.trim().toLowerCase();
    const originalEmail = String(user.email || "").trim().toLowerCase();
    const newPassword = els.editUserNewPassword.value;
    const planType = els.editUserPlan.value;
    const maxOnlineDevices = Number.parseInt(els.editUserMaxDevices.value, 10);

    if (!rawEmail) {
      els.editUserError.textContent = "登录邮箱不能为空";
      els.editUserError.hidden = false;
      els.editUserEmail.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      els.editUserError.textContent = "邮箱格式不正确，请检查后重新输入";
      els.editUserError.hidden = false;
      els.editUserEmail.focus();
      return;
    }
    if (newPassword.length > 0 && newPassword.length < 6) {
      els.editUserError.textContent = "新密码长度不能少于 6 位";
      els.editUserError.hidden = false;
      els.editUserNewPassword.focus();
      return;
    }
    if (!Number.isInteger(maxOnlineDevices) || maxOnlineDevices < 1 || maxOnlineDevices > 10) {
      els.editUserError.textContent = "最大同时在线设备数须为 1 至 10 之间的整数";
      els.editUserError.hidden = false;
      return;
    }

    const payload = { planType, maxOnlineDevices };
    const emailModified = rawEmail !== originalEmail;
    if (emailModified) {
      payload.email = rawEmail;
    }
    if (newPassword.length > 0) {
      payload.newPassword = newPassword;
    }

    if (planType === "permanent" || planType === "none") {
      payload.expiresAt = null;
    } else {
      if (!els.editUserExpires.value) {
        els.editUserError.textContent = "请设置到期时间，或点击下方 +30天 / +365天 快捷延期";
        els.editUserError.hidden = false;
        return;
      }
      const parsed = new Date(els.editUserExpires.value);
      if (Number.isNaN(parsed.getTime())) {
        els.editUserError.textContent = "到期时间格式无效";
        els.editUserError.hidden = false;
        return;
      }
      payload.expiresAt = parsed.toISOString();
    }

    els.editUserError.hidden = true;
    els.editUserSubmit.disabled = true;

    try {
      const res = await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: payload,
      });
      closeModal(els.modalEditUser);
      els.editUserNewPassword.value = "";

      const resolvedEmail = (res.user && res.user.email) || (emailModified ? rawEmail : user.email);
      const emailChanged = Boolean(res.emailChanged ?? emailModified);
      const passwordReset = Boolean(res.passwordReset ?? newPassword.length > 0);

      if (emailChanged && passwordReset) {
        showToast(`已更新 ${resolvedEmail} 的绑定邮箱与权益，密码已重置并强制下线旧设备`, "success");
      } else if (passwordReset) {
        showToast(`已保存 ${resolvedEmail} 的修改，密码已重置并强制下线旧设备`, "success");
      } else if (emailChanged) {
        showToast(`已更新 ${resolvedEmail} 的绑定邮箱与会员权益`, "success");
      } else {
        showToast(`已更新 ${resolvedEmail} 的会员权益`, "success");
      }

      await loadUsers();
    } catch (err) {
      if (err.status !== 401) {
        els.editUserError.textContent = err.message || "保存用户信息失败";
        els.editUserError.hidden = false;
      }
    } finally {
      els.editUserSubmit.disabled = false;
    }
  }

  function promptKickUser(user) {
    openConfirmModal({
      title: "强制下线用户设备",
      message: `确认强制下线 ${user.email} 的全部在线设备吗？当前在线设备数：${user.activeSessions} 台，下线后该用户需重新登录。`,
      confirmText: "确认强制下线",
      danger: true,
      onConfirm: async () => {
        const res = await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}/kick`, {
          method: "POST",
        });
        const kicked = Number(res.kickedCount ?? 0);
        showToast(
          kicked > 0 ? `已强制下线 ${user.email} 的 ${kicked} 台在线设备` : `${user.email} 当前无在线设备`,
          kicked > 0 ? "success" : "info"
        );
        await loadUsers();
      },
    });
  }

  function promptBanUser(user) {
    openConfirmModal({
      title: "封禁用户账号",
      message: `确认封禁账号 ${user.email} 吗？封禁后将立即踢出其全部在线设备，并禁止重新登录。`,
      confirmText: "确认封禁",
      danger: true,
      input: {
        label: "封禁原因（可选）",
        placeholder: "例如：异常共享账号或违规使用",
        value: user.banReason || "",
        required: false,
      },
      onConfirm: async (banReason) => {
        await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, {
          method: "PATCH",
          body: {
            status: "banned",
            banReason: (banReason || "").trim() || null,
          },
        });
        showToast(`已封禁账号 ${user.email}`, "success");
        await loadUsers();
      },
    });
  }

  function promptUnbanUser(user) {
    openConfirmModal({
      title: "解除账号封禁",
      message: `确认解除账号 ${user.email} 的封禁状态吗？解封后该用户可恢复正常登录与使用。`,
      confirmText: "确认解封",
      danger: false,
      onConfirm: async () => {
        await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, {
          method: "PATCH",
          body: {
            status: "active",
            banReason: null,
          },
        });
        showToast(`已解封账号 ${user.email}`, "success");
        await loadUsers();
      },
    });
  }

  // =========================================================================
  // Tab 4: Offline Grants Management
  // =========================================================================
  function normalizeOfflineGrant(raw) {
    return {
      id: raw.id,
      machineCode: raw.machineCode ?? raw.machine_code ?? "",
      note: raw.note ?? "",
      status: raw.status ?? "pending",
      claimedAt: raw.claimedAt ?? raw.claimed_at ?? null,
      createdAt: raw.createdAt ?? raw.created_at ?? null,
      updatedAt: raw.updatedAt ?? raw.updated_at ?? null,
    };
  }

  function formatMachineCodeInput(raw) {
    const cleaned = String(raw || "")
      .replace(/[^0-9a-fA-F]/g, "")
      .toUpperCase();
    if (cleaned.length === 32) {
      return cleaned.match(/.{1,4}/g).join("-");
    }
    return String(raw || "").trim().toUpperCase();
  }

  function parseValidMachineCode(raw) {
    const cleaned = String(raw || "")
      .replace(/[^0-9a-fA-F]/g, "")
      .toUpperCase();
    if (!/^[0-9A-F]{32}$/.test(cleaned)) {
      return null;
    }
    return cleaned.match(/.{1,4}/g).join("-");
  }

  function offlineGrantStatusBadge(status) {
    if (status === "pending") {
      return `<span class="badge badge-warning">待领取</span>`;
    }
    if (status === "claimed") {
      return `<span class="badge badge-success">已领取</span>`;
    }
    if (status === "migrated") {
      return `<span class="badge badge-info">已转云端</span>`;
    }
    if (status === "revoked") {
      return `<span class="badge badge-danger">已撤销</span>`;
    }
    return `<span class="badge badge-neutral">${escapeHtml(status || "未知")}</span>`;
  }

  function renderOfflineGrantsTable() {
    const { items } = state.offlineGrants;
    if (!items.length) {
      els.ogTbody.innerHTML = `
        <tr>
          <td colspan="6" class="empty-cell">
            <div class="empty-title">暂无符合条件的离线授权记录</div>
            <div class="empty-desc">可在上方输入机器码远程下发离线永久授权，或调整筛选条件重新查询</div>
          </td>
        </tr>
      `;
      return;
    }

    els.ogTbody.innerHTML = items
      .map((grant) => {
        const canRevoke = grant.status === "pending" || grant.status === "claimed";
        const actionHtml = canRevoke
          ? `<button type="button" class="btn btn-danger-outline btn-xs" data-action="revoke-grant" data-grant-id="${escapeHtml(grant.id)}">撤销</button>`
          : `<span class="muted-meta">-</span>`;

        return `
          <tr>
            <td>
              <button type="button" class="code-copy-btn tabular-nums" data-copy-machine="${escapeHtml(grant.machineCode)}" title="点击复制机器码">
                <span>${escapeHtml(grant.machineCode)}</span>
              </button>
            </td>
            <td>${offlineGrantStatusBadge(grant.status)}</td>
            <td><div class="cell-ellipsis" title="${escapeHtml(grant.note || "")}">${escapeHtml(grant.note || "-")}</div></td>
            <td class="tabular-nums">${escapeHtml(formatDateTime(grant.createdAt))}</td>
            <td class="tabular-nums">${grant.claimedAt ? escapeHtml(formatDateTime(grant.claimedAt)) : "-"}</td>
            <td class="col-actions">
              <div class="row-actions">${actionHtml}</div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  async function loadOfflineGrants() {
    state.offlineGrants.loading = true;
    renderTableSkeleton(els.ogTbody, 6, 6);

    try {
      const params = new URLSearchParams();
      const f = state.offlineGrants.filters;
      if (f.q) params.set("q", f.q);
      if (f.status) params.set("status", f.status);
      params.set("page", String(state.offlineGrants.page));
      params.set("pageSize", String(state.offlineGrants.pageSize));

      const res = await apiRequest(`/api/admin/offline-grants?${params.toString()}`);
      const rawItems = Array.isArray(res.items) ? res.items : [];
      state.offlineGrants.items = rawItems.map(normalizeOfflineGrant);
      state.offlineGrants.total = Number(res.total ?? rawItems.length);
      state.offlineGrants.page = Number(res.page ?? state.offlineGrants.page);
      state.offlineGrants.pageSize = Number(res.pageSize ?? PAGE_SIZE);

      renderOfflineGrantsTable();
      renderPagination(
        els.ogPagination,
        state.offlineGrants.page,
        state.offlineGrants.pageSize,
        state.offlineGrants.total,
        (nextPage) => {
          state.offlineGrants.page = nextPage;
          loadOfflineGrants();
        }
      );
      markUpdatedNow();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载离线授权记录失败", "danger");
        els.ogTbody.innerHTML = `
          <tr>
            <td colspan="6" class="empty-cell">
              <div class="empty-title">离线授权记录加载失败</div>
              <div class="empty-desc">${escapeHtml(err.message || "请稍后重试")}</div>
            </td>
          </tr>
        `;
      }
    } finally {
      state.offlineGrants.loading = false;
    }
  }

  async function handleCreateOfflineGrant(event) {
    event.preventDefault();
    const formatted = parseValidMachineCode(els.ogMachineCode.value);
    const note = els.ogNote.value.trim();

    if (!formatted) {
      els.ogError.textContent = "机器码格式不正确，应为 32 位十六进制字符（可带或不带连字符）";
      els.ogError.hidden = false;
      els.ogMachineCode.focus();
      return;
    }

    els.ogMachineCode.value = formatted;
    els.ogError.hidden = true;
    els.ogSubmitBtn.disabled = true;
    const labelSpan = els.ogSubmitBtn.querySelector(".btn-label");
    if (labelSpan) labelSpan.textContent = "正在下发...";

    try {
      const payload = { machineCode: formatted };
      if (note) payload.note = note;

      await apiRequest("/api/admin/offline-grants", {
        method: "POST",
        body: payload,
      });

      els.ogMachineCode.value = "";
      els.ogNote.value = "";
      showToast(`已为机器码 ${formatted} 下发离线永久授权`, "success");
      state.offlineGrants.page = 1;
      await loadOfflineGrants();
    } catch (err) {
      if (err.status !== 401) {
        els.ogError.textContent = err.message || "下发离线永久授权失败";
        els.ogError.hidden = false;
      }
    } finally {
      els.ogSubmitBtn.disabled = false;
      if (labelSpan) labelSpan.textContent = "下发离线永久权限";
    }
  }

  function promptRevokeOfflineGrant(grant) {
    openConfirmModal({
      title: "撤销离线永久授权",
      message: `确认撤销机器码「${grant.machineCode}」的离线永久授权吗？撤销后未领取的设备将无法领取；已领取到本地的设备属于纯离线授权，撤销仅阻止其再次领取。`,
      confirmText: "确认撤销",
      danger: true,
      onConfirm: async () => {
        await apiRequest(`/api/admin/offline-grants/${encodeURIComponent(grant.id)}/revoke`, {
          method: "POST",
        });
        showToast(`已撤销机器码 ${grant.machineCode} 的离线授权记录`, "success");
        await loadOfflineGrants();
      },
    });
  }

  // =========================================================================
  // Tab 5: Announcement Management
  // =========================================================================
  function getTodayDateString() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function switchAnnouncementSubTab(subTab) {
    const nextTab = subTab === "update" ? "update" : "client";
    state.announcement.subTab = nextTab;

    els.annSubtabClient.classList.toggle("is-active", nextTab === "client");
    els.annSubtabUpdate.classList.toggle("is-active", nextTab === "update");
    els.annSubtabClient.setAttribute("aria-selected", nextTab === "client" ? "true" : "false");
    els.annSubtabUpdate.setAttribute("aria-selected", nextTab === "update" ? "true" : "false");

    els.annPanelClient.hidden = nextTab !== "client";
    els.annPanelUpdate.hidden = nextTab !== "update";
  }

  function syncAnnouncementPreview() {
    const enabled = Boolean(els.annEnabled.checked);
    const title = els.annTitle.value.trim();
    const publishedAt = els.annPublishedAt.value.trim();
    const content = els.annContent.value;
    const updatedAt = (state.announcement.data && state.announcement.data.updatedAt) || "-";

    els.annTitleCount.textContent = `${els.annTitle.value.length} / 120`;
    els.annContentCount.textContent = `${content.length} / 10000`;

    const statusText = enabled ? "展示中" : "已暂停";
    const statusClass = `badge ${enabled ? "badge-success" : "badge-neutral"}`;
    els.annEnabledBadge.textContent = statusText;
    els.annEnabledBadge.className = statusClass;
    els.annPreviewStatus.textContent = statusText;
    els.annPreviewStatus.className = statusClass;
    els.annSubtabClientBadge.textContent = statusText;
    els.annSubtabClientBadge.className = statusClass;
    els.annPreviewPausedNote.hidden = enabled;

    els.annPreviewTitle.textContent = title || "（未填写公告标题）";
    els.annPreviewPublished.textContent = publishedAt || "保存时自动设为今天";
    els.annPreviewUpdated.textContent = updatedAt;

    if (content.trim()) {
      els.annPreviewContent.textContent = content;
      els.annPreviewContent.classList.remove("is-empty");
    } else {
      els.annPreviewContent.textContent = "（暂无公告正文内容）";
      els.annPreviewContent.classList.add("is-empty");
    }
  }

  function setAnnouncementFormDisabled(disabled) {
    els.annEnabled.disabled = disabled;
    els.annTitle.disabled = disabled;
    els.annPublishedAt.disabled = disabled;
    els.annSetToday.disabled = disabled;
    els.annContent.disabled = disabled;
    els.annSubmitBtn.disabled = disabled;
  }

  function applyAnnouncementData(ann) {
    const data = {
      enabled: Boolean(ann && ann.enabled !== false),
      title: String((ann && ann.title) || ""),
      publishedAt: String((ann && ann.publishedAt) || ""),
      updatedAt: String((ann && ann.updatedAt) || "-"),
      content: String((ann && ann.content) || ""),
    };
    state.announcement.data = data;

    els.annEnabled.checked = data.enabled;
    els.annTitle.value = data.title;
    els.annPublishedAt.value = data.publishedAt;
    els.annContent.value = data.content;
    els.annUpdatedAt.textContent = data.updatedAt || "-";
    els.annError.hidden = true;
    els.annError.textContent = "";

    syncAnnouncementPreview();
  }

  async function loadClientAnnouncement() {
    state.announcement.loading = true;
    setAnnouncementFormDisabled(true);
    els.annEnabledBadge.textContent = "加载中";
    els.annEnabledBadge.className = "badge badge-neutral";
    els.annPreviewStatus.textContent = "加载中";
    els.annPreviewStatus.className = "badge badge-neutral";
    els.annSubtabClientBadge.textContent = "加载中";
    els.annSubtabClientBadge.className = "badge badge-neutral";

    try {
      const res = await apiRequest("/api/admin/announcement");
      applyAnnouncementData(res.announcement || {});
      return true;
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载公告配置失败", "danger");
        els.annError.textContent = err.message || "加载公告配置失败，请点击右上角刷新重试";
        els.annError.hidden = false;
      }
      return false;
    } finally {
      state.announcement.loading = false;
      setAnnouncementFormDisabled(false);
    }
  }

  function parseUpdateNotesPreview(content) {
    return String(content || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim().replace(/^(?:\d+[.、)）]|[-*•·])\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 30);
  }

  function syncUpdateAnnouncementPreview() {
    const enabled = Boolean(els.updAnnEnabled.checked);
    const version = els.updAnnVersion.value.trim().replace(/^v/i, "");
    const title = els.updAnnTitle.value.trim();
    const publishedAt = els.updAnnPublishedAt.value.trim();
    const content = els.updAnnContent.value;
    const updatedAt = (state.updateAnnouncement.data && state.updateAnnouncement.data.updatedAt) || "-";

    els.updAnnTitleCount.textContent = `${els.updAnnTitle.value.length} / 120`;
    els.updAnnContentCount.textContent = `${content.length} / 10000`;

    const statusText = enabled ? "已启用" : "未启用";
    const statusClass = `badge ${enabled ? "badge-success" : "badge-neutral"}`;
    els.updAnnEnabledBadge.textContent = statusText;
    els.updAnnEnabledBadge.className = statusClass;
    els.updAnnPreviewStatus.textContent = statusText;
    els.updAnnPreviewStatus.className = statusClass;
    els.annSubtabUpdateBadge.textContent = statusText;
    els.annSubtabUpdateBadge.className = statusClass;
    els.updAnnPreviewPausedNote.hidden = enabled;

    const defaultTitle = version ? `更新日志 v${version}` : "更新日志（跟随当前最新版本）";
    els.updAnnPreviewTitle.textContent = title || defaultTitle;
    els.updAnnPreviewVersion.textContent = version ? `v${version}` : "跟随当前最新版本";
    els.updAnnPreviewPublished.textContent = publishedAt || (enabled ? "保存时自动设为今天" : "-");
    els.updAnnPreviewUpdated.textContent = updatedAt || "-";

    const notes = parseUpdateNotesPreview(content);
    els.updAnnPreviewSummary.textContent = notes[0] || "点击「立即升级」自动下载并完成安装更新。";

    if (content.trim()) {
      els.updAnnPreviewContent.textContent = content;
      els.updAnnPreviewContent.classList.remove("is-empty");
    } else {
      els.updAnnPreviewContent.textContent = "（暂无更新日志正文内容）";
      els.updAnnPreviewContent.classList.add("is-empty");
    }
  }

  function setUpdateAnnouncementFormDisabled(disabled) {
    els.updAnnEnabled.disabled = disabled;
    els.updAnnVersion.disabled = disabled;
    els.updAnnTitle.disabled = disabled;
    els.updAnnPublishedAt.disabled = disabled;
    els.updAnnSetToday.disabled = disabled;
    els.updAnnContent.disabled = disabled;
    els.updAnnSubmitBtn.disabled = disabled;
  }

  function applyUpdateAnnouncementData(raw) {
    const data = {
      enabled: Boolean(raw && raw.enabled === true),
      version: String((raw && raw.version) || ""),
      title: String((raw && raw.title) || ""),
      publishedAt: String((raw && raw.publishedAt) || ""),
      updatedAt: String((raw && raw.updatedAt) || "-"),
      content: String((raw && raw.content) || ""),
    };
    state.updateAnnouncement.data = data;

    els.updAnnEnabled.checked = data.enabled;
    els.updAnnVersion.value = data.version;
    els.updAnnTitle.value = data.title;
    els.updAnnPublishedAt.value = data.publishedAt;
    els.updAnnContent.value = data.content;
    els.updAnnUpdatedAt.textContent = data.updatedAt || "-";
    els.updAnnError.hidden = true;
    els.updAnnError.textContent = "";

    syncUpdateAnnouncementPreview();
  }

  async function loadUpdateAnnouncement() {
    state.updateAnnouncement.loading = true;
    setUpdateAnnouncementFormDisabled(true);
    els.updAnnEnabledBadge.textContent = "加载中";
    els.updAnnEnabledBadge.className = "badge badge-neutral";
    els.updAnnPreviewStatus.textContent = "加载中";
    els.updAnnPreviewStatus.className = "badge badge-neutral";
    els.annSubtabUpdateBadge.textContent = "加载中";
    els.annSubtabUpdateBadge.className = "badge badge-neutral";

    try {
      const res = await apiRequest("/api/admin/update-announcement");
      applyUpdateAnnouncementData(res.updateAnnouncement || {});
      return true;
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载更新日志配置失败", "danger");
        els.updAnnError.textContent = err.message || "加载更新日志配置失败，请点击右上角刷新重试";
        els.updAnnError.hidden = false;
      }
      return false;
    } finally {
      state.updateAnnouncement.loading = false;
      setUpdateAnnouncementFormDisabled(false);
    }
  }

  async function loadAnnouncement() {
    const [clientOk, updateOk] = await Promise.all([
      loadClientAnnouncement(),
      loadUpdateAnnouncement(),
    ]);
    if (clientOk || updateOk) {
      markUpdatedNow();
    }
  }

  async function handleSaveAnnouncement(event) {
    event.preventDefault();
    const enabled = Boolean(els.annEnabled.checked);
    const title = els.annTitle.value.trim();
    const publishedAt = els.annPublishedAt.value.trim();
    const content = els.annContent.value.trim();

    if (title.length > 120) {
      els.annError.textContent = "公告标题不能超过 120 个字符";
      els.annError.hidden = false;
      els.annTitle.focus();
      return;
    }
    if (content.length > 10000) {
      els.annError.textContent = "公告正文不能超过 10000 个字符";
      els.annError.hidden = false;
      els.annContent.focus();
      return;
    }
    if (enabled && (!title || !content)) {
      els.annError.textContent = "启用公告展示时，公告标题和公告正文不能为空";
      els.annError.hidden = false;
      if (!title) els.annTitle.focus();
      else els.annContent.focus();
      return;
    }

    els.annError.hidden = true;
    els.annSubmitBtn.disabled = true;
    const labelSpan = els.annSubmitBtn.querySelector(".btn-label");
    if (labelSpan) labelSpan.textContent = "正在保存...";

    try {
      const res = await apiRequest("/api/admin/announcement", {
        method: "PUT",
        body: {
          enabled,
          title,
          publishedAt,
          content,
        },
      });
      applyAnnouncementData(res.announcement || { enabled, title, publishedAt, content, updatedAt: "-" });
      markUpdatedNow();
      showToast(
        enabled ? "公告已保存并发布" : "公告已保存（当前为暂停展示状态）",
        "success"
      );
    } catch (err) {
      if (err.status !== 401) {
        els.annError.textContent = err.message || "保存公告失败，请稍后重试";
        els.annError.hidden = false;
      }
    } finally {
      els.annSubmitBtn.disabled = false;
      if (labelSpan) labelSpan.textContent = "保存并发布";
    }
  }

  async function handleSaveUpdateAnnouncement(event) {
    event.preventDefault();
    const enabled = Boolean(els.updAnnEnabled.checked);
    const version = els.updAnnVersion.value.trim().replace(/^v/i, "");
    const title = els.updAnnTitle.value.trim();
    const publishedAt = els.updAnnPublishedAt.value.trim();
    const content = els.updAnnContent.value.trim();

    if (version && (version.length > 32 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))) {
      els.updAnnError.textContent = "版本号格式不正确，请输入如 0.3.2 或 v0.3.2 格式";
      els.updAnnError.hidden = false;
      els.updAnnVersion.focus();
      return;
    }
    if (title.length > 120) {
      els.updAnnError.textContent = "更新标题长度不能超过 120 个字符";
      els.updAnnError.hidden = false;
      els.updAnnTitle.focus();
      return;
    }
    if (publishedAt.length > 32) {
      els.updAnnError.textContent = "发布日期长度不能超过 32 个字符";
      els.updAnnError.hidden = false;
      els.updAnnPublishedAt.focus();
      return;
    }
    if (content.length > 10000) {
      els.updAnnError.textContent = "更新日志正文长度不能超过 10000 个字符";
      els.updAnnError.hidden = false;
      els.updAnnContent.focus();
      return;
    }
    if (enabled && !content) {
      els.updAnnError.textContent = "启用软件更新日志时，更新日志正文不能为空";
      els.updAnnError.hidden = false;
      els.updAnnContent.focus();
      return;
    }

    els.updAnnError.hidden = true;
    els.updAnnSubmitBtn.disabled = true;
    const labelSpan = els.updAnnSubmitBtn.querySelector(".btn-label");
    if (labelSpan) labelSpan.textContent = "正在保存...";

    try {
      const res = await apiRequest("/api/admin/update-announcement", {
        method: "PUT",
        body: {
          enabled,
          version,
          title,
          publishedAt,
          content,
        },
      });
      applyUpdateAnnouncementData(
        res.updateAnnouncement || { enabled, version, title, publishedAt, content, updatedAt: "-" }
      );
      markUpdatedNow();
      showToast(
        enabled ? "软件更新日志已保存并发布" : "软件更新日志已保存（当前未启用，客户端使用默认日志）",
        "success"
      );
    } catch (err) {
      if (err.status !== 401) {
        els.updAnnError.textContent = err.message || "保存软件更新日志失败，请稍后重试";
        els.updAnnError.hidden = false;
      }
    } finally {
      els.updAnnSubmitBtn.disabled = false;
      if (labelSpan) labelSpan.textContent = "保存并发布";
    }
  }

  // =========================================================================
  // Tab 5: System Settings
  // =========================================================================
  function renderSettings(settings) {
    const resendConfigured = Boolean(settings.resendConfigured);
    const fromEmail = settings.resendFromEmail || "未设置";
    const leaseKeyConfigured = Boolean(settings.leaseKeyConfigured);

    els.settingsEmailStatus.innerHTML = `
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">Resend 邮件服务状态</div>
          <p class="setting-desc">检测 Worker 密钥 RESEND_API_KEY 是否已配置</p>
        </div>
        <span class="badge ${resendConfigured ? "badge-success" : "badge-warning"}">${resendConfigured ? "已配置" : "未配置"}</span>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">当前发件人地址</div>
          <p class="setting-desc">对应环境变量 RESEND_FROM_EMAIL（需在 Resend 控制台完成域名验证）</p>
        </div>
        <span class="setting-value mono">${escapeHtml(fromEmail)}</span>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title">离线凭据签名密钥（Ed25519）</div>
          <p class="setting-desc">对应 Worker 密钥 LEASE_SIGNING_PRIVATE_KEY</p>
        </div>
        <span class="badge ${leaseKeyConfigured ? "badge-success" : "badge-danger"}">${leaseKeyConfigured ? "已配置" : "未配置"}</span>
      </div>
    `;
  }

  async function loadSettings() {
    state.settings.loading = true;

    try {
      const res = await apiRequest("/api/admin/settings");
      state.settings.data = res.settings || {};
      renderSettings(state.settings.data);
      markUpdatedNow();
    } catch (err) {
      if (err.status !== 401) {
        showToast(err.message || "加载系统设置失败", "danger");
      }
    } finally {
      state.settings.loading = false;
    }
  }

  async function handleSendTestEmail(event) {
    event.preventDefault();
    const to = els.testEmailTo.value.trim();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      els.testEmailFeedback.className = "alert alert-danger";
      els.testEmailFeedback.textContent = "请输入格式正确的测试收件邮箱地址";
      els.testEmailFeedback.hidden = false;
      els.testEmailTo.focus();
      return;
    }

    els.testEmailFeedback.hidden = true;
    els.testEmailSubmit.disabled = true;

    try {
      const res = await apiRequest("/api/admin/test-email", {
        method: "POST",
        body: { to },
      });
      els.testEmailFeedback.className = "alert alert-success";
      const idSuffix = res && res.messageId ? `（邮件编号：${res.messageId}）` : "";
      els.testEmailFeedback.textContent =
        (res && res.message) || `测试邮件已提交发送至 ${to}${idSuffix}，请检查收件箱或垃圾邮件文件夹`;
      els.testEmailFeedback.hidden = false;
      showToast("测试邮件发送成功", "success");
    } catch (err) {
      if (err.status !== 401) {
        els.testEmailFeedback.className = "alert alert-danger";
        els.testEmailFeedback.textContent = err.message || "测试邮件发送失败，请检查 Resend 配置";
        els.testEmailFeedback.hidden = false;
      }
    } finally {
      els.testEmailSubmit.disabled = false;
    }
  }

  // =========================================================================
  // Modals
  // =========================================================================
  function openModal(modalEl) {
    modalEl.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeModal(modalEl) {
    modalEl.hidden = true;
    const anyOpen = Array.from(document.querySelectorAll(".modal-overlay")).some((m) => !m.hidden);
    if (!anyOpen) {
      document.body.style.overflow = "";
    }
  }

  function closeAllModals() {
    document.querySelectorAll(".modal-overlay").forEach((m) => {
      m.hidden = true;
    });
    document.body.style.overflow = "";
  }

  function openConfirmModal(opts) {
    els.confirmTitle.textContent = opts.title || "确认操作";
    els.confirmMessage.textContent = opts.message || "";
    els.confirmError.hidden = true;
    els.confirmError.textContent = "";
    els.confirmSubmitBtn.textContent = opts.confirmText || "确认";
    els.confirmSubmitBtn.className = opts.danger ? "btn btn-danger" : "btn btn-primary";
    els.confirmSubmitBtn.disabled = false;

    if (opts.input) {
      els.confirmInputGroup.hidden = false;
      els.confirmInputLabel.textContent = opts.input.label || "";
      els.confirmInput.placeholder = opts.input.placeholder || "";
      els.confirmInput.value = opts.input.value || "";
      els.confirmInput.required = Boolean(opts.input.required);
    } else {
      els.confirmInputGroup.hidden = true;
      els.confirmInput.value = "";
      els.confirmInput.required = false;
    }

    state.confirmHandler = opts.onConfirm;
    openModal(els.modalConfirm);
    if (opts.input) {
      window.setTimeout(() => els.confirmInput.focus(), 30);
    }
  }

  async function handleConfirmSubmit(event) {
    event.preventDefault();
    if (!state.confirmHandler) return;

    els.confirmError.hidden = true;
    els.confirmSubmitBtn.disabled = true;

    try {
      const val = els.confirmInputGroup.hidden ? undefined : els.confirmInput.value;
      await state.confirmHandler(val);
      state.confirmHandler = null;
      closeModal(els.modalConfirm);
    } catch (err) {
      if (err.status !== 401) {
        els.confirmError.textContent = err.message || "操作失败，请稍后重试";
        els.confirmError.hidden = false;
      }
    } finally {
      els.confirmSubmitBtn.disabled = false;
    }
  }

  // =========================================================================
  // Event Binding
  // =========================================================================
  function bindEvents() {
    // Login & Logout
    els.loginForm.addEventListener("submit", handleLoginSubmit);
    els.logoutBtn.addEventListener("click", handleLogout);

    // Sidebar Navigation
    document.querySelectorAll(".sidebar-nav .nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        if (tab) switchTab(tab);
      });
    });

    els.mobileMenuBtn.addEventListener("click", openMobileSidebar);
    els.sidebarBackdrop.addEventListener("click", closeMobileSidebar);
    els.refreshCurrentBtn.addEventListener("click", () => refreshActiveTab());

    els.gotoSettingsBtn.addEventListener("click", () => switchTab("settings"));
    els.gotoCardsBtn.addEventListener("click", () => switchTab("cards"));

    // Generate Cards Form
    els.genForm.addEventListener("submit", handleGenerateCards);
    document.querySelectorAll("[data-quick-count]").forEach((btn) => {
      btn.addEventListener("click", () => {
        els.genCount.value = btn.dataset.quickCount;
      });
    });

    // Generated Cards Result Modal Actions
    els.genCopyAllBtn.addEventListener("click", async () => {
      const text = els.genModalTextarea.value;
      if (!text) return;
      const ok = await copyText(text);
      showToast(ok ? "已复制全部生成的卡密到剪贴板" : "复制失败，请手动选中复制", ok ? "success" : "danger");
    });

    els.genExportTxtBtn.addEventListener("click", () => {
      const info = state.lastGenerated;
      if (!info || !info.codes.length) return;
      downloadFile(
        `pdf-guard-cards_${info.batchNo}.txt`,
        info.codes.join("\r\n"),
        "text/plain;charset=utf-8;"
      );
      showToast("已导出 TXT 文件", "success");
    });

    els.genExportCsvBtn.addEventListener("click", () => {
      const info = state.lastGenerated;
      if (!info || !info.codes.length) return;
      const header = ["卡密", "类型", "批次号", "备注"];
      const lines = [header.map(csvEscape).join(",")];
      const planLabel = PLAN_LABELS[info.planType] || info.planType;
      for (const code of info.codes) {
        lines.push([code, planLabel, info.batchNo, info.note || ""].map(csvEscape).join(","));
      }
      downloadFile(
        `pdf-guard-cards_${info.batchNo}.csv`,
        `\uFEFF${lines.join("\r\n")}`,
        "text/csv;charset=utf-8;"
      );
      showToast("已导出 CSV 文件", "success");
    });

    // Cards Filter & Table Actions
    els.cardsFilterForm.addEventListener("submit", (e) => {
      e.preventDefault();
      state.cards.filters.status = els.cardsFilterStatus.value;
      state.cards.filters.planType = els.cardsFilterPlan.value;
      state.cards.filters.batchNo = els.cardsFilterBatch.value.trim();
      state.cards.filters.q = els.cardsFilterQ.value.trim();
      state.cards.page = 1;
      loadCards();
    });

    els.cardsFilterStatus.addEventListener("change", () => {
      state.cards.filters.status = els.cardsFilterStatus.value;
      state.cards.page = 1;
      loadCards();
    });

    els.cardsFilterPlan.addEventListener("change", () => {
      state.cards.filters.planType = els.cardsFilterPlan.value;
      state.cards.page = 1;
      loadCards();
    });

    els.cardsFilterReset.addEventListener("click", () => {
      els.cardsFilterStatus.value = "";
      els.cardsFilterPlan.value = "";
      els.cardsFilterBatch.value = "";
      els.cardsFilterQ.value = "";
      state.cards.filters = { status: "", planType: "", batchNo: "", q: "" };
      state.cards.page = 1;
      loadCards();
    });

    els.revokeBatchBtn.addEventListener("click", promptRevokeBatchCards);
    els.exportCardsCsvBtn.addEventListener("click", handleExportFilteredCardsCsv);

    els.cardsTbody.addEventListener("click", async (event) => {
      const copyBtn = event.target.closest("[data-copy-code]");
      if (copyBtn) {
        const code = copyBtn.dataset.copyCode;
        const ok = await copyText(code);
        if (ok) {
          copyBtn.classList.add("is-copied");
          showToast(`已复制卡密 ${code}`, "success");
          window.setTimeout(() => copyBtn.classList.remove("is-copied"), 1100);
        } else {
          showToast("复制失败，请手动选择复制", "danger");
        }
        return;
      }

      const batchBtn = event.target.closest("[data-filter-batch]");
      if (batchBtn) {
        const batchNo = batchBtn.dataset.filterBatch;
        els.cardsFilterBatch.value = batchNo;
        state.cards.filters.batchNo = batchNo;
        state.cards.page = 1;
        loadCards();
        return;
      }

      const revokeBtn = event.target.closest('[data-action="revoke-card"]');
      if (revokeBtn) {
        promptRevokeSingleCard(revokeBtn.dataset.cardId, revokeBtn.dataset.cardCode);
      }
    });

    // Users Filter & Table Actions
    els.usersFilterForm.addEventListener("submit", (e) => {
      e.preventDefault();
      state.users.filters.q = els.usersFilterQ.value.trim();
      state.users.filters.planType = els.usersFilterPlan.value;
      state.users.filters.status = els.usersFilterStatus.value;
      state.users.page = 1;
      loadUsers();
    });

    els.usersFilterPlan.addEventListener("change", () => {
      state.users.filters.planType = els.usersFilterPlan.value;
      state.users.page = 1;
      loadUsers();
    });

    els.usersFilterStatus.addEventListener("change", () => {
      state.users.filters.status = els.usersFilterStatus.value;
      state.users.page = 1;
      loadUsers();
    });

    els.usersFilterReset.addEventListener("click", () => {
      els.usersFilterQ.value = "";
      els.usersFilterPlan.value = "";
      els.usersFilterStatus.value = "";
      state.users.filters = { q: "", planType: "", status: "" };
      state.users.page = 1;
      loadUsers();
    });

    els.usersTbody.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-action][data-user-id]");
      if (!btn) return;
      const userId = btn.dataset.userId;
      const user = state.users.items.find((u) => String(u.id) === String(userId));
      if (!user) return;

      const action = btn.dataset.action;
      if (action === "edit-user") {
        openEditUserModal(user);
      } else if (action === "kick-user") {
        promptKickUser(user);
      } else if (action === "ban-user") {
        promptBanUser(user);
      } else if (action === "unban-user") {
        promptUnbanUser(user);
      }
    });

    // Edit User Modal
    els.editUserGenPassword.addEventListener("click", () => {
      const pwd = generateRandomPassword(10);
      els.editUserNewPassword.value = pwd;
      els.editUserError.hidden = true;
      els.editUserNewPassword.focus();
      els.editUserNewPassword.select();
    });

    els.editUserCopyPassword.addEventListener("click", async () => {
      const pwd = els.editUserNewPassword.value;
      if (!pwd) {
        showToast("当前未输入新密码，请先输入或点击随机生成", "info");
        els.editUserNewPassword.focus();
        return;
      }
      const ok = await copyText(pwd);
      showToast(ok ? "已复制新密码到剪贴板" : "复制失败，请手动选中复制", ok ? "success" : "danger");
    });

    els.editUserPlan.addEventListener("change", () => syncEditUserExpiryVisibility(true));
    els.editUserAdd30.addEventListener("click", () => extendEditUserDays(30));
    els.editUserAdd365.addEventListener("click", () => extendEditUserDays(365));
    els.editUserForm.addEventListener("submit", handleEditUserSubmit);

    // Offline Grants Management
    els.ogMachineCode.addEventListener("blur", () => {
      if (els.ogMachineCode.value.trim()) {
        els.ogMachineCode.value = formatMachineCodeInput(els.ogMachineCode.value);
      }
    });
    els.ogMachineCode.addEventListener("input", () => {
      els.ogError.hidden = true;
    });
    els.offlineGrantForm.addEventListener("submit", handleCreateOfflineGrant);

    els.ogFilterForm.addEventListener("submit", (e) => {
      e.preventDefault();
      state.offlineGrants.filters.q = els.ogFilterQ.value.trim();
      state.offlineGrants.filters.status = els.ogFilterStatus.value;
      state.offlineGrants.page = 1;
      loadOfflineGrants();
    });

    els.ogFilterStatus.addEventListener("change", () => {
      state.offlineGrants.filters.status = els.ogFilterStatus.value;
      state.offlineGrants.page = 1;
      loadOfflineGrants();
    });

    els.ogFilterReset.addEventListener("click", () => {
      els.ogFilterQ.value = "";
      els.ogFilterStatus.value = "";
      state.offlineGrants.filters = { q: "", status: "" };
      state.offlineGrants.page = 1;
      loadOfflineGrants();
    });

    els.ogFilterRefresh.addEventListener("click", () => loadOfflineGrants());

    els.ogTbody.addEventListener("click", async (event) => {
      const copyBtn = event.target.closest("[data-copy-machine]");
      if (copyBtn) {
        const code = copyBtn.dataset.copyMachine;
        const ok = await copyText(code);
        if (ok) {
          copyBtn.classList.add("is-copied");
          showToast(`已复制机器码 ${code}`, "success");
          window.setTimeout(() => copyBtn.classList.remove("is-copied"), 1100);
        } else {
          showToast("复制失败，请手动选择复制", "danger");
        }
        return;
      }

      const revokeBtn = event.target.closest('[data-action="revoke-grant"][data-grant-id]');
      if (revokeBtn) {
        const grantId = revokeBtn.dataset.grantId;
        const grant = state.offlineGrants.items.find((g) => String(g.id) === String(grantId));
        if (grant) promptRevokeOfflineGrant(grant);
      }
    });

    // Announcement Management
    els.annSubtabClient.addEventListener("click", () => switchAnnouncementSubTab("client"));
    els.annSubtabUpdate.addEventListener("click", () => switchAnnouncementSubTab("update"));

    els.annEnabled.addEventListener("change", () => {
      els.annError.hidden = true;
      syncAnnouncementPreview();
    });
    els.annTitle.addEventListener("input", syncAnnouncementPreview);
    els.annPublishedAt.addEventListener("input", syncAnnouncementPreview);
    els.annContent.addEventListener("input", syncAnnouncementPreview);
    els.annSetToday.addEventListener("click", () => {
      els.annPublishedAt.value = getTodayDateString();
      syncAnnouncementPreview();
    });
    els.announcementForm.addEventListener("submit", handleSaveAnnouncement);

    els.updAnnEnabled.addEventListener("change", () => {
      els.updAnnError.hidden = true;
      syncUpdateAnnouncementPreview();
    });
    els.updAnnVersion.addEventListener("input", () => {
      els.updAnnError.hidden = true;
      syncUpdateAnnouncementPreview();
    });
    els.updAnnTitle.addEventListener("input", () => {
      els.updAnnError.hidden = true;
      syncUpdateAnnouncementPreview();
    });
    els.updAnnPublishedAt.addEventListener("input", () => {
      els.updAnnError.hidden = true;
      syncUpdateAnnouncementPreview();
    });
    els.updAnnContent.addEventListener("input", () => {
      els.updAnnError.hidden = true;
      syncUpdateAnnouncementPreview();
    });
    els.updAnnSetToday.addEventListener("click", () => {
      els.updAnnPublishedAt.value = getTodayDateString();
      syncUpdateAnnouncementPreview();
    });
    els.updateAnnouncementForm.addEventListener("submit", handleSaveUpdateAnnouncement);

    // Settings
    els.testEmailForm.addEventListener("submit", handleSendTestEmail);

    // Confirm Modal
    els.confirmForm.addEventListener("submit", handleConfirmSubmit);

    // Close Modal Triggers
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const modal = $(btn.dataset.closeModal);
        if (modal) closeModal(modal);
      });
    });

    document.querySelectorAll(".modal-overlay").forEach((overlay) => {
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) {
          closeModal(overlay);
        }
      });
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeAllModals();
        closeMobileSidebar();
      }
    });
  }

  // Init
  bindEvents();
  checkSessionOnBoot();
})();
