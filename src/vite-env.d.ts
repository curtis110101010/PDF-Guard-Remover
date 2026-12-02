/// <reference types="vite/client" />

type ProcessMode = "unlock" | "watermark" | "hardWatermark" | "annotations";
type RecoverCharset = "digits" | "lower" | "upper" | "letters" | "alnum" | "custom";
type RecoverBuiltinDictionary = "none" | "common-weak" | "digits6" | "birthday";
type HardWatermarkPreset = "light" | "standard" | "strong";
type HardWatermarkColorMode = "auto" | "manual";
type HardWatermarkQuality = "balanced" | "high";
type HardWatermarkAiMode = "auto" | "brush" | "both";
type HardWatermarkOutputFormat = "auto" | "jpeg" | "png";
type HardWatermarkBgFill = "adaptive" | "white";

interface BrushStrokePoint {
  x: number;
  y: number;
}

interface BrushStroke {
  id: string;
  points: BrushStrokePoint[];
  size: number;
  page: number;
  isEraser?: boolean;
  file?: string;
  shape?: "freehand" | "rect";
  rect?: NormalizedPageRect;
  applyAllFiles?: boolean;
}

interface LamaModelInfo {
  exists: boolean;
  path: string;
  size: number;
  filename: string;
  defaultDir?: string;
  supported?: boolean;
  unsupportedReason?: string;
}

interface LamaDownloadProgress {
  status: "downloading" | "completed" | "error" | "canceled";
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  speedMBs?: number;
  path?: string;
  error?: string;
}

interface PickedWatermarkColor {
  r: number;
  g: number;
  b: number;
  hex: string;
  isDark?: boolean;
}

interface SoftWatermarkFileSelection {
  selectedFooterImageXrefs?: number[];
  selectedEdgeVectorIds?: string[];
  selectedOcgLayers?: string[];
  selectedWatermarkAnnotIds?: string[];
  selectedTiledTextIds?: string[];
  selectedTiledTextSamples?: string[];
  allTiledTextSamples?: string[];
  selectedBackgroundImageIds?: string[];
  removeArtifacts?: boolean;
  removeImageXrefs?: number[];
  removeImageHashes?: string[];
}

interface UserConfig {
  outputDir?: string;
  deleteAllSignatures?: boolean;
  removeTiledText?: boolean;
  removeBackgroundImages?: boolean;
  removeOcgLayers?: boolean;
  removeFooterImages?: boolean;
  removeWatermarkAnnots?: boolean;
  softWatermarkCustomTargets?: boolean;
  softWatermarkKeywords?: string;
  hardWatermarkPreset?: HardWatermarkPreset;
  hardWatermarkColorMode?: HardWatermarkColorMode;
  hardWatermarkQuality?: HardWatermarkQuality;
  hardWatermarkOutputFormat?: HardWatermarkOutputFormat;
  hardWatermarkBgFill?: HardWatermarkBgFill;
  hardWatermarkAiEnabled?: boolean;
  hardWatermarkLevelsEnabled?: boolean;
  hardWatermarkProtectDarkText?: boolean;
  pickedColorTolerance?: number;
  brushSize?: number;
  hardWatermarkBrushScope?: "currentPage" | "allPages";
  excludeDarkColorsOnAnalyze?: boolean;
  customLamaModelPath?: string;
  colorPickerGuideDismissed?: boolean;
}

interface NormalizedPageRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface PdfProcessPayload {
  mode: ProcessMode | "pipeline";
  modes?: ProcessMode[];
  files: string[];
  outputDir: string;
  options: {
    modes?: ProcessMode[];
    targetOutputFile?: string;
    sourcePassword?: string;
    sourcePasswords?: Record<string, string>;
    preserveDirStructure?: boolean;
    replaceOriginal?: boolean;
    appendSuffix?: boolean;
    convertScreenAnnotations?: boolean;
    deleteAllSignatures?: boolean;
    removeTiledText?: boolean;
    removeBackgroundImages?: boolean;
    removeLargeRotatedText?: boolean;
    removeOcgLayers?: boolean;
    removeArtifacts?: boolean;
    removeFooterImages?: boolean;
    removeWatermarkAnnots?: boolean;
    removeWatermarkTextLayer?: boolean;
    removeTextLayer?: boolean;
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
    softWatermarkSelectionsByFile?: Record<string, SoftWatermarkFileSelection>;
    hardWatermarkPreset?: HardWatermarkPreset;
    hardWatermarkQuality?: HardWatermarkQuality;
    hardWatermarkOutputFormat?: HardWatermarkOutputFormat;
    hardWatermarkBgFill?: HardWatermarkBgFill;
    hardWatermarkProtectDarkText?: boolean;
    hardWatermarkColors?: PickedWatermarkColor[];
    hardWatermarkColorTolerance?: number;
    hardWatermarkAiEnabled?: boolean;
    hardWatermarkAiMode?: HardWatermarkAiMode;
    hardWatermarkAiAutoTarget?: "all" | "color" | "gray";
    hardWatermarkAiAutoSensitivity?: "standard" | "sensitive" | "light";
    hardWatermarkLevelsEnabled?: boolean;
    hardWatermarkBrushStrokes?: BrushStroke[];
    hardWatermarkBrushScope?: "currentPage" | "allPages";
    lamaModelPath?: string;
    hardWatermarkSkipPages?: number[];
    hardWatermarkSkipPagesByFile?: Record<string, number[]>;
    clearHeaderText?: boolean;
    clearFooterText?: boolean;
    clearHeaderFooterText?: boolean;
    headerRange?: NormalizedPageRect;
    footerRange?: NormalizedPageRect;
  };
}

interface PdfProcessItem {
  file: string;
  ok: boolean;
  output: string;
  message: string;
}

interface PdfProcessResponse {
  ok: boolean;
  error?: string;
  items: PdfProcessItem[];
  activationState?: ActivationState;
}

type PlanType = "none" | "monthly" | "yearly" | "permanent";
type AuthMode = "trial" | "legacy_offline" | "cloud";

interface CloudUserInfo {
  id: string;
  email: string;
  planType: PlanType;
  activated: boolean;
  permanent: boolean;
  expiresAt: string | null;
  maxOnlineDevices: number;
  status: "active" | "banned";
}

interface ActivationState {
  activated: boolean;
  permanent: boolean;
  authMode: AuthMode;
  machineCode: string;
  hardwareComplete: boolean;
  trialLimit: number;
  trialUsed: number;
  trialRemaining: number;
  loggedIn: boolean;
  user: CloudUserInfo | null;
  hasLegacyLicense: boolean;
  legacyKeyType: "PDFGR1" | "PLAIN1" | "PDFGR2" | null;
  networkVerificationRequired: boolean;
  licensedAt?: string;
  licenseKey?: string;
  blacklisted?: boolean;
  blacklistCheckedAt?: number | string;
  blacklistSource?: "none" | "network" | "cache" | "error";
  blacklistReason?: string;
}

interface SessionEvent {
  type: "SESSION_KICKED" | "USER_BANNED" | "SESSION_EXPIRED";
  message: string;
}

interface ActivationResponse {
  ok: boolean;
  error?: string;
  state: ActivationState;
}

interface PdfProcessProgress {
  file: string;
  status: "pending" | "processing" | "completed" | "failed";
  index: number;
  total: number;
  item?: PdfProcessItem;
  page?: number;
  pageTotal?: number;
}

interface PdfProcessPasswordRequest {
  token: string;
  file: string;
  error?: string;
}

interface PdfPreviewResponse {
  ok: boolean;
  error?: string;
  page?: number;
  pageCount?: number;
  width?: number;
  height?: number;
  renderScale?: number;
  dataUrl?: string;
}

interface PdfPreviewEffectResponse {
  ok: boolean;
  error?: string;
  page?: number;
  pageCount?: number;
  width?: number;
  height?: number;
  renderScale?: number;
  dataUrl?: string;
  info?: string;
  message?: string;
  warning?: string;
  removedPixels?: number;
  skipped?: boolean;
  hasLock?: boolean;
  canRemove?: boolean;
  lockStatus?: "locked" | "unlocked" | "needs_password";
  restrictions?: string[];
}

interface PdfPasswordCheckResponse {
  ok: boolean;
  error?: string;
  requiresPassword?: boolean;
  authenticated?: boolean;
}

interface PdfEncryptionInfo {
  encrypted: boolean;
  V: number;
  R: number;
  algorithm: string;
}

interface PdfRecoverOptions {
  recoverManualCandidates?: string;
  recoverDictionaryPath?: string;
  recoverBuiltinDictionary?: RecoverBuiltinDictionary;
  recoverBruteEnabled?: boolean;
  recoverCharset?: RecoverCharset;
  recoverCustomCharset?: string;
  recoverMinLength?: number;
  recoverMaxLength?: number;
  recoverPrefix?: string;
  recoverSuffix?: string;
  recoverWorkers?: number;
  recoverMaxCandidates?: number;
  recoverTimeLimitSeconds?: number;
}

interface PdfRecoverProgressState {
  tried: number;
  total: number;
  speed: number;
  elapsed: number;
  current: string;
  workers: number;
}

interface PdfRecoverProgress {
  file: string;
  status: "pending" | "processing" | "completed" | "failed";
  index: number;
  total: number;
  recover?: PdfRecoverProgressState;
}

interface PdfRecoverResponse {
  ok: boolean;
  error?: string;
  found?: boolean;
  password?: string;
  passwordType?: "user" | "owner" | "none" | "";
  reason?: "found" | "exhausted" | "limit" | "timeout" | "not-encrypted";
  tried?: number;
  elapsed?: number;
  speed?: number;
  encryption?: PdfEncryptionInfo;
}

interface PdfPreviewRegionResponse {
  ok: boolean;
  error?: string;
  page?: number;
  width?: number;
  height?: number;
  renderScale?: number;
  clip?: NormalizedPageRect;
  dataUrl?: string;
}

interface WatermarkColorAnalysisResponse {
  ok: boolean;
  error?: string;
  page?: number;
  clip?: NormalizedPageRect;
  colors?: PickedWatermarkColor[];
  analyzedPixels?: number;
  coveredPixels?: number;
  coverage?: number;
  truncated?: boolean;
  nativeResolution?: boolean;
  analysisDpi?: number;
  analysisWidth?: number;
  analysisHeight?: number;
}

interface SoftWatermarkDetailItem {
  id: string;
  title: string;
  text?: string;
  detail?: string;
  count?: number;
  pages?: number[];
  thumbnail?: string;
  width?: number;
  height?: number;
  name?: string;
  type?: string;
  xref?: number;
}

interface SoftWatermarkTargetItem {
  key: string;
  name: string;
  detected: boolean;
  count: number;
  detail: string;
  safe: boolean;
  default: boolean;
  items?: SoftWatermarkDetailItem[];
}

interface SoftWatermarkAnalysisResponse {
  ok: boolean;
  error?: string;
  page?: number;
  pageCount?: number;
  targets?: SoftWatermarkTargetItem[];
}

interface NonPrimaryImageItem {
  xref: number;
  hash: string;
  width: number;
  height: number;
  pages: number[];
  maxCoverage: number;
  thumbnail: string;
  rectWidth?: number;
  rectHeight?: number;
}

interface ExtractNonPrimaryImagesResponse {
  ok: boolean;
  error?: string;
  images?: NonPrimaryImageItem[];
  pageCount?: number;
}

interface UpdateStatusPayload {
  status: "checking" | "available" | "not-available" | "downloading" | "downloaded" | "canceled" | "error";
  message?: string;
  progress?: {
    percent?: number;
    downloadedBytes?: number;
    totalBytes?: number;
    speedMBs?: number;
    chunkIndex?: number;
    chunkCount?: number;
  };
  info?: {
    version?: string;
    releaseName?: string;
    filename?: string;
    downloadedPath?: string;
    verifying?: boolean;
  };
}

interface AnnouncementResponse {
  ok: boolean;
  enabled?: boolean;
  title?: string;
  content?: string;
  publishedAt?: string;
  updatedAt?: string;
  message?: string;
}

interface AnnouncementDismissalResponse {
  ok: boolean;
  dismissedUntil?: string;
  message?: string;
}

interface UpdatePackageInfo {
  filename: string;
  size: number;
  sha256?: string;
  chunkCount?: number;
  hasChunks?: boolean;
  directUrl?: string;
  releaseDownloadUrl?: string;
  downloadSupported?: boolean;
}

interface UpdateMetadataResponse {
  ok: boolean;
  source?: "network" | "cache" | "stale-cache";
  updateAvailable?: boolean;
  version?: string;
  tag?: string;
  title?: string;
  publishedAt?: string;
  updatedAt?: string;
  releaseNotes?: string[];
  announcementContent?: string;
  announcementSource?: "cloud" | "manifest";
  checkedAt?: number;
  targetKey?: string;
  packageInfo?: UpdatePackageInfo | null;
  downloadSupported?: boolean;
  downloadedPath?: string;
  message?: string;
}

interface SelectPdfFoldersResponse {
  canceled: boolean;
  files: string[];
  folderCount: number;
}

interface SavePdfDialogResponse {
  canceled: boolean;
  filePath?: string;
}

interface Window {
  pdfTool: {
    selectPdfs: () => Promise<string[]>;
    selectPdfFolders: () => Promise<SelectPdfFoldersResponse>;
    selectFolder: () => Promise<string>;
    savePdfDialog: (defaultName?: string) => Promise<SavePdfDialogResponse>;
    expandPaths: (paths: string[]) => Promise<string[]>;
    openPath: (targetPath: string) => Promise<void>;
    showItemInFolder: (targetPath: string) => Promise<{ ok: boolean; message?: string }>;
    openExternal: (targetUrl: string) => Promise<{ ok: boolean; message?: string }>;
    openLog: () => Promise<string>;
    getLogPath: () => Promise<string>;
    getAppInfo: () => Promise<{ name: string; version: string; arch?: string; is64Bit?: boolean; aiSupported?: boolean }>;
    getConfig: () => Promise<{ ok: boolean; config?: UserConfig; error?: string }>;
    saveConfig: (partial: Partial<UserConfig>) => Promise<{ ok: boolean; config?: UserConfig; error?: string }>;
    notifyStartupReady: () => void;
    getActivationState: () => Promise<ActivationState>;
    activateLicense: (licenseKey: string) => Promise<ActivationResponse>;
    authRegister: (email: string, password: string) => Promise<{ ok: boolean; error?: string; code?: string; state: ActivationState }>;
    authLogin: (email: string, password: string) => Promise<{ ok: boolean; error?: string; code?: string; kickedCount?: number; state: ActivationState }>;
    authLogout: () => Promise<{ ok: boolean; error?: string; state: ActivationState }>;
    authSendResetCode: (email: string) => Promise<{ ok: boolean; error?: string; code?: string; devCode?: string }>;
    authResetPassword: (email: string, code: string, newPassword: string) => Promise<{ ok: boolean; error?: string; code?: string }>;
    authRedeemCard: (code: string) => Promise<{ ok: boolean; error?: string; code?: string; redeemed?: { planType: PlanType; durationDays: number | null }; state: ActivationState }>;
    authMigrateLegacy: () => Promise<{ ok: boolean; error?: string; code?: string; addedDays?: number; claimedLegacyCount?: number; state: ActivationState }>;
    authRefreshState: () => Promise<ActivationState>;
    onSessionEvent: (callback: (event: SessionEvent) => void) => () => void;
    readClipboard?: () => Promise<string>;
    onActivationStateChanged: (callback: (payload: ActivationState) => void) => () => void;
    getUpdateMetadata: (force?: boolean) => Promise<UpdateMetadataResponse>;
    getAnnouncement: () => Promise<AnnouncementResponse>;
    getAnnouncementDismissal: () => Promise<AnnouncementDismissalResponse>;
    setAnnouncementDismissal: (dismissedUntil: string) => Promise<AnnouncementDismissalResponse>;
    checkPdfPassword: (file: string, sourcePassword?: string) => Promise<PdfPasswordCheckResponse>;
    getPdfEncryptionInfo: (file: string) => Promise<{ ok: boolean; error?: string; encryption?: PdfEncryptionInfo }>;
    selectDictionaryFile: () => Promise<string>;
    recoverPdfPassword: (file: string, options: PdfRecoverOptions) => Promise<PdfRecoverResponse>;
    cancelRecover: () => Promise<{ ok: boolean; error?: string }>;
    onRecoverProgress: (callback: (payload: PdfRecoverProgress) => void) => () => void;
    previewPdf: (file: string, sourcePassword: string, page?: number) => Promise<PdfPreviewResponse>;
    previewPdfEffect: (
      file: string,
      sourcePassword: string,
      page: number,
      processMode: ProcessMode | "pipeline",
      options: any,
    ) => Promise<PdfPreviewEffectResponse>;
    previewPdfRegion: (
      file: string,
      sourcePassword: string,
      page: number,
      scale: number,
      clip: NormalizedPageRect,
    ) => Promise<PdfPreviewRegionResponse>;
    analyzeWatermarkColors: (
      file: string,
      sourcePassword: string,
      page: number,
      clip: NormalizedPageRect,
      tolerance: number,
      quality: HardWatermarkQuality,
      excludeDarkText?: boolean,
    ) => Promise<WatermarkColorAnalysisResponse>;
    analyzeSoftWatermarkTargets: (
      file: string,
      sourcePassword: string,
      page?: number,
      softWatermarkKeywords?: string[],
    ) => Promise<SoftWatermarkAnalysisResponse>;
    extractNonPrimaryImages: (
      file: string,
      sourcePassword: string,
      page?: number,
    ) => Promise<ExtractNonPrimaryImagesResponse>;
    process: (payload: PdfProcessPayload) => Promise<PdfProcessResponse>;
    cancelTask: () => Promise<{ ok: boolean; error?: string }>;
    respondProcessPassword: (token: string, password?: string, skip?: boolean) => Promise<{ ok: boolean; error?: string }>;
    onProcessProgress: (callback: (payload: PdfProcessProgress) => void) => () => void;
    onProcessPasswordRequired: (callback: (payload: PdfProcessPasswordRequest) => void) => () => void;
    checkForUpdates: () => Promise<UpdateMetadataResponse>;
    downloadUpdate: () => Promise<{ ok: boolean; version?: string; filename?: string; path?: string; canceled?: boolean; message?: string }>;
    cancelUpdateDownload?: () => Promise<{ ok: boolean; message?: string }>;
    installUpdate: () => Promise<{ ok: boolean; action?: string; path?: string; message?: string }>;
    onUpdateStatus: (callback: (payload: UpdateStatusPayload) => void) => () => void;
    getLamaModelInfo: (customPath?: string) => Promise<LamaModelInfo>;
    selectLamaModelFile: () => Promise<string | null>;
    downloadLamaModel: () => Promise<{ ok: boolean; error?: string; path?: string; canceled?: boolean }>;
    cancelLamaDownload: () => Promise<{ ok: boolean; error?: string }>;
    deleteLamaModel: (targetPath?: string) => Promise<{ ok: boolean; error?: string; deletedPaths?: string[]; detachedCustomPath?: boolean }>;
    onLamaDownloadProgress: (callback: (payload: LamaDownloadProgress) => void) => () => void;
    onFilesDropped: (callback: (paths: string[]) => void) => () => void;
  };
}
