import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  ActionIcon,
  Alert,
  AppShell,
  Badge,
  Button,
  Card,
  Center,
  Checkbox,
  Collapse,
  Container,
  Divider,
  Group,
  Loader,
  MantineProvider,
  Menu,
  Modal,
  Paper,
  PasswordInput,
  Progress,
  Select,
  SegmentedControl,
  SimpleGrid,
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
  Loader as DaisyLoader,
  Loader2,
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
  Images,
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
  SlidersHorizontal,
  Layers,
  Type,
  FileImage,
  MessageSquareQuote,
  AlertTriangle,
  AlertCircle,
  Camera,
  FileUp,
  Sparkles,
  ClipboardPaste,
  FolderTree,
  ExternalLink,
  Download,
  FolderSearch,
} from "lucide-react";
import "@mantine/core/styles.css";
import "@mantine/dropzone/styles.css";
import "./styles.css";
import { manualUpdateLinks } from "./update-links";
import { StartupAnimation } from "./StartupAnimation";
import { ShinyButton } from "@/components/ui/shiny-button";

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
    title: "批量去除 PDF 权限与签章图章限制",
    description: "无损去除文档编辑修改、打印限制、数字签名签章及图章锁定。不支持去除打开密码，若文件有打开密码，处理时会提示用户输入。",
    shortDesc: "解除编辑修改、打印限制、签名及图章锁定",
    icon: UnlockKeyhole,
  },
  {
    value: "watermark",
    label: "去软水印",
    title: "批量清理软水印",
    description: "无损清理分层浮水印，支持扫描全能王水印去除。如果提示无法找到可去除软水印，请使用去硬水印功能。",
    shortDesc: "无损清理分层图层、平铺底纹与浮水印",
    icon: Wand2,
  },
  {
    value: "annotations",
    label: "清理注释",
    title: "批量清理 PDF 注释和页眉页脚内容",
    description: "删除高亮、文本批注、图章、绘图、形状等 Annotation 对象，可自动识别文字或框选页眉页脚范围精准清理。",
    shortDesc: "清除高亮批注、图章及页眉页脚文字",
    icon: MessageSquareOff,
  },
  {
    value: "hardWatermark",
    label: "去硬水印",
    title: "清理文字、图案类型硬水印",
    description: "只支持黑白扫描文档纯色浅浅的半透明硬水印并生成图片版 PDF，水印去除后文字内容可能会褪色。彩色扫描图片PDF硬水印无法去除。",
    shortDesc: "按像素阈值擦除浅色硬水印 (图片版)",
    icon: ImageOff,
  },
] as const;

const MODE_ORDER: ProcessMode[] = ["unlock", "watermark", "annotations", "hardWatermark"];

const MODE_NAMES: Record<ProcessMode, string> = {
  unlock: "去权限锁",
  watermark: "去软水印",
  annotations: "清理注释",
  hardWatermark: "去硬水印",
};

const MODE_SUFFIX_MAP: Record<ProcessMode, string> = {
  unlock: "-unlocked",
  watermark: "-watermark-removed",
  annotations: "-annotations-removed",
  hardWatermark: "-hard-watermark-removed",
};

const pdfTool =
  window.pdfTool ??
  ({
    selectPdfs: async () => [],
    selectPdfFolders: async () => ({ canceled: true, files: [], folderCount: 0 }),
    selectFolder: async () => "",
    savePdfDialog: async () => ({ canceled: true }),
    expandPaths: async (paths: string[]) => paths.filter((p) => p.toLowerCase().endsWith(".pdf")),
    openPath: async () => undefined,
    showItemInFolder: async () => ({ ok: true }),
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
      trialLimit: 1,
      trialUsed: 0,
      trialRemaining: 1,
    }),
    activateLicense: async () => ({
      ok: false,
      error: "请在 Electron 应用中激活",
      state: {
        activated: false,
        permanent: false,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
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
    analyzeSoftWatermarkTargets: async () => ({ ok: false, error: "请在 Electron 应用中使用水印目标分析功能" }),
    extractNonPrimaryImages: async () => ({ ok: false, error: "请在 Electron 应用中使用非主体图片提取功能" }),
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
  const [selectedModes, setSelectedModes] = useState<ProcessMode[]>(["unlock", "watermark"]);
  const mode = selectedModes.length === 1 ? selectedModes[0] : "pipeline";
  const setMode = (nextMode: ProcessMode) => setSelectedModes([nextMode]);
  const toggleMode = (targetMode: ProcessMode) => {
    if (selectedModes.includes(targetMode)) {
      if (selectedModes.length === 1) return;
      setSelectedModes((prev) => prev.filter((m) => m !== targetMode));
    } else {
      const next = [...selectedModes, targetMode];
      next.sort((a, b) => MODE_ORDER.indexOf(a) - MODE_ORDER.indexOf(b));
      setSelectedModes(next);
    }
  };
  const [files, setFiles] = useState<string[]>([]);
  const [outputDir, setOutputDir] = useState("");
  const [preserveDirStructure, setPreserveDirStructure] = useState(false);
  const [replaceOriginal, setReplaceOriginal] = useState(false);
  const [appendSuffix, setAppendSuffix] = useState(true);
  const [exportOptionsOpened, setExportOptionsOpened] = useState(false);
  const [replaceConfirmOpened, setReplaceConfirmOpened] = useState(false);
  const [sourcePasswords, setSourcePasswords] = useState<Record<string, string>>({});
  const [passwordPromptOpened, setPasswordPromptOpened] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordChecking, setPasswordChecking] = useState(false);
  const [processPasswordRequest, setProcessPasswordRequest] = useState<PdfProcessPasswordRequest | null>(null);
  const [convertScreenAnnotations, setConvertScreenAnnotations] = useState(true);
  const [removeNonPrimaryImages, setRemoveNonPrimaryImages] = useState(false);
  const [selectedNonPrimaryImageXrefs, setSelectedNonPrimaryImageXrefs] = useState<number[]>([]);
  const [selectedNonPrimaryImageHashes, setSelectedNonPrimaryImageHashes] = useState<string[]>([]);
  const [nonPrimaryImagesModalOpened, setNonPrimaryImagesModalOpened] = useState(false);
  const [nonPrimaryImagesList, setNonPrimaryImagesList] = useState<NonPrimaryImageItem[]>([]);
  const [nonPrimaryImagesLoading, setNonPrimaryImagesLoading] = useState(false);
  const [nonPrimaryImagesError, setNonPrimaryImagesError] = useState("");
  const [tempSelectedXrefs, setTempSelectedXrefs] = useState<number[]>([]);
  const [removeTiledText, setRemoveTiledText] = useState(true);
  const [removeBackgroundImages, setRemoveBackgroundImages] = useState(true);
  const [removeOcgLayers, setRemoveOcgLayers] = useState(true);
  const [removeFooterImages, setRemoveFooterImages] = useState(true);
  const [removeWatermarkAnnots, setRemoveWatermarkAnnots] = useState(true);
  const [removeWatermarkTextLayer, setRemoveWatermarkTextLayer] = useState(false);
  const [softWatermarkCustomTargets, setSoftWatermarkCustomTargets] = useState(false);
  const [softWatermarkAnalysisTargets, setSoftWatermarkAnalysisTargets] = useState<SoftWatermarkTargetItem[]>([]);
  const [softWatermarkAnalysisLoading, setSoftWatermarkAnalysisLoading] = useState(false);
  const [activeTargetModalKey, setActiveTargetModalKey] = useState<string | null>(null);
  const [tempSelectedTargetItemIds, setTempSelectedTargetItemIds] = useState<string[]>([]);
  const [selectedTargetItemIds, setSelectedTargetItemIds] = useState<Record<string, string[]>>({});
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
  const [simulatedProgress, setSimulatedProgress] = useState(0);

  useEffect(() => {
    if (!busy) {
      setSimulatedProgress(0);
      return;
    }
    setSimulatedProgress(4);
    const timer = setInterval(() => {
      setSimulatedProgress((current) => {
        if (current >= 90) {
          return Math.min(95, current + 0.1);
        }
        if (current >= 70) {
          return current + 0.4;
        }
        if (current >= 40) {
          return current + 0.9;
        }
        return current + 1.8;
      });
    }, 400);
    return () => clearInterval(timer);
  }, [busy]);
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
  const [activationKeyPasted, setActivationKeyPasted] = useState(false);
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
  const startupGuideShownRef = useRef(false);
  const [importFeedback, setImportFeedback] = useState<{ message: string; type: "success" | "info" | "warning" } | null>(null);
  const importFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [exportingSingleFile, setExportingSingleFile] = useState(false);

  const showImportFeedback = useCallback((message: string, type: "success" | "info" | "warning" = "info") => {
    if (importFeedbackTimerRef.current) clearTimeout(importFeedbackTimerRef.current);
    setImportFeedback({ message, type });
    importFeedbackTimerRef.current = setTimeout(() => {
      setImportFeedback(null);
    }, 4500);
  }, []);

  const activeMode = useMemo(() => modes.find((item) => item.value === (selectedModes[0] || "unlock"))!, [selectedModes]);
  const closeActivationSuccess = useCallback(() => setActivationSuccessVisible(false), []);
  const successCount = results.filter((item) => item.ok).length;
  const failedCount = results.filter((item) => !item.ok).length;
  const processedCount = Object.values(taskProgress).filter((item) => item.status === "completed" || item.status === "failed").length;
  const progressPercent = files.length ? Object.values(taskProgress).reduce((sum, item) => {
    if (item.status === "completed" || item.status === "failed") return sum + 1;
    if (item.status === "processing" && item.page && item.pageTotal) return sum + item.page / item.pageTotal;
    return sum;
  }, 0) / files.length * 100 : 0;
  const displayProgressPercent = files.length && busy
    ? Math.min(99, Math.max(progressPercent, simulatedProgress))
    : progressPercent;
  const isActivated = Boolean(activationState?.activated);
  const isBlacklisted = Boolean(activationState?.blacklisted);
  const trialRemaining = activationState ? activationState.trialRemaining : 1;
  const licenseAllowsRun = !isBlacklisted && (isActivated || (trialRemaining > 0 && files.length <= trialRemaining));
  const canRun = files.length > 0 && selectedModes.length > 0 && (replaceOriginal || outputDir.length > 0) && licenseAllowsRun;
  const currentPageColorSelections = colorAnalysisSelections.filter(
    (selection) => selection.file === previewFile && selection.page === previewPage,
  );
  const runBlockedMessage = isBlacklisted
    ? activationState?.blacklistReason || "当前设备已被封禁，无法继续处理 PDF"
    : !selectedModes.length
    ? "请至少勾选一个处理功能"
    : !files.length
    ? "请先选择至少一个 PDF 文件或导入文件夹"
    : !replaceOriginal && !outputDir
      ? "还差一步：请选择输出目录"
      : !licenseAllowsRun
        ? trialRemaining > 0
          ? `未激活版本支持试用导出 ${trialRemaining} 个文件，当前任务包含 ${files.length} 个文件，请减少文件数量或先激活软件`
          : "未激活版本的试用导出额度已用完（支持试用导出 1 次），导出保存文件需先激活软件"
        : "";

  useEffect(() => pdfTool.onFilesDropped((paths) => { void addFiles(paths, false); }), []);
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
    if (!startupVisible && activationState !== null) {
      if (!activationState.activated && !activationState.blacklisted) {
        if (!startupGuideShownRef.current) {
          startupGuideShownRef.current = true;
          setTrialGuideOpened(true);
        }
      }
    }
  }, [startupVisible, activationState]);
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
      "优化处理中主按钮动画常驻流转，新增旋转加载动效与实时总进度展示。",
      "任务列表状态新增经典 8 辐条菊花旋转动画，精细化呈现单任务进度与页码。",
      "软水印全文档分析提速 2 倍以上，打通逐页真实进度透传，彻底消除 96% 停滞。",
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

  const pasteActivationKey = async () => {
    if (activating) return;
    let text = "";
    try {
      if (pdfTool.readClipboard) {
        text = await pdfTool.readClipboard();
      } else if (navigator.clipboard?.readText) {
        text = await navigator.clipboard.readText();
      }
    } catch {
      if (navigator.clipboard?.readText) {
        try {
          text = await navigator.clipboard.readText();
        } catch {
          // ignore
        }
      }
    }
    const trimmed = (text || "").trim();
    if (trimmed) {
      setActivationKey(trimmed);
      setActivationError("");
      setActivationKeyPasted(true);
      window.setTimeout(() => setActivationKeyPasted(false), 1600);
    } else {
      setActivationError("剪贴板中未检测到有效内容，请先复制卖家提供的激活密钥");
    }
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

  const addFiles = async (paths: string[], isFolderImport = false) => {
    if (!paths || !paths.length) return;
    const expanded = await pdfTool.expandPaths(paths);
    if (!expanded || !expanded.length) {
      showImportFeedback(
        isFolderImport
          ? "所选文件夹中未找到任何 PDF 文件"
          : "未检测到有效的 PDF 文件（支持导入 .pdf 文件或包含 PDF 的文件夹）",
        "warning",
      );
      return;
    }
    const currentSet = new Set(files);
    const newItems = expanded.filter((item) => !currentSet.has(item));
    if (!newItems.length) {
      showImportFeedback("所选的 PDF 文件已全部存在于任务列表中", "info");
      return;
    }
    setFiles((current) => Array.from(new Set([...current, ...newItems])));
    const count = newItems.length;
    showImportFeedback(
      isFolderImport
        ? `成功从文件夹导入 ${count} 个 PDF 文件`
        : `已添加 ${count} 个 PDF 文件（任务列表共 ${files.length + count} 个）`,
      "success",
    );
  };

  const selectPdfs = async () => {
    const selected = await pdfTool.selectPdfs();
    if (selected && selected.length > 0) {
      await addFiles(selected, false);
    }
  };

  const selectPdfFolders = async () => {
    const result = await pdfTool.selectPdfFolders();
    if (result.canceled) return;
    if (!result.files || result.files.length === 0) {
      showImportFeedback("所选文件夹中未找到任何 PDF 文件", "warning");
      return;
    }
    await addFiles(result.files, true);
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

  const openRangePicker = (target?: "header" | "footer") => {
    const file = previewFile && files.includes(previewFile) ? previewFile : files[0];
    if (!file) {
      setError("请先添加或导入需要处理的 PDF 文件，以便预览并框选页眉页脚清理范围");
      return;
    }
    setError("");
    setPreviewFile(file);
    if (target) {
      setRangeTarget(target);
    } else {
      setRangeTarget(clearHeaderText && !clearFooterText ? "header" : "footer");
    }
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

  const loadEffectPreview = async (
    file: string,
    page: number,
    optionsOverride?: {
      removeTiledText?: boolean;
      removeBackgroundImages?: boolean;
      removeOcgLayers?: boolean;
      removeFooterImages?: boolean;
      removeWatermarkAnnots?: boolean;
      removeWatermarkTextLayer?: boolean;
      removeNonPrimaryImages?: boolean;
      removeImageXrefs?: number[];
      removeImageHashes?: string[];
      selectedFooterImageXrefs?: number[];
      selectedEdgeVectorIds?: string[];
      selectedOcgLayers?: string[];
      selectedWatermarkAnnotIds?: string[];
      selectedTiledTextIds?: string[];
      selectedBackgroundImageIds?: string[];
      removeArtifacts?: boolean;
      softWatermarkCustomTargets?: boolean;
    },
  ) => {
    if (!file) return;
    setEffectPreviewLoading(true);
    setEffectPreviewError("");
    const isCustom = optionsOverride?.softWatermarkCustomTargets ?? softWatermarkCustomTargets;
    const options = {
      sourcePassword: sourcePasswordForFile(file),
      convertScreenAnnotations,
      removeNonPrimaryImages: optionsOverride?.removeNonPrimaryImages ?? removeNonPrimaryImages,
      removeImageXrefs: optionsOverride?.removeImageXrefs ?? (selectedNonPrimaryImageXrefs.length > 0 ? selectedNonPrimaryImageXrefs : undefined),
      removeImageHashes: optionsOverride?.removeImageHashes ?? (selectedNonPrimaryImageHashes.length > 0 ? selectedNonPrimaryImageHashes : undefined),
      removeTiledText: optionsOverride?.removeTiledText ?? (isCustom ? removeTiledText : true),
      removeBackgroundImages: optionsOverride?.removeBackgroundImages ?? (isCustom ? removeBackgroundImages : true),
      removeOcgLayers: optionsOverride?.removeOcgLayers ?? (isCustom ? removeOcgLayers : true),
      removeFooterImages: optionsOverride?.removeFooterImages ?? (isCustom ? removeFooterImages : true),
      removeWatermarkAnnots: optionsOverride?.removeWatermarkAnnots ?? (isCustom ? removeWatermarkAnnots : true),
      removeWatermarkTextLayer: optionsOverride?.removeWatermarkTextLayer ?? removeWatermarkTextLayer,
      selectedFooterImageXrefs: optionsOverride?.selectedFooterImageXrefs ?? (
        selectedTargetItemIds["removeFooterImages"]
          ? (selectedTargetItemIds["removeFooterImages"].includes("removeFooterImages")
              ? undefined
              : selectedTargetItemIds["removeFooterImages"].map(Number).filter((n) => !isNaN(n) && n > 0))
          : undefined
      ),
      selectedEdgeVectorIds: optionsOverride?.selectedEdgeVectorIds ?? (
        selectedTargetItemIds["removeFooterImages"]
          ? (selectedTargetItemIds["removeFooterImages"].includes("removeFooterImages")
              ? undefined
              : selectedTargetItemIds["removeFooterImages"].filter((id) => id.startsWith("edge_vector_")))
          : undefined
      ),
      selectedOcgLayers: optionsOverride?.selectedOcgLayers ?? (
        selectedTargetItemIds["removeOcgLayers"]
          ? (selectedTargetItemIds["removeOcgLayers"].includes("removeOcgLayers")
              ? undefined
              : selectedTargetItemIds["removeOcgLayers"].filter((id) => id.startsWith("ocg_")).map((id) => id.slice(4)))
          : undefined
      ),
      selectedWatermarkAnnotIds: optionsOverride?.selectedWatermarkAnnotIds ?? (
        selectedTargetItemIds["removeWatermarkAnnots"]
          ? (selectedTargetItemIds["removeWatermarkAnnots"].includes("removeWatermarkAnnots")
              ? undefined
              : selectedTargetItemIds["removeWatermarkAnnots"])
          : undefined
      ),
      selectedTiledTextIds: optionsOverride?.selectedTiledTextIds ?? (
        selectedTargetItemIds["removeTiledText"]
          ? (selectedTargetItemIds["removeTiledText"].includes("removeTiledText")
              ? undefined
              : selectedTargetItemIds["removeTiledText"])
          : undefined
      ),
      selectedBackgroundImageIds: optionsOverride?.selectedBackgroundImageIds ?? (
        selectedTargetItemIds["removeBackgroundImages"]
          ? (selectedTargetItemIds["removeBackgroundImages"].includes("removeBackgroundImages")
              ? undefined
              : selectedTargetItemIds["removeBackgroundImages"])
          : undefined
      ),
      removeArtifacts: optionsOverride?.removeArtifacts ?? (
        selectedTargetItemIds["removeOcgLayers"]
          ? (selectedTargetItemIds["removeOcgLayers"].includes("removeOcgLayers") || selectedTargetItemIds["removeOcgLayers"].includes("artifact_blocks"))
          : true
      ),
      hardWatermarkPreset,
      hardWatermarkQuality,
      hardWatermarkColors: pickedWatermarkColors,
      hardWatermarkColorTolerance: pickedColorTolerance,
      clearHeaderText,
      clearFooterText,
      headerRange: headerRange || undefined,
      footerRange: footerRange || undefined,
    };

    if (selectedModes.includes("watermark")) {
      setSoftWatermarkAnalysisLoading(true);
      void pdfTool.analyzeSoftWatermarkTargets(file, sourcePasswordForFile(file), page)
        .then((res) => {
          if (res.ok && res.targets) {
            setSoftWatermarkAnalysisTargets(res.targets);
          } else {
            setSoftWatermarkAnalysisTargets([]);
          }
        })
        .catch(() => setSoftWatermarkAnalysisTargets([]))
        .finally(() => setSoftWatermarkAnalysisLoading(false));
    }

    try {
      const [origRes, effectRes] = await Promise.all([
        pdfTool.previewPdf(file, sourcePasswordForFile(file), page).catch(
          (): PdfPreviewResponse => ({ ok: false, error: "无法加载原始 PDF 预览" }),
        ),
        pdfTool.previewPdfEffect(
          file,
          sourcePasswordForFile(file),
          page,
          selectedModes.length === 1 ? selectedModes[0] : "pipeline",
          { ...options, modes: selectedModes },
        ).catch(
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

  const openNonPrimaryImagesModal = async (fileToUse?: string, pageToUse?: number) => {
    const targetFile = fileToUse || effectPreviewFile || files[0];
    if (!targetFile) return;
    const targetPage = pageToUse ?? effectPreviewPage ?? 0;
    setNonPrimaryImagesModalOpened(true);
    setNonPrimaryImagesLoading(true);
    setNonPrimaryImagesError("");

    try {
      const res = await pdfTool.extractNonPrimaryImages(
        targetFile,
        sourcePasswordForFile(targetFile),
        targetPage,
      );
      if (res.ok && res.images) {
        setNonPrimaryImagesList(res.images);
        if (selectedNonPrimaryImageXrefs.length > 0) {
          const validXrefs = selectedNonPrimaryImageXrefs.filter((x) =>
            res.images!.some((img) => img.xref === x),
          );
          setTempSelectedXrefs(validXrefs.length > 0 ? validXrefs : res.images.map((i) => i.xref));
        } else {
          setTempSelectedXrefs(res.images.map((i) => i.xref));
        }
      } else {
        setNonPrimaryImagesList([]);
        setTempSelectedXrefs([]);
        if (!res.ok) {
          setNonPrimaryImagesError(res.error || "无法提取非主体图片");
        }
      }
    } catch (err: any) {
      setNonPrimaryImagesList([]);
      setTempSelectedXrefs([]);
      const rawMsg = err?.message || "";
      if (rawMsg.includes("No handler registered") || rawMsg.includes("extract-non-primary-images")) {
        setNonPrimaryImagesError("检测到软件主进程通信接口已更新，请将软件完全退出并重新启动即可正常使用。");
      } else {
        setNonPrimaryImagesError(rawMsg || "提取非主体图片失败");
      }
    } finally {
      setNonPrimaryImagesLoading(false);
    }
  };

  const applyNonPrimaryImagesSelection = () => {
    setSelectedNonPrimaryImageXrefs(tempSelectedXrefs);
    const hashes = nonPrimaryImagesList
      .filter((i) => tempSelectedXrefs.includes(i.xref))
      .map((i) => i.hash)
      .filter(Boolean);
    setSelectedNonPrimaryImageHashes(hashes);
    const willRemove = tempSelectedXrefs.length > 0;
    setRemoveNonPrimaryImages(willRemove);
    setNonPrimaryImagesModalOpened(false);

    if (effectPreviewOpened && effectPreviewFile) {
      void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
        removeNonPrimaryImages: willRemove,
        removeImageXrefs: tempSelectedXrefs,
        removeImageHashes: hashes,
      });
    }
  };

  const getTargetItem = (key: string) => softWatermarkAnalysisTargets.find((t) => t.key === key);
  const getTargetItems = (target: SoftWatermarkTargetItem | undefined): SoftWatermarkDetailItem[] => {
    if (!target) return [];
    if (target.items && target.items.length > 0) return target.items;
    if (target.detected && target.count > 0) {
      return [
        {
          id: target.key,
          title: target.name,
          text: target.detail || target.name,
          detail: target.detail,
          count: target.count,
          pages: [effectPreviewPage + 1],
        },
      ];
    }
    return [];
  };

  const isTargetDetected = (key: string) => {
    const target = getTargetItem(key);
    if (!target) return false;
    return Boolean(target.detected && ((target.count && target.count > 0) || (target.items && target.items.length > 0)));
  };

  const openTargetModal = (key: string) => {
    if (!isTargetDetected(key)) return;
    const target = getTargetItem(key);
    if (!target) return;
    const items = getTargetItems(target);
    if (items.length === 0) return;
    const existing = selectedTargetItemIds[key];
    if (existing && existing.length > 0) {
      const validIds = existing.filter((id) => items.some((it) => it.id === id));
      setTempSelectedTargetItemIds(validIds.length > 0 ? validIds : items.map((it) => it.id));
    } else {
      setTempSelectedTargetItemIds(items.map((it) => it.id));
    }
    setActiveTargetModalKey(key);
  };

  const applyTargetModalSelection = () => {
    if (!activeTargetModalKey) return;
    const key = activeTargetModalKey;
    const target = getTargetItem(key);
    const items = getTargetItems(target);
    const selectedIds = tempSelectedTargetItemIds;
    const isEnabled = selectedIds.length > 0;

    setSelectedTargetItemIds((prev) => ({
      ...prev,
      [key]: selectedIds,
    }));

    if (key === "removeTiledText") {
      setRemoveTiledText(isEnabled);
    } else if (key === "removeBackgroundImages") {
      setRemoveBackgroundImages(isEnabled);
    } else if (key === "removeOcgLayers") {
      setRemoveOcgLayers(isEnabled);
    } else if (key === "removeFooterImages") {
      setRemoveFooterImages(isEnabled);
    } else if (key === "removeWatermarkAnnots") {
      setRemoveWatermarkAnnots(isEnabled);
    }

    setActiveTargetModalKey(null);

    const override: any = {};
    if (key === "removeTiledText") {
      override.removeTiledText = isEnabled;
      override.selectedTiledTextIds = selectedIds.includes(key) ? undefined : selectedIds;
    } else if (key === "removeBackgroundImages") {
      override.removeBackgroundImages = isEnabled;
      override.selectedBackgroundImageIds = selectedIds.includes(key) ? undefined : selectedIds;
    } else if (key === "removeOcgLayers") {
      override.removeOcgLayers = isEnabled;
      const ocgNames = items
        .filter((i) => selectedIds.includes(i.id) && i.name && i.type === "OCG 隐藏图层")
        .map((i) => i.name!);
      override.selectedOcgLayers = ocgNames.length > 0 ? ocgNames : undefined;
      override.removeArtifacts = selectedIds.includes("artifact_blocks") || selectedIds.includes(key);
    } else if (key === "removeFooterImages") {
      override.removeFooterImages = isEnabled;
      const xrefs = items
        .filter((i) => selectedIds.includes(i.id) && i.xref != null && i.xref > 0)
        .map((i) => i.xref!);
      override.selectedFooterImageXrefs = xrefs.length > 0 ? xrefs : undefined;
      const edgeVectorIds = selectedIds.filter((id) => id.startsWith("edge_vector_"));
      override.selectedEdgeVectorIds = edgeVectorIds;
    } else if (key === "removeWatermarkAnnots") {
      override.removeWatermarkAnnots = isEnabled;
      override.selectedWatermarkAnnotIds = selectedIds.includes(key) ? undefined : selectedIds;
    }

    if (effectPreviewOpened && effectPreviewFile) {
      void loadEffectPreview(effectPreviewFile, effectPreviewPage, override);
    }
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

  const getProcessOptions = (targetOutputFile?: string) => ({
    modes: selectedModes,
    targetOutputFile,
    sourcePasswords,
    preserveDirStructure: targetOutputFile ? false : preserveDirStructure,
    replaceOriginal: targetOutputFile ? false : replaceOriginal,
    appendSuffix: targetOutputFile ? false : appendSuffix,
    convertScreenAnnotations,
    removeNonPrimaryImages,
    removeImageXrefs: selectedNonPrimaryImageXrefs.length > 0 ? selectedNonPrimaryImageXrefs : undefined,
    removeImageHashes: selectedNonPrimaryImageHashes.length > 0 ? selectedNonPrimaryImageHashes : undefined,
    removeTiledText: softWatermarkCustomTargets ? removeTiledText : true,
    removeBackgroundImages: softWatermarkCustomTargets ? removeBackgroundImages : true,
    removeOcgLayers: softWatermarkCustomTargets ? removeOcgLayers : true,
    removeFooterImages: softWatermarkCustomTargets ? removeFooterImages : true,
    removeWatermarkAnnots: softWatermarkCustomTargets ? removeWatermarkAnnots : true,
    removeWatermarkTextLayer,
    selectedFooterImageXrefs: selectedTargetItemIds["removeFooterImages"]
      ? (selectedTargetItemIds["removeFooterImages"].includes("removeFooterImages")
          ? undefined
          : selectedTargetItemIds["removeFooterImages"].map(Number).filter((n) => !isNaN(n) && n > 0))
      : undefined,
    selectedEdgeVectorIds: selectedTargetItemIds["removeFooterImages"]
      ? (selectedTargetItemIds["removeFooterImages"].includes("removeFooterImages")
          ? undefined
          : selectedTargetItemIds["removeFooterImages"].filter((id) => id.startsWith("edge_vector_")))
      : undefined,
    selectedOcgLayers: selectedTargetItemIds["removeOcgLayers"]
      ? (selectedTargetItemIds["removeOcgLayers"].includes("removeOcgLayers")
          ? undefined
          : selectedTargetItemIds["removeOcgLayers"].filter((id) => id.startsWith("ocg_")).map((id) => id.slice(4)))
      : undefined,
    selectedWatermarkAnnotIds: selectedTargetItemIds["removeWatermarkAnnots"]
      ? (selectedTargetItemIds["removeWatermarkAnnots"].includes("removeWatermarkAnnots")
          ? undefined
          : selectedTargetItemIds["removeWatermarkAnnots"])
      : undefined,
    selectedTiledTextIds: selectedTargetItemIds["removeTiledText"]
      ? (selectedTargetItemIds["removeTiledText"].includes("removeTiledText")
          ? undefined
          : selectedTargetItemIds["removeTiledText"])
      : undefined,
    selectedBackgroundImageIds: selectedTargetItemIds["removeBackgroundImages"]
      ? (selectedTargetItemIds["removeBackgroundImages"].includes("removeBackgroundImages")
          ? undefined
          : selectedTargetItemIds["removeBackgroundImages"])
      : undefined,
    removeArtifacts: selectedTargetItemIds["removeOcgLayers"]
      ? (selectedTargetItemIds["removeOcgLayers"].includes("removeOcgLayers") || selectedTargetItemIds["removeOcgLayers"].includes("artifact_blocks"))
      : true,
    hardWatermarkPreset,
    hardWatermarkQuality,
    hardWatermarkColors: pickedWatermarkColors,
    hardWatermarkColorTolerance: pickedColorTolerance,
    clearHeaderText,
    clearFooterText,
    headerRange: headerRange || undefined,
    footerRange: footerRange || undefined,
  });

  const exportSinglePdf = async (file: string) => {
    if (!file || exportingSingleFile || busy) return;
    if (!isActivated && trialRemaining <= 0) {
      setActivationOpened(true);
      return;
    }
    const base = fileName(file).replace(/\.[^/.]+$/, "");
    const defaultSuffix = selectedModes.length === 1 ? (MODE_SUFFIX_MAP[selectedModes[0]] || "-processed") : "-processed";
    const defaultOutputName = `${base}${defaultSuffix}.pdf`;

    const saveRes = await pdfTool.savePdfDialog?.(defaultOutputName);
    if (saveRes?.canceled || !saveRes?.filePath) return;

    setExportingSingleFile(true);
    try {
      const response = await pdfTool.process({
        mode: selectedModes.length === 1 ? selectedModes[0] : "pipeline",
        modes: selectedModes,
        files: [file],
        outputDir: "",
        options: getProcessOptions(saveRes.filePath),
      });

      if (response.activationState) {
        setActivationState(response.activationState);
      }

      if (response.ok && response.items?.[0]?.ok) {
        const item = response.items[0];
        setResults((prev) => [...prev.filter((r) => r.file !== file), item]);
        setTaskProgress((prev) => ({
          ...prev,
          [file]: {
            file,
            status: "completed",
            index: prev[file]?.index || 0,
            total: files.length,
            item,
          },
        }));
        const trialJustEnded = !isActivated && (response.activationState?.trialRemaining === 0 || trialRemaining <= 1);
        if (trialJustEnded) {
          showImportFeedback(`试用导出成功：${fileName(item.output)}（试用额度已用完，后续批量导出请激活软件）`, "success");
        } else {
          showImportFeedback(`PDF 文件导出成功：${fileName(item.output)}`, "success");
        }
      } else {
        const errMsg = response.items?.[0]?.message || response.error || "导出失败";
        showImportFeedback(`导出失败：${errMsg}`, "warning");
      }
    } catch (err: any) {
      showImportFeedback(`导出异常：${err.message || String(err)}`, "warning");
    } finally {
      setExportingSingleFile(false);
    }
  };

  const run = () => {
    if (!canRun || busy) return;
    if (replaceOriginal) {
      setReplaceConfirmOpened(true);
      return;
    }
    void executeProcess();
  };

  const executeProcess = async () => {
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
      mode: selectedModes.length === 1 ? selectedModes[0] : "pipeline",
      modes: selectedModes,
      files,
      outputDir: replaceOriginal ? "" : outputDir,
      options: getProcessOptions(),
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
      const trialJustEnded = !isActivated && response.activationState?.trialRemaining === 0;
      if (trialJustEnded) {
        showImportFeedback("试用导出完成！试用额度已用完，如需继续批量导出请激活软件", "info");
      }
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
        title={
          isActivated && !isBlacklisted ? (
            <Group gap="xs">
              <ThemeIcon size={28} radius="md" color="teal" variant="light">
                <ShieldCheck size={16} />
              </ThemeIcon>
              <Text fw={700} size="md">
                本机授权信息 · 已永久激活
              </Text>
            </Group>
          ) : (
            "软件激活"
          )
        }
        centered
        closeOnClickOutside={!activating}
        closeOnEscape={!activating}
      >
        <Stack gap="sm">
          {isActivated && !isBlacklisted ? (
            <>
              <Alert color="teal" variant="light" icon={<ShieldCheck size={20} />} title="已完成永久激活授权">
                当前设备已完成永久授权绑定，所有 PDF 批处理及导出功能已全部解锁，支持终身无限制使用。
              </Alert>
              <TextInput
                label="本机机器码"
                description="当前电脑的唯一硬件识别码"
                value={activationState?.machineCode || "正在读取硬件信息..."}
                readOnly
                rightSectionWidth={92}
                rightSection={
                  <Button size="compact-xs" variant="subtle" onClick={() => void copyMachineCode()} disabled={!activationState?.machineCode}>
                    {machineCodeCopied ? "已复制" : "复制机器码"}
                  </Button>
                }
              />
              {activationState?.licensedAt && (
                <Text size="xs" c="dimmed">
                  激活时间：{new Date(activationState.licensedAt).toLocaleString()}
                </Text>
              )}
              <Group justify="flex-end" pt="xs">
                <Button variant="light" color="teal" onClick={() => setActivationOpened(false)}>
                  完成
                </Button>
              </Group>
            </>
          ) : (
            <>
              <Text size="sm" c="dimmed">
                将机器码提供给店家，将店家提供的永久激活密钥粘贴到下方进行激活(一个订单只支持激活一台电脑，一机一码)。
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
              <div>
                <Group justify="space-between" align="center" mb={4}>
                  <Text size="sm" fw={500}>
                    永久激活密钥
                  </Text>
                  <Group gap={6}>
                    {activationKey && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="gray"
                        onClick={() => {
                          setActivationKey("");
                          setActivationError("");
                        }}
                        disabled={activating}
                      >
                        清空
                      </Button>
                    )}
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color={activationKeyPasted ? "teal" : undefined}
                      leftSection={<ClipboardPaste size={13} />}
                      onClick={() => void pasteActivationKey()}
                      disabled={activating}
                    >
                      {activationKeyPasted ? "已粘贴" : "已复制激活码，点击粘贴"}
                    </Button>
                  </Group>
                </Group>
                <Textarea
                  placeholder="粘贴卖家提供的激活密钥"
                  value={activationKey}
                  onChange={(event) => {
                    setActivationKey(event.currentTarget.value);
                    if (activationError) setActivationError("");
                  }}
                  autosize
                  minRows={3}
                  maxRows={6}
                  error={activationError || undefined}
                  disabled={activating}
                />
              </div>
              <Text size="xs" c="dimmed">
                {trialRemaining > 0
                  ? `未激活支持试用导出 1 次（当前剩余 ${trialRemaining} 次）；永久激活后支持终身无限制批量导出。`
                  : "未激活试用导出额度已用完（支持试用导出 1 次）；永久激活后支持终身无限制批量导出。"}
              </Text>
              <Group justify="flex-end">
                <Button variant="subtle" color="gray" onClick={() => setActivationOpened(false)} disabled={activating}>取消</Button>
                <Button leftSection={<KeyRound size={16} />} onClick={() => void submitActivation()} loading={activating} disabled={!activationKey.trim()}>
                  验证并永久激活
                </Button>
              </Group>
            </>
          )}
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
          <Group justify="space-between" align="center">
            <Group gap="xs">
              <Badge color={headerRange ? "cyan" : "gray"} variant="light">页眉范围：{headerRange ? "已框选" : "未框选"}</Badge>
              <Badge color={footerRange ? "teal" : "gray"} variant="light">页脚范围：{footerRange ? "已框选" : "未框选"}</Badge>
            </Group>
            <Button size="xs" variant="filled" color="teal" onClick={() => setRangePickerOpened(false)}>
              完成框选
            </Button>
          </Group>
          <Text size="xs" c="dimmed">按住鼠标拖出矩形。若为可编辑文本将只删除文字并保留原背景；若为不可编辑文字（扫描件/图片等）将连同背景一起变白。</Text>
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
      <Modal opened={changelogOpened} onClose={() => setChangelogOpened(false)} title={`更新日志 v${updateInfo?.version || appInfo.version || "0.2.7"}`} centered>
        <Stack gap="xs">
          {displayedChangelog.map((item, index) => <Text key={`${index}-${item}`}>{index + 1}. {item}</Text>)}
          {updateInfo?.publishedAt && <Text size="xs" c="dimmed">发布时间：{updateInfo.publishedAt}</Text>}
        </Stack>
      </Modal>
      <Menu
        opened={Boolean(taskContextMenu)}
        onClose={() => setTaskContextMenu(null)}
        position="bottom-start"
        width={190}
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
            leftSection={<Eye size={14} />}
            onClick={() => {
              if (taskContextMenu) openEffectPreviewForFile(taskContextMenu.file);
              setTaskContextMenu(null);
            }}
          >
            效果预览
          </Menu.Item>
          {(() => {
            const file = taskContextMenu?.file;
            const res = file ? results.find((r) => r.file === file) : null;
            if (res?.ok) {
              return (
                <>
                  <Menu.Item
                    color="teal"
                    leftSection={<FileText size={14} />}
                    onClick={() => {
                      void pdfTool.openPath(res.output);
                      setTaskContextMenu(null);
                    }}
                  >
                    打开已导出文件
                  </Menu.Item>
                  <Menu.Item
                    leftSection={<FolderSearch size={14} />}
                    onClick={() => {
                      void pdfTool.showItemInFolder?.(res.output);
                      setTaskContextMenu(null);
                    }}
                  >
                    在文件夹中定位
                  </Menu.Item>
                </>
              );
            }
            return (
              <Menu.Item
                leftSection={<Download size={14} />}
                disabled={busy}
                onClick={() => {
                  if (file) void exportSinglePdf(file);
                  setTaskContextMenu(null);
                }}
              >
                单独导出此 PDF (另存为)
              </Menu.Item>
            );
          })()}
          <Menu.Divider />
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
                {selectedModes.length > 1
                  ? `组合流水线 (${selectedModes.map((m) => MODE_NAMES[m]).join(" + ")})`
                  : activeMode.label}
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
          {selectedModes.includes("unlock") && effectPreviewResult && (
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
          {(!selectedModes.includes("unlock") || selectedModes.length > 1) && effectPreviewResult?.info && (
            <Alert color="teal" variant="light" icon={<Info size={16} />} py={6}>
              {effectPreviewResult.info}
            </Alert>
          )}
          {effectPreviewResult?.warning && (
            <Alert color="yellow" variant="light" icon={<Info size={16} />} py={6}>
              {effectPreviewResult.warning}
            </Alert>
          )}

          {selectedModes.includes("watermark") && (
            <Paper withBorder p="xs" radius="md" style={{ background: "rgba(255, 255, 255, 0.03)" }}>
              <Stack gap={6}>
                <Group justify="space-between" align="center" wrap="wrap">
                  <Group gap={8}>
                    <Text size="xs" fw={700}>软水印智能识别与目标控制：</Text>
                    {softWatermarkAnalysisLoading ? (
                      <Group gap={4}>
                        <Loader size={12} />
                        <Text size="xs" c="dimmed">正在分析本页水印目标...</Text>
                      </Group>
                    ) : softWatermarkAnalysisTargets.length > 0 ? (
                      <Badge size="xs" color="teal" variant="light">
                        已检测到 {softWatermarkAnalysisTargets.length} 项疑似目标
                      </Badge>
                    ) : (
                      <Badge size="xs" color="gray" variant="light">
                        未检测到明显结构化特征
                      </Badge>
                    )}
                  </Group>
                  <Group gap={8}>
                    <SegmentedControl
                      size="xs"
                      value={softWatermarkCustomTargets ? "custom" : "auto"}
                      onChange={(val) => {
                        const isCustom = val === "custom";
                        setSoftWatermarkCustomTargets(isCustom);
                        if (isCustom) {
                          const hasTiled = isTargetDetected("removeTiledText");
                          const hasBg = isTargetDetected("removeBackgroundImages");
                          const hasOcg = isTargetDetected("removeOcgLayers");
                          const hasFooter = isTargetDetected("removeFooterImages");
                          const hasAnnots = isTargetDetected("removeWatermarkAnnots");
                          setRemoveTiledText(hasTiled);
                          setRemoveBackgroundImages(hasBg);
                          setRemoveOcgLayers(hasOcg);
                          setRemoveFooterImages(hasFooter);
                          setRemoveWatermarkAnnots(hasAnnots);
                        }
                        void loadEffectPreview(effectPreviewFile, effectPreviewPage, { softWatermarkCustomTargets: isCustom });
                      }}
                      data={[
                        { label: "智能全自动", value: "auto" },
                        { label: "手动勾选目标", value: "custom" },
                      ]}
                    />
                  </Group>
                </Group>

                {softWatermarkAnalysisTargets.length > 0 && (
                  <Group gap={6} wrap="wrap">
                    <Text size="xs" c="dimmed">识别详情：</Text>
                    {softWatermarkAnalysisTargets.map((target, idx) => (
                      <Tooltip key={idx} label={target.detail || target.name}>
                        <Badge
                          size="xs"
                          variant={target.detected ? "light" : "outline"}
                          color={target.detected ? (target.safe ? "teal" : "yellow") : "gray"}
                        >
                          {target.name} {target.count ? `(${target.count})` : (target.detected ? "(已检测)" : "(无)")}
                        </Badge>
                      </Tooltip>
                    ))}
                  </Group>
                )}

                <Group gap="md" wrap="wrap" pt={2}>
                  {(() => {
                    const key = "removeTiledText";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const items = getTargetItems(target);
                    const totalCount = items.length || target?.count || 0;
                    const currentSelected = selectedTargetItemIds[key] ?? items.map((i) => i.id);
                    const selectedCount = currentSelected.length;
                    const checked = softWatermarkCustomTargets ? (detected && removeTiledText) : true;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label="平铺半透明文字水印"
                          checked={checked}
                          disabled={!softWatermarkCustomTargets || !detected}
                          onChange={(e) => {
                            if (!softWatermarkCustomTargets || !detected) return;
                            const nextChecked = e.currentTarget.checked;
                            setRemoveTiledText(nextChecked);
                            if (nextChecked) {
                              openTargetModal(key);
                            } else {
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeTiledText: false });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : softWatermarkCustomTargets ? (
                          checked ? (
                            <Button
                              size="compact-xs"
                              variant="light"
                              color="teal"
                              leftSection={<SlidersHorizontal size={12} />}
                              onClick={() => openTargetModal(key)}
                            >
                              {selectedCount > 0 ? `已选去除 ${selectedCount}/${totalCount} 项 [点击筛选]` : "点击筛选"}
                            </Button>
                          ) : (
                            <Badge size="xs" color="gray" variant="outline">已停用</Badge>
                          )
                        ) : null}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeBackgroundImages";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const items = getTargetItems(target);
                    const totalCount = items.length || target?.count || 0;
                    const currentSelected = selectedTargetItemIds[key] ?? items.map((i) => i.id);
                    const selectedCount = currentSelected.length;
                    const checked = softWatermarkCustomTargets ? (detected && removeBackgroundImages) : true;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label="平铺底图/浅色背景水印"
                          checked={checked}
                          disabled={!softWatermarkCustomTargets || !detected}
                          onChange={(e) => {
                            if (!softWatermarkCustomTargets || !detected) return;
                            const nextChecked = e.currentTarget.checked;
                            setRemoveBackgroundImages(nextChecked);
                            if (nextChecked) {
                              openTargetModal(key);
                            } else {
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeBackgroundImages: false });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : softWatermarkCustomTargets ? (
                          checked ? (
                            <Button
                              size="compact-xs"
                              variant="light"
                              color="teal"
                              leftSection={<SlidersHorizontal size={12} />}
                              onClick={() => openTargetModal(key)}
                            >
                              {selectedCount > 0 ? `已选去除 ${selectedCount}/${totalCount} 项 [点击筛选]` : "点击筛选"}
                            </Button>
                          ) : (
                            <Badge size="xs" color="gray" variant="outline">已停用</Badge>
                          )
                        ) : null}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeOcgLayers";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const items = getTargetItems(target);
                    const totalCount = items.length || target?.count || 0;
                    const currentSelected = selectedTargetItemIds[key] ?? items.map((i) => i.id);
                    const selectedCount = currentSelected.length;
                    const checked = softWatermarkCustomTargets ? (detected && removeOcgLayers) : true;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label="分层 OCG / Artifact 图层"
                          checked={checked}
                          disabled={!softWatermarkCustomTargets || !detected}
                          onChange={(e) => {
                            if (!softWatermarkCustomTargets || !detected) return;
                            const nextChecked = e.currentTarget.checked;
                            setRemoveOcgLayers(nextChecked);
                            if (nextChecked) {
                              openTargetModal(key);
                            } else {
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeOcgLayers: false });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : softWatermarkCustomTargets ? (
                          checked ? (
                            <Button
                              size="compact-xs"
                              variant="light"
                              color="teal"
                              leftSection={<SlidersHorizontal size={12} />}
                              onClick={() => openTargetModal(key)}
                            >
                              {selectedCount > 0 ? `已选去除 ${selectedCount}/${totalCount} 项 [点击筛选]` : "点击筛选"}
                            </Button>
                          ) : (
                            <Badge size="xs" color="gray" variant="outline">已停用</Badge>
                          )
                        ) : null}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeFooterImages";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const items = getTargetItems(target);
                    const totalCount = items.length || target?.count || 0;
                    const currentSelected = selectedTargetItemIds[key] ?? items.map((i) => i.id);
                    const selectedCount = currentSelected.length;
                    const checked = softWatermarkCustomTargets ? (detected && removeFooterImages) : true;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label={target?.name || "扫描页脚/边缘版权标识"}
                          checked={checked}
                          disabled={!softWatermarkCustomTargets || !detected}
                          onChange={(e) => {
                            if (!softWatermarkCustomTargets || !detected) return;
                            const nextChecked = e.currentTarget.checked;
                            setRemoveFooterImages(nextChecked);
                            if (nextChecked) {
                              openTargetModal(key);
                            } else {
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeFooterImages: false });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : softWatermarkCustomTargets ? (
                          checked ? (
                            <Button
                              size="compact-xs"
                              variant="light"
                              color="teal"
                              leftSection={<SlidersHorizontal size={12} />}
                              onClick={() => openTargetModal(key)}
                            >
                              {selectedCount > 0 ? `已选去除 ${selectedCount}/${totalCount} 项 [点击筛选]` : "点击筛选"}
                            </Button>
                          ) : (
                            <Badge size="xs" color="gray" variant="outline">已停用</Badge>
                          )
                        ) : null}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeWatermarkAnnots";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const items = getTargetItems(target);
                    const totalCount = items.length || target?.count || 0;
                    const currentSelected = selectedTargetItemIds[key] ?? items.map((i) => i.id);
                    const selectedCount = currentSelected.length;
                    const checked = softWatermarkCustomTargets ? (detected && removeWatermarkAnnots) : true;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label="注释型水印"
                          checked={checked}
                          disabled={!softWatermarkCustomTargets || !detected}
                          onChange={(e) => {
                            if (!softWatermarkCustomTargets || !detected) return;
                            const nextChecked = e.currentTarget.checked;
                            setRemoveWatermarkAnnots(nextChecked);
                            if (nextChecked) {
                              openTargetModal(key);
                            } else {
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeWatermarkAnnots: false });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : softWatermarkCustomTargets ? (
                          checked ? (
                            <Button
                              size="compact-xs"
                              variant="light"
                              color="teal"
                              leftSection={<SlidersHorizontal size={12} />}
                              onClick={() => openTargetModal(key)}
                            >
                              {selectedCount > 0 ? `已选去除 ${selectedCount}/${totalCount} 项 [点击筛选]` : "点击筛选"}
                            </Button>
                          ) : (
                            <Badge size="xs" color="gray" variant="outline">已停用</Badge>
                          )
                        ) : null}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeWatermarkTextLayer";
                    const detected = isTargetDetected(key);
                    const target = getTargetItem(key);
                    const checked = removeWatermarkTextLayer;

                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          color="yellow"
                          label={
                            <Group gap={4} align="center" wrap="nowrap" style={{ display: "inline-flex" }}>
                              <span>去除水印文本层 (OCR残留)</span>
                              <Tooltip
                                multiline
                                w={300}
                                withArrow
                                position="top"
                                label="何时勾选试用？仅建议在处理 OCR 双层扫描件 PDF 时勾选。当去水印后文本层中仍残留被 OCR 误识别的水印文字或乱码碎片时勾选（底层高清扫描图片完全保留，外观不受影响，便于重新 OCR 或防止残留文本泄露）。纯排版电子文档（如 Word 导出的电子书/公文）切勿勾选，以免丢失文字。"
                              >
                                <span
                                  style={{ display: "inline-flex", alignItems: "center", cursor: "help", color: "#e5a93c" }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <AlertCircle size={13} />
                                </span>
                              </Tooltip>
                            </Group>
                          }
                          checked={checked}
                          disabled={!detected}
                          onChange={(e) => {
                            const nextChecked = e.currentTarget.checked;
                            setRemoveWatermarkTextLayer(nextChecked);
                            void loadEffectPreview(effectPreviewFile, effectPreviewPage, { removeWatermarkTextLayer: nextChecked });
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : (
                          <Badge size="xs" color="yellow" variant="light">试用·默认不勾选</Badge>
                        )}
                      </Group>
                    );
                  })()}

                  {(() => {
                    const key = "removeNonPrimaryImages";
                    const detected = isTargetDetected(key);
                    return (
                      <Group gap={6} align="center">
                        <Checkbox
                          size="xs"
                          label="清理非主体图片型水印"
                          color="red"
                          checked={detected && removeNonPrimaryImages}
                          disabled={!detected}
                          onChange={(e) => {
                            if (!detected) return;
                            const checked = e.currentTarget.checked;
                            if (checked) {
                              setRemoveNonPrimaryImages(true);
                              void openNonPrimaryImagesModal();
                            } else {
                              setRemoveNonPrimaryImages(false);
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                                removeNonPrimaryImages: false,
                                removeImageXrefs: [],
                                removeImageHashes: [],
                              });
                            }
                          }}
                        />
                        {!detected ? (
                          <Badge size="xs" color="gray" variant="light">未检测到</Badge>
                        ) : removeNonPrimaryImages ? (
                          <Button
                            size="compact-xs"
                            variant="light"
                            color="red"
                            leftSection={<Images size={12} />}
                            onClick={() => void openNonPrimaryImagesModal()}
                          >
                            {selectedNonPrimaryImageXrefs.length > 0
                              ? `已选去除 ${selectedNonPrimaryImageXrefs.length} 张 [点击修改]`
                              : "点击选择图片"}
                          </Button>
                        ) : null}
                      </Group>
                    );
                  })()}
                </Group>
              </Stack>
            </Paper>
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
            <Stack gap={3}>
              <Text size="xs" c="yellow" fw={500}>
                ⚠️ 提示：预览分辨率不是实际输出分辨率（实际输出文件为无损高清矢量/原图分辨率）。
              </Text>
              {selectedModes.includes("watermark") && (
                <Text size="xs" c="teal.3" fw={500}>
                  💡 手动勾选使用说明：切换至【手动勾选目标】后可针对各类别单独开关；点击类别旁的【点击筛选】或【点击修改】可在弹窗中逐项勾选要去除的切片/图层/图片，未勾选的项目将完整保留，有效防止误删印章、徽标与正文。
                </Text>
              )}
              <Text size="xs" c="dimmed">
                可自由切换【处理后效果】与【原始文档】进行比对；未激活支持试用导出 1 次，激活后支持无限制批量导出。
              </Text>
            </Stack>
            <Group gap="xs">
              <Button
                variant="filled"
                color="teal"
                size="xs"
                leftSection={<Download size={14} />}
                loading={exportingSingleFile}
                onClick={() => {
                  if (effectPreviewFile) void exportSinglePdf(effectPreviewFile);
                }}
              >
                {!isActivated && trialRemaining > 0 ? `试用导出此 PDF (剩${trialRemaining}次)` : "导出此 PDF 文件"}
              </Button>
              {!isActivated && (
                <Button
                  variant="light"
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
        opened={Boolean(activeTargetModalKey)}
        onClose={() => setActiveTargetModalKey(null)}
        title={
          <Group gap="xs">
            <ThemeIcon size={28} radius="md" color="teal" variant="light">
              {activeTargetModalKey === "removeTiledText" && <Type size={16} />}
              {activeTargetModalKey === "removeBackgroundImages" && <FileImage size={16} />}
              {activeTargetModalKey === "removeOcgLayers" && <Layers size={16} />}
              {activeTargetModalKey === "removeFooterImages" && <FileImage size={16} />}
              {activeTargetModalKey === "removeWatermarkAnnots" && <MessageSquareQuote size={16} />}
            </ThemeIcon>
            <Text fw={700} size="md">
              选择要去除的【{getTargetItem(activeTargetModalKey || "")?.name || "水印目标"}】
            </Text>
          </Group>
        }
        size="lg"
        centered
      >
        {(() => {
          const target = getTargetItem(activeTargetModalKey || "");
          const items = getTargetItems(target);
          return (
            <Stack gap="sm">
              <Alert color="blue" variant="light" py="xs" icon={<Info size={16} />}>
                <Text size="xs">
                  系统已检测到文档中的 <strong>{items.length}</strong> 处【{target?.name}】目标。
                  请<strong>勾选需要去除的目标项</strong>；<strong>未勾选的项将完整保留不变</strong>。
                </Text>
              </Alert>

              <Group justify="space-between" align="center" px={2}>
                <Badge size="sm" variant="light" color={tempSelectedTargetItemIds.length > 0 ? "red" : "gray"}>
                  已勾选 {tempSelectedTargetItemIds.length} / {items.length} 项将被去除
                </Badge>
                <Group gap={6}>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    onClick={() => setTempSelectedTargetItemIds(items.map((i) => i.id))}
                  >
                    全选去除
                  </Button>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="gray"
                    onClick={() => setTempSelectedTargetItemIds([])}
                  >
                    全部保留
                  </Button>
                </Group>
              </Group>

              <div style={{ maxHeight: 420, overflowY: "auto", paddingRight: 4 }}>
                <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="sm">
                  {items.map((item) => {
                    const isSelected = tempSelectedTargetItemIds.includes(item.id);
                    const toggleSelection = () => {
                      if (isSelected) {
                        setTempSelectedTargetItemIds(tempSelectedTargetItemIds.filter((id) => id !== item.id));
                      } else {
                        setTempSelectedTargetItemIds([...tempSelectedTargetItemIds, item.id]);
                      }
                    };

                    return (
                      <Card
                        key={item.id}
                        withBorder
                        padding="xs"
                        radius="md"
                        onClick={toggleSelection}
                        style={{
                          cursor: "pointer",
                          borderColor: isSelected ? "#fa5252" : "rgba(255, 255, 255, 0.12)",
                          borderWidth: isSelected ? 2 : 1,
                          background: isSelected ? "rgba(250, 82, 82, 0.08)" : "rgba(255, 255, 255, 0.02)",
                          boxShadow: isSelected ? "0 0 0 1px rgba(250, 82, 82, 0.3)" : "none",
                          transition: "all 0.15s ease",
                        }}
                      >
                        <Group justify="space-between" align="center" mb={6}>
                          <Badge size="xs" color={isSelected ? "red" : "teal"} variant={isSelected ? "filled" : "light"}>
                            {isSelected ? "将被删除" : "保留不变"}
                          </Badge>
                          <Checkbox
                            size="xs"
                            color="red"
                            checked={isSelected}
                            onChange={() => {}}
                            tabIndex={-1}
                            style={{ pointerEvents: "none" }}
                          />
                        </Group>

                        <div
                          style={{
                            height: 110,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            background: "repeating-conic-gradient(rgba(255,255,255,0.06) 0% 25%, rgba(0,0,0,0.2) 0% 50%) 50% / 16px 16px",
                            borderRadius: 6,
                            overflow: "hidden",
                            margin: "4px 0",
                            border: "1px solid rgba(255, 255, 255, 0.08)",
                            padding: 6,
                          }}
                        >
                          {item.thumbnail ? (
                            <img
                              src={item.thumbnail}
                              alt=""
                              style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }}
                            />
                          ) : item.text ? (
                            <div style={{ textAlign: "center", width: "100%" }}>
                              <Text
                                size="xs"
                                fw={700}
                                c="dimmed"
                                style={{
                                  transform: "rotate(-10deg)",
                                  wordBreak: "break-all",
                                  lineHeight: 1.3,
                                  background: "rgba(255, 255, 255, 0.06)",
                                  padding: "6px 8px",
                                  borderRadius: 4,
                                  border: "1px dashed rgba(255, 255, 255, 0.2)",
                                }}
                              >
                                {item.text.length > 28 ? `${item.text.slice(0, 28)}...` : item.text}
                              </Text>
                            </div>
                          ) : (
                            <Stack align="center" gap={4}>
                              {item.type === "OCG 隐藏图层" ? (
                                <Layers size={28} opacity={0.6} />
                              ) : (
                                <FileImage size={28} opacity={0.6} />
                              )}
                              <Text size="xs" c="dimmed" fw={500}>{item.type || "水印图层"}</Text>
                            </Stack>
                          )}
                        </div>

                        <Stack gap={2} mt={4}>
                          <Text size="xs" fw={700} truncate title={item.title}>
                            {item.title}
                          </Text>
                          {item.detail && (
                            <Text size="xs" c="dimmed" truncate title={item.detail}>
                              {item.detail}
                            </Text>
                          )}
                          {item.pages && item.pages.length > 0 && (
                            <Group justify="space-between">
                              <Text size="xs" c="dimmed">出现页面</Text>
                              <Text size="xs" fw={500}>
                                {item.pages.length > 3
                                  ? `第 ${item.pages.slice(0, 3).join(", ")}... 页 (共 ${item.pages.length} 页)`
                                  : `第 ${item.pages.join(", ")} 页`}
                              </Text>
                            </Group>
                          )}
                        </Stack>
                      </Card>
                    );
                  })}
                </SimpleGrid>
              </div>

              <Group justify="space-between" align="center" pt="xs" style={{ borderTop: "1px solid rgba(255, 255, 255, 0.08)" }}>
                <Text size="xs" c="dimmed">
                  💡 提示：勾选要去除的项，点击【确定并应用】将即刻在预览中生效。
                </Text>
                <Group gap="xs">
                  <Button variant="default" size="xs" onClick={() => setActiveTargetModalKey(null)}>
                    取消
                  </Button>
                  <Button variant="filled" color="teal" size="xs" onClick={applyTargetModalSelection}>
                    确定并应用
                  </Button>
                </Group>
              </Group>
            </Stack>
          );
        })()}
      </Modal>
      <Modal
        opened={nonPrimaryImagesModalOpened}
        onClose={() => setNonPrimaryImagesModalOpened(false)}
        title={
          <Group gap="xs">
            <ThemeIcon size={28} radius="md" color="red" variant="light">
              <Images size={16} />
            </ThemeIcon>
            <Text fw={700} size="md">选择要清理的非主体图片型水印</Text>
          </Group>
        }
        size="lg"
        centered
      >
        <Stack gap="sm">
          <Alert color="blue" variant="light" py="xs" icon={<Info size={16} />}>
            <Text size="xs">
              系统已扫描文档中的全部非主体内嵌图片（如水印、Logo、贴片等）。
              请<strong>勾选需要去除的图片</strong>；<strong>未勾选的图片（如公章、签名、公文徽标、条形码等）将完整保留</strong>不变。
            </Text>
          </Alert>

          {nonPrimaryImagesLoading && (
            <Center py="xl">
              <Stack align="center" gap="xs">
                <Loader size="md" color="red" />
                <Text size="sm" c="dimmed">正在分析并提取文档内嵌图片缩略图...</Text>
              </Stack>
            </Center>
          )}

          {!nonPrimaryImagesLoading && nonPrimaryImagesError && (
            <Alert color="red" variant="light">
              {nonPrimaryImagesError}
            </Alert>
          )}

          {!nonPrimaryImagesLoading && !nonPrimaryImagesError && nonPrimaryImagesList.length === 0 && (
            <Alert color="gray" variant="light" title="未检测到独立小图">
              当前文档未检测到除主体底图之外的非主体图片对象。
            </Alert>
          )}

          {!nonPrimaryImagesLoading && !nonPrimaryImagesError && nonPrimaryImagesList.length > 0 && (
            <Stack gap="xs">
              <Group justify="space-between" align="center" px={2}>
                <Badge size="sm" variant="light" color={tempSelectedXrefs.length > 0 ? "red" : "gray"}>
                  已勾选 {tempSelectedXrefs.length} / {nonPrimaryImagesList.length} 张图片将被去除
                </Badge>
                <Group gap={6}>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    onClick={() => setTempSelectedXrefs(nonPrimaryImagesList.map((i) => i.xref))}
                  >
                    全选去除
                  </Button>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="gray"
                    onClick={() => setTempSelectedXrefs([])}
                  >
                    全部保留
                  </Button>
                </Group>
              </Group>

              <div style={{ maxHeight: 420, overflowY: "auto", paddingRight: 4 }}>
                <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="sm">
                  {nonPrimaryImagesList.map((item) => {
                    const isSelected = tempSelectedXrefs.includes(item.xref);
                    const toggleSelection = () => {
                      if (isSelected) {
                        setTempSelectedXrefs(tempSelectedXrefs.filter((x) => x !== item.xref));
                      } else {
                        setTempSelectedXrefs([...tempSelectedXrefs, item.xref]);
                      }
                    };

                    return (
                      <Card
                        key={item.xref}
                        withBorder
                        padding="xs"
                        radius="md"
                        onClick={toggleSelection}
                        style={{
                          cursor: "pointer",
                          borderColor: isSelected ? "#fa5252" : "rgba(255, 255, 255, 0.12)",
                          borderWidth: isSelected ? 2 : 1,
                          background: isSelected ? "rgba(250, 82, 82, 0.08)" : "rgba(255, 255, 255, 0.02)",
                          boxShadow: isSelected ? "0 0 0 1px rgba(250, 82, 82, 0.3)" : "none",
                          transition: "all 0.15s ease",
                        }}
                      >
                        <Group justify="space-between" align="center" mb={6}>
                          <Badge size="xs" color={isSelected ? "red" : "teal"} variant={isSelected ? "filled" : "light"}>
                            {isSelected ? "将被删除" : "保留不变"}
                          </Badge>
                          <Checkbox
                            size="xs"
                            color="red"
                            checked={isSelected}
                            onChange={() => {}}
                            tabIndex={-1}
                            style={{ pointerEvents: "none" }}
                          />
                        </Group>

                        <div
                          style={{
                            height: 110,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            background: "repeating-conic-gradient(rgba(255,255,255,0.06) 0% 25%, rgba(0,0,0,0.2) 0% 50%) 50% / 16px 16px",
                            borderRadius: 6,
                            overflow: "hidden",
                            margin: "4px 0",
                            border: "1px solid rgba(255, 255, 255, 0.08)",
                          }}
                        >
                          {item.thumbnail ? (
                            <img
                              src={item.thumbnail}
                              alt=""
                              style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }}
                            />
                          ) : (
                            <Text size="xs" c="dimmed">无缩略图</Text>
                          )}
                        </div>

                        <Stack gap={2} mt={4}>
                          <Group justify="space-between">
                            <Text size="xs" c="dimmed">尺寸</Text>
                            <Text size="xs" fw={500}>{item.width} × {item.height} px</Text>
                          </Group>
                          <Group justify="space-between">
                            <Text size="xs" c="dimmed">出现页面</Text>
                            <Text size="xs" fw={500}>
                              {item.pages.length > 3
                                ? `第 ${item.pages.slice(0, 3).join(", ")}... 页 (共 ${item.pages.length} 页)`
                                : `第 ${item.pages.join(", ")} 页`}
                            </Text>
                          </Group>
                        </Stack>
                      </Card>
                    );
                  })}
                </SimpleGrid>
              </div>
            </Stack>
          )}

          <Group justify="space-between" align="center" pt="xs" style={{ borderTop: "1px solid rgba(255, 255, 255, 0.08)" }}>
            <Text size="xs" c="dimmed">
              💡 提示：公章、签名与徽标请勿勾选，仅勾选水印图片。
            </Text>
            <Group gap="xs">
              <Button variant="default" size="xs" onClick={() => setNonPrimaryImagesModalOpened(false)}>
                取消
              </Button>
              <Button
                color="teal"
                size="xs"
                disabled={nonPrimaryImagesLoading || nonPrimaryImagesList.length === 0}
                onClick={applyNonPrimaryImagesSelection}
              >
                确认并应用 ({tempSelectedXrefs.length} 项)
              </Button>
            </Group>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={trialGuideOpened}
        onClose={() => setTrialGuideOpened(false)}
        title={
          <Group gap="xs">
            <ThemeIcon size={28} radius="md" color="teal" variant="light">
              <Sparkles size={16} />
            </ThemeIcon>
            <Text fw={700} size="md">
              未激活用户 · 试用与预览使用引导
            </Text>
          </Group>
        }
        centered
        size="lg"
      >
        <Stack gap="md">
          <Alert
            color={trialRemaining > 0 ? "teal" : "blue"}
            variant="light"
            icon={<Info size={18} />}
            title={trialRemaining > 0 ? "支持试用导出 1 次 · 免费高清预览" : "免费高清效果预览 · 3步使用指南"}
          >
            <Text size="sm">
              {trialRemaining > 0 ? (
                <>
                  欢迎使用 PDF Guard Remover！未激活版本支持<strong>1 次免费试用导出</strong>与<strong>无限制【效果预览】</strong>，您可以实时比对去权限锁、去除水印及清理批注前后的效果，并实际导出 1 个文件验证。请按照以下 <strong>3 个步骤</strong>使用：
                </>
              ) : (
                <>
                  欢迎使用 PDF Guard Remover！您的 1 次免费试用导出额度已使用完毕，但仍可<strong>无限制使用【效果预览】</strong>，实时比对去权限锁、去除水印及清理批注前后的高清效果。如需批量处理与导出，请点击激活获取永久授权。使用步骤如下：
                </>
              )}
            </Text>
          </Alert>

          <Stack gap="xs">
            <Card withBorder padding="sm" radius="md" style={{ background: "rgba(255, 255, 255, 0.02)" }}>
              <Group align="flex-start" wrap="nowrap" gap="sm">
                <ThemeIcon size={32} radius="md" color="blue" variant="light">
                  <FileUp size={18} />
                </ThemeIcon>
                <Stack gap={2} style={{ flex: 1 }}>
                  <Group gap="xs" align="center">
                    <Badge size="xs" color="blue" variant="filled">
                      第 1 步
                    </Badge>
                    <Text fw={700} size="sm">
                      拖入需要处理的 PDF 文件
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed">
                    将需要去除编辑锁、去除水印或清理注释的 PDF 文件<strong>直接拖拽</strong>到软件左侧虚线框内，或点击顶部【选择 PDF】批量导入任务列表。
                  </Text>
                </Stack>
              </Group>
            </Card>

            <Card withBorder padding="sm" radius="md" style={{ background: "rgba(255, 255, 255, 0.02)" }}>
              <Group align="flex-start" wrap="nowrap" gap="sm">
                <ThemeIcon size={32} radius="md" color="teal" variant="light">
                  <Eye size={18} />
                </ThemeIcon>
                <Stack gap={2} style={{ flex: 1 }}>
                  <Group gap="xs" align="center">
                    <Badge size="xs" color="teal" variant="filled">
                      第 2 步
                    </Badge>
                    <Text fw={700} size="sm">
                      在右侧任务列表中点击【效果预览】
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed">
                    在右侧文件列表中找到对应文件，点击其右侧的 <Badge size="xs" color="cyan" variant="light">效果预览</Badge> 按钮，即可打开高清效果比对窗口，实时查看处理前后的去锁/去水印效果（支持翻页与自由缩放）。
                  </Text>
                </Stack>
              </Group>
            </Card>

            <Card withBorder padding="sm" radius="md" style={{ background: "rgba(255, 255, 255, 0.02)" }}>
              <Group align="flex-start" wrap="nowrap" gap="sm">
                <ThemeIcon size={32} radius="md" color="orange" variant="light">
                  <Download size={18} />
                </ThemeIcon>
                <Stack gap={2} style={{ flex: 1 }}>
                  <Group gap="xs" align="center">
                    <Badge size="xs" color="orange" variant="filled">
                      第 3 步
                    </Badge>
                    <Text fw={700} size="sm">
                      {trialRemaining > 0 ? "体验 1 次试用导出或永久激活" : "获取永久激活授权批量导出"}
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed">
                    {trialRemaining > 0 ? (
                      <>
                        在效果预览窗口或任务列表中确认去除效果满意后，可点击【导出此 PDF 文件】体验 <strong>1 次免费试用导出</strong>；若需继续批量处理，可点击右上角【软件激活】获取永久激活授权。
                      </>
                    ) : (
                      <>
                        在效果预览窗口中确认去除效果满意后，若需导出处理后的文件或进行批量处理，可点击右上角【软件激活】输入授权码获取永久激活授权。
                      </>
                    )}
                  </Text>
                </Stack>
              </Group>
            </Card>
          </Stack>

          <Group justify="space-between" align="center" pt="xs">
            <Button
              variant="subtle"
              color="gray"
              size="xs"
              leftSection={<KeyRound size={14} />}
              onClick={() => {
                setTrialGuideOpened(false);
                setActivationOpened(true);
              }}
            >
              查看本机机器码，去激活
            </Button>

            <Group gap="xs">
              {files.length > 0 && (
                <Button
                  variant="light"
                  color="cyan"
                  size="sm"
                  leftSection={<Eye size={16} />}
                  onClick={() => {
                    setTrialGuideOpened(false);
                    openEffectPreviewForFile(files[0]);
                  }}
                >
                  去预览效果
                </Button>
              )}
              <Button
                variant="filled"
                color="teal"
                size="sm"
                onClick={() => setTrialGuideOpened(false)}
              >
                {trialRemaining > 0 ? "我知道了，开始体验" : "我知道了"}
              </Button>
            </Group>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={replaceConfirmOpened}
        onClose={() => setReplaceConfirmOpened(false)}
        title={
          <Group gap={8}>
            <ThemeIcon color="red" variant="light">
              <AlertTriangle size={18} />
            </ThemeIcon>
            <Text fw={700} c="red.7">
              确认直接替换原文件？
            </Text>
          </Group>
        }
        centered
        size="md"
      >
        <Stack gap="md">
          <Alert color="red" icon={<AlertTriangle size={16} />} title="危险操作警告（不可逆）">
            您已开启<strong>【直接替换原文件（慎选）】</strong>。
            <br />
            本次任务包含 <strong>{files.length}</strong> 个 PDF 文件。处理完成后将<strong>直接覆盖并替换源文件</strong>，原始文件内容将无法找回！
            <br />
            请务必确认您已提前对原始文件进行妥善备份。
          </Alert>
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={() => setReplaceConfirmOpened(false)}>
              取消
            </Button>
            <Button
              color="red"
              onClick={() => {
                setReplaceConfirmOpened(false);
                void executeProcess();
              }}
            >
              确认覆盖原文件并开始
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
                disabled={isBlacklisted}
                className={activationState?.activated && !isBlacklisted ? "rainbow-active-button" : undefined}
                title={activationState?.activated && !isBlacklisted ? "点击查看本机机器码与授权信息" : undefined}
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
                <Badge
                  size="sm"
                  variant="light"
                  color={trialRemaining > 0 ? "yellow" : "red"}
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    setTrialGuideOpened(true);
                  }}
                  title={
                    trialRemaining > 0
                      ? `点击打开使用引导（试用剩余 ${trialRemaining} 次）`
                      : "点击打开使用引导（试用额度已用完）"
                  }
                >
                  {trialRemaining > 0 ? `使用引导 (试用剩余 ${trialRemaining} 次)` : "使用引导 (试用已用完)"}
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
                    <Group justify="space-between" align="center">
                      <div>
                        <Title order={3}>功能选择（可勾选组合使用）</Title>
                        <Text c="dimmed" size="xs" mt={2}>
                          勾选需要处理的功能，单次导出即可按安全流水线一次完成全部处理
                        </Text>
                      </div>
                      <Badge variant="light" color="teal" size="sm">
                        已启用 {selectedModes.length} / 4 项功能
                      </Badge>
                    </Group>
                  </div>

                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" className="mode-selection-grid">
                    {modes.map((item) => {
                      const isSelected = selectedModes.includes(item.value);
                      const Icon = item.icon;
                      return (
                        <Card
                          key={item.value}
                          withBorder
                          padding="xs"
                          radius="md"
                          className={`mode-card ${isSelected ? "mode-card-active" : "mode-card-inactive"}`}
                          onClick={() => toggleMode(item.value)}
                          style={{
                            cursor: "pointer",
                            transition: "all 0.18s ease",
                            borderColor: isSelected ? "var(--mantine-color-teal-6)" : "rgba(255, 255, 255, 0.1)",
                            backgroundColor: isSelected ? "rgba(20, 184, 166, 0.09)" : "rgba(255, 255, 255, 0.02)",
                          }}
                        >
                          <Group justify="space-between" align="center" wrap="nowrap">
                            <Group gap={8} wrap="nowrap" align="center" style={{ flex: 1, minWidth: 0 }}>
                              <ThemeIcon
                                size={32}
                                radius="md"
                                color={isSelected ? "teal" : "gray"}
                                variant={isSelected ? "filled" : "light"}
                              >
                                <Icon size={16} />
                              </ThemeIcon>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <Group gap={6} align="center" wrap="nowrap">
                                  <Text size="sm" fw={700} c={isSelected ? "teal.3" : undefined}>
                                    {item.label}
                                  </Text>
                                  {isSelected && (
                                    <Badge size="xs" color="teal" variant="light" px={4}>
                                      已勾选
                                    </Badge>
                                  )}
                                </Group>
                                <Text size="xs" c="dimmed" truncate title={item.shortDesc}>
                                  {item.shortDesc}
                                </Text>
                              </div>
                            </Group>
                            <Checkbox
                              checked={isSelected}
                              onChange={() => undefined}
                              color="teal"
                              size="xs"
                              aria-label={`启用${item.label}`}
                              styles={{ input: { cursor: "pointer" } }}
                            />
                          </Group>
                        </Card>
                      );
                    })}
                  </SimpleGrid>

                  <Dropzone
                    className="dropzone"
                    multiple
                    activateOnClick={false}
                    onDrop={() => undefined}
                  >
                    <Stack align="center" gap={4}>
                      <Group gap={6} justify="center">
                        <ThemeIcon size={34} radius="md" variant="light" color="cyan">
                          <FileText size={18} />
                        </ThemeIcon>
                        <ThemeIcon size={34} radius="md" variant="light" color="teal">
                          <FolderTree size={18} />
                        </ThemeIcon>
                      </Group>
                      <Text fw={600}>拖入 PDF 文件或文件夹到这里</Text>
                      <Text size="xs" c="dimmed">
                        支持拖入单个/多个 PDF 或直接拖入整个文件夹（自动递归扫描所有 PDF）
                      </Text>
                    </Stack>
                  </Dropzone>

                  {importFeedback && (
                    <Alert
                      color={importFeedback.type === "success" ? "teal" : importFeedback.type === "warning" ? "yellow" : "blue"}
                      variant="light"
                      py={6}
                      withCloseButton
                      onClose={() => setImportFeedback(null)}
                    >
                      {importFeedback.message}
                    </Alert>
                  )}

                  <Group justify="center" grow>
                    <Button
                      type="button"
                      leftSection={<FileText size={16} />}
                      variant="light"
                      onClick={() => void selectPdfs()}
                    >
                      选择 PDF 文件
                    </Button>
                    <Button
                      type="button"
                      leftSection={<FolderTree size={16} />}
                      variant="light"
                      color="teal"
                      onClick={() => void selectPdfFolders()}
                    >
                      导入文件夹
                    </Button>
                  </Group>

                  <Group grow>
                    <TextInput label="已选择文件" value={`${files.length} 个 PDF`} readOnly />
                    <TextInput
                      label="输出目录"
                      value={replaceOriginal ? "【直接替换原文件模式】无需选择目录" : outputDir}
                      placeholder={replaceOriginal ? "将直接覆盖原文件" : "请选择输出目录"}
                      readOnly
                      disabled={replaceOriginal}
                      error={!replaceOriginal && files.length > 0 && !outputDir ? "开始处理前请先选择输出目录" : undefined}
                      rightSection={
                        <Group gap={2} wrap="nowrap" mr={4}>
                          {outputDir && !replaceOriginal && (
                            <Tooltip label="在资源管理器中打开输出目录">
                              <ActionIcon size="sm" variant="subtle" color="teal" onClick={() => void pdfTool.openPath(outputDir)}>
                                <ExternalLink size={15} />
                              </ActionIcon>
                            </Tooltip>
                          )}
                          <Tooltip label={replaceOriginal ? "已启用直接替换原文件" : "选择输出目录"}>
                            <ActionIcon size="sm" variant="subtle" onClick={selectOutput} disabled={replaceOriginal}>
                              <FolderOpen size={15} />
                            </ActionIcon>
                          </Tooltip>
                        </Group>
                      }
                    />
                  </Group>

                  <Paper withBorder p="xs" radius="sm" className="export-options-paper" style={{ backgroundColor: "var(--mantine-color-default-hover)" }}>
                    <Stack gap={exportOptionsOpened ? 8 : 0}>
                      <Group
                        justify="space-between"
                        align="center"
                        style={{ cursor: "pointer", userSelect: "none" }}
                        onClick={() => setExportOptionsOpened((prev) => !prev)}
                      >
                        <Group gap={6} align="center">
                          <Text size="xs" fw={700} c="white" style={{ color: "#fff" }}>
                            导出选项
                          </Text>
                          {replaceOriginal && (
                            <Badge size="xs" color="red" variant="filled">
                              直接替换模式
                            </Badge>
                          )}
                          {preserveDirStructure && !replaceOriginal && (
                            <Badge size="xs" color="blue" variant="light">
                              按原目录结构
                            </Badge>
                          )}
                          {!appendSuffix && !replaceOriginal && (
                            <Badge size="xs" color="gray" variant="light">
                              不加后缀
                            </Badge>
                          )}
                        </Group>
                        <Group gap={4} align="center">
                          <Text size="xs" c="white" style={{ color: "#fff" }}>
                            {exportOptionsOpened ? "收起" : "展开"}
                          </Text>
                          <ChevronDown
                            size={14}
                            style={{
                              transform: exportOptionsOpened ? "rotate(180deg)" : undefined,
                              transition: "transform 200ms ease",
                              color: "#fff",
                            }}
                          />
                        </Group>
                      </Group>

                      <Collapse expanded={exportOptionsOpened}>
                        <Stack gap={8} pt={6}>
                          <Checkbox
                            size="xs"
                            styles={{
                              label: { color: "#fff" },
                              description: { color: "#fff" },
                            }}
                            label={
                              <Group gap={6} align="center">
                                <Text size="xs" fw={replaceOriginal ? 700 : 500} style={{ color: replaceOriginal ? "#ff8787" : "#fff" }}>
                                  直接替换原文件
                                </Text>
                                <Badge size="xs" color="red" variant="light">
                                  慎选
                                </Badge>
                              </Group>
                            }
                            description="处理后直接覆盖替换源文件，不另存到新目录。请确保源文件已做好备份！"
                            checked={replaceOriginal}
                            onChange={(event) => setReplaceOriginal(event.currentTarget.checked)}
                            color="red"
                          />

                          <Checkbox
                            size="xs"
                            styles={{
                              label: { color: "#fff" },
                              description: { color: "#fff" },
                            }}
                            label={<Text size="xs" style={{ color: "#fff" }}>按原目录结构导出</Text>}
                            description="任务列表文件来自多个文件夹时，在指定目录导出后依然按各自的文件夹名进行归类"
                            checked={preserveDirStructure}
                            disabled={replaceOriginal}
                            onChange={(event) => setPreserveDirStructure(event.currentTarget.checked)}
                          />

                          <Checkbox
                            size="xs"
                            styles={{
                              label: { color: "#fff" },
                              description: { color: "#fff" },
                            }}
                            label={<Text size="xs" style={{ color: "#fff" }}>导出文件名添加后缀</Text>}
                            description="勾选后输出文件名将自动附带处理标识后缀（如 -unlocked）；取消勾选则保持原文件名"
                            checked={appendSuffix}
                            disabled={replaceOriginal}
                            onChange={(event) => setAppendSuffix(event.currentTarget.checked)}
                          />
                        </Stack>
                      </Collapse>
                    </Stack>
                  </Paper>

                  <Stack gap={6} align="center" style={{ width: "100%" }}>
                    {selectedModes.length > 1 && (
                      <Paper withBorder p="xs" radius="sm" style={{ backgroundColor: "var(--mantine-color-default-hover)", width: "100%" }}>
                        <Stack gap={4}>
                          <Group justify="space-between" align="center">
                            <Text size="xs" fw={700} c="dimmed">
                              多功能组合流水线
                            </Text>
                            <Badge size="xs" color="teal" variant="light">
                              一次导出 · 串联处理 ({selectedModes.length}项)
                            </Badge>
                          </Group>
                          <Text size="xs" c="dimmed">
                            执行顺序：
                            {MODE_ORDER
                              .filter((m) => selectedModes.includes(m))
                              .map((m) => MODE_NAMES[m])
                              .join(" ➔ ")}
                          </Text>
                        </Stack>
                      </Paper>
                    )}
                    <div
                      className={`start-processing-shiny-shell${!canRun && !busy ? " is-disabled" : ""}`}
                      onClick={() => {
                        if (!canRun && !isBlacklisted && files.length > 0) {
                          if (!isActivated && trialRemaining <= 0) {
                            setActivationOpened(true);
                          } else if (!isActivated && files.length > trialRemaining) {
                            showImportFeedback(
                              `未激活版本支持试用导出 ${trialRemaining} 次，当前任务包含 ${files.length} 个文件，请减少文件数量或先激活软件`,
                              "warning",
                            );
                          }
                        }
                      }}
                    >
                      <ShinyButton
                        className="start-processing-shiny-button"
                        onClick={run}
                        disabled={!canRun}
                        loading={busy}
                      >
                        {busy ? (
                          <Loader2 size={16} className="start-processing-spin-icon" />
                        ) : (
                          <Play size={16} className="start-processing-play-icon" />
                        )}
                        {busy
                          ? `正在处理 ${Math.round(displayProgressPercent)}%`
                          : !isActivated && trialRemaining > 0
                          ? `开始处理 (试用剩${trialRemaining}次)`
                          : "开始处理"}
                      </ShinyButton>
                    </div>
                    {!canRun && (
                      <Text
                        size="xs"
                        c={!isActivated && files.length > 0 ? (!licenseAllowsRun ? "red.4" : "yellow") : "dimmed"}
                        ta="center"
                        mt={10}
                      >
                        {runBlockedMessage}
                      </Text>
                    )}
                  </Stack>

                  <Divider />

                  <Stack gap="sm">
                    {selectedModes.includes("unlock") && (
                      <Paper className="feature-setting-card">
                        <Stack gap={8}>
                          <Group justify="space-between" align="center">
                            <Group gap={6} align="center">
                              <ThemeIcon size={20} radius="xs" color="teal" variant="light">
                                <UnlockKeyhole size={12} />
                              </ThemeIcon>
                              <Text size="xs" fw={700}>
                                去权限锁高级设置
                              </Text>
                            </Group>
                            <Badge size="xs" color="teal" variant="light">
                              无损解密
                            </Badge>
                          </Group>
                          <Text size="xs" c="dimmed">
                            支持无损移除文档编辑与打印限制、数字签名签章及图章锁定，保留签章外观并恢复完整编辑权限。
                          </Text>
                          <Checkbox
                            label="自动将 Screen 注释及电子图章转换为普通图片"
                            description="自动识别文档中的 Screen 多媒体注释以及 Stamp 电子印章/图章注释，将其以印刷级高清带透明通道图像直接嵌入页面底层，彻底解除注释锁定，以便在 Adobe Acrobat 等编辑模式下直接点选、拖动、缩放与另存导出。"
                            checked={convertScreenAnnotations}
                            onChange={(event) => setConvertScreenAnnotations(event.currentTarget.checked)}
                          />
                        </Stack>
                      </Paper>
                    )}

                    {selectedModes.includes("watermark") && (
                      <Paper className="feature-setting-card">
                        <Stack gap={8}>
                          <Group justify="space-between" align="center">
                            <Group gap={6} align="center">
                              <ThemeIcon size={20} radius="xs" color="cyan" variant="light">
                                <Wand2 size={12} />
                              </ThemeIcon>
                              <Text size="xs" fw={700}>
                                去软水印高级设置
                              </Text>
                            </Group>
                            <Badge size="xs" color="cyan" variant="light">
                              无损矢量过滤
                            </Badge>
                          </Group>

                          <Text size="xs" c="dimmed">
                            勾选要识别并清理的浮水印类型（默认全选）：
                          </Text>

                          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                            <Checkbox
                              size="xs"
                              label="平铺半透明文字"
                              checked={removeTiledText}
                              onChange={(e) => {
                                setRemoveTiledText(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                            <Checkbox
                              size="xs"
                              label="平铺底图 / 浅色背景"
                              checked={removeBackgroundImages}
                              onChange={(e) => {
                                setRemoveBackgroundImages(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                            <Checkbox
                              size="xs"
                              label="分层 OCG / 图层"
                              checked={removeOcgLayers}
                              onChange={(e) => {
                                setRemoveOcgLayers(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                            <Checkbox
                              size="xs"
                              label="页眉页脚图片徽标"
                              checked={removeFooterImages}
                              onChange={(e) => {
                                setRemoveFooterImages(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                            <Checkbox
                              size="xs"
                              label="水印批注与图章"
                              checked={removeWatermarkAnnots}
                              onChange={(e) => {
                                setRemoveWatermarkAnnots(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                            <Checkbox
                              size="xs"
                              color="yellow"
                              label={
                                <Group gap={4} align="center" wrap="nowrap" style={{ display: "inline-flex" }}>
                                  <span>去除水印文本层 (OCR残留)</span>
                                  <Tooltip
                                    multiline
                                    w={300}
                                    withArrow
                                    position="top"
                                    label="何时勾选试用？仅建议在处理 OCR 双层扫描件 PDF 时勾选。当去水印后文本层中仍残留被 OCR 误识别的水印文字或乱码碎片时勾选（底层高清扫描图片完全保留，外观不受影响，便于重新 OCR 或防止残留文本泄露）。纯排版电子文档（如 Word 导出的电子书/公文）切勿勾选，以免丢失文字。"
                                  >
                                    <span
                                      style={{ display: "inline-flex", alignItems: "center", cursor: "help", color: "#e5a93c" }}
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <AlertCircle size={13} />
                                    </span>
                                  </Tooltip>
                                </Group>
                              }
                              checked={removeWatermarkTextLayer}
                              onChange={(e) => {
                                setRemoveWatermarkTextLayer(e.currentTarget.checked);
                                setSoftWatermarkCustomTargets(true);
                              }}
                            />
                          </SimpleGrid>

                          <Text size="xs" c="dimmed" mt={2}>
                            采用原生无损矢量结构过滤。可在右侧任务列表点击【效果预览】查看与精细筛选。
                          </Text>

                          {files.length > 0 && (
                            <Button
                              variant="light"
                              color="cyan"
                              size="xs"
                              leftSection={<Eye size={14} />}
                              onClick={() => openEffectPreviewForFile(files[0])}
                            >
                              预览效果并精细筛选水印目标
                            </Button>
                          )}
                        </Stack>
                      </Paper>
                    )}

                    {selectedModes.includes("annotations") && (
                      <Paper className="feature-setting-card">
                        <Stack gap={8}>
                          <Group justify="space-between" align="center">
                            <Group gap={6} align="center">
                              <ThemeIcon size={20} radius="xs" color="blue" variant="light">
                                <MessageSquareOff size={12} />
                              </ThemeIcon>
                              <Text size="xs" fw={700}>
                                清理注释与页眉页脚设置
                              </Text>
                            </Group>
                            <Badge size="xs" color="blue" variant="light">
                              批注 / 边距文字
                            </Badge>
                          </Group>
                          <Group grow align="flex-start">
                            <Checkbox
                              label="同时清理页眉文字"
                              description={headerRange ? "按已框选范围清理（可编辑保留背景，不可编辑背景变白）" : "勾选自动弹出框选范围（未框选则自动清理顶部短文本）"}
                              checked={clearHeaderText}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                setClearHeaderText(checked);
                                if (checked) {
                                  openRangePicker("header");
                                }
                              }}
                            />
                            <Checkbox
                              label="同时清理页脚文字"
                              description={footerRange ? "按已框选范围清理（可编辑保留背景，不可编辑背景变白）" : "勾选自动弹出框选范围（未框选则自动清理底部短文本）"}
                              checked={clearFooterText}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                setClearFooterText(checked);
                                if (checked) {
                                  openRangePicker("footer");
                                }
                              }}
                            />
                          </Group>
                          <Button variant="light" leftSection={<Crop size={16} />} onClick={() => openRangePicker()} disabled={!files.length}>
                            {headerRange || footerRange ? "调整页眉页脚框选范围" : "预览 PDF 并框选清理范围"}
                          </Button>
                        </Stack>
                      </Paper>
                    )}

                    {selectedModes.includes("hardWatermark") && (
                      <Paper className="feature-setting-card">
                        <Stack gap={8}>
                          <Group justify="space-between" align="center">
                            <Group gap={6} align="center">
                              <ThemeIcon size={20} radius="xs" color="orange" variant="light">
                                <ImageOff size={12} />
                              </ThemeIcon>
                              <Text size="xs" fw={700}>
                                去硬水印高级设置
                              </Text>
                            </Group>
                            <Badge size="xs" color="orange" variant="light">
                              光栅化擦除
                            </Badge>
                          </Group>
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
                      </Paper>
                    )}

                  </Stack>


                </Stack>
              </section>

              <section className="list-panel">
                <Stack gap="sm" className="task-stack">
                  <Group justify="space-between">
                    <div>
                      <Title order={3}>任务列表</Title>
                      <Text size="sm" c={replaceOriginal ? "red.7" : "dimmed"} fw={replaceOriginal ? 600 : 400}>
                        {replaceOriginal ? "⚠️ 已启用直接替换原文件模式，源文件将被直接覆盖" : "所有输出都会写入新文件，源文件不被覆盖"}
                      </Text>
                    </div>
                    <Group gap="xs">
                      <Badge color="teal" variant="light">
                        成功 {successCount}
                      </Badge>
                      <Badge color={failedCount ? "red" : "gray"} variant="light">
                        失败 {failedCount}
                      </Badge>
                      {successCount > 0 && outputDir && !replaceOriginal && (
                        <Button
                          size="compact-sm"
                          variant="light"
                          color="teal"
                          leftSection={<FolderOpen size={14} />}
                          onClick={() => void pdfTool.openPath(outputDir)}
                        >
                          打开导出目录
                        </Button>
                      )}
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
                      <Progress value={displayProgressPercent} striped animated color="teal" />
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
                                  <Badge
                                    color="cyan"
                                    variant="light"
                                    leftSection={<DaisyLoader size={12} className="task-status-spinner" />}
                                  >
                                    {progress.page && progress.pageTotal
                                      ? `处理中 ${Math.round((progress.page / progress.pageTotal) * 100)}% (${progress.page}/${progress.pageTotal}页)`
                                      : files.length > 1
                                      ? `处理中 (第 ${(progress.index ?? 0) + 1}/${files.length} 个)`
                                      : `处理中 ${Math.round(displayProgressPercent)}%`}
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
                                  <Group justify="center" gap={4} wrap="nowrap">
                                    <Button size="compact-sm" variant="subtle" color="teal" onClick={() => pdfTool.openPath(result.output)}>
                                      打开文件
                                    </Button>
                                    <Tooltip label="在资源管理器中定位此文件">
                                      <ActionIcon
                                        size="sm"
                                        variant="subtle"
                                        color="gray"
                                        onClick={() => void pdfTool.showItemInFolder?.(result.output)}
                                      >
                                        <FolderSearch size={15} />
                                      </ActionIcon>
                                    </Tooltip>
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
                      <Text size="sm">3. 勾选需要试用的功能或功能组合</Text>
                      <Text size="sm">4. 点击“开始处理”，完成后可在任务列表中打开输出文件。</Text>
                      <Text size="sm">Tips: 去除水印先试“去软水印”功能，软水印的更多高级功能在效果预览窗口里，实在去不了就再用“去硬水印”功能。</Text>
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

