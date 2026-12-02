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
  Switch,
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
  Paintbrush,
  Eraser,
  RotateCcw,
  Check,
  FolderTree,
  ExternalLink,
  Download,
  FolderSearch,
} from "lucide-react";
import "@mantine/core/styles.css";
import "@mantine/dropzone/styles.css";
import "./styles.css";
import { StartupAnimation } from "./StartupAnimation";
import { ShinyButton } from "@/components/ui/shiny-button";
import { PasswordRecoveryModal } from "@/components/PasswordRecoveryModal";
import { AccountActivationModal } from "@/components/AccountActivationModal";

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
    getAppInfo: async () => ({ name: "PDF Guard Remover", version: "", is64Bit: true, aiSupported: true }),
    getConfig: async () => ({ ok: true, config: {} }),
    saveConfig: async () => ({ ok: true }),
    notifyStartupReady: () => undefined,
    getActivationState: async () => ({
      activated: false,
      permanent: false,
      authMode: "trial" as const,
      machineCode: "",
      hardwareComplete: false,
      trialLimit: 1,
      trialUsed: 0,
      trialRemaining: 1,
      loggedIn: false,
      user: null,
      hasLegacyLicense: false,
      legacyKeyType: null,
      networkVerificationRequired: false,
    }),
    activateLicense: async () => ({
      ok: false,
      error: "请在 Electron 应用中激活",
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authRegister: async () => ({
      ok: false,
      error: "请在 Electron 应用中注册账号",
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authLogin: async () => ({
      ok: false,
      error: "请在 Electron 应用中登录账号",
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authLogout: async () => ({
      ok: true,
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authSendResetCode: async () => ({ ok: false, error: "请在 Electron 应用中找回密码" }),
    authResetPassword: async () => ({ ok: false, error: "请在 Electron 应用中重置密码" }),
    authRedeemCard: async () => ({
      ok: false,
      error: "请在 Electron 应用中兑换卡密",
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authMigrateLegacy: async () => ({
      ok: false,
      error: "请在 Electron 应用中升级存量离线授权",
      state: {
        activated: false,
        permanent: false,
        authMode: "trial" as const,
        machineCode: "",
        hardwareComplete: false,
        trialLimit: 1,
        trialUsed: 0,
        trialRemaining: 1,
        loggedIn: false,
        user: null,
        hasLegacyLicense: false,
        legacyKeyType: null,
        networkVerificationRequired: false,
      },
    }),
    authRefreshState: async () => ({
      activated: false,
      permanent: false,
      authMode: "trial" as const,
      machineCode: "",
      hardwareComplete: false,
      trialLimit: 1,
      trialUsed: 0,
      trialRemaining: 1,
      loggedIn: false,
      user: null,
      hasLegacyLicense: false,
      legacyKeyType: null,
      networkVerificationRequired: false,
    }),
    onSessionEvent: () => () => undefined,
    onActivationStateChanged: () => () => undefined,
    getUpdateMetadata: async () => ({ ok: false }),
    getAnnouncement: async () => ({ ok: false, message: "请在 Electron 应用中查看公告" }),
    getAnnouncementDismissal: async () => ({ ok: true, dismissedUntil: "" }),
    setAnnouncementDismissal: async () => ({ ok: true }),
    checkPdfPassword: async () => ({ ok: false, error: "密码检测将在处理时进行" }),
    getPdfEncryptionInfo: async () => ({ ok: false, error: "请在 Electron 应用中使用" }),
    selectDictionaryFile: async () => "",
    recoverPdfPassword: async () => ({ ok: false, error: "请在 Electron 应用中使用找回密码功能" }),
    cancelRecover: async () => ({ ok: false }),
    onRecoverProgress: () => () => undefined,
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
    cancelUpdateDownload: async () => ({ ok: false }),
    installUpdate: async () => ({ ok: false }),
    onUpdateStatus: () => () => undefined,
    onFilesDropped: () => () => undefined,
    getLamaModelInfo: async () => ({ exists: false, path: "", size: 0, filename: "lama_fp32.onnx", supported: true }),
    selectLamaModelFile: async () => null,
    downloadLamaModel: async () => ({ ok: false, error: "请在 Electron 应用中使用模型下载功能" }),
    cancelLamaDownload: async () => ({ ok: true }),
    deleteLamaModel: async () => ({ ok: true, deletedPaths: [] }),
    onLamaDownloadProgress: () => () => undefined,
  } satisfies Window["pdfTool"]);

function fileName(filePath: string) {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function parseSoftWatermarkKeywords(raw: string): string[] {
  const parts = (raw || "").split(/[,，;\n\r]+/);
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of parts) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      keywords.push(cleaned);
    }
  }
  return keywords;
}

function segmentedTooltipLabel(label: string, description: string) {
  return (
    <Tooltip label={description} withArrow multiline w={300} openDelay={350}>
      <span className="segmented-option-tooltip">{label}</span>
    </Tooltip>
  );
}

function ActivationSuccessAnimation({
  onFinished,
  title = "激活完成",
  subtitle = "会员权益已生效 · 全部功能已解锁",
}: {
  onFinished: () => void;
  title?: string;
  subtitle?: string;
}) {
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
          <strong>{title}</strong>
          <span><i /> {subtitle}</span>
        </div>
      </div>
    </div>
  );
}

function parseSkipPagesInput(text: string, maxPages?: number): number[] {
  const pages = new Set<number>();
  const tokens = text.trim().split(/[,，、;\s]+/);
  for (const token of tokens) {
    if (!token) continue;
    const rangeMatch = token.match(/^(\d+)\s*[-~～]\s*(\d+)$/);
    if (rangeMatch) {
      let start = Number(rangeMatch[1]);
      let end = Number(rangeMatch[2]);
      if (start > end) [start, end] = [end, start];
      const upper = maxPages && maxPages > 0 ? Math.min(end, maxPages) : Math.min(end, 100000);
      for (let p = Math.max(1, start); p <= upper; p += 1) {
        pages.add(p);
      }
    } else if (/^\d+$/.test(token)) {
      const p = Number(token);
      if (p >= 1 && (!maxPages || maxPages <= 0 || p <= maxPages)) {
        pages.add(p);
      }
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function formatSkipPagesList(pages: number[]): string {
  if (!pages.length) return "";
  const sorted = Array.from(new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(", ");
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
  const filesRef = useRef<string[]>([]);
  filesRef.current = files;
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
  const [deleteAllSignatures, setDeleteAllSignatures] = useState(false);
  const [removeNonPrimaryImages, setRemoveNonPrimaryImages] = useState(false);
  const [selectedNonPrimaryImagesByFile, setSelectedNonPrimaryImagesByFile] = useState<
    Record<string, { xrefs: number[]; hashes: string[] }>
  >({});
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
  const [softWatermarkKeywords, setSoftWatermarkKeywords] = useState("");
  const [softWatermarkAnalysisTargets, setSoftWatermarkAnalysisTargets] = useState<SoftWatermarkTargetItem[]>([]);
  const [softWatermarkAnalysisLoading, setSoftWatermarkAnalysisLoading] = useState(false);
  const [activeTargetModalKey, setActiveTargetModalKey] = useState<string | null>(null);
  const [tempSelectedTargetItemIds, setTempSelectedTargetItemIds] = useState<string[]>([]);
  const [selectedTargetItemIdsByFile, setSelectedTargetItemIdsByFile] = useState<
    Record<string, Record<string, string[]>>
  >({});
  const [tiledTextSamplesByFile, setTiledTextSamplesByFile] = useState<
    Record<string, Record<string, string>>
  >({});
  const [hardWatermarkPreset, setHardWatermarkPreset] = useState<HardWatermarkPreset>("standard");
  const [hardWatermarkColorMode, setHardWatermarkColorMode] = useState<HardWatermarkColorMode>("auto");
  const [hardWatermarkQuality, setHardWatermarkQuality] = useState<HardWatermarkQuality>("balanced");
  const [hardWatermarkOutputFormat, setHardWatermarkOutputFormat] = useState<HardWatermarkOutputFormat>("auto");
  const [hardWatermarkBgFill, setHardWatermarkBgFill] = useState<HardWatermarkBgFill>("adaptive");
  const [hardWatermarkAiEnabled, setHardWatermarkAiEnabled] = useState(false);
  const [hardWatermarkAiMode] = useState<HardWatermarkAiMode>("brush");
  const [hardWatermarkLevelsEnabled, setHardWatermarkLevelsEnabled] = useState(false);
  const [hardWatermarkProtectDarkText, setHardWatermarkProtectDarkText] = useState(false);
  const [excludeDarkColorsOnAnalyze, setExcludeDarkColorsOnAnalyze] = useState(true);
  const [customLamaModelPath, setCustomLamaModelPath] = useState("");
  const [configLoaded, setConfigLoaded] = useState(false);
  const [hardWatermarkSkipPagesByFile, setHardWatermarkSkipPagesByFile] = useState<Record<string, number[]>>({});
  const [hardWatermarkSkipInput, setHardWatermarkSkipInput] = useState("");
  const [hardWatermarkBrushStrokes, setHardWatermarkBrushStrokes] = useState<BrushStroke[]>([]);
  const [hardWatermarkBrushScope, setHardWatermarkBrushScope] = useState<"currentPage" | "allPages">("allPages");
  const [lamaModelInfo, setLamaModelInfo] = useState<LamaModelInfo | null>(null);
  const [lamaDownloading, setLamaDownloading] = useState(false);
  const [lamaDownloadProgress, setLamaDownloadProgress] = useState<LamaDownloadProgress | null>(null);
  const [lamaUninstalling, setLamaUninstalling] = useState(false);
  const [brushCanvasOpened, setBrushCanvasOpened] = useState(false);
  const [brushSize, setBrushSize] = useState(28);
  const [brushTool, setBrushTool] = useState<"brush" | "rect" | "eraser">("brush");
  const [brushPage, setBrushPage] = useState(0);
  const [brushPageInput, setBrushPageInput] = useState("1");
  const [brushFile, setBrushFile] = useState("");
  const [brushPreviewLoading, setBrushPreviewLoading] = useState(false);
  const [brushPreviewResult, setBrushPreviewResult] = useState<PdfPreviewEffectResponse | null>(null);
  const [brushViewTab, setBrushViewTab] = useState<"canvas" | "preview">("canvas");
  const [brushCompareOriginal, setBrushCompareOriginal] = useState(false);
  const [brushCursorPos, setBrushCursorPos] = useState<{ x: number; y: number; visible: boolean }>({ x: 0, y: 0, visible: false });
  const [brushZoom, setBrushZoom] = useState(100);
  const [brushFitZoom, setBrushFitZoom] = useState(100);
  const [brushHdTile, setBrushHdTile] = useState<PdfPreviewRegionResponse | null>(null);
  const [brushRectDraft, setBrushRectDraft] = useState<NormalizedPageRect | null>(null);
  const [isSpacePressed, setIsSpacePressed] = useState(false);

  const isPaintingRef = useRef(false);
  const isSpacePressedRef = useRef(false);
  const isPanningRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number }>({ x: 0, y: 0, scrollLeft: 0, scrollTop: 0 });
  const currentStrokeRef = useRef<BrushStroke | null>(null);
  const brushShiftStartRef = useRef<{ x: number; y: number } | null>(null);
  const brushRectStartRef = useRef<{ x: number; y: number } | null>(null);
  const brushRectDraftRef = useRef<NormalizedPageRect | null>(null);
  const brushBaseCanvasRef = useRef<HTMLCanvasElement>(null);
  const brushOverlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const brushContainerRef = useRef<HTMLDivElement>(null);
  const brushPageRef = useRef<HTMLDivElement>(null);
  const brushHdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const brushHdRequestRef = useRef(0);
  const brushWheelCleanupRef = useRef<() => void>(() => undefined);
  const [pickedWatermarkColors, setPickedWatermarkColors] = useState<PickedWatermarkColor[]>([]);
  const [pickedColorTolerance, setPickedColorTolerance] = useState(24);
  const [colorPickerOpened, setColorPickerOpened] = useState(false);
  const [colorPickerGuideOpened, setColorPickerGuideOpened] = useState(false);
  const [colorPickerGuideDismissed, setColorPickerGuideDismissed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("pdfTool.colorPickerGuideDismissed") === "1";
    } catch {
      return false;
    }
  });
  const [colorPickerTutorialOpened, setColorPickerTutorialOpened] = useState(false);
  const [colorPickerTutorialReplayKey, setColorPickerTutorialReplayKey] = useState(0);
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
  const [appInfo, setAppInfo] = useState<{ name: string; version: string; arch?: string; is64Bit?: boolean; aiSupported?: boolean }>({
    name: "PDF Guard Remover",
    version: "",
    is64Bit: true,
    aiSupported: true,
  });
  const [updateInfo, setUpdateInfo] = useState<UpdateMetadataResponse | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<{ message: string; color: "teal" | "red" } | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateDownloadState, setUpdateDownloadState] = useState<{
    status: "idle" | "checking" | "downloading" | "downloaded" | "canceled" | "error";
    percent: number;
    downloadedBytes: number;
    totalBytes: number;
    speedMBs: number;
    chunkIndex?: number;
    chunkCount?: number;
    verifying?: boolean;
    downloadedPath?: string;
    message?: string;
  }>({
    status: "idle",
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedMBs: 0,
  });
  const [activationState, setActivationState] = useState<ActivationState | null>(null);
  const [activationOpened, setActivationOpened] = useState(false);
  const [activationSuccessVisible, setActivationSuccessVisible] = useState(
    () => import.meta.env.DEV && new URLSearchParams(window.location.search).has("previewActivation"),
  );
  const [activationSuccessCopy, setActivationSuccessCopy] = useState<{ title: string; subtitle: string }>({
    title: "激活完成",
    subtitle: "会员权益已生效 · 全部功能已解锁",
  });
  const [sessionNotice, setSessionNotice] = useState<SessionEvent | null>(null);
  const [announcementOpened, setAnnouncementOpened] = useState(false);
  const [announcement, setAnnouncement] = useState<AnnouncementResponse | null>(null);
  const [announcementLoading, setAnnouncementLoading] = useState(false);
  const [announcementError, setAnnouncementError] = useState("");
  const [announcementDismissedChecked, setAnnouncementDismissedChecked] = useState(false);
  const [taskContextMenu, setTaskContextMenu] = useState<{ x: number; y: number; file: string } | null>(null);
  const [trialGuideOpened, setTrialGuideOpened] = useState(false);
  const [effectPreviewOpened, setEffectPreviewOpened] = useState(false);
  const [recoverOpened, setRecoverOpened] = useState(false);
  const [recoverInitialFile, setRecoverInitialFile] = useState("");
  const [recoverFromPasswordPrompt, setRecoverFromPasswordPrompt] = useState(false);
  const [effectPreviewFile, setEffectPreviewFile] = useState("");
  const [effectPreviewPage, setEffectPreviewPage] = useState(0);
  const [effectPreviewPageInput, setEffectPreviewPageInput] = useState("1");
  const [effectPreviewOriginal, setEffectPreviewOriginal] = useState<PdfPreviewResponse | null>(null);
  const [effectPreviewResult, setEffectPreviewResult] = useState<PdfPreviewEffectResponse | null>(null);
  const [effectPreviewLoading, setEffectPreviewLoading] = useState(false);
  const [effectPreviewError, setEffectPreviewError] = useState("");
  const [effectPreviewTab, setEffectPreviewTab] = useState<"effect" | "original">("effect");
  const [effectPreviewZoom, setEffectPreviewZoom] = useState(100);
  const [effectPreviewPageTotal, setEffectPreviewPageTotal] = useState(0);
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
  const effectPreviewReqIdRef = useRef(0);
  const softWatermarkAnalysisReqIdRef = useRef(0);
  const lastAnalyzedSoftWatermarkKeyRef = useRef("");
  const nonPrimaryTargetFileRef = useRef("");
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

  useEffect(() => {
    const cleanup = pdfTool.onLamaDownloadProgress?.((p) => {
      setLamaDownloadProgress(p);
      if (p.status === "completed") {
        setLamaDownloading(false);
        pdfTool.getLamaModelInfo?.(customLamaModelPath || undefined).then((info) => {
          if (info) setLamaModelInfo(info);
        }).catch(() => undefined);
        showImportFeedback("LaMa AI 深度学习模型下载完成，已就绪！", "success");
      } else if (p.status === "canceled") {
        setLamaDownloading(false);
        showImportFeedback("已取消 LaMa AI 模型下载", "info");
      } else if (p.status === "error") {
        setLamaDownloading(false);
        showImportFeedback(`模型下载失败：${p.error || "未知网络错误"}`, "warning");
      }
    });

    return () => {
      cleanup?.();
    };
  }, [customLamaModelPath, showImportFeedback]);

  const handleUninstallLamaModel = useCallback(async () => {
    setLamaUninstalling(true);
    try {
      if (!pdfTool.deleteLamaModel) {
        showImportFeedback("未检测到卸载接口，请重启终端应用服务（按 Ctrl+C 重新执行 npm run dev）以加载最新主进程！", "warning");
        return;
      }
      const res = await pdfTool.deleteLamaModel(lamaModelInfo?.path);
      if (res?.ok) {
        setCustomLamaModelPath("");
        const info = await pdfTool.getLamaModelInfo?.("");
        setLamaModelInfo(info || null);
        showImportFeedback(
          res.detachedCustomPath && (!res.deletedPaths || res.deletedPaths.length === 0)
            ? "已取消关联本地自定义模型（外部原文件保留）"
            : "LaMa 模型已成功卸载，已释放磁盘空间",
          "success",
        );
      } else {
        showImportFeedback(`卸载失败：${res?.error || "请检查文件访问权限"}`, "warning");
      }
    } catch (err: any) {
      showImportFeedback(`卸载出错：${err?.message || err}`, "warning");
    } finally {
      setLamaUninstalling(false);
    }
  }, [lamaModelInfo?.path, showImportFeedback]);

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
  const isAiSupported = appInfo.aiSupported !== false && lamaModelInfo?.supported !== false;
  const hasAnyActiveBrushStroke = useMemo(
    () =>
      hardWatermarkBrushStrokes.some((s) => {
        if (s.isEraser) return false;
        if (s.file && !s.applyAllFiles && !files.includes(s.file)) return false;
        if (s.shape === "rect" && s.rect) return s.rect.x1 > s.rect.x0 && s.rect.y1 > s.rect.y0;
        return s.points.length > 0;
      }),
    [hardWatermarkBrushStrokes, files],
  );
  const aiGuardError = (selectedModes.includes("hardWatermark") && hardWatermarkAiEnabled)
    ? !isAiSupported
      ? (lamaModelInfo?.unsupportedReason || "硬水印 AI 修复清除仅支持 64 位系统，请关闭 AI 修复并改用色阶差模式")
      : !lamaModelInfo?.exists
        ? "已开启硬水印 AI 修复清除，请先下载或加载本地 LaMa 模型"
        : !hardWatermarkLevelsEnabled && !hasAnyActiveBrushStroke
          ? "已开启仅 AI 修复模式，请先打开手动涂抹画板涂抹水印区域，或开启「与色阶差去除模式并用」"
          : ""
    : "";
  const isHardWatermarkLevelsActive = !hardWatermarkAiEnabled || hardWatermarkLevelsEnabled;
  const manualColorGuardError =
    selectedModes.includes("hardWatermark") &&
    isHardWatermarkLevelsActive &&
    hardWatermarkColorMode === "manual" &&
    pickedWatermarkColors.length === 0
      ? "已选择「手动框选」模式，请先点击「框选水印并分析色阶」提取水印颜色，或切换为「自动（浅灰水印）」"
      : "";
  const canRun = files.length > 0 && selectedModes.length > 0 && (replaceOriginal || outputDir.length > 0) && licenseAllowsRun && !aiGuardError && !manualColorGuardError;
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
      : aiGuardError
        ? aiGuardError
        : manualColorGuardError
          ? manualColorGuardError
          : !licenseAllowsRun
          ? activationState?.networkVerificationRequired
            ? "无法连接激活服务器，请检查网络连接后打开账号窗口点击刷新重试"
            : trialRemaining > 0
              ? `未激活版本支持试用导出 ${trialRemaining} 个文件，当前任务包含 ${files.length} 个文件，请减少文件数量或先激活软件`
              : "未激活版本的试用导出额度已用完（支持试用导出 1 次），导出保存文件需先登录并激活软件"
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
    let cancelled = false;
    const initAppAndConfig = async () => {
      const [infoRes, cfgRes] = await Promise.all([
        pdfTool.getAppInfo().catch(() => null),
        pdfTool.getConfig?.().catch(() => null),
      ]);
      if (cancelled) return;
      if (infoRes) {
        setAppInfo(infoRes);
        if (infoRes.aiSupported === false) {
          setHardWatermarkAiEnabled(false);
        }
      }
      const cfg = cfgRes?.ok && cfgRes.config ? cfgRes.config : {};
      if (typeof cfg.outputDir === "string" && cfg.outputDir) setOutputDir(cfg.outputDir);
      if (typeof cfg.deleteAllSignatures === "boolean") {
        setDeleteAllSignatures(cfg.deleteAllSignatures);
      }
      if (typeof cfg.softWatermarkKeywords === "string") {
        setSoftWatermarkKeywords(cfg.softWatermarkKeywords);
      }
      if (cfg.hardWatermarkPreset && ["light", "standard", "strong"].includes(cfg.hardWatermarkPreset)) {
        setHardWatermarkPreset(cfg.hardWatermarkPreset);
      }
      if (cfg.hardWatermarkColorMode && ["auto", "manual"].includes(cfg.hardWatermarkColorMode)) {
        setHardWatermarkColorMode(cfg.hardWatermarkColorMode);
      }
      if (cfg.hardWatermarkQuality && ["balanced", "high"].includes(cfg.hardWatermarkQuality)) {
        setHardWatermarkQuality(cfg.hardWatermarkQuality);
      }
      if (cfg.hardWatermarkOutputFormat && ["auto", "jpeg", "png"].includes(cfg.hardWatermarkOutputFormat)) {
        setHardWatermarkOutputFormat(cfg.hardWatermarkOutputFormat);
      }
      if (cfg.hardWatermarkBgFill && ["adaptive", "white"].includes(cfg.hardWatermarkBgFill)) {
        setHardWatermarkBgFill(cfg.hardWatermarkBgFill);
      }
      if (typeof cfg.hardWatermarkLevelsEnabled === "boolean") {
        setHardWatermarkLevelsEnabled(cfg.hardWatermarkLevelsEnabled);
      }
      if (typeof cfg.hardWatermarkProtectDarkText === "boolean") {
        setHardWatermarkProtectDarkText(cfg.hardWatermarkProtectDarkText);
      }
      if (typeof cfg.pickedColorTolerance === "number") {
        setPickedColorTolerance(Math.max(2, Math.min(60, cfg.pickedColorTolerance)));
      }
      if (typeof cfg.brushSize === "number") {
        setBrushSize(Math.max(6, Math.min(80, cfg.brushSize)));
      }
      if (cfg.hardWatermarkBrushScope && ["currentPage", "allPages"].includes(cfg.hardWatermarkBrushScope)) {
        setHardWatermarkBrushScope(cfg.hardWatermarkBrushScope);
      }
      if (typeof cfg.excludeDarkColorsOnAnalyze === "boolean") {
        setExcludeDarkColorsOnAnalyze(cfg.excludeDarkColorsOnAnalyze);
      }
      if (typeof cfg.customLamaModelPath === "string") {
        setCustomLamaModelPath(cfg.customLamaModelPath);
      }
      if (typeof cfg.colorPickerGuideDismissed === "boolean") {
        setColorPickerGuideDismissed(cfg.colorPickerGuideDismissed);
      }
      if (typeof cfg.hardWatermarkAiEnabled === "boolean") {
        setHardWatermarkAiEnabled(infoRes?.aiSupported === false ? false : cfg.hardWatermarkAiEnabled);
      }
      const modelInfo = await pdfTool.getLamaModelInfo?.(cfg.customLamaModelPath || undefined).catch(() => null);
      if (!cancelled && modelInfo) {
        setLamaModelInfo(modelInfo);
        if (modelInfo.supported === false) {
          setHardWatermarkAiEnabled(false);
        }
      }
      if (!cancelled) setConfigLoaded(true);
    };
    void initAppAndConfig();
    pdfTool.getActivationState().then(setActivationState).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!configLoaded) return;
    const timer = window.setTimeout(() => {
      void pdfTool.saveConfig?.({
        outputDir,
        deleteAllSignatures,
        softWatermarkKeywords,
        hardWatermarkPreset,
        hardWatermarkColorMode,
        hardWatermarkQuality,
        hardWatermarkOutputFormat,
        hardWatermarkBgFill,
        hardWatermarkAiEnabled,
        hardWatermarkLevelsEnabled,
        hardWatermarkProtectDarkText,
        pickedColorTolerance,
        brushSize,
        hardWatermarkBrushScope,
        excludeDarkColorsOnAnalyze,
        customLamaModelPath,
        colorPickerGuideDismissed,
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    configLoaded,
    outputDir,
    deleteAllSignatures,
    softWatermarkKeywords,
    hardWatermarkPreset,
    hardWatermarkColorMode,
    hardWatermarkQuality,
    hardWatermarkOutputFormat,
    hardWatermarkBgFill,
    hardWatermarkAiEnabled,
    hardWatermarkLevelsEnabled,
    hardWatermarkProtectDarkText,
    pickedColorTolerance,
    brushSize,
    hardWatermarkBrushScope,
    excludeDarkColorsOnAnalyze,
    customLamaModelPath,
    colorPickerGuideDismissed,
  ]);
  useEffect(() => pdfTool.onActivationStateChanged(setActivationState), []);
  useEffect(() => {
    if (!pdfTool.onSessionEvent) return undefined;
    return pdfTool.onSessionEvent((event) => {
      setSessionNotice(event);
      void pdfTool.getActivationState().then(setActivationState).catch(() => undefined);
      setActivationOpened(true);
    });
  }, []);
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
      if (response.ok) {
        setUpdateInfo(response);
        if (response.downloadedPath) {
          setUpdateDownloadState({
            status: "downloaded",
            percent: 100,
            downloadedBytes: response.packageInfo?.size || 0,
            totalBytes: response.packageInfo?.size || 0,
            speedMBs: 0,
            downloadedPath: response.downloadedPath,
          });
        }
      }
    }).catch(() => undefined);

    const unsubscribe = pdfTool.onUpdateStatus((payload) => {
      if (!payload || !payload.status) return;
      if (payload.status === "checking") {
        setUpdateDownloadState((prev) => ({
          ...prev,
          status: "checking",
          message: "",
        }));
      } else if (payload.status === "downloading") {
        setUpdateDownloadState((prev) => ({
          ...prev,
          status: "downloading",
          percent: payload.progress?.percent ?? prev.percent,
          downloadedBytes: payload.progress?.downloadedBytes ?? prev.downloadedBytes,
          totalBytes: payload.progress?.totalBytes ?? prev.totalBytes,
          speedMBs: payload.progress?.speedMBs ?? 0,
          chunkIndex: payload.progress?.chunkIndex,
          chunkCount: payload.progress?.chunkCount,
          verifying: Boolean(payload.info?.verifying),
          message: "",
        }));
      } else if (payload.status === "downloaded") {
        setUpdateDownloadState({
          status: "downloaded",
          percent: 100,
          downloadedBytes: payload.progress?.downloadedBytes ?? 0,
          totalBytes: payload.progress?.totalBytes ?? 0,
          speedMBs: 0,
          downloadedPath: payload.info?.downloadedPath || "",
          message: "",
        });
      } else if (payload.status === "canceled") {
        setUpdateDownloadState((prev) => ({
          ...prev,
          status: "canceled",
          speedMBs: 0,
          verifying: false,
          message: payload.message || "已取消更新下载",
        }));
      } else if (payload.status === "error") {
        setUpdateDownloadState((prev) => ({
          ...prev,
          status: "error",
          speedMBs: 0,
          verifying: false,
          message: payload.message || "更新下载失败",
        }));
      }
    });
    return () => {
      unsubscribe();
    };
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
      if (response.ok && response.enabled !== false && Boolean(response.content?.trim())) {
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
    if (updateDownloadState.status === "downloading" || updateDownloadState.status === "checking" || installingUpdate) {
      setChangelogOpened(true);
      return;
    }
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    const response: UpdateMetadataResponse = await pdfTool
      .getUpdateMetadata(true)
      .catch((): UpdateMetadataResponse => ({ ok: false, message: "暂时无法获取更新信息" }));
    if (response.ok) {
      setUpdateInfo(response);
      setUpdateBannerDismissed(false);
      if (response.downloadedPath) {
        setUpdateDownloadState({
          status: "downloaded",
          percent: 100,
          downloadedBytes: response.packageInfo?.size || 0,
          totalBytes: response.packageInfo?.size || 0,
          speedMBs: 0,
          downloadedPath: response.downloadedPath,
        });
      } else {
        setUpdateDownloadState({
          status: "idle",
          percent: 0,
          downloadedBytes: 0,
          totalBytes: response.packageInfo?.size || 0,
          speedMBs: 0,
        });
      }
      if (response.updateAvailable) {
        setUpdateCheckResult({
          color: "teal",
          message: `发现新版本 v${response.version}`,
        });
        setChangelogOpened(true);
      } else {
        setUpdateCheckResult({
          color: "teal",
          message: `已是最新版本 v${appInfo.version || response.version}`,
        });
      }
    } else {
      setUpdateCheckResult({ color: "red", message: response.message || "暂时无法获取更新信息" });
    }
    setCheckingUpdate(false);
  };

  const formatMegabytes = (bytes: number) => {
    if (!bytes || bytes <= 0) return "0.0 MB";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const installDownloadedUpdate = async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    const result: Awaited<ReturnType<Window["pdfTool"]["installUpdate"]>> = await pdfTool
      .installUpdate()
      .catch(() => ({ ok: false, message: "启动自动升级失败，请定位安装包手动安装" }));
    if (!result.ok) {
      setInstallingUpdate(false);
      setUpdateDownloadState((prev) => ({
        ...prev,
        status: "error",
        message: result.message || "启动自动升级失败",
      }));
      setChangelogOpened(true);
      return;
    }
    if (result.action === "launched-installer") {
      setUpdateDownloadState((prev) => ({
        ...prev,
        status: "downloaded",
        message: result.message || "正在启动更新安装程序，完成后将自动重启应用...",
      }));
      return;
    }
    setInstallingUpdate(false);
    if (result.action === "opened-dmg" || result.action === "revealed-file") {
      setUpdateDownloadState((prev) => ({
        ...prev,
        message: result.message || "",
      }));
      setChangelogOpened(true);
    }
  };

  const startUpdateDownload = async (autoInstall = true) => {
    if (updateDownloadState.status === "downloading" || updateDownloadState.status === "checking" || installingUpdate) {
      setChangelogOpened(true);
      return;
    }
    if (updateDownloadState.status === "downloaded" && autoInstall) {
      setChangelogOpened(true);
      await installDownloadedUpdate();
      return;
    }
    setChangelogOpened(true);
    setUpdateBannerDismissed(false);
    setUpdateDownloadState({
      status: "checking",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: updateInfo?.packageInfo?.size || 0,
      speedMBs: 0,
      message: "",
    });
    const result: Awaited<ReturnType<Window["pdfTool"]["downloadUpdate"]>> = await pdfTool
      .downloadUpdate()
      .catch(() => ({ ok: false, message: "安装包下载失败，请稍后重试" }));
    if (result.ok) {
      setUpdateDownloadState((prev) => ({
        ...prev,
        status: "downloaded",
        percent: 100,
        downloadedBytes: prev.totalBytes || updateInfo?.packageInfo?.size || prev.downloadedBytes,
        downloadedPath: result.path || prev.downloadedPath || "",
        message: autoInstall ? "安装包下载并校验完成，正在自动安装升级..." : "",
      }));
      if (autoInstall) {
        await installDownloadedUpdate();
      }
    } else if (result.canceled) {
      setUpdateDownloadState((prev) => ({
        ...prev,
        status: "canceled",
        speedMBs: 0,
        message: result.message || "已取消更新下载",
      }));
    } else {
      setUpdateDownloadState((prev) => ({
        ...prev,
        status: "error",
        speedMBs: 0,
        message: result.message || "安装包下载失败，请检查网络后重试",
      }));
    }
  };

  const cancelUpdateDownload = async () => {
    await pdfTool.cancelUpdateDownload?.().catch(() => undefined);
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
      "新增软件内置自动更新：发现新版本后可直接从 GitCode 发布仓库下载、校验并安装对应系统安装包。",
      "去硬水印全链路优化：LaMa AI 修复画质与体积升级，增强涂抹画板细节并兼容 32 位打包。",
      "优化公告、黑名单与更新元数据拉取链路，提升国内网络访问稳定性。",
    ];

  const openManualUpdateLink = async (url: string) => {
    if (!url) {
      return;
    }
    await pdfTool.openExternal(url);
  };

  const resetSoftWatermarkTargetsToDefault = useCallback(() => {
    setRemoveTiledText(true);
    setRemoveBackgroundImages(true);
    setRemoveOcgLayers(true);
    setRemoveFooterImages(true);
    setRemoveWatermarkAnnots(true);
    setRemoveWatermarkTextLayer(false);
    setSoftWatermarkCustomTargets(false);
  }, []);

  const appendFiles = (paths: string[]) => {
    const nextFiles = Array.from(new Set([...filesRef.current, ...paths]));
    filesRef.current = nextFiles;
    setFiles(nextFiles);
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
    const wasEmpty = filesRef.current.length === 0;
    const currentSet = new Set(filesRef.current);
    const newItems = expanded.filter((item) => !currentSet.has(item));
    if (!newItems.length) {
      showImportFeedback("所选的 PDF 文件已全部存在于任务列表中", "info");
      return;
    }
    const nextFiles = Array.from(new Set([...filesRef.current, ...newItems]));
    filesRef.current = nextFiles;
    setFiles(nextFiles);
    if (wasEmpty) {
      resetSoftWatermarkTargetsToDefault();
    }
    const count = newItems.length;
    showImportFeedback(
      isFolderImport
        ? `成功从文件夹导入 ${count} 个 PDF 文件`
        : `已添加 ${count} 个 PDF 文件（任务列表共 ${nextFiles.length} 个）`,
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
      await pdfTool.respondProcessPassword(processPasswordRequest.token, "", true).catch(() => undefined);
      setPasswordChecking(false);
      setProcessPasswordRequest(null);
    }
    setPasswordPromptOpened(false);
    setPasswordInput("");
    setPasswordError("");
  };

  // 忘记密码时引导去「找回打开密码」：先回应挂起的密码请求（跳过该文件本次处理），
  // 否则批处理器会一直等待，主界面也始终处于 busy 状态。
  const openRecoveryFromPasswordPrompt = async () => {
    if (passwordChecking) return;
    const file = processPasswordRequest?.file || "";
    await cancelPasswordPrompt();
    setRecoverInitialFile(file);
    setRecoverFromPasswordPrompt(true);
    setRecoverOpened(true);
    showImportFeedback("已跳过该文件本次处理，找回密码后请重新开始处理", "info");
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
    filesRef.current = [];
    setFiles([]);
    resetSoftWatermarkTargetsToDefault();
    sourcePasswordsRef.current = {};
    setSourcePasswords({});
    setHardWatermarkSkipPagesByFile({});
    setSelectedNonPrimaryImagesByFile({});
    setSelectedTargetItemIdsByFile({});
    setTiledTextSamplesByFile({});
    lastAnalyzedSoftWatermarkKeyRef.current = "";
    setHardWatermarkBrushStrokes([]);
    setColorAnalysisSelections([]);
    setPickedWatermarkColors([]);
    setColorAnalysisStats(null);
    setProcessPasswordRequest(null);
    setPasswordPromptOpened(false);
    setResults([]);
    setTaskProgress({});
    setError("");
  };

  const removeTask = (file: string) => {
    if (busy) return;
    const nextFiles = filesRef.current.filter((item) => item !== file);
    filesRef.current = nextFiles;
    setFiles(nextFiles);
    if (nextFiles.length === 0) {
      resetSoftWatermarkTargetsToDefault();
    }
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
    setHardWatermarkSkipPagesByFile((current) => {
      if (!(file in current)) return current;
      const next = { ...current };
      delete next[file];
      return next;
    });
    setSelectedNonPrimaryImagesByFile((current) => {
      if (!(file in current)) return current;
      const next = { ...current };
      delete next[file];
      return next;
    });
    setSelectedTargetItemIdsByFile((current) => {
      if (!(file in current)) return current;
      const next = { ...current };
      delete next[file];
      return next;
    });
    setTiledTextSamplesByFile((current) => {
      if (!(file in current)) return current;
      const next = { ...current };
      delete next[file];
      return next;
    });
    if (effectPreviewFile === file) {
      lastAnalyzedSoftWatermarkKeyRef.current = "";
    }
    setHardWatermarkBrushStrokes((current) => current.filter((s) => s.file !== file || s.applyAllFiles));
    setColorAnalysisSelections((current) => {
      const next = current.filter((sel) => sel.file !== file);
      if (next.length !== current.length) {
        setPickedWatermarkColors(mergeWatermarkColors(next.map((item) => item.colors)));
        if (!next.length) setColorAnalysisStats(null);
      }
      return next;
    });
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
    brushHdRequestRef.current += 1;
    setPreviewHdTile(null);
    setBrushHdTile(null);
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

  const strokeMatchesFile = useCallback(
    (stroke: BrushStroke, targetFile: string) =>
      Boolean(stroke.applyAllFiles || !stroke.file || !targetFile || stroke.file === targetFile),
    [],
  );

  const openBrushCanvas = () => {
    const file = brushFile && files.includes(brushFile) ? brushFile : (previewFile && files.includes(previewFile) ? previewFile : files[0]);
    if (!file) return;
    setBrushFile(file);
    setBrushPage(previewPage || 0);
    setBrushPageInput(String((previewPage || 0) + 1));
    setBrushViewTab("canvas");
    setBrushCompareOriginal(false);
    setBrushPreviewResult(null);
    setBrushHdTile(null);
    setBrushCanvasOpened(true);
    void loadPreview(file, previewPage || 0);
  };

  const changeBrushFile = (file: string | null) => {
    if (!file) return;
    setBrushFile(file);
    setBrushPage(0);
    setBrushPageInput("1");
    setBrushCompareOriginal(false);
    setBrushPreviewResult(null);
    setBrushViewTab("canvas");
    setBrushHdTile(null);
    void loadPreview(file, 0);
  };

  const changeBrushPage = (page: number) => {
    setBrushPage(page);
    setBrushPageInput(String(page + 1));
    setBrushCompareOriginal(false);
    setBrushPreviewResult(null);
    setBrushViewTab("canvas");
    setBrushHdTile(null);
    void loadPreview(brushFile || files[0], page);
  };

  const commitBrushPageInput = () => {
    const pageNum = parseInt(brushPageInput, 10);
    const total = preview?.pageCount || 1;
    if (!isNaN(pageNum) && pageNum >= 1 && pageNum <= total) {
      changeBrushPage(pageNum - 1);
    } else {
      setBrushPageInput(String(brushPage + 1));
    }
  };

  const undoBrushStroke = useCallback(() => {
    const activeFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");
    setHardWatermarkBrushStrokes((prev) => {
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        if (strokeMatchesFile(prev[i], activeFile)) {
          return [...prev.slice(0, i), ...prev.slice(i + 1)];
        }
      }
      return prev.slice(0, -1);
    });
  }, [brushFile, files, strokeMatchesFile]);

  const clearCurrentFileBrushStrokes = () => {
    const activeFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");
    if (!activeFile || files.length <= 1) {
      setHardWatermarkBrushStrokes([]);
      return;
    }
    setHardWatermarkBrushStrokes((prev) => prev.filter((s) => !strokeMatchesFile(s, activeFile)));
  };

  const applyBrushStrokesToAllFiles = () => {
    if (files.length <= 1) return;
    const activeFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");
    setHardWatermarkBrushStrokes((prev) =>
      prev.map((s) => (strokeMatchesFile(s, activeFile) ? { ...s, applyAllFiles: true } : s)),
    );
    showImportFeedback(`已将当前涂抹区域应用到全部 ${files.length} 个文件`, "success");
  };

  const redrawBrushCanvas = useCallback(() => {
    const canvas = brushOverlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const w = canvas.width;
    const h = canvas.height;
    const activeFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");

    for (const stroke of hardWatermarkBrushStrokes) {
      if (!strokeMatchesFile(stroke, activeFile)) {
        continue;
      }
      if (hardWatermarkBrushScope === "currentPage" && stroke.page !== brushPage) {
        continue;
      }

      ctx.save();
      if (stroke.isEraser) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "rgba(0, 0, 0, 1)";
        ctx.fillStyle = "rgba(0, 0, 0, 1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = "#ff3c3c";
        ctx.fillStyle = "#ff3c3c";
      }

      if (stroke.shape === "rect" && stroke.rect) {
        const rx = stroke.rect.x0 * w;
        const ry = stroke.rect.y0 * h;
        const rw = (stroke.rect.x1 - stroke.rect.x0) * w;
        const rh = (stroke.rect.y1 - stroke.rect.y0) * h;
        if (rw > 0 && rh > 0) {
          ctx.fillRect(rx, ry, rw, rh);
        }
        ctx.restore();
        continue;
      }

      const pts = stroke.points;
      if (!pts || !pts.length) {
        ctx.restore();
        continue;
      }
      const strokeRadius = Math.max(2, (stroke.size * (w / 800) / 2));
      ctx.lineWidth = strokeRadius * 2;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      ctx.beginPath();
      ctx.arc(pts[0].x * w, pts[0].y * h, strokeRadius, 0, Math.PI * 2);
      ctx.fill();

      if (pts.length > 1) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, pts[0].y * h);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        ctx.stroke();

        const pLast = pts[pts.length - 1];
        ctx.beginPath();
        ctx.arc(pLast.x * w, pLast.y * h, strokeRadius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }, [hardWatermarkBrushStrokes, hardWatermarkBrushScope, brushPage, brushFile, files, strokeMatchesFile]);

  const redrawBrushCanvasRef = useRef(redrawBrushCanvas);
  redrawBrushCanvasRef.current = redrawBrushCanvas;

  const bindBrushContainer = useCallback((container: HTMLDivElement | null) => {
    brushWheelCleanupRef.current();
    brushContainerRef.current = container;
    if (!container) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const containerBounds = container.getBoundingClientRect();
      const pointerX = event.clientX - containerBounds.left;
      const pointerY = event.clientY - containerBounds.top;
      setBrushZoom((current) => {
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
    brushWheelCleanupRef.current = () => container.removeEventListener("wheel", handleWheel, { capture: true });
  }, []);

  useEffect(() => () => brushWheelCleanupRef.current(), []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!brushCanvasOpened) return;
      const activeTag = (document.activeElement?.tagName || "").toLowerCase();
      if (activeTag === "input" || activeTag === "textarea") return;

      if (e.code === "Space" && !isSpacePressedRef.current) {
        e.preventDefault();
        isSpacePressedRef.current = true;
        setIsSpacePressed(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undoBrushStroke();
        return;
      }
      if (e.key === "[") {
        e.preventDefault();
        setBrushSize((s) => Math.max(6, s - 4));
        return;
      }
      if (e.key === "]") {
        e.preventDefault();
        setBrushSize((s) => Math.min(80, s + 4));
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === "b") setBrushTool("brush");
        else if (lower === "r") setBrushTool("rect");
        else if (lower === "e") setBrushTool("eraser");
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        isSpacePressedRef.current = false;
        setIsSpacePressed(false);
        isPanningRef.current = false;
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [brushCanvasOpened, undoBrushStroke]);

  useEffect(() => {
    if (!brushCanvasOpened || !preview?.dataUrl || !preview.width || !preview.height) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const baseCanvas = brushBaseCanvasRef.current;
      const overlayCanvas = brushOverlayCanvasRef.current;
      if (!baseCanvas || !overlayCanvas) return;
      const pw = preview.width!;
      const ph = preview.height!;
      baseCanvas.width = pw;
      baseCanvas.height = ph;
      overlayCanvas.width = pw;
      overlayCanvas.height = ph;
      const ctx = baseCanvas.getContext("2d");
      ctx?.drawImage(img, 0, 0);
      redrawBrushCanvasRef.current();

      requestAnimationFrame(() => {
        if (cancelled) return;
        const container = brushContainerRef.current;
        if (!container) return;
        const availableWidth = Math.max(1, container.clientWidth - 32);
        const availableHeight = Math.max(1, container.clientHeight - 32);
        const fitZoom = clampColorPickerZoom(Math.min(100, (availableWidth / pw) * 100, (availableHeight / ph) * 100));
        setBrushFitZoom(fitZoom);
        setBrushZoom(fitZoom);
        container.scrollTo({ left: 0, top: 0 });
      });
    };
    img.src = preview.dataUrl;
    return () => {
      cancelled = true;
    };
  }, [brushCanvasOpened, preview?.dataUrl, preview?.width, preview?.height]);

  useEffect(() => {
    if (brushCanvasOpened && brushViewTab === "canvas") {
      redrawBrushCanvas();
    }
  }, [brushCanvasOpened, brushViewTab, redrawBrushCanvas]);

  const renderBrushHdViewport = async () => {
    const container = brushContainerRef.current;
    const pageSurface = brushPageRef.current;
    if (
      !brushCanvasOpened
      || brushViewTab !== "canvas"
      || brushZoom < 150
      || !preview?.dataUrl
      || !preview.width
      || !preview.height
      || !(brushFile || files[0])
      || !container
      || !pageSurface
    ) {
      brushHdRequestRef.current += 1;
      setBrushHdTile(null);
      return;
    }

    const targetFile = brushFile && files.includes(brushFile) ? brushFile : files[0];
    const containerBounds = container.getBoundingClientRect();
    const pageBounds = pageSurface.getBoundingClientRect();
    const margin = 160;
    const left = Math.max(0, containerBounds.left - pageBounds.left - margin);
    const top = Math.max(0, containerBounds.top - pageBounds.top - margin);
    const right = Math.min(pageBounds.width, containerBounds.right - pageBounds.left + margin);
    const bottom = Math.min(pageBounds.height, containerBounds.bottom - pageBounds.top + margin);
    if (right <= left || bottom <= top || pageBounds.width <= 0 || pageBounds.height <= 0) return;

    const clip: NormalizedPageRect = {
      x0: left / pageBounds.width,
      y0: top / pageBounds.height,
      x1: right / pageBounds.width,
      y1: bottom / pageBounds.height,
    };
    const renderScale = (preview.renderScale || 2) * brushZoom / 100 * Math.max(1, window.devicePixelRatio || 1);
    const requestId = brushHdRequestRef.current + 1;
    brushHdRequestRef.current = requestId;
    const response = await pdfTool.previewPdfRegion(
      targetFile,
      sourcePasswordForFile(targetFile),
      brushPage,
      renderScale,
      clip,
    ).catch((): PdfPreviewRegionResponse => ({ ok: false, error: "高清预览渲染失败" }));
    if (requestId !== brushHdRequestRef.current) return;
    setBrushHdTile(response.ok ? response : null);
  };

  const scheduleBrushHdPreview = (delay = 180) => {
    brushHdRequestRef.current += 1;
    if (brushHdTimerRef.current) clearTimeout(brushHdTimerRef.current);
    brushHdTimerRef.current = setTimeout(() => void renderBrushHdViewport(), delay);
  };

  useEffect(() => {
    if (!brushCanvasOpened || brushViewTab !== "canvas") {
      brushHdRequestRef.current += 1;
      setBrushHdTile(null);
      return;
    }
    scheduleBrushHdPreview();
    return () => {
      brushHdRequestRef.current += 1;
      if (brushHdTimerRef.current) clearTimeout(brushHdTimerRef.current);
    };
  }, [brushCanvasOpened, brushViewTab, brushZoom, brushFile, brushPage, preview?.dataUrl]);

  useEffect(() => () => {
    brushHdRequestRef.current += 1;
    if (brushHdTimerRef.current) clearTimeout(brushHdTimerRef.current);
  }, []);

  const handleBrushPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 1 || isSpacePressedRef.current) {
      isPanningRef.current = true;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      const container = brushContainerRef.current;
      panStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        scrollLeft: container ? container.scrollLeft : 0,
        scrollTop: container ? container.scrollTop : 0,
      };
      return;
    }

    if (e.button !== 0) return;

    const canvas = brushOverlayCanvasRef.current;
    if (!canvas) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    isPaintingRef.current = true;

    const rect = canvas.getBoundingClientRect();
    const relX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const relY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    const nx = relX / Math.max(1, rect.width);
    const ny = relY / Math.max(1, rect.height);
    const targetFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");

    if (brushTool === "rect") {
      brushRectStartRef.current = { x: nx, y: ny };
      const draft: NormalizedPageRect = { x0: nx, y0: ny, x1: nx, y1: ny };
      brushRectDraftRef.current = draft;
      setBrushRectDraft(draft);
      return;
    }

    brushShiftStartRef.current = { x: nx, y: ny };
    const strokeId = Math.random().toString(36).slice(2);
    const newStroke: BrushStroke = {
      id: strokeId,
      points: [{ x: nx, y: ny }],
      size: brushSize,
      page: brushPage,
      file: targetFile,
      shape: "freehand",
      isEraser: brushTool === "eraser",
    };
    currentStrokeRef.current = newStroke;

    const ctx = canvas.getContext("2d");
    if (ctx) {
      const w = canvas.width;
      const h = canvas.height;
      const radius = Math.max(2, (brushSize * (w / 800) / 2));
      ctx.save();
      if (brushTool === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.fillStyle = "rgba(0, 0, 0, 1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = "#ff3c3c";
      }
      ctx.beginPath();
      ctx.arc(nx * w, ny * h, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  };

  const handleBrushPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (isPanningRef.current) {
      const container = brushContainerRef.current;
      if (container) {
        container.scrollLeft = panStartRef.current.scrollLeft - (e.clientX - panStartRef.current.x);
        container.scrollTop = panStartRef.current.scrollTop - (e.clientY - panStartRef.current.y);
      }
      return;
    }

    const canvas = brushOverlayCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const relX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const relY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    setBrushCursorPos({ x: relX, y: relY, visible: true });

    if (!isPaintingRef.current) return;

    const nx = relX / Math.max(1, rect.width);
    const ny = relY / Math.max(1, rect.height);

    if (brushTool === "rect" && brushRectStartRef.current) {
      const start = brushRectStartRef.current;
      const nextDraft: NormalizedPageRect = {
        x0: Math.min(start.x, nx),
        y0: Math.min(start.y, ny),
        x1: Math.max(start.x, nx),
        y1: Math.max(start.y, ny),
      };
      brushRectDraftRef.current = nextDraft;
      setBrushRectDraft(nextDraft);
      return;
    }

    if (!currentStrokeRef.current) return;
    const pts = currentStrokeRef.current.points;
    const ctx = canvas.getContext("2d");

    if (e.shiftKey && brushShiftStartRef.current) {
      const startPt = brushShiftStartRef.current;
      currentStrokeRef.current.points = [startPt, { x: nx, y: ny }];
      redrawBrushCanvas();
      if (ctx) {
        const w = canvas.width;
        const h = canvas.height;
        const radius = Math.max(2, (brushSize * (w / 800) / 2));
        ctx.save();
        if (brushTool === "eraser") {
          ctx.globalCompositeOperation = "destination-out";
          ctx.strokeStyle = "rgba(0, 0, 0, 1)";
          ctx.fillStyle = "rgba(0, 0, 0, 1)";
        } else {
          ctx.globalCompositeOperation = "source-over";
          ctx.strokeStyle = "#ff3c3c";
          ctx.fillStyle = "#ff3c3c";
        }
        ctx.lineWidth = radius * 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(startPt.x * w, startPt.y * h);
        ctx.lineTo(nx * w, ny * h);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(nx * w, ny * h, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      return;
    }

    const lastPt = pts[pts.length - 1];
    const dx = (nx - lastPt.x) * rect.width;
    const dy = (ny - lastPt.y) * rect.height;
    if (dx * dx + dy * dy < 6.25) return;

    pts.push({ x: nx, y: ny });

    if (ctx) {
      const w = canvas.width;
      const h = canvas.height;
      const radius = Math.max(2, (brushSize * (w / 800) / 2));
      ctx.save();
      if (brushTool === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "rgba(0, 0, 0, 1)";
        ctx.fillStyle = "rgba(0, 0, 0, 1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = "#ff3c3c";
        ctx.fillStyle = "#ff3c3c";
      }
      ctx.lineWidth = radius * 2;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      ctx.beginPath();
      ctx.moveTo(lastPt.x * w, lastPt.y * h);
      ctx.lineTo(nx * w, ny * h);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(nx * w, ny * h, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  };

  const handleBrushPointerUp = () => {
    if (isPanningRef.current) {
      isPanningRef.current = false;
      return;
    }
    if (brushTool === "rect" && isPaintingRef.current) {
      const rect = brushRectDraftRef.current;
      brushRectStartRef.current = null;
      brushRectDraftRef.current = null;
      setBrushRectDraft(null);
      isPaintingRef.current = false;
      if (rect && rect.x1 - rect.x0 >= 0.003 && rect.y1 - rect.y0 >= 0.003) {
        const targetFile = brushFile && files.includes(brushFile) ? brushFile : (files[0] || "");
        const newRectStroke: BrushStroke = {
          id: Math.random().toString(36).slice(2),
          points: [],
          shape: "rect",
          rect,
          size: brushSize,
          page: brushPage,
          file: targetFile,
          isEraser: false,
        };
        setHardWatermarkBrushStrokes((prev) => [...prev, newRectStroke]);
      }
      return;
    }
    if (isPaintingRef.current && currentStrokeRef.current) {
      const stroke = currentStrokeRef.current;
      brushShiftStartRef.current = null;
      setHardWatermarkBrushStrokes((prev) => [...prev, stroke]);
      isPaintingRef.current = false;
      currentStrokeRef.current = null;
    }
  };


  const generateBrushPreview = async () => {
    const file = brushFile || files[0];
    if (!file) return;
    setBrushPreviewLoading(true);
    setBrushCompareOriginal(false);
    try {
      const res = await pdfTool.previewPdfEffect(
        file,
        sourcePasswordForFile(file),
        brushPage,
        "hardWatermark",
        {
          ...getProcessOptions(),
          hardWatermarkAiEnabled: true,
          hardWatermarkAiMode,
          hardWatermarkLevelsEnabled,
          hardWatermarkProtectDarkText,
          hardWatermarkBgFill,
          hardWatermarkOutputFormat,
          hardWatermarkBrushStrokes,
          hardWatermarkBrushScope,
          lamaModelPath: lamaModelInfo?.path || undefined,
        },
      );
      if (res.ok) {
        setBrushPreviewResult(res);
        setBrushViewTab("preview");
      } else {
        showImportFeedback(`AI 修复预览失败：${res.error || "未知错误"}`, "warning");
      }
    } catch (err: any) {
      showImportFeedback(`AI 修复预览异常：${err.message || String(err)}`, "warning");
    } finally {
      setBrushPreviewLoading(false);
    }
  };

  const updateColorPickerGuideDismissed = (dismissed: boolean) => {
    setColorPickerGuideDismissed(dismissed);
    try {
      window.localStorage.setItem("pdfTool.colorPickerGuideDismissed", dismissed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    void pdfTool.saveConfig?.({ colorPickerGuideDismissed: dismissed });
  };

  const openColorPicker = () => {
    const file = previewFile && files.includes(previewFile) ? previewFile : files[0];
    if (!file) return;
    setPreviewFile(file);
    setColorAnalysisDraft(null);
    setColorAnalysisError("");
    setColorPickerOpened(true);
    if (!colorPickerGuideDismissed) {
      setColorPickerGuideOpened(true);
    }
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

  const activeSoftWatermarkFile = effectPreviewFile || files[0] || "";
  const currentTargetItemIds = activeSoftWatermarkFile ? (selectedTargetItemIdsByFile[activeSoftWatermarkFile] || {}) : {};
  const currentNonPrimarySelection = activeSoftWatermarkFile
    ? (selectedNonPrimaryImagesByFile[activeSoftWatermarkFile] || { xrefs: [], hashes: [] })
    : { xrefs: [], hashes: [] };

  const buildSoftWatermarkFileSelection = (
    fileKey: string,
    isCustom: boolean,
    ocgEnabled: boolean,
    nonPrimaryEnabled: boolean,
  ): SoftWatermarkFileSelection => {
    const selection: SoftWatermarkFileSelection = {};
    const targetMap = fileKey ? (selectedTargetItemIdsByFile[fileKey] || {}) : {};
    const nonPrimary = fileKey ? selectedNonPrimaryImagesByFile[fileKey] : undefined;

    if (nonPrimaryEnabled && nonPrimary) {
      if (nonPrimary.xrefs && nonPrimary.xrefs.length > 0) {
        selection.removeImageXrefs = nonPrimary.xrefs;
      }
      if (nonPrimary.hashes && nonPrimary.hashes.length > 0) {
        selection.removeImageHashes = nonPrimary.hashes;
      }
    }

    if (!isCustom) {
      selection.removeArtifacts = true;
      return selection;
    }

    if (targetMap["removeFooterImages"]) {
      const ids = targetMap["removeFooterImages"];
      if (!ids.includes("removeFooterImages")) {
        selection.selectedFooterImageXrefs = ids.map(Number).filter((n) => !isNaN(n) && n > 0);
        selection.selectedEdgeVectorIds = ids.filter((id) => id.startsWith("edge_vector_"));
      }
    }

    if (targetMap["removeOcgLayers"]) {
      const ids = targetMap["removeOcgLayers"];
      if (!ids.includes("removeOcgLayers")) {
        selection.selectedOcgLayers = ids.filter((id) => id.startsWith("ocg_")).map((id) => id.slice(4));
        selection.removeArtifacts = ocgEnabled && ids.includes("artifact_blocks");
      } else {
        selection.removeArtifacts = ocgEnabled;
      }
    } else {
      selection.removeArtifacts = ocgEnabled;
    }

    if (targetMap["removeWatermarkAnnots"]) {
      const ids = targetMap["removeWatermarkAnnots"];
      if (!ids.includes("removeWatermarkAnnots")) {
        selection.selectedWatermarkAnnotIds = ids;
      }
    }

    if (targetMap["removeTiledText"]) {
      const ids = targetMap["removeTiledText"];
      if (!ids.includes("removeTiledText")) {
        selection.selectedTiledTextIds = ids;
        const samplesMap = fileKey ? (tiledTextSamplesByFile[fileKey] || {}) : {};
        const allSamples = Object.values(samplesMap).filter(Boolean);
        const hasGenericTextBlock = ids.includes("tiled_text_blocks");
        const selectedSamples = ids
          .filter((id) => id.startsWith("tiled_") && id !== "tiled_text_blocks")
          .map((id) => samplesMap[id])
          .filter(Boolean);
        if (!hasGenericTextBlock && selectedSamples.length > 0) {
          selection.selectedTiledTextSamples = selectedSamples;
          if (allSamples.length > 0) {
            selection.allTiledTextSamples = allSamples;
          }
        }
      }
    }

    if (targetMap["removeBackgroundImages"]) {
      const ids = targetMap["removeBackgroundImages"];
      if (!ids.includes("removeBackgroundImages")) {
        selection.selectedBackgroundImageIds = ids;
      }
    }

    return selection;
  };

  const loadEffectPreview = async (
    file: string,
    page: number,
    optionsOverride?: {
      deleteAllSignatures?: boolean;
      removeTiledText?: boolean;
      removeBackgroundImages?: boolean;
      removeOcgLayers?: boolean;
      removeFooterImages?: boolean;
      removeWatermarkAnnots?: boolean;
      removeWatermarkTextLayer?: boolean;
      softWatermarkKeywords?: string[];
      removeNonPrimaryImages?: boolean;
      removeImageXrefs?: number[];
      removeImageHashes?: string[];
      selectedFooterImageXrefs?: number[];
      selectedEdgeVectorIds?: string[];
      selectedOcgLayers?: string[];
      selectedWatermarkAnnotIds?: string[];
      selectedTiledTextIds?: string[];
      selectedTiledTextSamples?: string[];
      allTiledTextSamples?: string[];
      selectedBackgroundImageIds?: string[];
      removeArtifacts?: boolean;
      softWatermarkCustomTargets?: boolean;
      forceReanalyze?: boolean;
      hardWatermarkSkipPagesByFile?: Record<string, number[]>;
      hardWatermarkPreset?: HardWatermarkPreset;
      hardWatermarkBgFill?: HardWatermarkBgFill;
    },
  ) => {
    if (!file) return;
    const reqId = ++effectPreviewReqIdRef.current;
    setEffectPreviewLoading(true);
    setEffectPreviewError("");
    setEffectPreviewResult(null);
    setEffectPreviewOriginal(null);
    if (effectPreviewCanvasRef.current) {
      const canvas = effectPreviewCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    }

    const pickOverride = <K extends keyof NonNullable<typeof optionsOverride>>(
      key: K,
      fallback: NonNullable<typeof optionsOverride>[K],
    ): NonNullable<typeof optionsOverride>[K] => (
      optionsOverride && key in optionsOverride ? optionsOverride[key] : fallback
    );

    const isCustom = optionsOverride?.softWatermarkCustomTargets ?? softWatermarkCustomTargets;
    const effectiveRemoveOcg = optionsOverride?.removeOcgLayers ?? (isCustom ? removeOcgLayers : true);
    const effectiveRemoveNonPrimary = optionsOverride?.removeNonPrimaryImages ?? removeNonPrimaryImages;
    const effectiveKeywords = optionsOverride && "softWatermarkKeywords" in optionsOverride
      ? (optionsOverride.softWatermarkKeywords || [])
      : parseSoftWatermarkKeywords(softWatermarkKeywords);
    const fileSelection = buildSoftWatermarkFileSelection(
      file,
      isCustom,
      effectiveRemoveOcg,
      effectiveRemoveNonPrimary,
    );

    const options = {
      sourcePassword: sourcePasswordForFile(file),
      convertScreenAnnotations,
      deleteAllSignatures: optionsOverride?.deleteAllSignatures ?? deleteAllSignatures,
      removeNonPrimaryImages: effectiveRemoveNonPrimary,
      removeImageXrefs: pickOverride("removeImageXrefs", fileSelection.removeImageXrefs),
      removeImageHashes: pickOverride("removeImageHashes", fileSelection.removeImageHashes),
      removeTiledText: optionsOverride?.removeTiledText ?? (isCustom ? removeTiledText : true),
      removeBackgroundImages: optionsOverride?.removeBackgroundImages ?? (isCustom ? removeBackgroundImages : true),
      removeOcgLayers: effectiveRemoveOcg,
      removeFooterImages: optionsOverride?.removeFooterImages ?? (isCustom ? removeFooterImages : true),
      removeWatermarkAnnots: optionsOverride?.removeWatermarkAnnots ?? (isCustom ? removeWatermarkAnnots : true),
      removeWatermarkTextLayer: optionsOverride?.removeWatermarkTextLayer ?? removeWatermarkTextLayer,
      softWatermarkKeywords: effectiveKeywords.length > 0 ? effectiveKeywords : undefined,
      selectedFooterImageXrefs: pickOverride("selectedFooterImageXrefs", fileSelection.selectedFooterImageXrefs),
      selectedEdgeVectorIds: pickOverride("selectedEdgeVectorIds", fileSelection.selectedEdgeVectorIds),
      selectedOcgLayers: pickOverride("selectedOcgLayers", fileSelection.selectedOcgLayers),
      selectedWatermarkAnnotIds: pickOverride("selectedWatermarkAnnotIds", fileSelection.selectedWatermarkAnnotIds),
      selectedTiledTextIds: pickOverride("selectedTiledTextIds", fileSelection.selectedTiledTextIds),
      selectedTiledTextSamples: pickOverride("selectedTiledTextSamples", fileSelection.selectedTiledTextSamples),
      allTiledTextSamples: pickOverride("allTiledTextSamples", fileSelection.allTiledTextSamples),
      selectedBackgroundImageIds: pickOverride("selectedBackgroundImageIds", fileSelection.selectedBackgroundImageIds),
      removeArtifacts: pickOverride("removeArtifacts", fileSelection.removeArtifacts ?? effectiveRemoveOcg),
      hardWatermarkPreset: optionsOverride?.hardWatermarkPreset ?? hardWatermarkPreset,
      hardWatermarkQuality,
      hardWatermarkOutputFormat,
      hardWatermarkBgFill: optionsOverride?.hardWatermarkBgFill ?? hardWatermarkBgFill,
      hardWatermarkProtectDarkText,
      hardWatermarkColors: hardWatermarkColorMode === "manual" ? pickedWatermarkColors : [],
      hardWatermarkColorTolerance: pickedColorTolerance,
      hardWatermarkAiEnabled,
      hardWatermarkAiMode,
      hardWatermarkLevelsEnabled: hardWatermarkAiEnabled ? hardWatermarkLevelsEnabled : true,
      hardWatermarkSkipPagesByFile: optionsOverride?.hardWatermarkSkipPagesByFile ?? hardWatermarkSkipPagesByFile,
      hardWatermarkBrushStrokes,
      hardWatermarkBrushScope,
      lamaModelPath: lamaModelInfo?.path || undefined,
      clearHeaderText,
      clearFooterText,
      headerRange: headerRange || undefined,
      footerRange: footerRange || undefined,
    };

    const analysisCacheKey = `${file}::${page}::${effectiveKeywords.join("|")}`;
    if (selectedModes.includes("watermark") && (optionsOverride?.forceReanalyze || lastAnalyzedSoftWatermarkKeyRef.current !== analysisCacheKey)) {
      const analysisReqId = ++softWatermarkAnalysisReqIdRef.current;
      setSoftWatermarkAnalysisLoading(true);
      void pdfTool.analyzeSoftWatermarkTargets(file, sourcePasswordForFile(file), page, effectiveKeywords)
        .then((res) => {
          if (analysisReqId !== softWatermarkAnalysisReqIdRef.current) return;
          if (res.ok && res.targets) {
            lastAnalyzedSoftWatermarkKeyRef.current = analysisCacheKey;
            setSoftWatermarkAnalysisTargets(res.targets);
            const tiledTarget = res.targets.find((t) => t.key === "removeTiledText");
            const samplesForFile: Record<string, string> = {};
            for (const item of tiledTarget?.items || []) {
              if (item.id && item.id.startsWith("tiled_") && item.id !== "tiled_text_blocks" && item.text) {
                samplesForFile[item.id] = item.text;
              }
            }
            setTiledTextSamplesByFile((prev) => ({
              ...prev,
              [file]: samplesForFile,
            }));
          } else {
            setSoftWatermarkAnalysisTargets([]);
          }
        })
        .catch(() => {
          if (analysisReqId !== softWatermarkAnalysisReqIdRef.current) return;
          setSoftWatermarkAnalysisTargets([]);
        })
        .finally(() => {
          if (analysisReqId === softWatermarkAnalysisReqIdRef.current) {
            setSoftWatermarkAnalysisLoading(false);
          }
        });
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

      if (reqId !== effectPreviewReqIdRef.current) return;

      if (origRes.ok) {
        setEffectPreviewOriginal(origRes);
        if (origRes.pageCount) setEffectPreviewPageTotal(origRes.pageCount);
      } else {
        setEffectPreviewOriginal(null);
      }

      if (effectRes.ok) {
        setEffectPreviewResult(effectRes);
        if (effectRes.pageCount) setEffectPreviewPageTotal(effectRes.pageCount);
        const selectedPage = effectRes.page || 0;
        setEffectPreviewPage(selectedPage);
        setEffectPreviewPageInput(String(selectedPage + 1));
      } else {
        setEffectPreviewResult(null);
        setEffectPreviewError(effectRes.error || "无法生成效果预览");
      }
    } catch (err: any) {
      if (reqId !== effectPreviewReqIdRef.current) return;
      setEffectPreviewError(err?.message || "无法生成效果预览");
    } finally {
      if (reqId === effectPreviewReqIdRef.current) {
        setEffectPreviewLoading(false);
      }
    }
  };

  const openEffectPreview = () => {
    const file = effectPreviewFile && files.includes(effectPreviewFile) ? effectPreviewFile : files[0];
    if (!file) return;
    lastAnalyzedSoftWatermarkKeyRef.current = "";
    setEffectPreviewFile(file);
    setEffectPreviewTab("effect");
    setEffectPreviewResult(null);
    setEffectPreviewOriginal(null);
    setEffectPreviewLoading(true);
    if (effectPreviewCanvasRef.current) {
      const canvas = effectPreviewCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    }
    setEffectPreviewOpened(true);
    void loadEffectPreview(file, 0, { forceReanalyze: true });
  };

  const openEffectPreviewForFile = (file: string) => {
    if (!file) return;
    lastAnalyzedSoftWatermarkKeyRef.current = "";
    setEffectPreviewFile(file);
    setEffectPreviewTab("effect");
    setEffectPreviewResult(null);
    setEffectPreviewOriginal(null);
    setEffectPreviewLoading(true);
    if (effectPreviewCanvasRef.current) {
      const canvas = effectPreviewCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    }
    setEffectPreviewOpened(true);
    void loadEffectPreview(file, 0, { forceReanalyze: true });
  };

  const changeEffectPreviewFile = (file: string | null) => {
    if (!file) return;
    lastAnalyzedSoftWatermarkKeyRef.current = "";
    setEffectPreviewFile(file);
    setEffectPreviewPage(0);
    setEffectPreviewPageInput("1");
    setEffectPreviewPageTotal(0);
    setEffectPreviewResult(null);
    setEffectPreviewOriginal(null);
    setEffectPreviewLoading(true);
    if (effectPreviewCanvasRef.current) {
      const canvas = effectPreviewCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    }
    void loadEffectPreview(file, 0, { forceReanalyze: true });
  };

  useEffect(() => {
    const pages = effectPreviewFile ? (hardWatermarkSkipPagesByFile[effectPreviewFile] || []) : [];
    setHardWatermarkSkipInput(formatSkipPagesList(pages));
  }, [effectPreviewFile, hardWatermarkSkipPagesByFile]);

  const updateSkipPagesForFile = (targetFile: string, nextPages: number[], reloadPreview = true) => {
    const normalized = Array.from(new Set(nextPages.filter((p) => Number.isInteger(p) && p >= 1))).sort((a, b) => a - b);
    const nextMap = { ...hardWatermarkSkipPagesByFile };
    if (normalized.length > 0) {
      nextMap[targetFile] = normalized;
    } else {
      delete nextMap[targetFile];
    }
    setHardWatermarkSkipPagesByFile(nextMap);
    setHardWatermarkSkipInput(formatSkipPagesList(normalized));
    if (reloadPreview && effectPreviewOpened && targetFile === effectPreviewFile) {
      void loadEffectPreview(targetFile, effectPreviewPage, { hardWatermarkSkipPagesByFile: nextMap });
    }
  };

  const toggleCurrentEffectPreviewSkipPage = () => {
    if (!effectPreviewFile) return;
    const currentOneBased = effectPreviewPage + 1;
    const existing = hardWatermarkSkipPagesByFile[effectPreviewFile] || [];
    const nextPages = existing.includes(currentOneBased)
      ? existing.filter((p) => p !== currentOneBased)
      : [...existing, currentOneBased];
    updateSkipPagesForFile(effectPreviewFile, nextPages, true);
  };

  const commitHardWatermarkSkipInput = () => {
    if (!effectPreviewFile) return;
    const maxPages = effectPreviewPageTotal || effectPreviewResult?.pageCount || undefined;
    const parsed = parseSkipPagesInput(hardWatermarkSkipInput, maxPages);
    const existing = hardWatermarkSkipPagesByFile[effectPreviewFile] || [];
    const same = parsed.length === existing.length && parsed.every((val, idx) => val === existing[idx]);
    if (same) {
      setHardWatermarkSkipInput(formatSkipPagesList(existing));
      return;
    }
    updateSkipPagesForFile(effectPreviewFile, parsed, true);
  };

  const applyCurrentSkipPagesToAllFiles = () => {
    if (!effectPreviewFile || files.length <= 1) return;
    const maxPages = effectPreviewPageTotal || effectPreviewResult?.pageCount || undefined;
    const parsed = parseSkipPagesInput(hardWatermarkSkipInput, maxPages);
    const nextMap: Record<string, number[]> = { ...hardWatermarkSkipPagesByFile };
    for (const file of files) {
      if (parsed.length > 0) {
        nextMap[file] = parsed;
      } else {
        delete nextMap[file];
      }
    }
    setHardWatermarkSkipPagesByFile(nextMap);
    showImportFeedback(
      parsed.length > 0
        ? `已将跳过页码 (${formatSkipPagesList(parsed)}) 应用到全部 ${files.length} 个文件`
        : `已清空全部 ${files.length} 个文件的跳过页码`,
      "success",
    );
  };

  const openNonPrimaryImagesModal = async (fileToUse?: string, pageToUse?: number) => {
    const targetFile = fileToUse || effectPreviewFile || files[0];
    if (!targetFile) return;
    nonPrimaryTargetFileRef.current = targetFile;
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
        const existingXrefs = selectedNonPrimaryImagesByFile[targetFile]?.xrefs || [];
        if (existingXrefs.length > 0) {
          const validXrefs = existingXrefs.filter((x) =>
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
    const targetFile = nonPrimaryTargetFileRef.current || effectPreviewFile || files[0] || "";
    const hashes = nonPrimaryImagesList
      .filter((i) => tempSelectedXrefs.includes(i.xref))
      .map((i) => i.hash)
      .filter(Boolean);
    if (targetFile) {
      setSelectedNonPrimaryImagesByFile((prev) => ({
        ...prev,
        [targetFile]: { xrefs: tempSelectedXrefs, hashes },
      }));
    }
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
    const targetFile = effectPreviewFile || files[0] || "";
    const target = getTargetItem(key);
    if (!target) return;
    const items = getTargetItems(target);
    if (items.length === 0) return;
    const existing = targetFile ? selectedTargetItemIdsByFile[targetFile]?.[key] : undefined;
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
    const targetFile = effectPreviewFile || files[0] || "";
    const target = getTargetItem(key);
    const items = getTargetItems(target);
    const selectedIds = tempSelectedTargetItemIds;
    const isEnabled = selectedIds.length > 0;

    if (targetFile) {
      setSelectedTargetItemIdsByFile((prev) => ({
        ...prev,
        [targetFile]: {
          ...(prev[targetFile] || {}),
          [key]: selectedIds,
        },
      }));
    }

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
      if (!selectedIds.includes(key)) {
        const samplesMap = targetFile ? (tiledTextSamplesByFile[targetFile] || {}) : {};
        const allSamples = items
          .filter((i) => i.id.startsWith("tiled_") && i.id !== "tiled_text_blocks" && i.text)
          .map((i) => i.text!);
        const hasGenericTextBlock = selectedIds.includes("tiled_text_blocks");
        const selectedSamples = selectedIds
          .filter((id) => id.startsWith("tiled_") && id !== "tiled_text_blocks")
          .map((id) => samplesMap[id] || items.find((it) => it.id === id)?.text || "")
          .filter(Boolean);
        if (!hasGenericTextBlock && selectedSamples.length > 0) {
          override.selectedTiledTextSamples = selectedSamples;
          override.allTiledTextSamples = allSamples.length > 0 ? allSamples : selectedSamples;
        } else {
          override.selectedTiledTextSamples = undefined;
          override.allTiledTextSamples = undefined;
        }
      } else {
        override.selectedTiledTextSamples = undefined;
        override.allTiledTextSamples = undefined;
      }
    } else if (key === "removeBackgroundImages") {
      override.removeBackgroundImages = isEnabled;
      override.selectedBackgroundImageIds = selectedIds.includes(key) ? undefined : selectedIds;
    } else if (key === "removeOcgLayers") {
      override.removeOcgLayers = isEnabled;
      const ocgNames = items
        .filter((i) => selectedIds.includes(i.id) && i.name && i.type === "OCG 隐藏图层")
        .map((i) => i.name!);
      override.selectedOcgLayers = selectedIds.includes(key) ? undefined : ocgNames;
      override.removeArtifacts = isEnabled && (selectedIds.includes("artifact_blocks") || selectedIds.includes(key));
    } else if (key === "removeFooterImages") {
      override.removeFooterImages = isEnabled;
      const xrefs = items
        .filter((i) => selectedIds.includes(i.id) && i.xref != null && i.xref > 0)
        .map((i) => i.xref!);
      override.selectedFooterImageXrefs = selectedIds.includes(key) ? undefined : xrefs;
      const edgeVectorIds = selectedIds.filter((id) => id.startsWith("edge_vector_"));
      override.selectedEdgeVectorIds = selectedIds.includes(key) ? undefined : edgeVectorIds;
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
    setEffectPreviewResult(null);
    setEffectPreviewOriginal(null);
    setEffectPreviewLoading(true);
    if (effectPreviewCanvasRef.current) {
      const canvas = effectPreviewCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    }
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
    excludeDark = excludeDarkColorsOnAnalyze,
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
      excludeDark,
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

  const reanalyzeColorSelections = async (
    tolerance: number,
    selections = colorAnalysisSelections,
    excludeDark = excludeDarkColorsOnAnalyze,
  ) => {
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
        excludeDark,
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

  const getProcessOptions = (targetOutputFile?: string) => {
    const softWatermarkSelectionsByFile: Record<string, SoftWatermarkFileSelection> = {};
    if (softWatermarkCustomTargets || removeNonPrimaryImages) {
      const fileKeys = new Set<string>([
        ...Object.keys(selectedTargetItemIdsByFile),
        ...Object.keys(selectedNonPrimaryImagesByFile),
      ]);
      for (const fileKey of fileKeys) {
        if (!fileKey) continue;
        softWatermarkSelectionsByFile[fileKey] = buildSoftWatermarkFileSelection(
          fileKey,
          softWatermarkCustomTargets,
          removeOcgLayers,
          removeNonPrimaryImages,
        );
      }
    }

    return {
      modes: selectedModes,
      targetOutputFile,
      sourcePasswords,
      preserveDirStructure: targetOutputFile ? false : preserveDirStructure,
      replaceOriginal: targetOutputFile ? false : replaceOriginal,
      appendSuffix: targetOutputFile ? false : appendSuffix,
      convertScreenAnnotations,
      deleteAllSignatures,
      removeNonPrimaryImages,
      removeTiledText: softWatermarkCustomTargets ? removeTiledText : true,
      removeBackgroundImages: softWatermarkCustomTargets ? removeBackgroundImages : true,
      removeOcgLayers: softWatermarkCustomTargets ? removeOcgLayers : true,
      removeFooterImages: softWatermarkCustomTargets ? removeFooterImages : true,
      removeWatermarkAnnots: softWatermarkCustomTargets ? removeWatermarkAnnots : true,
      removeWatermarkTextLayer,
      softWatermarkKeywords: (() => {
        const kws = parseSoftWatermarkKeywords(softWatermarkKeywords);
        return kws.length > 0 ? kws : undefined;
      })(),
      removeArtifacts: softWatermarkCustomTargets ? removeOcgLayers : true,
      softWatermarkSelectionsByFile: Object.keys(softWatermarkSelectionsByFile).length > 0 ? softWatermarkSelectionsByFile : undefined,
      hardWatermarkPreset,
      hardWatermarkQuality,
      hardWatermarkOutputFormat,
      hardWatermarkBgFill,
      hardWatermarkProtectDarkText,
      hardWatermarkColors: hardWatermarkColorMode === "manual" ? pickedWatermarkColors : [],
      hardWatermarkColorTolerance: pickedColorTolerance,
      hardWatermarkAiEnabled,
      hardWatermarkAiMode,
      hardWatermarkLevelsEnabled: hardWatermarkAiEnabled ? hardWatermarkLevelsEnabled : true,
      hardWatermarkSkipPagesByFile,
      hardWatermarkBrushStrokes,
      hardWatermarkBrushScope,
      lamaModelPath: lamaModelInfo?.path || undefined,
      clearHeaderText,
      clearFooterText,
      headerRange: headerRange || undefined,
      footerRange: footerRange || undefined,
    };
  };

  const exportSinglePdf = async (file: string) => {
    if (!file || exportingSingleFile || busy) return;
    if (aiGuardError || manualColorGuardError) {
      showImportFeedback(aiGuardError || manualColorGuardError, "warning");
      return;
    }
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
        <ActivationSuccessAnimation
          onFinished={closeActivationSuccess}
          title={activationSuccessCopy.title}
          subtitle={activationSuccessCopy.subtitle}
        />
      )}
      <AccountActivationModal
        opened={activationOpened}
        onClose={() => setActivationOpened(false)}
        activationState={activationState}
        api={pdfTool}
        onActivationStateUpdate={setActivationState}
        onActivatedSuccess={(info) => {
          setActivationSuccessCopy(info);
          setActivationSuccessVisible(true);
        }}
        sessionNotice={sessionNotice}
        onDismissSessionNotice={() => setSessionNotice(null)}
      />
      <Modal
        opened={announcementOpened}
        onClose={closeAnnouncement}
        title={
          !announcementLoading && !announcementError && announcement && announcement.enabled !== false && announcement.content?.trim()
            ? announcement.title || "公告发布"
            : "公告发布"
        }
        centered
        size="min(640px, calc(100vw - 32px))"
      >
        <Stack gap="sm">
          {!announcementLoading &&
            !announcementError &&
            announcement &&
            announcement.enabled !== false &&
            announcement.content?.trim() &&
            announcement.publishedAt && (
              <Text size="xs" c="dimmed" className="account-tabular-text">
                发布于 {announcement.publishedAt}
              </Text>
            )}
          {announcementLoading ? (
            <Text size="sm" c="dimmed">正在加载公告...</Text>
          ) : announcementError ? (
            <Text size="sm" c="red">{announcementError}</Text>
          ) : announcement && announcement.enabled !== false && announcement.content?.trim() ? (
            <Text size="sm" style={{ whiteSpace: "pre-line" }}>{announcement.content}</Text>
          ) : (
            <Paper withBorder radius="md" p="lg" className="account-surface-card">
              <Stack align="center" gap={4} py="xs">
                <Text size="sm" fw={500}>
                  当前暂无最新公告
                </Text>
                <Text size="xs" c="dimmed">
                  有新的使用说明或版本通知时会在此处展示
                </Text>
              </Stack>
            </Paper>
          )}
          {!announcementLoading &&
            !announcementError &&
            announcement &&
            announcement.enabled !== false &&
            Boolean(announcement.content?.trim()) && (
              <Checkbox
                label="不再显示（15天）"
                checked={announcementDismissedChecked}
                onChange={(event) => setAnnouncementDismissedChecked(event.currentTarget.checked)}
              />
            )}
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
            <Text size="xs" c="dimmed">
              忘记密码？可使用「找回打开密码」，按你记得的线索在本地逐一验证候选口令。
            </Text>
            <Group justify="space-between" gap="xs" wrap="nowrap">
              <Button
                type="button"
                variant="light"
                color="cyan"
                leftSection={<KeyRound size={14} />}
                onClick={() => void openRecoveryFromPasswordPrompt()}
                disabled={passwordChecking}
              >
                找回打开密码
              </Button>
              <Group gap="xs" wrap="nowrap">
                <Button type="button" variant="subtle" color="gray" onClick={() => void cancelPasswordPrompt()} disabled={passwordChecking}>跳过此文件</Button>
                <Button type="submit" loading={passwordChecking}>输入并继续</Button>
              </Group>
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
          setColorPickerTutorialOpened(false);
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

          <Group justify="space-between" align="center" gap="xs" className="preview-zoom-toolbar">
            <Group gap="xs">
              <Button
                size="xs"
                variant="light"
                color="teal"
                leftSection={<Play size={14} />}
                onClick={() => {
                  setColorPickerTutorialReplayKey((k) => k + 1);
                  setColorPickerTutorialOpened(true);
                }}
              >
                操作演示动画
              </Button>
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                onClick={() => setColorPickerGuideOpened(true)}
              >
                使用提示
              </Button>
            </Group>
            <Group gap="xs">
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
          <Group justify="space-between" gap="xs" wrap="wrap">
            <Group gap="md" align="center">
              <Text size="xs" c="dimmed">
                已保存 {colorAnalysisSelections.length} 个框选区域，当前页 {currentPageColorSelections.length} 个
              </Text>
              <Checkbox
                size="xs"
                label="自动排除深黑正文色阶"
                checked={excludeDarkColorsOnAnalyze}
                disabled={colorAnalysisLoading}
                onChange={(event) => {
                  const nextChecked = event.currentTarget.checked;
                  setExcludeDarkColorsOnAnalyze(nextChecked);
                  if (colorAnalysisSelections.length) {
                    void reanalyzeColorSelections(pickedColorTolerance, colorAnalysisSelections, nextChecked);
                  }
                }}
              />
            </Group>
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
                <Tooltip
                  key={`${color.hex}-${index}`}
                  label={`${color.hex} · RGB(${color.r}, ${color.g}, ${color.b})${color.isDark ? " · 偏深黑，建议检查是否为正文色阶" : ""}`}
                >
                  <button
                    type="button"
                    className={`picked-color ${color.isDark ? "dark-warning" : ""}`}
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
            <Group justify="space-between" align="center" gap="sm" mt={6} wrap="wrap">
              <Text size="xs" c="dimmed">容差越高，抗锯齿边缘清理越完整，但更容易影响相近颜色内容。</Text>
              <Button
                size="xs"
                color="teal"
                onClick={() => {
                  setColorPickerGuideOpened(false);
                  setColorPickerTutorialOpened(false);
                  setColorPickerOpened(false);
                }}
              >
                完成框选并关闭
              </Button>
            </Group>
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
          <Checkbox
            size="xs"
            label="不再显示此提示"
            checked={colorPickerGuideDismissed}
            onChange={(event) => updateColorPickerGuideDismissed(event.currentTarget.checked)}
            mt={2}
          />
          <Group justify="space-between" align="center" mt={4}>
            <Button
              variant="light"
              color="teal"
              leftSection={<Play size={14} />}
              onClick={() => {
                setColorPickerGuideOpened(false);
                setColorPickerTutorialReplayKey((k) => k + 1);
                setColorPickerTutorialOpened(true);
              }}
            >
              观看操作演示动画
            </Button>
            <Button onClick={() => setColorPickerGuideOpened(false)}>知道了</Button>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={colorPickerTutorialOpened}
        onClose={() => setColorPickerTutorialOpened(false)}
        title="手动框选去硬水印 · 操作演示"
        centered
        size="min(960px, calc(100vw - 40px))"
        zIndex={420}
      >
        <Stack gap="sm">
          <div className="tutorial-gif-frame">
            {colorPickerTutorialOpened && (
              <img
                key={colorPickerTutorialReplayKey}
                src={`./hard-watermark-manual-select.gif?r=${colorPickerTutorialReplayKey}`}
                alt="手动框选去硬水印操作演示动画"
                className="tutorial-gif-media"
              />
            )}
          </div>
          <Group justify="space-between" align="center" wrap="wrap" gap="xs">
            <Text size="xs" c="dimmed">
              演示完整流程：切换手动框选、拖框提取色阶、删除深黑正文色阶并微调颜色容差。
            </Text>
            <Group gap="xs">
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                leftSection={<RotateCcw size={14} />}
                onClick={() => setColorPickerTutorialReplayKey((k) => k + 1)}
              >
                从头重播
              </Button>
              <Button
                size="xs"
                color="teal"
                onClick={() => setColorPickerTutorialOpened(false)}
              >
                关闭
              </Button>
            </Group>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={changelogOpened}
        onClose={() => {
          if (!installingUpdate) setChangelogOpened(false);
        }}
        closeOnClickOutside={updateDownloadState.status !== "downloading" && updateDownloadState.status !== "checking" && !installingUpdate}
        withCloseButton={!installingUpdate}
        title={
          updateInfo?.title?.trim()
            ? updateInfo.title.trim()
            : updateInfo?.updateAvailable
              ? `发现新版本 v${updateInfo.version}`
              : `更新日志 v${updateInfo?.version || appInfo.version || "0.3.0"}`
        }
        centered
        size="md"
      >
        <Stack gap="sm">
          <Group gap="xs" align="center">
            <Badge size="sm" variant="light" color="gray">
              当前版本 v{appInfo.version || "0.3.0"}
            </Badge>
            {updateInfo?.version && (
              <Badge size="sm" variant="light" color={updateInfo.updateAvailable ? "teal" : "gray"}>
                最新版本 v{updateInfo.version}
              </Badge>
            )}
            {updateInfo?.publishedAt && (
              <Text size="xs" c="dimmed">发布时间：{updateInfo.publishedAt}</Text>
            )}
          </Group>

          {updateInfo?.updateAvailable
            && updateDownloadState.status !== "downloading"
            && updateDownloadState.status !== "checking"
            && !installingUpdate && (
              <Alert color="teal" variant="light">
                <Text size="sm" fw={500}>
                  {updateDownloadState.status === "downloaded"
                    ? `新版本 v${updateInfo.version} 安装包已就绪，是否立即升级并重启应用？`
                    : `检测到新版本 v${updateInfo.version}，是否立即自动下载并升级？`}
                </Text>
              </Alert>
            )}

          {updateInfo?.packageInfo && (
            <Paper withBorder p="xs" radius="md">
              <Group justify="space-between" align="center" gap="xs">
                <Text size="xs" fw={500} style={{ wordBreak: "break-all" }}>
                  安装包：{updateInfo.packageInfo.filename}
                </Text>
                {updateInfo.packageInfo.size > 0 && (
                  <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {formatMegabytes(updateInfo.packageInfo.size)}
                  </Text>
                )}
              </Group>
            </Paper>
          )}

          {updateInfo?.announcementContent?.trim() ? (
            <Text size="sm" style={{ whiteSpace: "pre-line", lineHeight: 1.7 }}>
              {updateInfo.announcementContent}
            </Text>
          ) : (
            <Stack gap={6}>
              {displayedChangelog.map((item, index) => (
                <Text key={`${index}-${item}`} size="sm">{index + 1}. {item}</Text>
              ))}
            </Stack>
          )}

          {(updateDownloadState.status === "checking" || updateDownloadState.status === "downloading") && (
            <Paper withBorder p="sm" radius="md">
              <Stack gap="xs">
                <Group justify="space-between" align="center">
                  <Text size="xs" fw={600} c="teal">
                    {updateDownloadState.status === "checking"
                      ? "正在获取最新安装包信息..."
                      : updateDownloadState.verifying
                        ? "正在合并并校验安装包，校验完成后将自动升级..."
                        : "正在自动下载更新包，完成后将自动安装升级..."}
                  </Text>
                  <Text size="xs" fw={600} style={{ fontVariantNumeric: "tabular-nums" }}>
                    {updateDownloadState.percent}%
                  </Text>
                </Group>
                <Progress value={updateDownloadState.percent} color="teal" size="md" radius="xl" animated striped />
                <Group justify="space-between" align="center">
                  <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {formatMegabytes(updateDownloadState.downloadedBytes)} / {formatMegabytes(updateDownloadState.totalBytes)}
                    {updateDownloadState.chunkCount && updateDownloadState.chunkCount > 1
                      ? `（分片 ${updateDownloadState.chunkIndex || 1}/${updateDownloadState.chunkCount}）`
                      : ""}
                  </Text>
                  {updateDownloadState.speedMBs > 0 && (
                    <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {updateDownloadState.speedMBs.toFixed(2)} MB/s
                    </Text>
                  )}
                </Group>
              </Stack>
            </Paper>
          )}

          {updateDownloadState.status === "downloaded" && (
            <Alert color="teal" variant="light" title={installingUpdate ? "正在自动升级" : "新版本安装包已就绪"}>
              <Text size="xs">
                {updateDownloadState.message || "安装包已下载并通过 SHA-256 完整性校验，点击下方按钮即可安装更新。"}
              </Text>
            </Alert>
          )}

          {(updateDownloadState.status === "error" || updateDownloadState.status === "canceled") && updateDownloadState.message && (
            <Alert color={updateDownloadState.status === "error" ? "red" : "yellow"} variant="light">
              <Text size="xs">{updateDownloadState.message}</Text>
            </Alert>
          )}

          <Group justify="flex-end" gap="xs" mt="xs">
            {updateDownloadState.status === "downloading" || updateDownloadState.status === "checking" ? (
              <>
                <Button variant="subtle" color="gray" size="sm" onClick={() => setChangelogOpened(false)}>
                  后台下载
                </Button>
                <Button variant="light" color="red" size="sm" onClick={() => void cancelUpdateDownload()}>
                  取消下载
                </Button>
              </>
            ) : updateDownloadState.status === "downloaded" ? (
              <>
                {!installingUpdate && (
                  <Button variant="subtle" color="gray" size="sm" onClick={() => setChangelogOpened(false)}>
                    否，暂不升级
                  </Button>
                )}
                {!installingUpdate && updateDownloadState.downloadedPath && (
                  <Button
                    variant="light"
                    color="gray"
                    size="sm"
                    leftSection={<FolderSearch size={14} />}
                    onClick={() => void pdfTool.showItemInFolder(updateDownloadState.downloadedPath!)}
                  >
                    定位安装包
                  </Button>
                )}
                <Button
                  color="teal"
                  size="sm"
                  loading={installingUpdate}
                  leftSection={<Download size={14} />}
                  onClick={() => void installDownloadedUpdate()}
                >
                  {installingUpdate
                    ? "正在自动升级..."
                    : updateInfo?.targetKey?.startsWith("darwin")
                      ? "打开安装包镜像"
                      : "是，立即升级"}
                </Button>
              </>
            ) : updateInfo?.updateAvailable ? (
              <>
                <Button variant="subtle" color="gray" size="sm" onClick={() => setChangelogOpened(false)}>
                  否，暂不升级
                </Button>
                {updateInfo.downloadSupported ? (
                  <Button
                    color="teal"
                    size="sm"
                    leftSection={<DownloadCloud size={14} />}
                    onClick={() => void startUpdateDownload(true)}
                  >
                    {updateDownloadState.status === "error" ? "重试自动升级" : "是，立即升级"}
                  </Button>
                ) : (
                  <Button
                    color="teal"
                    variant="light"
                    size="sm"
                    leftSection={<ExternalLink size={14} />}
                    onClick={() => void openManualUpdateLink("https://gitcode.com/curtis110101010/pdf-guard-remover-released/releases")}
                  >
                    前往发行版页面下载
                  </Button>
                )}
              </>
            ) : (
              <Button variant="subtle" color="gray" size="sm" onClick={() => setChangelogOpened(false)}>
                关闭
              </Button>
            )}
          </Group>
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
          body: "watermark-color-picker-modal-body effect-preview-modal-body",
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
                  / {effectPreviewPageTotal || effectPreviewResult?.pageCount || effectPreviewOriginal?.pageCount || "-"}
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
                { label: "处理后效果", value: "effect" },
                { label: "原始文档", value: "original" },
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
          {selectedModes.includes("unlock") && (
            <Paper withBorder p="xs" radius="md" style={{ background: "rgba(255, 255, 255, 0.03)" }}>
              <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                <Checkbox
                  size="xs"
                  label="自动删除所有签名（不勾选则仅解锁）"
                  checked={deleteAllSignatures}
                  disabled={effectPreviewLoading}
                  onChange={(event) => {
                    const nextChecked = event.currentTarget.checked;
                    setDeleteAllSignatures(nextChecked);
                    if (effectPreviewFile) {
                      void loadEffectPreview(effectPreviewFile, effectPreviewPage, { deleteAllSignatures: nextChecked });
                    }
                  }}
                />
                <Text size="xs" c="dimmed">
                  {deleteAllSignatures ? "已开启：将彻底删除数字签名及其可见外观" : "当前仅解锁：保留签章外观并解除签名锁定"}
                </Text>
              </Group>
            </Paper>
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

          {selectedModes.includes("watermark") && (() => {
            const detectedTargetsCount = softWatermarkAnalysisTargets.filter((t) => t.detected).length;
            return (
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
                    ) : detectedTargetsCount > 0 ? (
                      <Badge size="xs" color="teal" variant="light">
                        已检测到 {detectedTargetsCount} 项疑似目标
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
                          void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                            softWatermarkCustomTargets: true,
                            removeTiledText,
                            removeBackgroundImages,
                            removeOcgLayers,
                            removeFooterImages,
                            removeWatermarkAnnots,
                            removeArtifacts: removeOcgLayers,
                          });
                        } else {
                          setRemoveTiledText(true);
                          setRemoveBackgroundImages(true);
                          setRemoveOcgLayers(true);
                          setRemoveFooterImages(true);
                          setRemoveWatermarkAnnots(true);
                          void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                            softWatermarkCustomTargets: false,
                            removeTiledText: true,
                            removeBackgroundImages: true,
                            removeOcgLayers: true,
                            removeFooterImages: true,
                            removeWatermarkAnnots: true,
                            removeArtifacts: true,
                          });
                        }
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
                    const currentSelected = currentTargetItemIds[key] ?? items.map((i) => i.id);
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
                    const currentSelected = currentTargetItemIds[key] ?? items.map((i) => i.id);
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
                    const currentSelected = currentTargetItemIds[key] ?? items.map((i) => i.id);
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
                              void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                                removeOcgLayers: false,
                                removeArtifacts: false,
                              });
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
                    const currentSelected = currentTargetItemIds[key] ?? items.map((i) => i.id);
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
                    const currentSelected = currentTargetItemIds[key] ?? items.map((i) => i.id);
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
                            {currentNonPrimarySelection.xrefs.length > 0
                              ? `已选去除 ${currentNonPrimarySelection.xrefs.length} 张 [点击修改]`
                              : "点击选择图片"}
                          </Button>
                        ) : null}
                      </Group>
                    );
                  })()}
                </Group>

                <Group gap={6} align="flex-end" mt={4}>
                  <TextInput
                    size="xs"
                    style={{ flex: 1 }}
                    label="自定义水印关键词（可选）"
                    placeholder="多个词用逗号分隔，输入后按回车或点击应用刷新预览"
                    value={softWatermarkKeywords}
                    onChange={(e) => setSoftWatermarkKeywords(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const kws = parseSoftWatermarkKeywords(e.currentTarget.value);
                        void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                          softWatermarkKeywords: kws,
                          forceReanalyze: true,
                        });
                      }
                    }}
                  />
                  <Button
                    size="xs"
                    variant="light"
                    color="cyan"
                    onClick={() => {
                      const kws = parseSoftWatermarkKeywords(softWatermarkKeywords);
                      void loadEffectPreview(effectPreviewFile, effectPreviewPage, {
                        softWatermarkKeywords: kws,
                        forceReanalyze: true,
                      });
                    }}
                  >
                    应用关键词
                  </Button>
                </Group>
              </Stack>
            </Paper>
            );
          })()}

          {selectedModes.includes("hardWatermark") && (() => {
            const currentSkipPages = effectPreviewFile ? (hardWatermarkSkipPagesByFile[effectPreviewFile] || []) : [];
            const currentOneBased = effectPreviewPage + 1;
            const isCurrentSkipped = currentSkipPages.includes(currentOneBased);
            const levelsDisabledInPreview = hardWatermarkColorMode === "manual" || (hardWatermarkAiEnabled && !hardWatermarkLevelsEnabled);
            return (
              <Paper withBorder p="xs" radius="md" style={{ background: "rgba(253, 126, 20, 0.06)", borderColor: "rgba(253, 126, 20, 0.25)" }}>
                <Stack gap={6}>
                  <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                    <Group gap={8} align="center" wrap="wrap">
                      <Text size="xs" fw={700} c="orange.3">跳过去硬水印页码：</Text>
                      <Button
                        size="compact-xs"
                        variant={isCurrentSkipped ? "filled" : "light"}
                        color={isCurrentSkipped ? "orange" : "gray"}
                        onClick={toggleCurrentEffectPreviewSkipPage}
                        disabled={effectPreviewLoading || !effectPreviewFile}
                      >
                        {isCurrentSkipped ? `已跳过第 ${currentOneBased} 页（点击恢复）` : `跳过当前页（第 ${currentOneBased} 页）`}
                      </Button>
                      <Group gap={6} align="center" wrap="nowrap">
                        <Text size="xs" c="dimmed">页码范围:</Text>
                        <TextInput
                          size="xs"
                          w={150}
                          placeholder="如 1, 3-5"
                          aria-label="跳过去硬水印的页码"
                          title="输入要跳过的 1 起始页码或范围（如 1, 3-5），回车确认"
                          value={hardWatermarkSkipInput}
                          onChange={(e) => setHardWatermarkSkipInput(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitHardWatermarkSkipInput();
                            }
                          }}
                          onBlur={commitHardWatermarkSkipInput}
                          disabled={effectPreviewLoading || !effectPreviewFile}
                        />
                      </Group>
                      {currentSkipPages.length > 0 && (
                        <Badge size="xs" color="orange" variant="light">
                          已跳过 {currentSkipPages.length} 页
                        </Badge>
                      )}
                    </Group>
                    <Group gap={6} align="center">
                      {files.length > 1 && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="orange"
                          onClick={applyCurrentSkipPagesToAllFiles}
                          disabled={effectPreviewLoading || !effectPreviewFile}
                        >
                          应用到全部文件
                        </Button>
                      )}
                      {currentSkipPages.length > 0 && (
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          color="red"
                          onClick={() => effectPreviewFile && updateSkipPagesForFile(effectPreviewFile, [], true)}
                          disabled={effectPreviewLoading}
                        >
                          清空跳过
                        </Button>
                      )}
                    </Group>
                  </Group>
                  <Group gap="md" align="center" wrap="wrap">
                    <Group gap={6} align="center">
                      <Text size="xs" fw={600}>色阶强度：</Text>
                      <SegmentedControl
                        size="xs"
                        value={hardWatermarkPreset}
                        disabled={effectPreviewLoading || levelsDisabledInPreview}
                        onChange={(val) => {
                          const nextPreset = val as HardWatermarkPreset;
                          setHardWatermarkPreset(nextPreset);
                          if (effectPreviewFile) {
                            void loadEffectPreview(effectPreviewFile, effectPreviewPage, { hardWatermarkPreset: nextPreset });
                          }
                        }}
                        data={[
                          { label: "保守", value: "light" },
                          { label: "标准", value: "standard" },
                          { label: "强力", value: "strong" },
                        ]}
                      />
                    </Group>
                    <Group gap={6} align="center">
                      <Text size="xs" fw={600}>底色填充：</Text>
                      <SegmentedControl
                        size="xs"
                        value={hardWatermarkBgFill}
                        disabled={effectPreviewLoading || (hardWatermarkAiEnabled && !hardWatermarkLevelsEnabled)}
                        onChange={(val) => {
                          const nextFill = val as HardWatermarkBgFill;
                          setHardWatermarkBgFill(nextFill);
                          if (effectPreviewFile) {
                            void loadEffectPreview(effectPreviewFile, effectPreviewPage, { hardWatermarkBgFill: nextFill });
                          }
                        }}
                        data={[
                          { label: "自适应纸底", value: "adaptive" },
                          { label: "纯白填充", value: "white" },
                        ]}
                      />
                    </Group>
                  </Group>
                </Stack>
              </Paper>
            );
          })()}

          <div ref={bindEffectPreviewContainer} className="effect-preview-container">
            {effectPreviewLoading ? (
              <Stack align="center" justify="center" py={80} gap="md">
                <DaisyLoader size={34} className="task-status-spinner" />
                <Text size="sm" c="dimmed">
                  正在生成最新效果预览...
                </Text>
              </Stack>
            ) : (
              <>
                {(effectPreviewTab === "effect" ? effectPreviewResult?.dataUrl : effectPreviewOriginal?.dataUrl) && (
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
                  style={{
                    display: (effectPreviewTab === "effect" ? effectPreviewResult?.dataUrl : effectPreviewOriginal?.dataUrl) ? "block" : "none",
                    width: `${((effectPreviewTab === "effect" ? effectPreviewResult?.width : effectPreviewOriginal?.width) || 0) * effectPreviewZoom / 100}px`,
                    height: `${((effectPreviewTab === "effect" ? effectPreviewResult?.height : effectPreviewOriginal?.height) || 0) * effectPreviewZoom / 100}px`,
                  }}
                >
                  <canvas ref={effectPreviewCanvasRef} className="watermark-preview-canvas" />
                </div>
              </>
            )}
          </div>

          <Group justify="space-between" align="center" pt="xs">
            <Stack gap={3}>
              <Text size="xs" c="yellow" fw={500}>
                提示：预览分辨率不是实际输出分辨率（实际输出文件为无损高清矢量/原图分辨率）。
              </Text>
              {selectedModes.includes("watermark") && (
                <Text size="xs" c="teal.3" fw={500}>
                  手动勾选使用说明：切换至【手动勾选目标】后可针对各类别单独开关；点击类别旁的【点击筛选】或【点击修改】可在弹窗中逐项勾选要去除的切片/图层/图片，未勾选的项目将完整保留，有效防止误删印章、徽标与正文。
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
                  提示：勾选要去除的项，点击【确定并应用】将即刻在预览中生效。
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
              提示：公章、签名与徽标请勿勾选，仅勾选水印图片。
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
        opened={brushCanvasOpened}
        onClose={() => setBrushCanvasOpened(false)}
        title={
          <Group gap="xs">
            <ThemeIcon size={24} radius="sm" color="violet" variant="light">
              <Paintbrush size={14} />
            </ThemeIcon>
            <Text fw={700} size="sm">
              手动涂抹水印部位 (硬水印AI修复清除)
            </Text>
            <Badge size="xs" color="violet" variant="light">
              自由涂抹 · 笔触可调 · 高倍放大
            </Badge>
          </Group>
        }
        size="min(1280px, calc(100vw - 32px))"
        centered
        classNames={{
          content: "brush-canvas-modal",
        }}
      >
        <Stack gap="sm">
          {/* 第一行主工具栏：文件切换、画笔/橡皮擦、笔触大小、范围、撤销/清空 */}
          <Group justify="space-between" align="center" wrap="wrap">
            <Group gap="xs" align="center">
              <Select
                label="预览文件"
                data={files.map((file) => ({ value: file, label: fileName(file) }))}
                value={brushFile || (files[0] || "")}
                onChange={changeBrushFile}
                allowDeselect={false}
                searchable
                size="xs"
                w={180}
              />
              <Group gap={4} align="flex-end" pb={2}>
                <ActionIcon
                  variant="light"
                  size="sm"
                  aria-label="上一页"
                  title="上一页"
                  disabled={previewLoading || brushPage <= 0}
                  onClick={() => changeBrushPage(brushPage - 1)}
                >
                  <ChevronLeft size={16} />
                </ActionIcon>
                <Group gap={4} wrap="nowrap">
                  <TextInput
                    aria-label="跳转页码"
                    title="输入页码后按回车跳转"
                    value={brushPageInput}
                    onChange={(e) => setBrushPageInput(e.currentTarget.value.replace(/\D/g, ""))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitBrushPageInput();
                      }
                    }}
                    onBlur={commitBrushPageInput}
                    disabled={previewLoading || !preview?.pageCount}
                    size="xs"
                    w={44}
                  />
                  <Text size="xs" c="dimmed">/ {preview?.pageCount || "-"}</Text>
                </Group>
                <ActionIcon
                  variant="light"
                  size="sm"
                  aria-label="下一页"
                  title="下一页"
                  disabled={previewLoading || !preview?.pageCount || brushPage >= preview.pageCount - 1}
                  onClick={() => changeBrushPage(brushPage + 1)}
                >
                  <ChevronRight size={16} />
                </ActionIcon>
              </Group>
            </Group>

            {/* 画笔工具与大小调节 */}
            <Group gap="sm" align="center">
              <SegmentedControl
                size="xs"
                value={brushTool}
                onChange={(val) => setBrushTool(val as "brush" | "rect" | "eraser")}
                data={[
                  { label: "画笔涂抹", value: "brush" },
                  { label: "矩形框选", value: "rect" },
                  { label: "橡皮擦", value: "eraser" },
                ]}
              />

              <Group gap={6} align="center">
                <Text size="xs" fw={600} style={{ whiteSpace: "nowrap" }}>
                  笔触: {brushSize}px
                </Text>
                <Slider
                  size="xs"
                  color="violet"
                  min={6}
                  max={80}
                  step={2}
                  value={brushSize}
                  onChange={setBrushSize}
                  w={110}
                />
              </Group>

              <SegmentedControl
                size="xs"
                value={hardWatermarkBrushScope}
                onChange={(val) => setHardWatermarkBrushScope(val as "currentPage" | "allPages")}
                data={[
                  { label: "应用到全部页", value: "allPages" },
                  { label: "仅当前页", value: "currentPage" },
                ]}
              />

              <Group gap={4}>
                {files.length > 1 && (
                  <Button
                    size="xs"
                    variant="light"
                    color="violet"
                    onClick={applyBrushStrokesToAllFiles}
                    disabled={!hardWatermarkBrushStrokes.some((s) => strokeMatchesFile(s, brushFile || files[0] || ""))}
                  >
                    应用到全部文件
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="light"
                  leftSection={<RotateCcw size={13} />}
                  onClick={undoBrushStroke}
                  disabled={!hardWatermarkBrushStrokes.some((s) => strokeMatchesFile(s, brushFile || files[0] || ""))}
                >
                  撤销
                </Button>
                <Button
                  size="xs"
                  variant="light"
                  color="red"
                  leftSection={<Trash2 size={13} />}
                  onClick={clearCurrentFileBrushStrokes}
                  disabled={!hardWatermarkBrushStrokes.some((s) => strokeMatchesFile(s, brushFile || files[0] || ""))}
                >
                  {files.length > 1 ? "清空本文件" : "清空"}
                </Button>
              </Group>
            </Group>
          </Group>

          {/* 第二行操作栏：修复预览按钮 + 缩放控制栏 */}
          <Group justify="space-between" align="center" wrap="wrap">
            <Group gap="sm" align="center">
              <Button
                size="xs"
                variant="filled"
                color="violet"
                leftSection={<Sparkles size={14} />}
                onClick={generateBrushPreview}
                loading={brushPreviewLoading}
              >
                生成当前页 AI 修复预览
              </Button>

              {brushPreviewResult && (
                <SegmentedControl
                  size="xs"
                  value={brushViewTab}
                  onChange={(v) => {
                    setBrushCompareOriginal(false);
                    setBrushViewTab(v as "canvas" | "preview");
                  }}
                  data={[
                    { label: "手动涂抹画板", value: "canvas" },
                    { label: "AI 修复效果预览", value: "preview" },
                  ]}
                />
              )}
              {brushPreviewResult && brushViewTab === "preview" && (
                <Button
                  size="xs"
                  variant={brushCompareOriginal ? "filled" : "light"}
                  color={brushCompareOriginal ? "orange" : "gray"}
                  onPointerDown={() => setBrushCompareOriginal(true)}
                  onPointerUp={() => setBrushCompareOriginal(false)}
                  onPointerLeave={() => setBrushCompareOriginal(false)}
                  onPointerCancel={() => setBrushCompareOriginal(false)}
                >
                  {brushCompareOriginal ? "正在显示原图" : "按住对比原图"}
                </Button>
              )}
              {(brushPreviewResult?.info || brushPreviewResult?.message) && brushViewTab === "preview" && (
                <Text size="xs" c="teal.4">
                  {brushPreviewResult.info || brushPreviewResult.message}
                </Text>
              )}
            </Group>

            {/* 缩放工具栏 */}
            <Group gap={6} align="center" className="preview-zoom-toolbar">
              <Tooltip label="缩小（Ctrl + 滚轮）">
                <ActionIcon
                  variant="light"
                  size="sm"
                  aria-label="缩小预览"
                  disabled={brushZoom <= COLOR_PICKER_MIN_ZOOM}
                  onClick={() => setBrushZoom((z) => clampColorPickerZoom(z - COLOR_PICKER_ZOOM_STEP))}
                >
                  <ZoomOut size={15} />
                </ActionIcon>
              </Tooltip>

              <Text size="xs" fw={700} style={{ minWidth: 42, textAlign: "center" }}>
                {Math.round(brushZoom)}%
              </Text>

              <Tooltip label="放大（Ctrl + 滚轮）">
                <ActionIcon
                  variant="light"
                  size="sm"
                  aria-label="放大预览"
                  disabled={brushZoom >= COLOR_PICKER_MAX_ZOOM}
                  onClick={() => setBrushZoom((z) => clampColorPickerZoom(z + COLOR_PICKER_ZOOM_STEP))}
                >
                  <ZoomIn size={15} />
                </ActionIcon>
              </Tooltip>

              <Tooltip label="原始尺寸 (100%)">
                <ActionIcon
                  variant="subtle"
                  size="sm"
                  color="gray"
                  aria-label="原始尺寸"
                  onClick={() => setBrushZoom(100)}
                >
                  <Scan size={15} />
                </ActionIcon>
              </Tooltip>

              <Tooltip label="适应窗口">
                <ActionIcon
                  variant="subtle"
                  size="sm"
                  color="gray"
                  aria-label="适应窗口"
                  onClick={() => setBrushZoom(brushFitZoom)}
                >
                  <Maximize2 size={15} />
                </ActionIcon>
              </Tooltip>

              <SegmentedControl
                size="xs"
                value={
                  [Math.round(brushFitZoom), 100, 150, 200].includes(Math.round(brushZoom))
                    ? String(Math.round(brushZoom))
                    : ""
                }
                onChange={(val) => {
                  if (val) setBrushZoom(Number(val));
                }}
                data={[
                  { label: "适应", value: String(Math.round(brushFitZoom)) },
                  { label: "100%", value: "100" },
                  { label: "150%", value: "150" },
                  { label: "200%", value: "200" },
                ]}
              />
            </Group>
          </Group>

          {/* 画板 / 效果展示区 */}
          {brushViewTab === "canvas" ? (
            <div className="brush-preview" ref={bindBrushContainer} onScroll={() => scheduleBrushHdPreview()}>
              {previewLoading && (
                <Stack align="center" gap="xs">
                  <Loader size="md" color="violet" />
                  <Text size="sm" c="dimmed">正在渲染 PDF 页面...</Text>
                </Stack>
              )}
              {previewError && <Alert color="red">{previewError}</Alert>}
              <div
                ref={brushPageRef}
                className="brush-preview-page"
                hidden={previewLoading || !preview?.dataUrl}
                style={{
                  width: `${((preview?.width || 0) * brushZoom) / 100}px`,
                  height: `${((preview?.height || 0) * brushZoom) / 100}px`,
                }}
              >
                <canvas ref={brushBaseCanvasRef} className="brush-base-canvas" />
                {brushHdTile?.dataUrl && brushHdTile.clip && (
                  <img
                    src={brushHdTile.dataUrl}
                    alt=""
                    className="brush-preview-hd-tile"
                    style={{
                      left: `${brushHdTile.clip.x0 * 100}%`,
                      top: `${brushHdTile.clip.y0 * 100}%`,
                      width: `${(brushHdTile.clip.x1 - brushHdTile.clip.x0) * 100}%`,
                      height: `${(brushHdTile.clip.y1 - brushHdTile.clip.y0) * 100}%`,
                    }}
                  />
                )}
                <canvas
                  ref={brushOverlayCanvasRef}
                  className="brush-overlay-canvas"
                  style={{ cursor: isSpacePressed ? "grab" : "crosshair" }}
                  onPointerDown={handleBrushPointerDown}
                  onPointerMove={handleBrushPointerMove}
                  onPointerUp={handleBrushPointerUp}
                  onPointerLeave={() => {
                    handleBrushPointerUp();
                    setBrushCursorPos((p) => ({ ...p, visible: false }));
                  }}
                  onPointerEnter={() => setBrushCursorPos((p) => ({ ...p, visible: true }))}
                />
                {brushRectDraft && (
                  <div className="brush-rect-draft" style={rangeBoxStyle(brushRectDraft)} />
                )}
                {brushCursorPos.visible && !isSpacePressed && brushTool !== "rect" && (
                  <div
                    className={`brush-cursor-indicator ${brushTool === "eraser" ? "eraser" : ""}`}
                    style={{
                      left: brushCursorPos.x,
                      top: brushCursorPos.y,
                      width: Math.max(6, (brushSize * (((preview?.width || 800) * brushZoom / 100) / 800))),
                      height: Math.max(6, (brushSize * (((preview?.width || 800) * brushZoom / 100) / 800))),
                    }}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="brush-preview" ref={bindBrushContainer}>
              {(brushCompareOriginal ? preview?.dataUrl : brushPreviewResult?.dataUrl) ? (
                <div
                  className="brush-preview-page"
                  style={{
                    width: `${((preview?.width || 0) * brushZoom) / 100}px`,
                    height: `${((preview?.height || 0) * brushZoom) / 100}px`,
                  }}
                >
                  <img
                    src={(brushCompareOriginal ? preview?.dataUrl : brushPreviewResult?.dataUrl)!}
                    alt={brushCompareOriginal ? "原始页面" : "AI 修复效果"}
                    style={{ width: "100%", height: "100%", display: "block" }}
                  />
                </div>
              ) : (
                <Text size="sm" c="dimmed">暂无预览</Text>
              )}
            </div>
          )}

          {/* 底部说明与操作 */}
          <Group justify="space-between" align="center" pt={4}>
            <Text size="xs" c="dimmed">
              提示：支持 Ctrl + 滚轮放大（放大后自动加载高清细节）、按住空格键/鼠标中键拖拽画面；支持 Shift 画直线、Ctrl+Z 撤销、[ / ] 调粗细、B/R/E 切换工具。
            </Text>
            <Group gap="xs">
              <Button
                variant="light"
                color="gray"
                size="xs"
                onClick={() => setBrushCanvasOpened(false)}
              >
                完成涂抹并关闭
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
                      {trialRemaining > 0 ? "体验 1 次试用导出或登录激活" : "登录账号并兑换卡密批量导出"}
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed">
                    {trialRemaining > 0 ? (
                      <>
                        在效果预览窗口或任务列表中确认去除效果满意后，可点击【导出此 PDF 文件】体验 <strong>1 次免费试用导出</strong>；若需继续批量处理，可点击右上角登录账号并兑换卡密激活。
                      </>
                    ) : (
                      <>
                        在效果预览窗口中确认去除效果满意后，若需导出处理后的文件或进行批量处理，可点击右上角登录账号并兑换卡密激活。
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
              leftSection={<KeyRound size={14} strokeWidth={1.75} />}
              onClick={() => {
                setTrialGuideOpened(false);
                setActivationOpened(true);
              }}
            >
              登录账号 / 兑换卡密激活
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
      <PasswordRecoveryModal
        opened={recoverOpened}
        onClose={() => {
          setRecoverOpened(false);
          setRecoverFromPasswordPrompt(false);
          setRecoverInitialFile("");
        }}
        files={files}
        externalBusy={busy && !recoverFromPasswordPrompt}
        isActivated={isActivated}
        initialFile={recoverInitialFile}
        onPasswordFound={(file, password) => {
          const nextPasswords = { ...sourcePasswordsRef.current, [file]: password };
          sourcePasswordsRef.current = nextPasswords;
          setSourcePasswords(nextPasswords);
          showImportFeedback(
            recoverFromPasswordPrompt
              ? `已找回 ${fileName(file)} 的打开密码并自动填入，请重新点击「开始处理」`
              : `已找回 ${fileName(file)} 的打开密码并自动填入，可直接开始处理`,
            "success",
          );
        }}
      />
      <AppShell header={{ height: 64 }} padding="sm">
        <AppShell.Header className="app-header">
          <Group h="100%" px="lg" justify="space-between">
            <div>
              <Group gap={8} align="center">
                <Title order={3}>{appInfo.name || "PDF Guard Remover"}</Title>
                  {appInfo.version && (
                    <Badge
                      size="sm"
                      variant="light"
                      color="gray"
                      style={{ cursor: "pointer" }}
                      title="点击查看更新日志"
                      onClick={() => {
                        setChangelogOpened(true);
                        void pdfTool
                          .getUpdateMetadata(true)
                          .then((response) => {
                            if (response.ok) {
                              setUpdateInfo(response);
                            }
                          })
                          .catch(() => undefined);
                      }}
                    >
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
                <Badge
                  size="sm"
                  variant="light"
                  color={updateCheckResult.color}
                  style={updateCheckResult.color === "teal" ? { cursor: "pointer" } : undefined}
                  title={updateCheckResult.color === "teal" ? "点击查看更新详情" : undefined}
                  onClick={updateCheckResult.color === "teal" ? () => setChangelogOpened(true) : undefined}
                >
                  {updateCheckResult.message}
                </Badge>
              )}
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
                variant="light"
                color="cyan"
                leftSection={<KeyRound size={14} />}
                onClick={() => {
                  setRecoverInitialFile("");
                  setRecoverFromPasswordPrompt(false);
                  setRecoverOpened(true);
                }}
              >
                找回打开密码
              </Button>
              <Button
                size="xs"
                variant="subtle"
                color={
                  isBlacklisted
                    ? "red"
                    : activationState?.networkVerificationRequired
                      ? "orange"
                      : !activationState?.activated
                        ? "yellow"
                        : "gray"
                }
                leftSection={
                  activationState?.activated && !isBlacklisted ? (
                    <ShieldCheck size={14} strokeWidth={1.75} className="rainbow-icon" />
                  ) : (
                    <KeyRound size={14} strokeWidth={1.75} />
                  )
                }
                onClick={() => setActivationOpened(true)}
                disabled={isBlacklisted}
                className={
                  activationState?.activated && !isBlacklisted
                    ? "header-activation-btn rainbow-active-button"
                    : "header-activation-btn"
                }
                title={isBlacklisted ? "当前设备已被封禁" : "点击管理账号与激活状态"}
              >
                {!activationState
                  ? "读取中..."
                  : isBlacklisted
                    ? "设备已封禁"
                    : activationState.activated
                      ? (
                          <span className="rainbow-text">
                            {activationState.authMode === "legacy_offline"
                              ? "离线永久激活"
                              : activationState.authMode === "cloud"
                                ? "尊贵SVIP"
                                : activationState.permanent
                                  ? "永久会员"
                                  : "已激活"}
                          </span>
                        )
                      : activationState.loggedIn
                        ? activationState.networkVerificationRequired
                          ? "连接受限 · 点击重试"
                          : "未激活 · 兑换卡密"
                        : trialRemaining > 0
                          ? `试用剩余 ${trialRemaining} 次 · 登录/激活`
                          : "未激活 · 登录/激活"}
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
            {sessionNotice && (
              <Alert
                color="orange"
                variant="light"
                mb="md"
                withCloseButton
                onClose={() => setSessionNotice(null)}
                icon={<AlertCircle size={18} strokeWidth={1.75} />}
                title={
                  sessionNotice.type === "SESSION_KICKED"
                    ? "账号已在其他设备登录"
                    : sessionNotice.type === "USER_BANNED"
                      ? "账号状态受限"
                      : "登录状态已失效"
                }
              >
                <Group justify="space-between" align="center" gap="sm" wrap="wrap">
                  <Text size="sm">{sessionNotice.message}</Text>
                  <Button
                    size="xs"
                    variant="light"
                    color="orange"
                    onClick={() => setActivationOpened(true)}
                  >
                    重新登录
                  </Button>
                </Group>
              </Alert>
            )}
            {updateInfo?.updateAvailable && !updateBannerDismissed && (
              <Alert
                color="teal"
                variant="light"
                mb="md"
                withCloseButton={updateDownloadState.status !== "downloading" && updateDownloadState.status !== "checking"}
                onClose={() => setUpdateBannerDismissed(true)}
                icon={<DownloadCloud size={18} />}
              >
                <Group justify="space-between" align="center" gap="sm" wrap="wrap">
                  <div>
                    <Text size="sm" fw={600}>
                      发现新版本 v{updateInfo.version}（当前 v{appInfo.version || "0.3.0"}）
                    </Text>
                    <Text size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {updateDownloadState.status === "downloading"
                        ? `正在下载更新：${updateDownloadState.percent}%（${formatMegabytes(updateDownloadState.downloadedBytes)} / ${formatMegabytes(updateDownloadState.totalBytes)}）`
                        : updateDownloadState.status === "downloaded"
                          ? "安装包已下载并校验完成，可直接安装更新。"
                          : updateInfo.releaseNotes?.[0] || "点击「立即升级」自动下载并完成安装更新。"}
                    </Text>
                  </div>
                  <Group gap="xs">
                    <Button size="xs" variant="subtle" color="teal" onClick={() => setChangelogOpened(true)}>
                      {updateDownloadState.status === "downloading" ? "查看下载进度" : "查看更新内容"}
                    </Button>
                    {updateDownloadState.status === "downloaded" ? (
                      <Button
                        size="xs"
                        color="teal"
                        loading={installingUpdate}
                        onClick={() => void installDownloadedUpdate()}
                      >
                        {installingUpdate
                          ? "正在自动升级..."
                          : updateInfo.targetKey?.startsWith("darwin")
                            ? "打开安装包镜像"
                            : "立即升级并重启"}
                      </Button>
                    ) : updateDownloadState.status !== "downloading" && updateDownloadState.status !== "checking" ? (
                      updateInfo.downloadSupported ? (
                        <Button size="xs" color="teal" onClick={() => void startUpdateDownload(true)}>
                          立即升级
                        </Button>
                      ) : (
                        <Button
                          size="xs"
                          color="teal"
                          onClick={() => void openManualUpdateLink("https://gitcode.com/curtis110101010/pdf-guard-remover-released/releases")}
                        >
                          前往下载
                        </Button>
                      )
                    ) : null}
                  </Group>
                </Group>
              </Alert>
            )}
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
                            支持无损移除文档编辑与打印限制、数字签名签章及图章锁定，默认保留签章外观并恢复完整编辑权限。
                          </Text>
                          <Checkbox
                            label="自动将 Screen 注释及电子图章转换为普通图片"
                            description="自动识别文档中的 Screen 多媒体注释以及 Stamp 电子印章/图章注释，将其以印刷级高清带透明通道图像直接嵌入页面底层，彻底解除注释锁定，以便在 Adobe Acrobat 等编辑模式下直接点选、拖动、缩放与另存导出。"
                            checked={convertScreenAnnotations}
                            onChange={(event) => setConvertScreenAnnotations(event.currentTarget.checked)}
                          />
                          <Checkbox
                            label="自动删除所有签名（不勾选则仅解锁）"
                            description="勾选后将彻底删除文档中的所有数字签名及可见签章外观；不勾选时仅解除权限与数字签名锁定，保留原有签章外观。"
                            checked={deleteAllSignatures}
                            onChange={(event) => setDeleteAllSignatures(event.currentTarget.checked)}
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
                              }}
                            />
                          </SimpleGrid>

                          <TextInput
                            size="xs"
                            label="自定义水印关键词（可选）"
                            description="按指定文字精准移除文本水印、OCR 残留、图章批注与对应图层，多个词用逗号分隔"
                            placeholder="例如：内部资料, 仅供审阅, CONFIDENTIAL"
                            value={softWatermarkKeywords}
                            onChange={(e) => setSoftWatermarkKeywords(e.currentTarget.value)}
                          />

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

                    {selectedModes.includes("hardWatermark") && (() => {
                      const isLevelsDisabledByAiOnly = hardWatermarkAiEnabled && !hardWatermarkLevelsEnabled;
                      const configuredEntries = Object.entries(hardWatermarkSkipPagesByFile).filter(([, pages]) => pages.length > 0);
                      return (
                      <Paper className="feature-setting-card">
                        <Stack gap={10}>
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

                          {configuredEntries.length > 0 && (
                            <Paper p="xs" radius="xs" withBorder style={{ background: "rgba(253, 126, 20, 0.06)", borderColor: "rgba(253, 126, 20, 0.28)" }}>
                              <Group justify="space-between" align="center" gap="xs">
                                <Stack gap={2}>
                                  <Text size="xs" fw={600} c="orange.3">
                                    已设置跳过处理页码（{configuredEntries.length} 个文件）
                                  </Text>
                                  <Text size="xs" c="dimmed">
                                    {configuredEntries.slice(0, 2).map(([f, pages]) => `${fileName(f)}: 第 ${formatSkipPagesList(pages)} 页`).join("；")}
                                    {configuredEntries.length > 2 ? ` 等 ${configuredEntries.length} 个文件` : ""}
                                  </Text>
                                </Stack>
                                <Group gap={4}>
                                  <Button
                                    size="compact-xs"
                                    variant="light"
                                    color="orange"
                                    onClick={openEffectPreview}
                                    disabled={!files.length}
                                  >
                                    预览修改
                                  </Button>
                                  <Button
                                    size="compact-xs"
                                    variant="subtle"
                                    color="red"
                                    onClick={() => setHardWatermarkSkipPagesByFile({})}
                                  >
                                    清空
                                  </Button>
                                </Group>
                              </Group>
                            </Paper>
                          )}

                          {/* 水印识别方式 */}
                          <Stack gap={8}>
                            <Group justify="space-between" align="center">
                              <Text size="sm" fw={600}>水印识别方式</Text>
                              {hardWatermarkAiEnabled && (
                                <Badge size="xs" color={hardWatermarkLevelsEnabled ? "teal" : "gray"} variant="light">
                                  {hardWatermarkLevelsEnabled ? "与 AI 并用中" : "仅使用 AI 修复"}
                                </Badge>
                              )}
                            </Group>
                            <SegmentedControl
                              fullWidth
                              value={hardWatermarkColorMode}
                              onChange={(value) => setHardWatermarkColorMode(value as HardWatermarkColorMode)}
                              disabled={isLevelsDisabledByAiOnly}
                              data={[
                                {
                                  label: segmentedTooltipLabel("自动（浅灰水印）", "自动识别白底黑字文档中的浅灰色水印，无需手动框选。"),
                                  value: "auto",
                                },
                                {
                                  label: segmentedTooltipLabel("手动框选（彩色/通用）", "在页面中框选水印区域提取精确色阶，适合彩色水印、非标准底色或自动去灰不彻底的文档。"),
                                  value: "manual",
                                },
                              ]}
                            />
                            {isLevelsDisabledByAiOnly && (
                              <Text size="xs" c="dimmed">
                                当前为仅 AI 修复模式，色阶识别与纸张底色填充已暂停；如需联合生效，请在下方开启「与色阶差去除模式并用」。
                              </Text>
                            )}

                            {hardWatermarkColorMode === "auto" ? (
                              <Stack gap={6}>
                                <Text size="xs" c="dimmed">
                                  仅适用于白底黑字、灰色水印文档；若为彩色水印或清理不净，请切换右侧「手动框选」。
                                </Text>
                                <Stack gap={4}>
                                  <Text size="xs" fw={600} c="dimmed">去灰强度</Text>
                                  <SegmentedControl
                                    fullWidth
                                    value={hardWatermarkPreset}
                                    onChange={(value) => setHardWatermarkPreset(value as HardWatermarkPreset)}
                                    disabled={isLevelsDisabledByAiOnly}
                                    data={[
                                      {
                                        label: segmentedTooltipLabel("保守", "只清理更浅、更接近中性的灰色像素，误伤风险较低，适合包含浅灰正文或底纹的文档。"),
                                        value: "light",
                                      },
                                      {
                                        label: segmentedTooltipLabel("标准", "扩大浅灰色识别范围，适合大多数普通浅灰硬水印。"),
                                        value: "standard",
                                      },
                                      {
                                        label: segmentedTooltipLabel("强力", "进一步扩大偏深灰色识别范围，适合较深的灰色水印（注意预览检查正文）。"),
                                        value: "strong",
                                      },
                                    ]}
                                  />
                                </Stack>
                                {pickedWatermarkColors.length > 0 && (
                                  <Text size="xs" c="dimmed">
                                    已保留 <span className="hard-watermark-meta-num">{pickedWatermarkColors.length}</span> 个手动分析色阶缓存，切回「手动框选」即可继续使用。
                                  </Text>
                                )}
                              </Stack>
                            ) : (
                              <Stack gap={6}>
                                <Text size="xs" c="dimmed">
                                  适用于彩色水印、任意单色水印，或自动去灰效果不理想的文档。
                                </Text>
                                <Button
                                  variant="light"
                                  color="teal"
                                  leftSection={<Pipette size={16} />}
                                  onClick={openColorPicker}
                                  disabled={!files.length || isLevelsDisabledByAiOnly}
                                  fullWidth
                                >
                                  {pickedWatermarkColors.length ? `调整框选色阶（已提取 ${pickedWatermarkColors.length} 个）` : "框选水印并分析色阶"}
                                </Button>
                                {pickedWatermarkColors.length > 0 ? (
                                  <div className="hard-watermark-swatch-row">
                                    <div className="hard-watermark-swatch-list">
                                      {pickedWatermarkColors.map((color, index) => (
                                        <Tooltip
                                          key={`${color.hex}-${index}`}
                                          label={`${color.hex} · RGB(${color.r}, ${color.g}, ${color.b})${color.isDark ? " · 偏深黑，注意检查是否为正文" : ""}`}
                                          withArrow
                                        >
                                          <span
                                            className={`hard-watermark-swatch${color.isDark ? " dark-warning" : ""}`}
                                            style={{ backgroundColor: color.hex }}
                                            aria-label={`色阶 ${color.hex}`}
                                          />
                                        </Tooltip>
                                      ))}
                                      <Text size="xs" c="dimmed" className="hard-watermark-meta-num">
                                        容差 {pickedColorTolerance}
                                      </Text>
                                    </div>
                                    <Button
                                      variant="subtle"
                                      size="compact-xs"
                                      color="red"
                                      onClick={clearAnalyzedColors}
                                      disabled={isLevelsDisabledByAiOnly}
                                    >
                                      清空色阶
                                    </Button>
                                  </div>
                                ) : !isLevelsDisabledByAiOnly && (
                                  files.length > 0 ? (
                                    <Text size="xs" c="orange.3">
                                      尚未提取水印色阶，请点击上方按钮在页面中框选水印区域。
                                    </Text>
                                  ) : (
                                    <Text size="xs" c="dimmed">
                                      请先导入 PDF 文件，再框选水印区域分析色阶。
                                    </Text>
                                  )
                                )}
                              </Stack>
                            )}
                          </Stack>

                          <Divider my={2} />

                          {/* 通用与输出设置 */}
                          <Stack gap={8}>
                            <Stack gap={6}>
                              <Text size="sm" fw={600}>纸张底色填充</Text>
                              <SegmentedControl
                                fullWidth
                                value={hardWatermarkBgFill}
                                onChange={(value) => setHardWatermarkBgFill(value as HardWatermarkBgFill)}
                                disabled={isLevelsDisabledByAiOnly}
                                data={[
                                  {
                                    label: segmentedTooltipLabel("自适应纸底", "自动采样当前页真实纸张底色填充，避免泛黄或灰底扫描件出现纯白补丁。"),
                                    value: "adaptive",
                                  },
                                  {
                                    label: segmentedTooltipLabel("纯白填充", "统一使用纯白 RGB(255,255,255) 擦除水印，适合纯白底电子文档。"),
                                    value: "white",
                                  },
                                ]}
                              />
                            </Stack>
                            <Stack gap={6}>
                              <Text size="sm" fw={600}>清晰度选择</Text>
                              <SegmentedControl
                                fullWidth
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
                              <Text size="sm" fw={600}>导出体积压缩</Text>
                              <SegmentedControl
                                fullWidth
                                value={hardWatermarkOutputFormat}
                                onChange={(value) => setHardWatermarkOutputFormat(value as HardWatermarkOutputFormat)}
                                data={[
                                  {
                                    label: segmentedTooltipLabel("智能压缩", "扫描图片页使用高质量 JPEG 控体积，纯黑白锐利文字页自动使用无损 PNG。"),
                                    value: "auto",
                                  },
                                  {
                                    label: segmentedTooltipLabel("高清紧凑", "统一采用高质量 JPEG 90 压缩，显著减小多页扫描件输出体积。"),
                                    value: "jpeg",
                                  },
                                  {
                                    label: segmentedTooltipLabel("无损原图", "全部页面使用无损 PNG 封装，清晰度最高但输出文件体积较大。"),
                                    value: "png",
                                  },
                                ]}
                              />
                            </Stack>
                          </Stack>

                          <Divider my={2} />

                          {/* 硬水印AI修复清除 */}
                          <Stack gap={8}>
                            <Group justify="space-between" align="center">
                              <Group gap={6} align="center">
                                <ThemeIcon size={20} radius="xs" color="violet" variant="light">
                                  <Sparkles size={12} />
                                </ThemeIcon>
                                <Text size="xs" fw={700} c="violet.4">
                                  硬水印AI修复清除
                                </Text>
                                <Tooltip
                                  label="只适用于水印不与文字重叠的情况，通过下方手动涂抹水印位置定点清除，无法自动识别处理。"
                                  withArrow
                                  multiline
                                  w={260}
                                  position="top"
                                >
                                  <span style={{ display: "inline-flex", alignItems: "center", cursor: "help" }}>
                                    <AlertCircle size={14} style={{ opacity: 0.65, color: "var(--mantine-color-dimmed)" }} />
                                  </span>
                                </Tooltip>
                              </Group>
                              <Switch
                                size="xs"
                                color="violet"
                                disabled={!isAiSupported}
                                checked={isAiSupported && hardWatermarkAiEnabled}
                                onChange={(event) => setHardWatermarkAiEnabled(event.currentTarget.checked)}
                                label={!isAiSupported ? "需 64 位系统" : (hardWatermarkAiEnabled ? "已开启" : "按需开启")}
                              />
                            </Group>

                            {!isAiSupported && (
                              <Alert color="orange" variant="light" py={6}>
                                {lamaModelInfo?.unsupportedReason || "当前为 32 位版本，硬水印 AI 修复清除仅支持 64 位系统。请使用上方的色阶差自动选择或框选色阶模式，或在 64 位电脑上使用 64 位安装包。"}
                              </Alert>
                            )}

                            {isAiSupported && hardWatermarkAiEnabled && (
                              <Stack gap={8} className="lama-ai-setting-panel">
                                {/* 模型就绪/下载卡片 */}
                                {lamaModelInfo?.exists ? (
                                  <Paper p="xs" radius="xs" withBorder className="lama-model-status-card ready">
                                    <Group justify="space-between" align="center">
                                      <Group gap={6}>
                                        <Badge size="xs" color="teal" variant="filled">
                                          模型已就绪
                                        </Badge>
                                        <Text size="xs" fw={600}>
                                          {lamaModelInfo.filename} ({Math.round(lamaModelInfo.size / 1024 / 1024)} MB)
                                        </Text>
                                      </Group>
                                      <Group gap={6}>
                                        <Button
                                          variant="subtle"
                                          size="compact-xs"
                                          color="gray"
                                          onClick={async () => {
                                            const selected = await pdfTool.selectLamaModelFile?.();
                                            if (selected) {
                                              const info = await pdfTool.getLamaModelInfo?.(selected);
                                              if (info && info.exists) {
                                                setCustomLamaModelPath(selected);
                                                setLamaModelInfo(info);
                                                showImportFeedback("本地模型已更换！", "success");
                                              }
                                            }
                                          }}
                                        >
                                          更换
                                        </Button>
                                        <Button
                                          variant="light"
                                          size="compact-xs"
                                          color="red"
                                          loading={lamaUninstalling}
                                          onClick={handleUninstallLamaModel}
                                        >
                                          卸载模型
                                        </Button>
                                      </Group>
                                    </Group>
                                  </Paper>
                                ) : (
                                  <Paper p="xs" radius="xs" withBorder className="lama-model-status-card missing">
                                    <Stack gap={6}>
                                      <Group justify="space-between" align="center">
                                        <Badge size="xs" color="orange" variant="light">
                                          未检测到模型
                                        </Badge>
                                        <Text size="xs" c="dimmed">
                                          首次使用需 LaMa 模型 (~198MB)
                                        </Text>
                                      </Group>
                                      {lamaDownloading && lamaDownloadProgress ? (
                                        <Stack gap={4}>
                                          <Group justify="space-between" align="center">
                                            <Text size="xs" c="violet.4" fw={600}>
                                              正在高速下载模型...
                                            </Text>
                                            <Group gap="xs">
                                              <Text size="xs" c="dimmed">
                                                {(lamaDownloadProgress.downloadedBytes / 1024 / 1024).toFixed(1)} / {(lamaDownloadProgress.totalBytes / 1024 / 1024).toFixed(1)} MB ({lamaDownloadProgress.percent}%)
                                              </Text>
                                              <Button
                                                size="compact-xs"
                                                variant="subtle"
                                                color="red"
                                                onClick={() => void pdfTool.cancelLamaDownload?.()}
                                              >
                                                取消下载
                                              </Button>
                                            </Group>
                                          </Group>
                                          <Progress value={lamaDownloadProgress.percent} animated size="sm" color="violet" />
                                          {lamaDownloadProgress.speedMBs && (
                                            <Text size="xs" c="dimmed">
                                              速度：{lamaDownloadProgress.speedMBs.toFixed(1)} MB/s
                                            </Text>
                                          )}
                                        </Stack>
                                      ) : (
                                        <Group gap="xs">
                                          <Button
                                            size="xs"
                                            variant="filled"
                                            color="violet"
                                            onClick={async () => {
                                              setLamaDownloading(true);
                                              setLamaDownloadProgress({ status: "downloading", percent: 0, downloadedBytes: 0, totalBytes: 208044816 });
                                              const res = await pdfTool.downloadLamaModel?.();
                                              if (res?.ok) {
                                                const info = await pdfTool.getLamaModelInfo?.(res.path);
                                                if (info) setLamaModelInfo(info);
                                                showImportFeedback("LaMa 模型下载成功并已就绪！", "success");
                                              } else if (!res?.canceled) {
                                                showImportFeedback(`下载失败：${res?.error || "请检查网络或加载本地模型"}`, "warning");
                                              }
                                              setLamaDownloading(false);
                                            }}
                                          >
                                            下载模型 (~198MB)
                                          </Button>
                                          <Button
                                            size="xs"
                                            variant="light"
                                            color="gray"
                                            onClick={async () => {
                                              const selected = await pdfTool.selectLamaModelFile?.();
                                              if (selected) {
                                                const info = await pdfTool.getLamaModelInfo?.(selected);
                                                if (info && info.exists) {
                                                  setCustomLamaModelPath(selected);
                                                  setLamaModelInfo(info);
                                                  showImportFeedback("本地模型加载成功！", "success");
                                                } else {
                                                  showImportFeedback("所选文件无效或小于 50MB", "warning");
                                                }
                                              }
                                            }}
                                          >
                                            加载本地模型
                                          </Button>
                                        </Group>
                                      )}
                                    </Stack>
                                  </Paper>
                                )}

                                {/* 与色阶差并用开关 */}
                                <Switch
                                  size="xs"
                                  color="teal"
                                  checked={hardWatermarkLevelsEnabled}
                                  onChange={(e) => setHardWatermarkLevelsEnabled(e.currentTarget.checked)}
                                  label="与色阶差去除模式并用"
                                  description="开启后与传统色阶差擦除联合生效；默认不开启，仅基于画板涂抹的高光区域触发 LaMa AI 重构"
                                />

                                <Switch
                                  size="xs"
                                  color="violet"
                                  checked={hardWatermarkProtectDarkText}
                                  onChange={(e) => setHardWatermarkProtectDarkText(e.currentTarget.checked)}
                                  label="涂抹区保护深黑正文"
                                  description="开启后自动扣除涂抹范围内的深黑色正文像素，降低误伤字迹风险"
                                />

                                {/* 手动涂抹画板入口 */}
                                <Stack gap={6}>
                                  <Button
                                    variant="light"
                                    color="violet"
                                    leftSection={<Paintbrush size={16} />}
                                    onClick={openBrushCanvas}
                                    disabled={!files.length}
                                    fullWidth
                                  >
                                    {hardWatermarkBrushStrokes.length > 0
                                      ? `涂抹画板 (已涂抹 ${hardWatermarkBrushStrokes.length} 处 · ${hardWatermarkBrushScope === "allPages" ? "全文档" : "当前页"})`
                                      : "打开手动涂抹画板 (涂抹指定水印)"}
                                  </Button>
                                  {hardWatermarkBrushStrokes.length > 0 ? (
                                    <Group justify="space-between" align="center">
                                      <Text size="xs" c="dimmed">
                                        范围：{hardWatermarkBrushScope === "allPages" ? "应用于所有页面" : "仅涂抹当前页"}
                                      </Text>
                                      <Button
                                        variant="subtle"
                                        size="compact-xs"
                                        color="red"
                                        onClick={() => setHardWatermarkBrushStrokes([])}
                                      >
                                        清空涂抹标记
                                      </Button>
                                    </Group>
                                  ) : (
                                    <Text size="xs" c="dimmed">
                                      提示：点击上方按钮在画板中用画笔或矩形框自由标记水印部位（笔触粗细可调，支持放大精确涂抹）。
                                    </Text>
                                  )}
                                </Stack>
                              </Stack>
                            )}
                          </Stack>
                        </Stack>
                      </Paper>
                      );
                    })()}

                  </Stack>


                </Stack>
              </section>

              <section className="list-panel">
                <Stack gap="sm" className="task-stack">
                  <Group justify="space-between">
                    <div>
                      <Title order={3}>任务列表</Title>
                      <Text size="sm" c={replaceOriginal ? "red.7" : "dimmed"} fw={replaceOriginal ? 600 : 400}>
                        {replaceOriginal ? "警告：已启用直接替换原文件模式，源文件将被直接覆盖" : "所有输出都会写入新文件，源文件不被覆盖"}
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
                                    <Button
                                      size="compact-xs"
                                      variant="light"
                                      color="cyan"
                                      leftSection={<Eye size={13} />}
                                      onClick={() => openEffectPreviewForFile(file)}
                                    >
                                      效果预览
                                    </Button>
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

