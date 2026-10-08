const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const PRODUCT_ID = "pdf-guard-remover";
const LICENSE_PREFIX = "PDFGR1";
const PLAIN_LICENSE_PREFIX = "PLAIN1";
const TRIAL_LIMIT = 1;
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfcyDVCbH9FZvXrWpQrt+bAuR1QkUdk7KLUQx1gd7OI0=
-----END PUBLIC KEY-----`;
const TRIAL_CHECKSUM_SALT = "pdf-guard-remover-trial-v2";

function normalizeMachineCode(value) {
  return String(value || "").trim().toUpperCase().replace(/[^0-9A-F]/g, "").match(/.{1,4}/g)?.join("-") || "";
}

function normalizedHardwareValue(value, fallback) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
  return normalized || fallback;
}

function fallbackMacAddress() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.internal || !address.mac || address.mac === "00:00:00:00:00:00") continue;
      candidates.push({ name, mac: address.mac.toUpperCase() });
    }
  }
  candidates.sort((left, right) => left.name.localeCompare(right.name) || left.mac.localeCompare(right.mac));
  return candidates[0]?.mac || "NO-WIRED-MAC";
}

async function windowsHardwareIdentity() {
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$board = Get-CimInstance Win32_BaseBoard -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty SerialNumber
$cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty ProcessorId
$wired = Get-CimInstance Win32_NetworkAdapter -ErrorAction SilentlyContinue |
  Where-Object {
    $_.PhysicalAdapter -eq $true -and
    $_.MACAddress -and
    $_.AdapterTypeID -eq 0 -and
    $_.Name -notmatch 'Wireless|Wi-Fi|WiFi|Bluetooth|Virtual|VPN'
  } |
  Sort-Object PNPDeviceID, Index |
  Select-Object -First 1
[PSCustomObject]@{
  board = $board
  cpu = $cpu
  mac = $wired.MACAddress
} | ConvertTo-Json -Compress
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout.trim());
}

async function genericHardwareIdentity() {
  let board = "";
  let cpu = "";
  if (process.platform === "linux") {
    try {
      board = fs.readFileSync("/sys/class/dmi/id/board_serial", "utf8");
    } catch {
      board = os.hostname();
    }
    try {
      cpu = fs.readFileSync("/proc/cpuinfo", "utf8").match(/^(?:serial|model name)\s*:\s*(.+)$/im)?.[1] || "";
    } catch {
      cpu = os.cpus()[0]?.model || "";
    }
  } else if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 8000,
      });
      board = stdout.match(/"IOPlatformSerialNumber"\s*=\s*"([^"]+)"/)?.[1] || "";
      cpu = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] || "";
    } catch {
      board = os.hostname();
      cpu = os.cpus()[0]?.model || "";
    }
  }
  return { board, cpu, mac: fallbackMacAddress() };
}

function identityCachePaths() {
  const fileName = "machine-identity-cache.json";
  const paths = [path.join(activationBackupDir(), fileName)];
  if (process.platform === "win32") {
    const baseDir = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    paths.push(path.join(baseDir, "PDF Guard Remover", fileName));
  }
  return uniquePaths(paths);
}

function readCachedIdentity() {
  for (const filePath of identityCachePaths()) {
    try {
      const data = readJsonFile(filePath);
      if (data && typeof data.machineCode === "string" && /^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(data.machineCode)) {
        return {
          machineCode: data.machineCode,
          hardwareComplete: Boolean(data.hardwareComplete),
        };
      }
    } catch {
      // Ignore missing or invalid cache
    }
  }
  return null;
}

function writeCachedIdentity(identity) {
  for (const filePath of identityCachePaths()) {
    safeWriteJson(filePath, identity);
  }
}

async function queryHardwareIdentity() {
  let hardware;
  try {
    hardware = process.platform === "win32"
      ? await windowsHardwareIdentity()
      : await genericHardwareIdentity();
  } catch {
    hardware = {};
  }
  const hardwareComplete = Boolean(
    String(hardware.board || "").trim()
    && String(hardware.cpu || "").trim()
    && String(hardware.mac || "").trim(),
  );
  const board = normalizedHardwareValue(hardware.board, normalizedHardwareValue(os.hostname(), "NO-BOARD-SN"));
  const cpu = normalizedHardwareValue(hardware.cpu, normalizedHardwareValue(os.cpus()[0]?.model, "NO-CPU-ID"));
  const mac = normalizedHardwareValue(hardware.mac, fallbackMacAddress()).replace(/[^0-9A-F]/g, "");
  const digest = crypto
    .createHash("sha256")
    .update(`${PRODUCT_ID}|${board}|${cpu}|${mac}`)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase();
  const identity = {
    machineCode: digest.match(/.{1,4}/g).join("-"),
    hardwareComplete,
  };
  writeCachedIdentity(identity);
  return identity;
}

async function machineIdentity() {
  const cached = readCachedIdentity();
  if (cached) {
    void queryHardwareIdentity().catch(() => {});
    return cached;
  }
  return await queryHardwareIdentity();
}

function decodeBase64Url(value) {
  return Buffer.from(value, "base64url");
}

function verifyLicenseKey(licenseKey, machineCode) {
  const normalizedKey = String(licenseKey || "").replace(/\s+/g, "");
  if (normalizedKey.startsWith(`${PLAIN_LICENSE_PREFIX}.`)) {
    const parts = normalizedKey.split(".");
    if (parts.length !== 2) {
      return { valid: false, error: "激活密钥格式不正确" };
    }
    try {
      const payload = JSON.parse(decodeBase64Url(parts[1]).toString("utf8"));
      if (payload.v !== 2 || payload.product !== PRODUCT_ID || payload.license !== "permanent") {
        return { valid: false, error: "激活密钥不适用于此软件" };
      }
      if (payload.machineCode !== machineCode) {
        return { valid: false, error: "激活密钥与当前机器码不匹配" };
      }
      return { valid: true, payload };
    } catch {
      return { valid: false, error: "激活密钥内容损坏" };
    }
  }
  const parts = normalizedKey.split(".");
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
    return { valid: false, error: "激活密钥格式不正确" };
  }
  try {
    const payloadBytes = decodeBase64Url(parts[1]);
    const signature = decodeBase64Url(parts[2]);
    const validSignature = crypto.verify(null, payloadBytes, PUBLIC_KEY_PEM, signature);
    if (!validSignature) return { valid: false, error: "激活密钥签名无效" };
    const payload = JSON.parse(payloadBytes.toString("utf8"));
    if (payload.v !== 1 || payload.product !== PRODUCT_ID || payload.license !== "permanent") {
      return { valid: false, error: "激活密钥不适用于此软件" };
    }
    if (payload.machineCode !== machineCode) {
      return { valid: false, error: "激活密钥与当前机器码不匹配" };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, error: "激活密钥内容损坏" };
  }
}

function atomicWriteJson(targetPath, value) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value), "utf8");
  try {
    fs.renameSync(temporaryPath, targetPath);
  } catch (error) {
    if (!fs.existsSync(targetPath)) throw error;
    fs.rmSync(targetPath, { force: true });
    fs.renameSync(temporaryPath, targetPath);
  }
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function safeWriteJson(targetPath, value, log) {
  try {
    atomicWriteJson(targetPath, value);
    return true;
  } catch (error) {
    log("activation:write-failed", { path: targetPath, error: error.message });
    return false;
  }
}

function uniquePaths(paths) {
  const seen = new Set();
  return paths.filter((filePath) => {
    const normalized = path.normalize(filePath).toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function activationBackupDir() {
  if (process.platform === "win32") {
    const baseDir = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(baseDir, "PDF Guard Remover", "activation-backup");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Preferences", "PDF Guard Remover Activation");
  }
  return path.join(os.homedir(), ".pdf-guard-remover", "activation-backup");
}

function trialChecksum(machineCode, trialExports) {
  return crypto
    .createHash("sha256")
    .update(`${TRIAL_CHECKSUM_SALT}|${machineCode}|${trialExports}`)
    .digest("hex");
}

function createActivationManager({ getUserDataPath, getInstallDir = () => "", getBackupDir = () => activationBackupDir(), log = () => undefined }) {
  let identityPromise;
  const identity = () => {
    if (!identityPromise) identityPromise = machineIdentity();
    return identityPromise;
  };
  const activationPaths = (fileName) => {
    const paths = [
      path.join(getUserDataPath(), fileName),
      path.join(getBackupDir(), fileName),
    ];
    const installDir = getInstallDir();
    if (installDir) paths.push(path.join(installDir, fileName));
    return uniquePaths(paths);
  };
  const licensePaths = () => activationPaths("activation-license.json");
  const trialPaths = () => activationPaths("activation-trial-v2.json");

  function syncJsonToPaths(paths, value) {
    for (const filePath of paths) safeWriteJson(filePath, value, log);
  }

  function readLicense(machineCode) {
    const paths = licensePaths();
    for (const filePath of paths) {
      try {
        const value = readJsonFile(filePath);
        const verification = verifyLicenseKey(value.licenseKey, machineCode);
        if (verification.valid) {
          syncJsonToPaths(paths, value);
          return value;
        }
      } catch {
        // Try the paired activation store before treating the license as absent.
      }
    }
    return null;
  }

  function readTrial(machineCode) {
    const paths = trialPaths();
    let bestValue = null;
    let bestExports = null;
    for (const filePath of paths) {
      try {
        const value = readJsonFile(filePath);
        const exports = Number.isInteger(value.trialExports) ? value.trialExports : TRIAL_LIMIT;
        if (value.machineCode !== machineCode || value.checksum !== trialChecksum(machineCode, exports)) {
          if (bestExports === null || TRIAL_LIMIT > bestExports) {
            bestExports = TRIAL_LIMIT;
            bestValue = null;
          }
          continue;
        }
        const normalized = Math.max(0, Math.min(TRIAL_LIMIT, exports));
        if (bestExports === null || normalized > bestExports) {
          bestExports = normalized;
          bestValue = value;
        }
      } catch (error) {
        if (error?.code !== "ENOENT" && (bestExports === null || TRIAL_LIMIT > bestExports)) {
          bestExports = TRIAL_LIMIT;
          bestValue = null;
        }
      }
    }
    if (bestExports === null) return 0;
    const restoredValue = bestValue || {
      machineCode,
      trialExports: bestExports,
      checksum: trialChecksum(machineCode, bestExports),
    };
    syncJsonToPaths(paths, restoredValue);
    return bestExports;
  }

  function writeTrial(machineCode, trialExports) {
    const normalized = Math.max(0, Math.min(TRIAL_LIMIT, trialExports));
    syncJsonToPaths(trialPaths(), {
      machineCode,
      trialExports: normalized,
      checksum: trialChecksum(machineCode, normalized),
    });
  }

  async function getState() {
    const currentIdentity = await identity();
    const license = readLicense(currentIdentity.machineCode);
    const trialUsed = readTrial(currentIdentity.machineCode);
    return {
      activated: Boolean(license),
      permanent: Boolean(license),
      machineCode: currentIdentity.machineCode,
      hardwareComplete: currentIdentity.hardwareComplete,
      trialLimit: TRIAL_LIMIT,
      trialUsed,
      trialRemaining: license ? TRIAL_LIMIT : Math.max(0, TRIAL_LIMIT - trialUsed),
    };
  }

  async function activate(licenseKey) {
    const currentIdentity = await identity();
    const verification = verifyLicenseKey(licenseKey, currentIdentity.machineCode);
    if (!verification.valid) return { ok: false, error: verification.error, state: await getState() };
    syncJsonToPaths(licensePaths(), {
      licenseKey: String(licenseKey).trim(),
      activatedAt: new Date().toISOString(),
    });
    log("activation:success", { machineCode: currentIdentity.machineCode });
    return { ok: true, state: await getState() };
  }

  async function recordExports(count) {
    const currentIdentity = await identity();
    if (readLicense(currentIdentity.machineCode)) return getState();
    const current = readTrial(currentIdentity.machineCode);
    writeTrial(currentIdentity.machineCode, current + Math.max(0, Number(count) || 0));
    return getState();
  }

  return { getState, activate, recordExports, trialLimit: TRIAL_LIMIT };
}

module.exports = {
  LICENSE_PREFIX,
  PRODUCT_ID,
  TRIAL_LIMIT,
  activationBackupDir,
  createActivationManager,
  machineIdentity,
  normalizeMachineCode,
  verifyLicenseKey,
};
