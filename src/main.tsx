import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  ActionIcon,
  Alert,
  AppShell,
  Badge,
  Button,
  Checkbox,
  Container,
  Divider,
  Group,
  MantineProvider,
  Menu,
  Modal,
  PasswordInput,
  Progress,
  Select,
  SegmentedControl,
  Slider,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  ThemeIcon,
  Title,
  Tooltip,
} from "@mantine/core";
import { Dropzone } from "@mantine/dropzone";
import {
  FileText,
  FolderOpen,
  KeyRound,
  MessageSquareOff,
  Megaphone,
  Play,
  ShieldCheck,
  Info,
  Trash2,
  UnlockKeyhole,
  Wand2,
  DownloadCloud,
  ChevronDown,
  Eye,
  ImageOff,
  RefreshCw,
  Pipette,
  ChevronLeft,
  ChevronRight,
  Crop,
  Maximize2,
  Scan,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import "@mantine/core/styles.css";
import "@mantine/dropzone/styles.css";
import "./styles.css";
import { manualUpdateLinks } from "./update-links";
import { StartupAnimation } from "./StartupAnimation";

const COLOR_PICKER_MIN_ZOOM = 10;
const COLOR_PICKER_MAX_ZOOM = 3000;
const COLOR_PICKER_ZOOM_STEP = 25;
const MAX_PICKED_WATERMARK_COLORS = 64;

interface ColorAnalysisSelection {
  id: string;
  file: string;
  page: number;
  rect: NormalizedPageRect;
  colors: PickedWatermarkColor[];
}

const modes = [
  {
    value: "unlock",
    label: "去权限锁",
    title: "批量去除 PDF 权限限制",
    description: "无损去除文档编辑修改、打印限制及签名签章锁定。不支持去除打开密码，若文件有打开密码，处理时会提示用户输入。",
    icon: UnlockKeyhole,
  },
  {
    value: "watermark",
    label: "去软水印",
    title: "批量清理软水印",
    description: "无损清理分层浮水印，支持扫描全能王水印去除。如果提示无法找到可去除软水印，请使用去硬水印功能。",
    icon: Wand2,
  },
  {
    value: "hardWatermark",
    label: "去硬水印",
    title: "清理文字、图案类型硬水印",
    description: "只支持黑白扫描文档纯色浅浅的半透明硬水印并生成图片版 PDF，水印去除后文字内容可能会褪色。彩色扫描图片PDF硬水印无法去除。",
    icon: ImageOff,
  },
  {
    value: "annotations",
    label: "清理注释",
    title: "批量清理 PDF 注释和页眉页脚内容",
    description: "删除高亮、文本批注、图章、绘图、形状等 Annotation 对象，可自动识别文字或框选页眉页脚范围精准清理。",
    icon: MessageSquareOff,
  },
] as const;

const pdfTool =
  window.pdfTool ??
  ({
    selectPdfs: async () => [],
    selectFolder: async () => "",
    openPath: async () => undefined,
    openExternal: async () => ({ ok: false }),
    openLog: async () => "",
    getLogPath: async () => "",
    getAppInfo: async () => ({ name: "PDF Guard Remover", version: "" }),
    notifyStartupReady: () => undefined,
    getActivationState: async () => ({
      activated: false,
      permanent: false,
      machineCode: "",
      hardwareComplete: false,
      trialLimit: 0,
      trialUsed: 0,
      trialRemaining: 0,
    }),
    activateLicense: async () => ({
      ok: false,
      error: "请在 Electron 应用中激活",
      state: {
        activated: false,
        permanent: false,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 0,
        trialUsed: 0,
        trialRemaining: 0,
      },
    }),
    onActivationStateChanged: () => () => undefined,
    getUpdateMetadata: async () => ({ ok: false }),
    getAnnouncement: async () => ({ ok: false, message: "请在 Electron 应用中查看公告" }),
    getAnnouncementDismissal: async () => ({ ok: true, dismissedUntil: "" }),
    setAnnouncementDismissal: async () => ({ ok: true }),
    checkPdfPassword: async () => ({ ok: false, error: "密码检测将在处理时进行" }),
    previewPdf: async () => ({ ok: false, error: "请在 Electron 应用中使用取色功能" }),
    previewPdfEffect: async () => ({ ok: false, error: "请在 Electron 应用中使用效果预览功能" }),
    previewPdfRegion: async () => ({ ok: false, error: "请在 Electron 应用中使用高清预览功能" }),
    analyzeWatermarkColors: async () => ({ ok: false, error: "请在 Electron 应用中使用色阶分析功能" }),
    process: async () => ({ ok: true, items: [] }),
    cancelTask: async () => ({ ok: false }),
    respondProcessPassword: async () => ({ ok: false, error: "请在 Electron 应用中输入 PDF 密码" }),
    onProcessProgress: () => () => undefined,
    onProcessPasswordRequired: () => () => undefined,
    checkForUpdates: async () => ({ ok: false }),
    downloadUpdate: async () => ({ ok: false }),
    installUpdate: async () => undefined,
    onUpdateStatus: () => () => undefined,
    onFilesDropped: () => () => undefined,
  } satisfies Window["pdfTool"]);

function fileName(filePath: string) {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function segmentedTooltipLabel(label: string, description: string) {
  return (
    <Tooltip label={description} withArrow multiline w={300} openDelay={350}>
      <span className="segmented-option-tooltip">{label}</span>
    </Tooltip>
  );
}

function ActivationSuccessAnimation({ onFinished }: { onFinished: () => void }) {
  useEffect(() => {
    const timer = window.setTimeout(onFinished, 4200);
    return () => window.clearTimeout(timer);
  }, [onFinished]);

  return (
    <div className="activation-success" role="status" aria-live="polite">
      <div className="activation-success-backdrop" />
      <div className="activation-success-stage">
        <svg className="activation-success-svg" viewBox="0 0 360 320" aria-hidden="true">
          <defs>
            <linearGradient id="activation-lock-gradient" x1="98" y1="72" x2="250" y2="250" gradientUnits="userSpaceOnUse">
              <stop stopColor="#8ff7ea" />
              <stop offset="0.55" stopColor="#2dd4bf" />
              <stop offset="1" stopColor="#f6c85f" />
            </linearGradient>
            <filter id="activation-glow" x="-60%" y="-60%" width="220%" height="220%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
            </filter>
          </defs>
          <g className="activation-circuits" transform="translate(0 12)">
            <path d="M18 104h62l16 16" />
            <path d="M18 216h62l16-16" />
            <path d="M342 104h-62l-16 16" />
            <path d="M342 216h-62l-16-16" />
            <circle cx="18" cy="104" r="4" /><circle cx="18" cy="216" r="4" />
            <circle cx="342" cy="104" r="4" /><circle cx="342" cy="216" r="4" />
          </g>
          <circle className="activation-confirm-ring" cx="180" cy="160" r="112" />
          <circle className="activation-confirm-ring activation-confirm-ring-inner" cx="180" cy="160" r="94" />
          <g className="activation-lock">
            <path className="activation-lock-shackle" d="M136 137V111c0-28 18-47 44-47s44 19 44 47v16" />
            <path className="activation-lock-body" d="M119 132h122c8 0 14 6 14 14v83c0 8-6 14-14 14H119c-8 0-14-6-14-14v-83c0-8 6-14 14-14Z" />
            <path className="activation-lock-panel" d="M121 150h118v75H121z" />
            <path className="activation-check" d="m145 185 24 23 48-54" />
          </g>
          <g className="activation-sparks">
            <path d="M180 24v18" /><path d="m278 62-13 13" /><path d="M318 160h-18" />
            <path d="m278 258-13-13" /><path d="M82 258l13-13" /><path d="M42 160h18" /><path d="M82 62l13 13" />
          </g>
        </svg>
        <div className="activation-success-copy">
          <strong>永久激活完成</strong>
          <span><i /> 授权已写入本机 · 全部功能已解锁</span>
        </div>
      </div>
    </div>
  );
}

function App() {
  const [startupVisible, setStartupVisible] = useState(true);
  const finishStartup = useCallback(() => setStartupVisible(false), []);
  const [mode, setMode] = useState<ProcessMode>("unlock");
  const [files, setFiles] = useState<string[]>([]);
  const [outputDir, setOutputDir] = useState("");
  const [sourcePasswords, setSourcePasswords] = useState<Record<string, string>>({});
  const [passwordPromptOpened, setPasswordPromptOpened] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordChecking, setPasswordChecking] = useState(false);
  const [processPasswordRequest, setProcessPasswordRequest] = useState<PdfProcessPasswordRequest | null>(null);
  const [convertScreenAnnotations, setConvertScreenAnnotations] = useState(true);
  const [removeNonPrimaryImages, setRemoveNonPrimaryImages] = useState(false);
  const [hardWatermarkPreset, setHardWatermarkPreset] = useState<HardWatermarkPreset>("standard");
  const [hardWatermarkQuality, setHardWatermarkQuality] = useState<HardWatermarkQuality>("balanced");
  const [pickedWatermarkColors, setPickedWatermarkColors] = useState<PickedWatermarkColor[]>([]);
  const [pickedColorTolerance, setPickedColorTolerance] = useState(24);
  const [colorPickerOpened, setColorPickerOpened] = useState(false);
  const [colorPickerGuideOpened, setColorPickerGuideOpened] = useState(false);
  const [previewFile, setPreviewFile] = useState("");
  const [previewPage, setPreviewPage] = useState(0);
  const [previewPageInput, setPreviewPageInput] = useState("1");
  const [preview, setPreview] = useState<PdfPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [previewZoom, setPreviewZoom] = useState(100);
  const [previewFitZoom, setPreviewFitZoom] = useState(100);
  const [previewHdTile, setPreviewHdTile] = useState<PdfPreviewRegionResponse | null>(null);
  const [colorAnalysisSelections, setColorAnalysisSelections] = useState<ColorAnalysisSelection[]>([]);
  const [colorAnalysisDraft, setColorAnalysisDraft] = useState<NormalizedPageRect | null>(null);
  const [colorAnalysisLoading, setColorAnalysisLoading] = useState(false);
  const [colorAnalysisError, setColorAnalysisError] = useState("");
  const [colorAnalysisStats, setColorAnalysisStats] = useState<{
    pixels: number;
    coverage: number;
    truncated: boolean;
    nativeResolution: boolean;
    dpi: number;
    width: number;
    height: number;
  } | null>(null);
  const [clearHeaderText, setClearHeaderText] = useState(false);
  const [clearFooterText, setClearFooterText] = useState(false);
  const [rangePickerOpened, setRangePickerOpened] = useState(false);
  const [rangeTarget, setRangeTarget] = useState<"header" | "footer">("footer");
  const [headerRange, setHeaderRange] = useState<NormalizedPageRect | null>(null);
  const [footerRange, setFooterRange] = useState<NormalizedPageRect | null>(null);
  const [rangeDraft, setRangeDraft] = useState<NormalizedPageRect | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<PdfProcessItem[]>([]);
  const [taskProgress, setTaskProgress] = useState<Record<string, PdfProcessProgress>>({});
  const [error, setError] = useState("");
  const [changelogOpened, setChangelogOpened] = useState(false);
  const [appInfo, setAppInfo] = useState<{ name: string; version: string }>({ name: "PDF Guard Remover", version: "" });
  const [updateInfo, setUpdateInfo] = useState<UpdateMetadataResponse | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<{ message: string; color: "teal" | "red" } | null>(null);
  const [activationState, setActivationState] = useState<ActivationState | null>(null);
  const [activationOpened, setActivationOpened] = useState(false);
  const [activationKey, setActivationKey] = useState("");
  const [activationError, setActivationError] = useState("");
  const [activating, setActivating] = useState(false);
  const [activationSuccessVisible, setActivationSuccessVisible] = useState(
    () => import.meta.env.DEV && new URLSearchParams(window.location.search).has("previewActivation"),
  );
  const [machineCodeCopied, setMachineCodeCopied] = useState(false);
  const [announcementOpened, setAnnouncementOpened] = useState(false);
  const [announcement, setAnnouncement] = useState<AnnouncementResponse | null>(null);
  const [announcementLoading, setAnnouncementLoading] = useState(false);
  const [announcementError, setAnnouncementError] = useState("");
  const [announcementDismissedChecked, setAnnouncementDismissedChecked] = useState(false);
  const [taskContextMenu, setTaskContextMenu] = useState<{ x: number; y: number; file: string } | null>(null);
  const [trialGuideOpened, setTrialGuideOpened] = useState(false);
  const [effectPreviewOpened, setEffectPreviewOpened] = useState(false);
  const [effectPreviewFile, setEffectPreviewFile] = useState("");
  const [effectPreviewPage, setEffectPreviewPage] = useState(0);
  const [effectPreviewPageInput, setEffectPreviewPageInput] = useState("1");
  const [effectPreviewOriginal, setEffectPreviewOriginal] = useState<PdfPreviewResponse | null>(null);
  const [effectPreviewResult, setEffectPreviewResult] = useState<PdfPreviewEffectResponse | null>(null);
  const [effectPreviewLoading, setEffectPreviewLoading] = useState(false);
  const [effectPreviewError, setEffectPreviewError] = useState("");
  const [effectPreviewTab, setEffectPreviewTab] = useState<"effect" | "original">("effect");
  const [effectPreviewZoom, setEffectPreviewZoom] = useState(100);
  const [effectPreviewFitZoom, setEffectPreviewFitZoom] = useState(100);
  const effectPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const effectPreviewContainerRef = useRef<HTMLDivElement>(null);
  const effectPreviewWheelCleanupRef = useRef<() => void>(() => undefined);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const previewContainerRef = useRef<HTMLDivElement>(null);
  const previewPageRef = useRef<HTMLDivElement>(null);
  const previewHdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewHdRequestRef = useRef(0);
  const previewWheelCleanupRef = useRef<() => void>(() => undefined);
  const colorAnalysisStartRef = useRef<{ x: number; y: number } | null>(null);
  const rangeCanvasRef = useRef<HTMLCanvasElement>(null);
  const rangeStartRef = useRef<{ x: number; y: number } | null>(null);
  const sourcePasswordsRef = useRef<Record<string, string>>({});

  const activeMode = useMemo(() => modes.find((item) => item.value === mode)!, [mode]);
  const closeActivationSuccess = useCallback(() => setActivationSuccessVisible(false), []);
  const successCount = results.filter((item) => item.ok).length;
  const failedCount = results.filter((item) => !item.ok).length;
  const processedCount = Object.values(taskProgress).filter((item) => item.status === "completed" || item.status === "failed").length;
  const progressPercent = files.length ? Object.values(taskProgress).reduce((sum, item) => {
    if (item.status === "completed" || item.status === "failed") return sum + 1;
    if (item.status === "processing" && item.page && item.pageTotal) return sum + item.page / item.pageTotal;
    return sum;
  }, 0) / files.length * 100 : 0;
  const isActivated = Boolean(activationState?.activated);
  const isBlacklisted = Boolean(activationState?.blacklisted);
  const canRun = files.length > 0 && outputDir.length > 0 && isActivated && !isBlacklisted;
  const currentPageColorSelections = colorAnalysisSelections.filter(
    (selection) => selection.file === previewFile && selection.page === previewPage,
  );
  const runBlockedMessage = isBlacklisted
    ? activationState?.blacklistReason || "当前设备已被封禁，无法继续处理 PDF"
    : !files.length
    ? "请先选择至少一个 PDF 文件"
    : !outputDir
      ? "还差一步：请选择输出目录"
      : !isActivated
        ? "未激活版本仅提供右侧任务列表“效果预览”按钮试用，导出保存文件需先激活软件"
        : "";

  useEffect(() => pdfTool.onFilesDropped((paths) => { addFiles(paths); }), []);
  useEffect(() => pdfTool.onProcessPasswordRequired((request) => {
    setProcessPasswordRequest(request);
    setPasswordInput("");
    setPasswordError(request.error || "");
    setPasswordPromptOpened(true);
  }), []);
  useEffect(() => pdfTool.onProcessProgress((progress) => {
    setTaskProgress((current) => ({ ...current, [progress.file]: progress }));
    if (progress.item) {
      setResults((current) => [...current.filter((item) => item.file !== progress.file), progress.item!]);
    }
  }), []);
  useEffect(() => {
    pdfTool.getAppInfo().then(setAppInfo).catch(() => undefined);
    pdfTool.getActivationState().then(setActivationState).catch(() => undefined);
  }, []);
  useEffect(() => pdfTool.onActivationStateChanged(setActivationState), []);
  useEffect(() => {
    pdfTool.getUpdateMetadata().then((response) => {
      if (response.ok) setUpdateInfo(response);
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    let cancelled = false;
    const loadAnnouncementOnStartup = async () => {
      const dismissal = await pdfTool.getAnnouncementDismissal().catch((): AnnouncementDismissalResponse => ({ ok: false }));
      if (cancelled) return;
      const dismissedUntil = dismissal.ok ? dismissal.dismissedUntil || "" : "";
      if (dismissedUntil && Date.parse(dismissedUntil) > Date.now()) return;
      const response = await pdfTool.getAnnouncement().catch((): AnnouncementResponse => ({ ok: false, message: "暂时无法获取公告" }));
      if (cancelled) return;
      if (response.ok) {
        setAnnouncement(response);
        setAnnouncementOpened(true);
      }
    };
    void loadAnnouncementOnStartup();
    return () => {
      cancelled = true;
    };
  }, []);
  const checkUpdateMetadata = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    const response: UpdateMetadataResponse = await pdfTool
      .getUpdateMetadata(true)
      .catch((): UpdateMetadataResponse => ({ ok: false, message: "暂时无法获取更新信息" }));
    if (response.ok) {
      setUpdateInfo(response);
      setUpdateCheckResult({
        color: "teal",
        message: response.updateAvailable ? `发现新版本 v${response.version}` : `已是最新版本 v${appInfo.version || response.version}`,
      });
      setChangelogOpened(true);
    } else {
      setUpdateCheckResult({ color: "red", message: response.message || "暂时无法获取更新信息" });
    }
    setCheckingUpdate(false);
  };

  const openAnnouncement = async () => {
    setAnnouncementOpened(true);
    setAnnouncementLoading(true);
    setAnnouncementError("");
    setAnnouncementDismissedChecked(false);
    const response: AnnouncementResponse = await pdfTool
      .getAnnouncement()
      .catch((): AnnouncementResponse => ({ ok: false, message: "暂时无法获取公告" }));
    if (response.ok) {
      setAnnouncement(response);
    } else {
      setAnnouncementError(response.message || "暂时无法获取公告");
    }
    setAnnouncementLoading(false);
  };

  const closeAnnouncement = () => {
    setAnnouncementOpened(false);
    if (announcementDismissedChecked) {
      const dismissedUntil = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
      void pdfTool.setAnnouncementDismissal(dismissedUntil);
    }
  };

  const displayedChangelog = updateInfo?.releaseNotes?.length
    ? updateInfo.releaseNotes
    : [
      "去硬水印支持框选区域分析色阶。",
      "修复“选择 PDF”无法导入文件的问题。",
      "优化默认窗口大小和内容显示。",
    ];

  const openManualUpdateLink = async (url: string) => {
    if (!url) {
      return;
    }
    await pdfTool.openExternal(url);
  };

  const copyMachineCode = async () => {
    if (!activationState?.machineCode) return;
    await navigator.clipboard.writeText(activationState.machineCode);
    setMachineCodeCopied(true);
    window.setTimeout(() => setMachineCodeCopied(false), 1600);
  };

  const submitActivation = async () => {
    if (!activationKey.trim() || activating) return;
    setActivating(true);
    setActivationError("");
    const response = await pdfTool.activateLicense(activationKey.trim()).catch((): ActivationResponse => ({
      ok: false,
      error: "激活校验失败，请稍后重试",
      state: activationState!,
    }));
    if (response.state) setActivationState(response.state);
    if (response.ok) {
      setActivationKey("");
      setActivationOpened(false);
      setActivationSuccessVisible(true);
    } else {
      setActivationError(response.error || "激活密钥无效");
    }
    setActivating(false);
  };

  const appendFiles = (paths: string[]) => {
    setFiles((current) => Array.from(new Set([...current, ...paths])));
  };

  const addFiles = (paths: string[]) => {
    const candidates = Array.from(new Set(paths.filter((item) => item.toLowerCase().endsWith(".pdf"))));
    if (!candidates.length) return;
    appendFiles(candidates);
  };

  const selectPdfs = async () => {
    const selected = await pdfTool.selectPdfs();
    addFiles(selected);
  };

  const cancelPasswordPrompt = async () => {
    if (passwordChecking) return;
    if (processPasswordRequest) {
      setPasswordChecking(true);
      await pdfTool.respondProcessPassword(processPasswordRequest.token, "", true);
      setPasswordChecking(false);
      setProcessPasswordRequest(null);
    }
    setPasswordPromptOpened(false);
    setPasswordInput("");
    setPasswordError("");
  };

  const submitSourcePassword = async () => {
    if (!processPasswordRequest || passwordChecking) return;
    if (!passwordInput) {
      setPasswordError("请输入 PDF 打开密码");
      return;
    }
    setPasswordChecking(true);
    setPasswordError("");
    const response = await pdfTool.respondProcessPassword(processPasswordRequest.token, passwordInput, false).catch(
      (): { ok: boolean; error?: string } => ({ ok: false, error: "密码提交失败" }),
    );
    setPasswordChecking(false);
    if (!response.ok) {
      setPasswordError(response.error || "无法提交密码");
      return;
    }
    const nextPasswords = { ...sourcePasswordsRef.current, [processPasswordRequest.file]: passwordInput };
    sourcePasswordsRef.current = nextPasswords;
    setSourcePasswords(nextPasswords);
    setProcessPasswordRequest(null);
    setPasswordInput("");
    setPasswordError("");
    setPasswordPromptOpened(false);
  };

  const selectOutput = async () => {
    const selected = await pdfTool.selectFolder();
    if (selected) setOutputDir(selected);
  };

  const clearTasks = () => {
    setFiles([]);
    sourcePasswordsRef.current = {};
    setSourcePasswords({});
    setProcessPasswordRequest(null);
    setPasswordPromptOpened(false);
    setResults([]);
    setTaskProgress({});
    setError("");
  };

  const removeTask = (file: string) => {
    if (busy) return;
    setFiles((current) => current.filter((item) => item !== file));
    setResults((current) => current.filter((item) => item.file !== file));
    setTaskProgress((current) => {
      const next = { ...current };
      delete next[file];
      return next;
    });
    const nextPasswords = { ...sourcePasswordsRef.current };
    delete nextPasswords[file];
    sourcePasswordsRef.current = nextPasswords;
    setSourcePasswords(nextPasswords);
    if (processPasswordRequest?.file === file) {
      setProcessPasswordRequest(null);
      setPasswordPromptOpened(false);
    }
    setError("");
  };

  const sourcePasswordForFile = (file: string) => sourcePasswordsRef.current[file] || "";

  const loadPreview = async (file: string, page: number) => {
    if (!file || previewLoading) return;
    previewHdRequestRef.current += 1;
    setPreviewHdTile(null);
    setPreviewLoading(true);
    setPreviewError("");
    const response = await pdfTool.previewPdf(file, sourcePasswordForFile(file), page).catch(
      (): PdfPreviewResponse => ({ ok: false, error: "无法加载 PDF 预览" }),
    );
    if (response.ok) {
      setPreview(response);
      const selectedPage = response.page || 0;
      setPreviewPage(selectedPage);
      setPreviewPageInput(String(selectedPage + 1));
    } else {
      setPreview(null);
      setPreviewError(response.error || "无法加载 PDF 预览");
    }
    setPreviewLoading(false);
  };

  const openColorPicker = () => {
    const file = previewFile && files.includes(previewFile) ? previewFile : files[0];
    if (!file) return;
    setPreviewFile(file);
    setColorAnalysisDraft(null);
    setColorAnalysisError("");
    setColorPickerOpened(true);
    setColorPickerGuideOpened(true);
    void loadPreview(file, 0);
  };

  const openRangePicker = () => {
    const file = previewFile && files.includes(previewFile) ? previewFile : files[0];
    if (!file) return;
    setPreviewFile(file);
    setRangeTarget(clearHeaderText && !clearFooterText ? "header" : "footer");
    setRangeDraft(null);
    setRangePickerOpened(true);
    void loadPreview(file, 0);
  };

  const changePreviewFile = (file: string | null) => {
    if (!file) return;
    setPreviewFile(file);
    setPreviewPage(0);
    setColorAnalysisDraft(null);
    setColorAnalysisError("");
    void loadPreview(file, 0);
  };

  const changePreviewPage = (page: number) => {
    if (!previewFile || previewLoading) return;
    setColorAnalysisDraft(null);
    setColorAnalysisError("");
    void loadPreview(previewFile, page);
  };

  const commitPreviewPageInput = () => {
    if (!preview?.pageCount || previewLoading) {
      setPreviewPageInput(preview ? String(previewPage + 1) : "1");
      return;
    }
    const requestedPage = Number.parseInt(previewPageInput, 10);
    const nextPage = Math.max(1, Math.min(preview.pageCount, Number.isFinite(requestedPage) ? requestedPage : previewPage + 1));
    setPreviewPageInput(String(nextPage));
    if (nextPage - 1 !== previewPage) changePreviewPage(nextPage - 1);
  };

  const clampColorPickerZoom = (zoom: number) => Math.max(COLOR_PICKER_MIN_ZOOM, Math.min(COLOR_PICKER_MAX_ZOOM, zoom));

  const changePreviewZoom = (nextZoom: number) => {
    setPreviewZoom(clampColorPickerZoom(nextZoom));
  };

  const bindPreviewContainer = useCallback((container: HTMLDivElement | null) => {
    previewWheelCleanupRef.current();
    previewContainerRef.current = container;
    if (!container) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const containerBounds = container.getBoundingClientRect();
      const pointerX = event.clientX - containerBounds.left;
      const pointerY = event.clientY - containerBounds.top;
      setPreviewZoom((current) => {
        const next = clampColorPickerZoom(current + (event.deltaY < 0 ? COLOR_PICKER_ZOOM_STEP : -COLOR_PICKER_ZOOM_STEP));
        if (next === current) return current;
        const ratio = next / current;
        const contentX = container.scrollLeft + pointerX;
        const contentY = container.scrollTop + pointerY;
        requestAnimationFrame(() => {
          container.scrollLeft = contentX * ratio - pointerX;
          container.scrollTop = contentY * ratio - pointerY;
        });
        return next;
      });
    };
    container.addEventListener("wheel", handleWheel, { passive: false, capture: true });
    previewWheelCleanupRef.current = () => container.removeEventListener("wheel", handleWheel, { capture: true });
  }, []);

  useEffect(() => () => previewWheelCleanupRef.current(), []);

  const drawPreviewImage = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !preview?.width || !preview.height) return;
    const previewWidth = preview.width;
    const previewHeight = preview.height;
    canvas.width = previewWidth;
    canvas.height = previewHeight;
    canvas.getContext("2d", { willReadFrequently: true })?.drawImage(event.currentTarget, 0, 0);
    requestAnimationFrame(() => {
      const container = previewContainerRef.current;
      if (!container) return;
      const availableWidth = Math.max(1, container.clientWidth - 16);
      const availableHeight = Math.max(1, container.clientHeight - 16);
      const fitZoom = clampColorPickerZoom(Math.min(100, availableWidth / previewWidth * 100, availableHeight / previewHeight * 100));
      setPreviewFitZoom(fitZoom);
      setPreviewZoom(fitZoom);
      container.scrollTo({ left: 0, top: 0 });
    });
  };

  const changeEffectPreviewZoom = (nextZoom: number) => {
    setEffectPreviewZoom(clampColorPickerZoom(nextZoom));
  };

  const bindEffectPreviewContainer = useCallback((container: HTMLDivElement | null) => {
    effectPreviewWheelCleanupRef.current();
    effectPreviewContainerRef.current = container;
    if (!container) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const containerBounds = container.getBoundingClientRect();
      const pointerX = event.clientX - containerBounds.left;
      const pointerY = event.clientY - containerBounds.top;
      setEffectPreviewZoom((current) => {
        const next = clampColorPickerZoom(current + (event.deltaY < 0 ? COLOR_PICKER_ZOOM_STEP : -COLOR_PICKER_ZOOM_STEP));
        if (next === current) return current;
        const ratio = next / current;
        const contentX = container.scrollLeft + pointerX;
        const contentY = container.scrollTop + pointerY;
        requestAnimationFrame(() => {
          container.scrollLeft = contentX * ratio - pointerX;
          container.scrollTop = contentY * ratio - pointerY;
        });
        return next;
      });
    };
    container.addEventListener("wheel", handleWheel, { passive: false, capture: true });
    effectPreviewWheelCleanupRef.current = () => container.removeEventListener("wheel", handleWheel, { capture: true });
  }, []);

  useEffect(() => () => effectPreviewWheelCleanupRef.current(), []);

  const drawEffectPreviewImage = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const canvas = effectPreviewCanvasRef.current;
    const activeData = effectPreviewTab === "effect" ? effectPreviewResult : effectPreviewOriginal;
    if (!canvas || !activeData?.width || !activeData.height) return;
    const previewWidth = activeData.width;
    const previewHeight = activeData.height;
    canvas.width = previewWidth;
    canvas.height = previewHeight;
    canvas.getContext("2d", { willReadFrequently: true })?.drawImage(event.currentTarget, 0, 0);
    requestAnimationFrame(() => {
      const container = effectPreviewContainerRef.current;
      if (!container) return;
      const availableWidth = Math.max(1, container.clientWidth - 16);
      const availableHeight = Math.max(1, container.clientHeight - 16);
      const fitZoom = clampColorPickerZoom(Math.min(100, (availableWidth / previewWidth) * 100, (availableHeight / previewHeight) * 100));
      setEffectPreviewFitZoom(fitZoom);
      setEffectPreviewZoom(fitZoom);
      container.scrollTo({ left: 0, top: 0 });
    });
  };

  const loadEffectPreview = async (file: string, page: number) => {
    if (!file) return;
    setEffectPreviewLoading(true);
    setEffectPreviewError("");
    const options = {
      sourcePassword: sourcePasswordForFile(file),
      convertScreenAnnotations,
      removeNonPrimaryImages,
      hardWatermarkPreset,
      hardWatermarkQuality,
      hardWatermarkColors: pickedWatermarkColors,
      hardWatermarkColorTolerance: pickedColorTolerance,
      clearHeaderText,
      clearFooterText,
      headerRange: headerRange || undefined,
      footerRange: footerRange || undefined,
    };

    try {
      const [origRes, effectRes] = await Promise.all([
        pdfTool.previewPdf(file, sourcePasswordForFile(file), page).catch(
          (): PdfPreviewResponse => ({ ok: false, error: "无法加载原始 PDF 预览" }),
        ),
        pdfTool.previewPdfEffect(file, sourcePasswordForFile(file), page, mode, options).catch(
          (): PdfPreviewEffectResponse => ({ ok: false, error: "无法生成效果预览" }),
        ),
      ]);

      if (origRes.ok) {
        setEffectPreviewOriginal(origRes);
      } else {
        setEffectPreviewOriginal(null);
      }

      if (effectRes.ok) {
        setEffectPreviewResult(effectRes);
        const selectedPage = effectRes.page || 0;
        setEffectPreviewPage(selectedPage);
        setEffectPreviewPageInput(String(selectedPage + 1));
      } else {
        setEffectPreviewResult(null);
        setEffectPreviewError(effectRes.error || "无法生成效果预览");
      }
    } catch (err: any) {
      setEffectPreviewError(err?.message || "无法生成效果预览");
    } finally {
      setEffectPreviewLoading(false);
    }
  };

  const openEffectPreview = () => {
    const file = effectPreviewFile && files.includes(effectPreviewFile) ? effectPreviewFile : files[0];
    if (!file) return;
    setEffectPreviewFile(file);
    setEffectPreviewTab("effect");
    setEffectPreviewOpened(true);
    void loadEffectPreview(file, 0);
  };

  const openEffectPreviewForFile = (file: string) => {
    if (!file) return;
    setEffectPreviewFile(file);
    setEffectPreviewTab("effect");
    setEffectPreviewOpened(true);
    void loadEffectPreview(file, 0);
  };

  const changeEffectPreviewFile = (file: string | null) => {
    if (!file) return;
    setEffectPreviewFile(file);
    setEffectPreviewPage(0);
    setEffectPreviewPageInput("1");
    void loadEffectPreview(file, 0);
  };

  const changeEffectPreviewPage = (page: number) => {
    if (!effectPreviewFile || effectPreviewLoading) return;
    void loadEffectPreview(effectPreviewFile, page);
  };

  const commitEffectPreviewPageInput = () => {
    const pageCount = effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount || 0;
    if (!pageCount || effectPreviewLoading) {
      setEffectPreviewPageInput(String(effectPreviewPage + 1));
      return;
    }
    const requestedPage = Number.parseInt(effectPreviewPageInput, 10);
    const nextPage = Math.max(1, Math.min(pageCount, Number.isFinite(requestedPage) ? requestedPage : effectPreviewPage + 1));
    setEffectPreviewPageInput(String(nextPage));
    if (nextPage - 1 !== effectPreviewPage) changeEffectPreviewPage(nextPage - 1);
  };

  const renderHdPreviewViewport = async () => {
    const container = previewContainerRef.current;
    const pageSurface = previewPageRef.current;
    if (
      !colorPickerOpened
      || previewZoom < 150
      || !preview?.dataUrl
      || !preview.width
      || !preview.height
      || !previewFile
      || !container
      || !pageSurface
    ) {
      previewHdRequestRef.current += 1;
      setPreviewHdTile(null);
      return;
    }

    const containerBounds = container.getBoundingClientRect();
    const pageBounds = pageSurface.getBoundingClientRect();
    const margin = 160;
    const left = Math.max(0, containerBounds.left - pageBounds.left - margin);
    const top = Math.max(0, containerBounds.top - pageBounds.top - margin);
    const right = Math.min(pageBounds.width, containerBounds.right - pageBounds.left + margin);
    const bottom = Math.min(pageBounds.height, containerBounds.bottom - pageBounds.top + margin);
    if (right <= left || bottom <= top) return;

    const clip: NormalizedPageRect = {
      x0: left / pageBounds.width,
      y0: top / pageBounds.height,
      x1: right / pageBounds.width,
      y1: bottom / pageBounds.height,
    };
    const renderScale = (preview.renderScale || 2) * previewZoom / 100 * Math.max(1, window.devicePixelRatio || 1);
    const requestId = previewHdRequestRef.current + 1;
    previewHdRequestRef.current = requestId;
    const response = await pdfTool.previewPdfRegion(
      previewFile,
      sourcePasswordForFile(previewFile),
      previewPage,
      renderScale,
      clip,
    ).catch((): PdfPreviewRegionResponse => ({ ok: false, error: "高清预览渲染失败" }));
    if (requestId !== previewHdRequestRef.current) return;
    setPreviewHdTile(response.ok ? response : null);
  };

  const scheduleHdPreview = (delay = 180) => {
    previewHdRequestRef.current += 1;
    if (previewHdTimerRef.current) clearTimeout(previewHdTimerRef.current);
    previewHdTimerRef.current = setTimeout(() => void renderHdPreviewViewport(), delay);
  };

  useEffect(() => {
    if (!colorPickerOpened) return;
    scheduleHdPreview();
    return () => {
      previewHdRequestRef.current += 1;
      if (previewHdTimerRef.current) clearTimeout(previewHdTimerRef.current);
    };
  }, [colorPickerOpened, previewZoom, previewFile, previewPage, preview?.dataUrl]);

  useEffect(() => () => {
    previewHdRequestRef.current += 1;
    if (previewHdTimerRef.current) clearTimeout(previewHdTimerRef.current);
  }, []);

  const drawRangePreviewImage = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const canvas = rangeCanvasRef.current;
    if (!canvas || !preview?.width || !preview.height) return;
    canvas.width = preview.width;
    canvas.height = preview.height;
    canvas.getContext("2d")?.drawImage(event.currentTarget, 0, 0);
  };

  const rangePoint = (event: React.PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
    };
  };

  const startRangeSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    const point = rangePoint(event);
    rangeStartRef.current = point;
    event.currentTarget.setPointerCapture(event.pointerId);
    setRangeDraft({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
  };

  const moveRangeSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = rangeStartRef.current;
    if (!start) return;
    const point = rangePoint(event);
    setRangeDraft({
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    });
  };

  const finishRangeSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = rangeStartRef.current;
    if (!start) return;
    const point = rangePoint(event);
    const rect = {
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    };
    rangeStartRef.current = null;
    setRangeDraft(null);
    if (rect.x1 - rect.x0 < 0.005 || rect.y1 - rect.y0 < 0.005) return;
    if (rangeTarget === "header") {
      setHeaderRange(rect);
      setClearHeaderText(true);
    } else {
      setFooterRange(rect);
      setClearFooterText(true);
    }
  };

  const rangeBoxStyle = (rect: NormalizedPageRect) => ({
    left: `${rect.x0 * 100}%`,
    top: `${rect.y0 * 100}%`,
    width: `${(rect.x1 - rect.x0) * 100}%`,
    height: `${(rect.y1 - rect.y0) * 100}%`,
  });

  const colorAnalysisPoint = (event: React.PointerEvent<HTMLDivElement>) => {
    const pageSurface = previewPageRef.current;
    if (!pageSurface) return null;
    const bounds = pageSurface.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
    };
  };

  const mergeWatermarkColors = (groups: PickedWatermarkColor[][]) => {
    const merged: PickedWatermarkColor[] = [];
    for (const colors of groups) {
      for (const color of colors) {
        if (!merged.some((existing) => existing.r === color.r && existing.g === color.g && existing.b === color.b)) {
          merged.push(color);
        }
        if (merged.length >= MAX_PICKED_WATERMARK_COLORS) return merged;
      }
    }
    return merged;
  };

  const analyzeSelectedWatermarkRegion = async (
    rect: NormalizedPageRect,
    tolerance = pickedColorTolerance,
    file = previewFile,
    page = previewPage,
  ) => {
    if (!file) return;
    setColorAnalysisLoading(true);
    setColorAnalysisError("");
    const response = await pdfTool.analyzeWatermarkColors(
      file,
      sourcePasswordForFile(file),
      page,
      rect,
      tolerance,
      hardWatermarkQuality,
    ).catch((): WatermarkColorAnalysisResponse => ({ ok: false, error: "水印色阶分析失败" }));
    if (response.ok && response.colors?.length) {
      const selection: ColorAnalysisSelection = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        file,
        page,
        rect: response.clip || rect,
        colors: response.colors,
      };
      setColorAnalysisSelections((current) => {
        const next = [...current, selection];
        setPickedWatermarkColors(mergeWatermarkColors(next.map((item) => item.colors)));
        return next;
      });
      setColorAnalysisStats({
        pixels: response.analyzedPixels || 0,
        coverage: response.coverage || 0,
        truncated: Boolean(response.truncated),
        nativeResolution: Boolean(response.nativeResolution),
        dpi: Math.round(response.analysisDpi || 0),
        width: response.analysisWidth || 0,
        height: response.analysisHeight || 0,
      });
    } else {
      setColorAnalysisError(response.error || "框选区域内未发现可分析的水印色阶");
      setColorAnalysisStats(null);
    }
    setColorAnalysisLoading(false);
  };

  const reanalyzeColorSelections = async (tolerance: number, selections = colorAnalysisSelections) => {
    if (!selections.length) return;
    setColorAnalysisLoading(true);
    setColorAnalysisError("");
    const updatedSelections: ColorAnalysisSelection[] = [];
    let latestResponse: WatermarkColorAnalysisResponse | null = null;
    for (const selection of selections) {
      const response = await pdfTool.analyzeWatermarkColors(
        selection.file,
        sourcePasswordForFile(selection.file),
        selection.page,
        selection.rect,
        tolerance,
        hardWatermarkQuality,
      ).catch((): WatermarkColorAnalysisResponse => ({ ok: false, error: "水印色阶分析失败" }));
      if (response.ok && response.colors?.length) {
        updatedSelections.push({ ...selection, rect: response.clip || selection.rect, colors: response.colors });
        latestResponse = response;
      } else {
        updatedSelections.push(selection);
        setColorAnalysisError(response.error || "部分框选区域重新分析失败，已保留原色阶");
      }
    }
    setColorAnalysisSelections(updatedSelections);
    setPickedWatermarkColors(mergeWatermarkColors(updatedSelections.map((item) => item.colors)));
    if (latestResponse) {
      setColorAnalysisStats({
        pixels: latestResponse.analyzedPixels || 0,
        coverage: latestResponse.coverage || 0,
        truncated: Boolean(latestResponse.truncated),
        nativeResolution: Boolean(latestResponse.nativeResolution),
        dpi: Math.round(latestResponse.analysisDpi || 0),
        width: latestResponse.analysisWidth || 0,
        height: latestResponse.analysisHeight || 0,
      });
    }
    setColorAnalysisLoading(false);
  };

  const startColorAnalysisSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || colorAnalysisLoading) return;
    const point = colorAnalysisPoint(event);
    if (!point) return;
    colorAnalysisStartRef.current = point;
    event.currentTarget.setPointerCapture(event.pointerId);
    setColorAnalysisDraft({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
  };

  const moveColorAnalysisSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = colorAnalysisStartRef.current;
    const point = colorAnalysisPoint(event);
    if (!start || !point) return;
    setColorAnalysisDraft({
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    });
  };

  const finishColorAnalysisSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = colorAnalysisStartRef.current;
    const point = colorAnalysisPoint(event);
    if (!start || !point) return;
    const rect = {
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    };
    colorAnalysisStartRef.current = null;
    setColorAnalysisDraft(null);
    if (rect.x1 - rect.x0 < 0.003 || rect.y1 - rect.y0 < 0.003) return;
    void analyzeSelectedWatermarkRegion(rect);
  };

  const undoCurrentPageColorSelection = () => {
    let index = -1;
    for (let selectionIndex = colorAnalysisSelections.length - 1; selectionIndex >= 0; selectionIndex -= 1) {
      const selection = colorAnalysisSelections[selectionIndex];
      if (selection.file === previewFile && selection.page === previewPage) {
        index = selectionIndex;
        break;
      }
    }
    if (index < 0 || colorAnalysisLoading) return;
    const next = colorAnalysisSelections.filter((_, selectionIndex) => selectionIndex !== index);
    setColorAnalysisSelections(next);
    setPickedWatermarkColors(mergeWatermarkColors(next.map((item) => item.colors)));
    if (!next.length) setColorAnalysisStats(null);
  };

  const clearAnalyzedColors = () => {
    setPickedWatermarkColors([]);
    setColorAnalysisSelections([]);
    setColorAnalysisDraft(null);
    setColorAnalysisError("");
    setColorAnalysisStats(null);
  };

  const run = async () => {
    if (!canRun || busy) return;
    setBusy(true);
    setError("");
    setResults([]);
    setTaskProgress(Object.fromEntries(files.map((file, index) => [file, {
      file,
      status: "pending" as const,
      index,
      total: files.length,
    }])));

    const response = await pdfTool.process({
      mode,
      files,
      outputDir,
      options: {
        sourcePasswords,
        convertScreenAnnotations,
        removeNonPrimaryImages,
        hardWatermarkPreset,
        hardWatermarkQuality,
        hardWatermarkColors: pickedWatermarkColors,
        hardWatermarkColorTolerance: pickedColorTolerance,
        clearHeaderText,
        clearFooterText,
        headerRange: headerRange || undefined,
        footerRange: footerRange || undefined,
      },
    });

    if (response.activationState) {
      setActivationState(response.activationState);
    }

    if (!response.ok) {
      setError(response.error || "处理失败");
      setTaskProgress((current) => Object.fromEntries(Object.entries(current).map(([file, progress]) => [
        file,
        progress.status === "completed" || progress.status === "failed" ? progress : { ...progress, status: "failed" },
      ])));
    }
    setResults(response.items || []);
    if (response.ok) {
      setTaskProgress((current) => {
        const next = { ...current };
        for (const item of response.items || []) {
          next[item.file] = {
            file: item.file,
            status: item.ok ? "completed" : "failed",
            index: next[item.file]?.index || 0,
            total: files.length,
            item,
          };
        }
        return next;
      });
    }
    setBusy(false);
  };

  return (
    <MantineProvider defaultColorScheme="dark" theme={{ primaryColor: "teal", radius: { md: "8px", lg: "8px" } }}>
      {startupVisible && <StartupAnimation onFinished={finishStartup} />}
      {activationSuccessVisible && (
        <ActivationSuccessAnimation onFinished={closeActivationSuccess} />
      )}
      <Modal
        opened={activationOpened}
        onClose={() => !activating && setActivationOpened(false)}
        title="软件激活"
        centered
        closeOnClickOutside={!activating}
        closeOnEscape={!activating}
      >
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            将机器码提供给店家，将店家提供的永久激活密钥后粘贴到下方进行激活，激活过程无需联网(一个订单只支持激活一台电脑，一机一码)。
          </Text>
          <TextInput
            label="本机机器码"
            value={activationState?.machineCode || "正在读取硬件信息..."}
            readOnly
            rightSectionWidth={92}
            rightSection={
              <Button size="compact-xs" variant="subtle" onClick={() => void copyMachineCode()} disabled={!activationState?.machineCode}>
                {machineCodeCopied ? "已复制" : "复制机器码"}
              </Button>
            }
          />
          <Textarea
            label="永久激活密钥"
            placeholder="粘贴卖家提供的激活密钥"
            value={activationKey}
            onChange={(event) => setActivationKey(event.currentTarget.value)}
            autosize
            minRows={3}
            maxRows={6}
            error={activationError || undefined}
            disabled={activating}
          />
          <Text size="xs" c="dimmed">
            软件未激活前不支持导出文件，仅支持预览处理效果；激活后可无限制批量导出。
          </Text>
          <Group justify="flex-end">
            <Button variant="subtle" color="gray" onClick={() => setActivationOpened(false)} disabled={activating}>取消</Button>
            <Button leftSection={<KeyRound size={16} />} onClick={() => void submitActivation()} loading={activating} disabled={!activationKey.trim()}>
              验证并永久激活
            </Button>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={announcementOpened}
        onClose={closeAnnouncement}
        title={announcement?.title || "公告发布"}
        centered
        size="min(640px, calc(100vw - 32px))"
      >
        <Stack gap="sm">
          {announcement?.publishedAt && (
            <Text size="xs" c="dimmed">发布于 {announcement.publishedAt}</Text>
          )}
          {announcementLoading ? (
            <Text size="sm" c="dimmed">正在加载公告...</Text>
          ) : announcementError ? (
            <Text size="sm" c="red">{announcementError}</Text>
          ) : announcement ? (
            <Text size="sm" style={{ whiteSpace: "pre-line" }}>{announcement.content}</Text>
          ) : (
            <Text size="sm" c="dimmed">暂无公告</Text>
          )}
          <Checkbox
            label="不再显示（15天）"
            checked={announcementDismissedChecked}
            onChange={(event) => setAnnouncementDismissedChecked(event.currentTarget.checked)}
            disabled={announcementLoading || Boolean(announcementError)}
          />
        </Stack>
      </Modal>
      <Modal
        opened={passwordPromptOpened}
        onClose={cancelPasswordPrompt}
        title="PDF 需要打开密码"
        centered
        closeOnClickOutside={!passwordChecking}
        closeOnEscape={!passwordChecking}
      >
        <form onSubmit={(event) => { event.preventDefault(); void submitSourcePassword(); }}>
          <Stack gap="sm">
            <Text size="sm">
              文件“{fileName(processPasswordRequest?.file || "")}”已加密，请输入打开密码后继续处理。
            </Text>
            <PasswordInput
              label="PDF 打开密码"
              value={passwordInput}
              onChange={(event) => setPasswordInput(event.currentTarget.value)}
              error={passwordError || undefined}
              leftSection={<KeyRound size={16} />}
              autoFocus
              disabled={passwordChecking}
            />
            <Group justify="flex-end">
              <Button variant="subtle" color="gray" onClick={() => void cancelPasswordPrompt()} disabled={passwordChecking}>跳过此文件</Button>
              <Button type="submit" loading={passwordChecking}>输入并继续</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
      <Modal
        opened={rangePickerOpened}
        onClose={() => setRangePickerOpened(false)}
        title="框选页眉页脚清理范围"
        size="min(1200px, calc(100vw - 32px))"
        centered
      >
        <Stack gap="sm">
          <Group justify="space-between" align="flex-end">
            <Select
              label="预览文件"
              data={files.map((file) => ({ value: file, label: fileName(file) }))}
              value={previewFile}
              onChange={changePreviewFile}
              allowDeselect={false}
              searchable
              className="preview-file-select"
            />
            <Group gap="xs">
              <ActionIcon variant="light" aria-label="上一页" title="上一页" disabled={previewLoading || previewPage <= 0} onClick={() => changePreviewPage(previewPage - 1)}>
                <ChevronLeft size={18} />
              </ActionIcon>
              <Group gap={6} wrap="nowrap" className="preview-page-jump">
                <TextInput
                  aria-label="跳转页码"
                  title="输入页码后按回车跳转"
                  value={previewPageInput}
                  onChange={(event) => setPreviewPageInput(event.currentTarget.value.replace(/\D/g, ""))}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitPreviewPageInput();
                    }
                  }}
                  onBlur={commitPreviewPageInput}
                  disabled={previewLoading || !preview?.pageCount}
                  size="xs"
                  className="preview-page-input"
                />
                <Text size="sm" className="preview-page-total">/ {preview?.pageCount || "-"}</Text>
              </Group>
              <ActionIcon variant="light" aria-label="下一页" title="下一页" disabled={previewLoading || !preview?.pageCount || previewPage >= preview.pageCount - 1} onClick={() => changePreviewPage(previewPage + 1)}>
                <ChevronRight size={18} />
              </ActionIcon>
            </Group>
          </Group>
          <Group justify="space-between">
            <SegmentedControl
              value={rangeTarget}
              onChange={(value) => { setRangeTarget(value as "header" | "footer"); setRangeDraft(null); }}
              data={[{ label: "框选页眉", value: "header" }, { label: "框选页脚", value: "footer" }]}
            />
            <Button
              size="xs"
              variant="subtle"
              color="gray"
              leftSection={<Trash2 size={14} />}
              disabled={rangeTarget === "header" ? !headerRange : !footerRange}
              onClick={() => rangeTarget === "header" ? setHeaderRange(null) : setFooterRange(null)}
            >
              清除当前范围
            </Button>
          </Group>
          {previewError && <Alert color="red">{previewError}</Alert>}
          <div className="range-preview">
            {previewLoading && <Text c="dimmed">正在渲染预览...</Text>}
            {preview?.dataUrl && <img src={preview.dataUrl} alt="" hidden aria-hidden="true" onLoad={drawRangePreviewImage} />}
            <div className="range-preview-page" hidden={previewLoading || !preview?.dataUrl}>
              <canvas ref={rangeCanvasRef} className="range-preview-canvas" />
              <div
                className="range-selection-layer"
                onPointerDown={startRangeSelection}
                onPointerMove={moveRangeSelection}
                onPointerUp={finishRangeSelection}
              >
                {headerRange && <div className="range-box range-box-header" style={rangeBoxStyle(headerRange)}><span>页眉</span></div>}
                {footerRange && <div className="range-box range-box-footer" style={rangeBoxStyle(footerRange)}><span>页脚</span></div>}
                {rangeDraft && <div className={`range-box ${rangeTarget === "header" ? "range-box-header" : "range-box-footer"}`} style={rangeBoxStyle(rangeDraft)} />}
              </div>
            </div>
          </div>
          <Group gap="xs">
            <Badge color={headerRange ? "cyan" : "gray"} variant="light">页眉范围：{headerRange ? "已框选" : "未框选"}</Badge>
            <Badge color={footerRange ? "teal" : "gray"} variant="light">页脚范围：{footerRange ? "已框选" : "未框选"}</Badge>
          </Group>
          <Text size="xs" c="dimmed">按住鼠标拖出矩形。框选范围会按页面比例应用到本批次所有 PDF 页面，并清除框内文字、图片和线条。</Text>
        </Stack>
      </Modal>
      <Modal
        opened={colorPickerOpened}
        onClose={() => {
          setColorPickerGuideOpened(false);
          setColorPickerOpened(false);
        }}
        title="框选硬水印区域分析色阶"
        size="min(1200px, calc(100vw - 32px))"
        centered
        classNames={{
          content: "watermark-color-picker-modal",
          body: "watermark-color-picker-modal-body",
        }}
      >
        <Stack gap="sm" className="watermark-color-picker-layout">
          <Group justify="space-between" align="flex-end">
            <Select
              label="预览文件"
              data={files.map((file) => ({ value: file, label: fileName(file) }))}
              value={previewFile}
              onChange={changePreviewFile}
              allowDeselect={false}
              searchable
              className="preview-file-select"
            />
            <Group gap="xs">
              <ActionIcon variant="light" aria-label="上一页" title="上一页" disabled={previewLoading || previewPage <= 0} onClick={() => changePreviewPage(previewPage - 1)}>
                <ChevronLeft size={18} />
              </ActionIcon>
              <Group gap={6} wrap="nowrap" className="preview-page-jump">
                <TextInput
                  aria-label="跳转页码"
                  title="输入页码后按回车跳转"
                  value={previewPageInput}
                  onChange={(event) => setPreviewPageInput(event.currentTarget.value.replace(/\D/g, ""))}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitPreviewPageInput();
                    }
                  }}
                  onBlur={commitPreviewPageInput}
                  disabled={previewLoading || !preview?.pageCount}
                  size="xs"
                  className="preview-page-input"
                />
                <Text size="sm" className="preview-page-total">/ {preview?.pageCount || "-"}</Text>
              </Group>
              <ActionIcon
                variant="light"
                aria-label="下一页"
                title="下一页"
                disabled={previewLoading || !preview?.pageCount || previewPage >= preview.pageCount - 1}
                onClick={() => changePreviewPage(previewPage + 1)}
              >
                <ChevronRight size={18} />
              </ActionIcon>
            </Group>
          </Group>

          <Group justify="flex-end" gap="xs" className="preview-zoom-toolbar">
            <Tooltip label="缩小（Ctrl + 滚轮）">
              <ActionIcon variant="light" aria-label="缩小预览" disabled={previewZoom <= COLOR_PICKER_MIN_ZOOM} onClick={() => changePreviewZoom(previewZoom - COLOR_PICKER_ZOOM_STEP)}>
                <ZoomOut size={18} />
              </ActionIcon>
            </Tooltip>
            <Text size="sm" className="preview-zoom-value">{Math.round(previewZoom)}%</Text>
            <Tooltip label="放大（Ctrl + 滚轮）">
              <ActionIcon variant="light" aria-label="放大预览" disabled={previewZoom >= COLOR_PICKER_MAX_ZOOM} onClick={() => changePreviewZoom(previewZoom + COLOR_PICKER_ZOOM_STEP)}>
                <ZoomIn size={18} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="原始像素（1:1）">
              <ActionIcon variant="subtle" color="gray" aria-label="原始像素预览" onClick={() => changePreviewZoom(100)}>
                <Scan size={17} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="适应窗口">
              <ActionIcon variant="subtle" color="gray" aria-label="适应窗口" onClick={() => changePreviewZoom(previewFitZoom)}>
                <Maximize2 size={17} />
              </ActionIcon>
            </Tooltip>
          </Group>

          {previewError && <Alert color="red">{previewError}</Alert>}
          {colorAnalysisError && <Alert color="red">{colorAnalysisError}</Alert>}
          <div ref={bindPreviewContainer} className="watermark-preview" onScroll={() => scheduleHdPreview()}>
            {previewLoading && <Text c="dimmed">正在渲染预览...</Text>}
            {preview?.dataUrl && <img src={preview.dataUrl} alt="" hidden aria-hidden="true" onLoad={drawPreviewImage} />}
            <div
              ref={previewPageRef}
              className="watermark-preview-page"
              hidden={previewLoading || !preview?.dataUrl}
              style={{
                width: `${(preview?.width || 0) * previewZoom / 100}px`,
                height: `${(preview?.height || 0) * previewZoom / 100}px`,
              }}
              title="拖动框选纯白背景上的完整水印区域"
            >
              <canvas ref={previewCanvasRef} className="watermark-preview-canvas" />
              {previewHdTile?.dataUrl && previewHdTile.clip && (
                <>
                  <img
                    src={previewHdTile.dataUrl}
                    alt=""
                    className="watermark-preview-hd-tile"
                    style={{
                      left: `${previewHdTile.clip.x0 * 100}%`,
                      top: `${previewHdTile.clip.y0 * 100}%`,
                      width: `${(previewHdTile.clip.x1 - previewHdTile.clip.x0) * 100}%`,
                      height: `${(previewHdTile.clip.y1 - previewHdTile.clip.y0) * 100}%`,
                    }}
                  />
                </>
              )}
              <div
                className="watermark-color-selection-layer"
                onPointerDown={startColorAnalysisSelection}
                onPointerMove={moveColorAnalysisSelection}
                onPointerUp={finishColorAnalysisSelection}
                onPointerCancel={() => {
                  colorAnalysisStartRef.current = null;
                  setColorAnalysisDraft(null);
                }}
              >
                {currentPageColorSelections.map((selection, index) => (
                  <div
                    key={selection.id}
                    className="watermark-color-selection-box"
                    style={rangeBoxStyle(selection.rect)}
                    title={`当前页第 ${index + 1} 个框选区域`}
                  />
                ))}
                {colorAnalysisDraft && <div className="watermark-color-selection-box" style={rangeBoxStyle(colorAnalysisDraft)} />}
              </div>
            </div>
          </div>

          <Text size="xs" c="dimmed">
            可在不同页面连续框选多个纯白底水印区域。扫描型 PDF 优先按当前页原图分辨率分析；无法识别单张原始扫描图时，按所选 216/300 DPI 清晰度分析。
          </Text>
          <Group justify="space-between" gap="xs">
            <Text size="xs" c="dimmed">
              已保存 {colorAnalysisSelections.length} 个框选区域，当前页 {currentPageColorSelections.length} 个
            </Text>
            <Button
              size="compact-xs"
              variant="subtle"
              color="gray"
              disabled={!currentPageColorSelections.length || colorAnalysisLoading}
              onClick={undoCurrentPageColorSelection}
            >
              撤销当前页最后一框
            </Button>
          </Group>
          {colorAnalysisLoading && <Text size="sm" c="cyan">正在分析原 PDF 框选区域...</Text>}
          {colorAnalysisStats && (
            <Text size="xs" c={colorAnalysisStats.truncated ? "yellow" : "dimmed"}>
              已分析 {colorAnalysisStats.pixels.toLocaleString()} 个非白像素，色阶覆盖率 {(colorAnalysisStats.coverage * 100).toFixed(1)}%
              {colorAnalysisStats.nativeResolution
                ? `；原图分辨率约 ${colorAnalysisStats.dpi} DPI（框选区 ${colorAnalysisStats.width} × ${colorAnalysisStats.height} 像素）`
                : `；按 ${colorAnalysisStats.dpi} DPI 分析（框选区 ${colorAnalysisStats.width} × ${colorAnalysisStats.height} 像素）`}
              {colorAnalysisStats.truncated ? "；颜色种类较多，已保留覆盖率最高的 16 个代表色阶" : ""}
            </Text>
          )}

          <Group justify="space-between" align="center" wrap="nowrap" className="watermark-color-palette-row">
            <Group gap="xs" className="watermark-color-palette">
              <Text size="sm" fw={600}>已累计 {pickedWatermarkColors.length}/{MAX_PICKED_WATERMARK_COLORS} 个代表色阶</Text>
              {pickedWatermarkColors.map((color, index) => (
                <Tooltip key={`${color.hex}-${index}`} label={`${color.hex} · RGB(${color.r}, ${color.g}, ${color.b})`}>
                  <button
                    type="button"
                    className="picked-color"
                    style={{ backgroundColor: color.hex }}
                    aria-label={`删除色阶 ${color.hex}`}
                    onClick={() => setPickedWatermarkColors((current) => current.filter((_, itemIndex) => itemIndex !== index))}
                  >
                    <X size={12} />
                  </button>
                </Tooltip>
              ))}
            </Group>
            <Button size="xs" variant="subtle" color="gray" onClick={clearAnalyzedColors} disabled={!pickedWatermarkColors.length && !colorAnalysisSelections.length}>
              清空框选和色阶
            </Button>
          </Group>

          <div>
            <Group justify="space-between"><Text size="sm" fw={600}>颜色容差</Text><Text size="sm">{pickedColorTolerance}</Text></Group>
            <Slider
              min={2}
              max={60}
              step={1}
              value={pickedColorTolerance}
              onChange={setPickedColorTolerance}
              onChangeEnd={(value) => {
                setPickedColorTolerance(value);
                if (colorAnalysisSelections.length) void reanalyzeColorSelections(value);
              }}
            />
            <Text size="xs" c="dimmed" mt={4}>容差越高，抗锯齿边缘清理越完整，但更容易影响相近颜色内容。</Text>
          </div>
        </Stack>
      </Modal>
      <Modal
        opened={colorPickerGuideOpened}
        onClose={() => setColorPickerGuideOpened(false)}
        title="使用提示"
        centered
        size="md"
        zIndex={400}
      >
        <Stack gap="sm">
          <Text size="sm">1. 在预览中框选纯白底区域上的水印，可以框选全部水印，也可以只框选其中一部分。</Text>
          <Text size="sm">2. 框选完成后，软件会自动分析水印中的所有色阶。然后请手动删除属于正文的色阶（一般是接近深黑色的色阶），避免去除水印时伤及正文内容；如果水印和正文颜色基本相同，就不用试了，去了也没法用。</Text>
          <Text size="sm">3. 颜色容差请先使用默认值；水印去除过度时调低容差，去除不干净时调高容差。</Text>
          <Text size="sm">4. 设置会自动保存，框选完成后关闭分析窗口即可。</Text>
          <Group justify="flex-end">
            <Button onClick={() => setColorPickerGuideOpened(false)}>知道了</Button>
          </Group>
        </Stack>
      </Modal>
      <Modal opened={changelogOpened} onClose={() => setChangelogOpened(false)} title={`更新日志 v${updateInfo?.version || appInfo.version || "0.1.13"}`} centered>
        <Stack gap="xs">
          {displayedChangelog.map((item, index) => <Text key={`${index}-${item}`}>{index + 1}. {item}</Text>)}
          {updateInfo?.publishedAt && <Text size="xs" c="dimmed">发布时间：{updateInfo.publishedAt}</Text>}
        </Stack>
      </Modal>
      <Menu
        opened={Boolean(taskContextMenu)}
        onClose={() => setTaskContextMenu(null)}
        position="bottom-start"
        width={160}
        withinPortal
      >
        <Menu.Target>
          <div
            style={{
              position: "fixed",
              left: taskContextMenu?.x ?? 0,
              top: taskContextMenu?.y ?? 0,
              width: 0,
              height: 0,
            }}
          />
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item
            color="red"
            leftSection={<Trash2 size={14} />}
            disabled={busy}
            onClick={() => {
              if (taskContextMenu) removeTask(taskContextMenu.file);
              setTaskContextMenu(null);
            }}
          >
            删除此任务
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <Modal
        opened={effectPreviewOpened}
        onClose={() => setEffectPreviewOpened(false)}
        title="生成效果实时预览"
        size="min(1200px, calc(100vw - 32px))"
        centered
        classNames={{
          content: "watermark-color-picker-modal",
          body: "watermark-color-picker-modal-body",
        }}
      >
        <Stack gap="sm" className="effect-preview-layout">
          <Group justify="space-between" align="flex-end" wrap="wrap">
            <Group gap="sm" align="flex-end">
              <Select
                label="预览文件"
                data={files.map((file) => ({ value: file, label: fileName(file) }))}
                value={effectPreviewFile}
                onChange={changeEffectPreviewFile}
                allowDeselect={false}
                searchable
                className="preview-file-select"
              />
              <Badge size="lg" variant="light" color="cyan">
                {activeMode.label}
              </Badge>
            </Group>

            <Group gap="xs">
              <ActionIcon
                variant="light"
                aria-label="上一页"
                title="上一页"
                disabled={effectPreviewLoading || effectPreviewPage <= 0}
                onClick={() => changeEffectPreviewPage(effectPreviewPage - 1)}
              >
                <ChevronLeft size={18} />
              </ActionIcon>
              <Group gap={6} wrap="nowrap" className="preview-page-jump">
                <TextInput
                  aria-label="跳转页码"
                  title="输入页码后按回车跳转"
                  value={effectPreviewPageInput}
                  onChange={(event) => setEffectPreviewPageInput(event.currentTarget.value.replace(/\D/g, ""))}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitEffectPreviewPageInput();
                    }
                  }}
                  onBlur={commitEffectPreviewPageInput}
                  disabled={effectPreviewLoading || !(effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount)}
                  size="xs"
                  className="preview-page-input"
                />
                <Text size="sm" className="preview-page-total">
                  / {effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount || "-"}
                </Text>
              </Group>
              <ActionIcon
                variant="light"
                aria-label="下一页"
                title="下一页"
                disabled={
                  effectPreviewLoading
                  || !(effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount)
                  || effectPreviewPage >= (effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount || 1) - 1
                }
                onClick={() => changeEffectPreviewPage(effectPreviewPage + 1)}
              >
                <ChevronRight size={18} />
              </ActionIcon>
            </Group>
          </Group>

          <div className="effect-preview-toggle-bar">
            <SegmentedControl
              value={effectPreviewTab}
              onChange={(val) => setEffectPreviewTab(val as "effect" | "original")}
              data={[
                { label: "✨ 处理后效果", value: "effect" },
                { label: "📄 原始文档", value: "original" },
              ]}
            />

            <Group gap="xs" className="preview-zoom-toolbar">
              <Tooltip label="缩小（Ctrl + 滚轮）">
                <ActionIcon
                  variant="light"
                  aria-label="缩小预览"
                  disabled={effectPreviewZoom <= COLOR_PICKER_MIN_ZOOM}
                  onClick={() => changeEffectPreviewZoom(effectPreviewZoom - COLOR_PICKER_ZOOM_STEP)}
                >
                  <ZoomOut size={18} />
                </ActionIcon>
              </Tooltip>
              <Text size="sm" className="preview-zoom-value">{Math.round(effectPreviewZoom)}%</Text>
              <Tooltip label="放大（Ctrl + 滚轮）">
                <ActionIcon
                  variant="light"
                  aria-label="放大预览"
                  disabled={effectPreviewZoom >= COLOR_PICKER_MAX_ZOOM}
                  onClick={() => changeEffectPreviewZoom(effectPreviewZoom + COLOR_PICKER_ZOOM_STEP)}
                >
                  <ZoomIn size={18} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="原始像素（1:1）">
                <ActionIcon variant="subtle" color="gray" aria-label="原始像素预览" onClick={() => changeEffectPreviewZoom(100)}>
                  <Scan size={17} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="适应窗口">
                <ActionIcon variant="subtle" color="gray" aria-label="适应窗口" onClick={() => changeEffectPreviewZoom(effectPreviewFitZoom)}>
                  <Maximize2 size={17} />
                </ActionIcon>
              </Tooltip>
            </Group>
          </div>

          {effectPreviewError && <Alert color="red">{effectPreviewError}</Alert>}
          {mode === "unlock" && effectPreviewResult && (
            <Alert
              color={effectPreviewResult.hasLock ? "teal" : "blue"}
              variant="light"
              icon={effectPreviewResult.hasLock ? <ShieldCheck size={20} /> : <Info size={20} />}
              title={effectPreviewResult.hasLock ? "已检测到编辑锁：可 100% 完全去除 ✓" : "未检测到编辑限制"}
              py="xs"
            >
              <Stack gap={4}>
                <Text size="sm">
                  {effectPreviewResult.info}
                </Text>
                {effectPreviewResult.restrictions && effectPreviewResult.restrictions.length > 0 && (
                  <Group gap={6} mt={2}>
                    <Text size="xs" c="dimmed">限制项目：</Text>
                    {effectPreviewResult.restrictions.map((r, idx) => (
                      <Badge key={idx} size="xs" color="red" variant="light">{r}</Badge>
                    ))}
                  </Group>
                )}
              </Stack>
            </Alert>
          )}
          {mode !== "unlock" && effectPreviewResult?.info && (
            <Alert color="teal" variant="light" icon={<Info size={16} />} py={6}>
              {effectPreviewResult.info}
            </Alert>
          )}
          {effectPreviewResult?.warning && (
            <Alert color="yellow" variant="light" icon={<Info size={16} />} py={6}>
              {effectPreviewResult.warning}
            </Alert>
          )}

          <div ref={bindEffectPreviewContainer} className="effect-preview-container">
            {effectPreviewLoading && <Text c="dimmed" py="xl">正在生成处理后效果预览...</Text>}
            {((effectPreviewTab === "effect" ? effectPreviewResult?.dataUrl : effectPreviewOriginal?.dataUrl)) && (
              <img
                src={(effectPreviewTab === "effect" ? effectPreviewResult?.dataUrl : effectPreviewOriginal?.dataUrl)!}
                alt=""
                hidden
                aria-hidden="true"
                onLoad={drawEffectPreviewImage}
              />
            )}
            <div
              className="effect-preview-page"
              hidden={effectPreviewLoading || !(effectPreviewTab === "effect" ? effectPreviewResult?.dataUrl : effectPreviewOriginal?.dataUrl)}
              style={{
                width: `${((effectPreviewTab === "effect" ? effectPreviewResult?.width : effectPreviewOriginal?.width) || 0) * effectPreviewZoom / 100}px`,
                height: `${((effectPreviewTab === "effect" ? effectPreviewResult?.height : effectPreviewOriginal?.height) || 0) * effectPreviewZoom / 100}px`,
              }}
            >
              <canvas ref={effectPreviewCanvasRef} className="watermark-preview-canvas" />
            </div>
          </div>

          <Group justify="space-between" align="center" pt="xs">
            <Stack gap={2}>
              <Text size="xs" c="yellow" fw={500}>
                ⚠️ 提示：预览分辨率不是实际输出分辨率（实际输出文件为无损高清矢量/原图分辨率）。
              </Text>
              <Text size="xs" c="dimmed">
                可自由切换【处理后效果】与【原始文档】进行比对；未激活可无限制预览，激活后支持无限制批量导出。
              </Text>
            </Stack>
            <Group gap="xs">
              {!isActivated && (
                <Button
                  variant="filled"
                  color="teal"
                  size="xs"
                  leftSection={<KeyRound size={14} />}
                  onClick={() => {
                    setEffectPreviewOpened(false);
                    setActivationOpened(true);
                  }}
                >
                  激活软件以批量导出
                </Button>
              )}
              <Button variant="light" color="gray" size="xs" onClick={() => setEffectPreviewOpened(false)}>
                关闭
              </Button>
            </Group>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={trialGuideOpened}
        onClose={() => setTrialGuideOpened(false)}
        title="软件未激活提示"
        centered
        size="md"
      >
        <Stack gap="md">
          <Alert color="yellow" variant="light" icon={<KeyRound size={20} />} title="导出文件需要先激活软件">
            未激活版本不支持直接导出保存处理后的 PDF 文件。
          </Alert>

          <Stack gap="xs">
            <Text size="sm">
              • <strong>免费预览效果</strong>：您可以在右侧任务列表中，点击任意文件的 <Badge size="xs" color="cyan" variant="light">效果预览</Badge> 按钮，免费查看去权限锁、去水印或清理注释后的实际效果。
            </Text>
            <Text size="sm">
              • <strong>批量导出文件</strong>：激活后将解锁全部导出限制，支持永久无限制批量处理并保存所有 PDF 文件。
            </Text>
          </Stack>

          <Group justify="flex-end" gap="xs" pt="xs">
            {files.length > 0 && (
              <Button
                variant="light"
                color="cyan"
                leftSection={<Eye size={16} />}
                onClick={() => {
                  setTrialGuideOpened(false);
                  openEffectPreviewForFile(files[0]);
                }}
              >
                预览效果
              </Button>
            )}
            <Button
              variant="filled"
              color="teal"
              leftSection={<KeyRound size={16} />}
              onClick={() => {
                setTrialGuideOpened(false);
                setActivationOpened(true);
              }}
            >
              去激活软件
            </Button>
          </Group>
        </Stack>
      </Modal>
      <AppShell header={{ height: 64 }} padding="sm">
        <AppShell.Header className="app-header">
          <Group h="100%" px="lg" justify="space-between">
            <div>
              <Group gap={8} align="center">
                <Title order={3}>{appInfo.name || "PDF Guard Remover"}</Title>
                  {appInfo.version && (
                    <Badge size="sm" variant="light" color="gray">
                      v{appInfo.version}
                    </Badge>
                  )}
                </Group>
              <Text size="sm" c="dimmed">
                批处理、去除权限保护、水印清理
              </Text>
            </div>
            <Group gap="xs">
              <Button
                size="xs"
                variant={updateInfo?.updateAvailable ? "light" : "subtle"}
                color={updateInfo?.updateAvailable ? "teal" : "gray"}
                leftSection={<RefreshCw size={14} />}
                onClick={() => void checkUpdateMetadata()}
                loading={checkingUpdate}
              >
                {updateInfo?.updateAvailable ? `发现 v${updateInfo.version}` : "检查更新"}
              </Button>
              {updateCheckResult && (
                <Badge size="sm" variant="light" color={updateCheckResult.color}>
                  {updateCheckResult.message}
                </Badge>
              )}
              <Menu shadow="md" width={150} position="bottom-end">
                <Menu.Target>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    leftSection={<DownloadCloud size={14} />}
                    rightSection={<ChevronDown size={13} />}
                  >
                    更新下载
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  {manualUpdateLinks.map((link) => (
                    <Menu.Item key={link.id} leftSection={<DownloadCloud size={14} />} onClick={() => openManualUpdateLink(link.url)}>
                      {link.label}
                    </Menu.Item>
                  ))}
                </Menu.Dropdown>
              </Menu>
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                leftSection={<Megaphone size={14} />}
                onClick={() => void openAnnouncement()}
              >
                公告发布
              </Button>
              <Button
                size="xs"
                variant="subtle"
                color={isBlacklisted ? "red" : !activationState?.activated ? "yellow" : "gray"}
                leftSection={activationState?.activated && !isBlacklisted ? <ShieldCheck size={14} className="rainbow-icon" /> : <KeyRound size={14} />}
                onClick={() => setActivationOpened(true)}
                disabled={Boolean(activationState?.activated) || isBlacklisted}
                className={activationState?.activated && !isBlacklisted ? "rainbow-active-button" : undefined}
              >
                {activationState
                  ? isBlacklisted
                    ? "设备已封禁"
                    : activationState.activated
                      ? <span className="rainbow-text">已永久激活</span>
                      : <span className="shake-activation-text">软件激活</span>
                  : "读取中..."}
              </Button>
              {isBlacklisted && (
                <Badge size="sm" variant="light" color="red">
                  禁止使用
                </Badge>
              )}
              {!isBlacklisted && !activationState?.activated && activationState && (
                <Badge size="sm" variant="light" color="yellow">
                  未激活 (预览试用)
                </Badge>
              )}
              <Badge variant="light" color="teal" leftSection={<ShieldCheck size={14} />}>
                本地处理
              </Badge>
            </Group>
          </Group>
        </AppShell.Header>

        <AppShell.Main>
          <Container size="xl" py="md">
            <div className="workspace">
              <section className="control-panel">
                <Stack gap="md">
                  <div>
                    <Title order={3}>{activeMode.title}</Title>
                    <Text c="dimmed" mt={4}>
                      {activeMode.description}
                    </Text>
                  </div>

                  <Tabs value={mode} onChange={(value) => setMode(value as ProcessMode)}>
                    <Tabs.List className="main-mode-tabs-list" grow>
                      {modes.map((item) => (
                        <Tabs.Tab className="main-mode-tab" key={item.value} value={item.value} leftSection={<item.icon size={16} />}>
                          {item.label}
                        </Tabs.Tab>
                      ))}
                    </Tabs.List>
                  </Tabs>

                  <Dropzone
                    className="dropzone"
                    accept={["application/pdf"]}
                    multiple
                    activateOnClick={false}
                    onDrop={() => undefined}
                  >
                    <Stack align="center" gap={4}>
                      <ThemeIcon size={38} radius="md" variant="light" color="cyan">
                        <FileText size={21} />
                      </ThemeIcon>
                      <Text fw={600}>拖入 PDF 文件到这里</Text>
                      <Text size="xs" c="dimmed">
                        也可以点击下方按钮批量选择
                      </Text>
                    </Stack>
                  </Dropzone>
                  <Group justify="center">
                    <Button
                      type="button"
                      leftSection={<FolderOpen size={16} />}
                      variant="light"
                      onClick={() => void selectPdfs()}
                    >
                      选择 PDF
                    </Button>
                  </Group>

                  <Group grow>
                    <TextInput label="已选择文件" value={`${files.length} 个 PDF`} readOnly />
                    <TextInput
                      label="输出目录"
                      value={outputDir}
                      placeholder="请选择输出目录"
                      readOnly
                      error={files.length > 0 && !outputDir ? "开始处理前请先选择输出目录" : undefined}
                      rightSection={
                        <Tooltip label="选择输出目录">
                          <Button size="compact-sm" variant="subtle" onClick={selectOutput}>
                            <FolderOpen size={16} />
                          </Button>
                        </Tooltip>
                      }
                    />
                  </Group>

                  <Divider />

                  <Stack gap="sm">
                    {mode === "unlock" && (
                      <Stack gap={6}>
                        <Checkbox
                          label="自动将 Screen 注释转换为普通图片"
                          description="自动识别文档中的 Screen 多媒体/交互注释，将其以印刷级高清图像直接嵌入页面，并彻底移除原注释对象，避免阅读器弹出插件提示或限制编辑。"
                          checked={convertScreenAnnotations}
                          onChange={(event) => setConvertScreenAnnotations(event.currentTarget.checked)}
                        />
                      </Stack>
                    )}

                    {mode === "watermark" && (
                      <Stack gap={6}>
                        <Checkbox
                          label="去除主体图片以外的所有水印图片（特殊软水印）"
                          description="保留每页覆盖面积最大的主体图片，删除其余水印图片；适合正文为整页图片、水印作为额外图片而非水印层覆盖在主体图片上的 PDF 文件。如果确实是软水印，但默认模式下无法去除，就把这个勾上试试，可能会把其余有用的图片也清掉哦！"
                          checked={removeNonPrimaryImages}
                          onChange={(event) => setRemoveNonPrimaryImages(event.currentTarget.checked)}
                        />
                        {removeNonPrimaryImages && (
                          <Alert color="yellow" variant="light" icon={<Info size={16} />}>
                            此选项会同时删除页眉标识、二维码、插图等非主体图片。无法可靠识别主体图片的页面会跳过该规则。
                          </Alert>
                        )}
                      </Stack>
                    )}

                    {mode === "hardWatermark" && (
                      <Stack gap="sm">
                        <Stack gap={6}>
                          <Text size="sm" fw={600}>清晰度选择</Text>
                          <SegmentedControl
                            value={hardWatermarkQuality}
                            onChange={(value) => setHardWatermarkQuality(value as HardWatermarkQuality)}
                            data={[
                              {
                                label: segmentedTooltipLabel("标准 216 DPI", "适合日常阅读和普通打印，兼顾清晰度、处理速度和输出文件体积。"),
                                value: "balanced",
                              },
                              {
                                label: segmentedTooltipLabel("高清 300 DPI", "适合细小文字和高质量打印，处理时间更长，输出文件体积也更大。"),
                                value: "high",
                              },
                            ]}
                          />
                        </Stack>
                        <Stack gap={6}>
                          <Text size="sm" fw={600}>自动选择功能</Text>
                          <SegmentedControl
                            value={hardWatermarkPreset}
                            onChange={(value) => setHardWatermarkPreset(value as HardWatermarkPreset)}
                            disabled={pickedWatermarkColors.length > 0}
                            data={[
                              {
                                label: segmentedTooltipLabel("保守", "只清理更浅、更接近中性的灰色像素，误伤风险较低，适合包含浅灰正文或底纹的文档。"),
                                value: "light",
                              },
                              {
                                label: segmentedTooltipLabel("标准", "扩大浅灰色识别范围，适合大多数普通浅灰硬水印。"),
                                value: "standard",
                              },
                            ]}
                          />
                        </Stack>
                        <Stack gap={6}>
                          <Text size="sm" fw={600}>手动选择功能（高阶）</Text>
                          <Tooltip
                            label="彩色水印及自动清理无法去除的水印，请框选水印区域分析色阶后再处理。启用手动选择功能后，自动选择功能将暂时禁用。"
                            withArrow
                            multiline
                            w={320}
                            openDelay={350}
                          >
                            <span className="advanced-feature-tooltip-target">
                              <Button
                                variant="light"
                                leftSection={<Pipette size={16} />}
                                onClick={openColorPicker}
                                disabled={!files.length}
                                fullWidth
                              >
                                {pickedWatermarkColors.length ? `已分析 ${pickedWatermarkColors.length} 个色阶` : "框选彩色水印并分析色阶"}
                              </Button>
                            </span>
                          </Tooltip>
                        </Stack>
                        {pickedWatermarkColors.length > 0 && (
                          <Text size="xs" c="dimmed">
                            已启用手动选择功能，只擦除与分析色阶相近的像素；自动选择功能已禁用。
                          </Text>
                        )}
                      </Stack>
                    )}

                    {mode === "annotations" && (
                      <Stack gap="sm">
                        <Group grow align="flex-start">
                          <Checkbox
                            label="同时清理页眉文字"
                            description={headerRange ? "按已框选范围清理全部内容" : "自动清理页面顶部重复短文本"}
                            checked={clearHeaderText}
                            onChange={(event) => setClearHeaderText(event.currentTarget.checked)}
                          />
                          <Checkbox
                            label="同时清理页脚文字"
                            description={footerRange ? "按已框选范围清理全部内容" : "自动清理底部重复短文本和页码"}
                            checked={clearFooterText}
                            onChange={(event) => setClearFooterText(event.currentTarget.checked)}
                          />
                        </Group>
                        <Button variant="light" leftSection={<Crop size={16} />} onClick={openRangePicker} disabled={!files.length}>
                          {headerRange || footerRange ? "调整页眉页脚框选范围" : "预览 PDF 并框选清理范围"}
                        </Button>
                      </Stack>
                    )}

                  </Stack>

                  <Stack gap={6} align="center" style={{ width: "100%" }}>
                    <div
                      className={`start-processing-button-shell${!canRun ? " is-disabled" : ""}`}
                      onClick={() => {
                        if (!isActivated && files.length > 0 && !isBlacklisted) {
                          setTrialGuideOpened(true);
                        }
                      }}
                    >
                      <Button
                        className="start-processing-button"
                        leftSection={<Play size={17} />}
                        onClick={run}
                        disabled={!canRun}
                        loading={busy}
                      >
                        {busy ? `开始处理 ${Math.round(progressPercent)}%` : "开始处理"}
                      </Button>
                    </div>
                    {!canRun && (
                      <Text size="xs" c={!isActivated && files.length > 0 ? "yellow" : "dimmed"} ta="center" mt={10}>
                        {runBlockedMessage}
                      </Text>
                    )}
                  </Stack>
                </Stack>
              </section>

              <section className="list-panel">
                <Stack gap="sm" className="task-stack">
                  <Group justify="space-between">
                    <div>
                      <Title order={3}>任务列表</Title>
                      <Text size="sm" c="dimmed">
                        所有输出都会写入新文件，源文件不被覆盖
                      </Text>
                    </div>
                    <Group gap="xs">
                      <Badge color="teal" variant="light">
                        成功 {successCount}
                      </Badge>
                      <Badge color={failedCount ? "red" : "gray"} variant="light">
                        失败 {failedCount}
                      </Badge>
                      {busy ? (
                        <Button
                          size="compact-sm"
                          variant="light"
                          color="red"
                          onClick={() => void pdfTool.cancelTask()}
                        >
                          停止处理
                        </Button>
                      ) : (
                        <Button
                          size="compact-sm"
                          variant="subtle"
                          color="red"
                          leftSection={<Trash2 size={14} />}
                          onClick={clearTasks}
                          disabled={!files.length}
                        >
                          清理任务列表
                        </Button>
                      )}
                    </Group>
                  </Group>

                  {busy && (
                    <Stack gap={4}>
                      <Group justify="space-between">
                        <Text size="xs" c="dimmed">批处理进度</Text>
                        <Text size="xs" c="dimmed">已完成 {processedCount} / {files.length}</Text>
                      </Group>
                      <Progress value={progressPercent} striped animated color="teal" />
                    </Stack>
                  )}
                  {error && (
                    <Alert color="red" title="处理失败">
                      {error}
                    </Alert>
                  )}
                  <div className="table-wrap">
                    <Table highlightOnHover verticalSpacing="sm" layout="fixed" className="task-table">
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th className="task-file-cell">文件</Table.Th>
                          <Table.Th className="task-status-cell">状态</Table.Th>
                          <Table.Th className="task-output-cell">输出</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {files.length === 0 && (
                          <Table.Tr>
                            <Table.Td colSpan={3}>
                              <Text c="dimmed" ta="center" py="xl">
                                还没有选择 PDF 文件
                              </Text>
                            </Table.Td>
                          </Table.Tr>
                        )}
                        {files.map((file) => {
                          const result = results.find((item) => item.file === file);
                          const progress = taskProgress[file];
                          return (
                            <Table.Tr
                              key={file}
                              onContextMenu={(event) => {
                                event.preventDefault();
                                setTaskContextMenu({
                                  x: Math.min(event.clientX, Math.max(0, window.innerWidth - 180)),
                                  y: Math.min(event.clientY, Math.max(0, window.innerHeight - 130)),
                                  file,
                                });
                              }}
                            >
                              <Table.Td className="task-file-cell">
                                <Tooltip label={file} openDelay={350}>
                                  <Text fw={600} className="task-file-name">{fileName(file)}</Text>
                                </Tooltip>
                                <Text size="xs" c="dimmed" className="path-text">
                                  {file}
                                </Text>
                              </Table.Td>
                              <Table.Td className="task-status-cell">
                                {result ? (
                                  <Badge color={result.ok ? "teal" : "red"} variant="light">
                                    {result.ok ? "成功" : result.message}
                                  </Badge>
                                ) : progress?.status === "processing" ? (
                                  <Badge color="cyan" variant="light">
                                    {progress.page && progress.pageTotal ? `处理中 ${progress.page}/${progress.pageTotal} 页` : "处理中"}
                                  </Badge>
                                ) : progress?.status === "failed" ? (
                                  <Badge color="red" variant="light">
                                    处理失败
                                  </Badge>
                                ) : (
                                  <Badge color="gray" variant="light">
                                    待处理
                                  </Badge>
                                )}
                              </Table.Td>
                              <Table.Td className="task-output-cell">
                                {result?.ok ? (
                                  <Group justify="center" wrap="nowrap">
                                    <Button size="compact-sm" variant="subtle" onClick={() => pdfTool.openPath(result.output)}>
                                      打开文件
                                    </Button>
                                  </Group>
                                ) : (
                                  <Group justify="center" gap={6} wrap="nowrap">
                                    <Button
                                      size="compact-xs"
                                      variant="light"
                                      color="cyan"
                                      leftSection={<Eye size={13} />}
                                      onClick={() => openEffectPreviewForFile(file)}
                                    >
                                      效果预览
                                    </Button>
                                    {result?.message && (
                                      <Text size="xs" c="red">
                                        {result.message}
                                      </Text>
                                    )}
                                  </Group>
                                )}
                              </Table.Td>
                            </Table.Tr>
                          );
                        })}
                      </Table.Tbody>
                    </Table>
                  </div>

                  <div className="info-panel">
                    <Group justify="space-between" align="center">
                      <Group gap="xs">
                        <ThemeIcon size={30} radius="md" variant="light" color="teal">
                          <Info size={17} />
                        </ThemeIcon>
                        <div>
                          <Text fw={700}>版权信息</Text>
                          <Text size="sm" c="dimmed">
                            淘宝@大希软件服务
                          </Text>
                        </div>
                      </Group>
                    </Group>

                    <Divider my="sm" />

                    <Text fw={700} mb={6}>
                      使用说明
                    </Text>
                    <div className="usage-grid">
                      <Text size="sm">1. 选择功能后拖入 PDF，或点击“选择 PDF”批量导入。</Text>
                      <Text size="sm">2. 选择输出目录，原文件不会被覆盖。</Text>
                      <Text size="sm">3. 如果 PDF 有打开密码，请先填写“源文件打开密码”。</Text>
                      <Text size="sm">4. 点击“开始处理”，完成后可在任务列表中打开输出文件。</Text>
                      <Text size="sm">Tips: 去除水印先试“去软水印”功能，不行就再用“去硬水印”。</Text>
                    </div>
                  </div>
                </Stack>
              </section>
            </div>
          </Container>
        </AppShell.Main>
      </AppShell>
    </MantineProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);

