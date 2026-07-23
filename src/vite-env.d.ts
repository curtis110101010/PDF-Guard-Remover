/// <reference types="vite/client" />

type ProcessMode = "unlock" | "watermark" | "hardWatermark" | "annotations";
type HardWatermarkPreset = "light" | "standard" | "strong";

interface PdfProcessPayload {
  mode: ProcessMode;
  files: string[];
  outputDir: string;
  options: {
    sourcePassword?: string;
    hardWatermarkPreset?: HardWatermarkPreset;
    removeColoredWatermark?: boolean;
    clearHeaderText?: boolean;
    clearFooterText?: boolean;
    clearHeaderFooterText?: boolean;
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
}

interface UpdateStatusPayload {
  status: "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";
  message?: string;
  progress?: {
    percent?: number;
  };
  info?: {
    version?: string;
    releaseName?: string;
  };
}

interface UpdateMetadataResponse {
  ok: boolean;
  source?: "network" | "cache" | "stale-cache";
  updateAvailable?: boolean;
  version?: string;
  publishedAt?: string;
  releaseNotes?: string[];
  checkedAt?: number;
  message?: string;
}

interface Window {
  pdfTool: {
    selectPdfs: () => Promise<string[]>;
    selectFolder: () => Promise<string>;
    openPath: (targetPath: string) => Promise<void>;
    openExternal: (targetUrl: string) => Promise<{ ok: boolean; message?: string }>;
    openLog: () => Promise<string>;
    getLogPath: () => Promise<string>;
    getAppInfo: () => Promise<{ name: string; version: string }>;
    getUpdateMetadata: (force?: boolean) => Promise<UpdateMetadataResponse>;
    process: (payload: PdfProcessPayload) => Promise<PdfProcessResponse>;
    checkForUpdates: () => Promise<{ ok: boolean; message?: string }>;
    downloadUpdate: () => Promise<{ ok: boolean; message?: string }>;
    installUpdate: () => Promise<void>;
    onUpdateStatus: (callback: (payload: UpdateStatusPayload) => void) => () => void;
    onFilesDropped: (callback: (paths: string[]) => void) => () => void;
  };
}
