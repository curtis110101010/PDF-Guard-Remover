const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, spawnSync } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const PRODUCT_ID = "pdf-guard-remover";
const LICENSE_PREFIX = "PDFGR1";
const REMOTE_LICENSE_PREFIX = "PDFGR2";
const PLAIN_LICENSE_PREFIX = "PLAIN1";
const TRIAL_LIMIT = 1;
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfcyDVCbH9FZvXrWpQrt+bAuR1QkUdk7KLUQx1gd7OI0=
-----END PUBLIC KEY-----`;
const REMOTE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+hmOcGnvXjRhtaQsT26p0N5ceOk33FQKBZrk6m0bRq0=
-----END PUBLIC KEY-----`;
const TRIAL_CHECKSUM_SALT = "pdf-guard-remover-trial-v2";
const HARDWARE_ANCHOR_SALT = "pdf-guard-remover-hw-anchor-v1";
const WINDOWS_REG_KEY = "HKCU\\Software\\PDFGuardRemover";

function isPackagedApp() {
  try {
    if (!process.versions || !process.versions.electron) return false;
    const electronMod = require("electron");
    return Boolean(electronMod && electronMod.app && electronMod.app.isPackaged);
  } catch {
    return false;
  }
}

function getRemotePublicKeyPem(overridePem, options = {}) {
  const allowOverrides = options?.allowOverrides !== undefined
    ? Boolean(options.allowOverrides)
    : !isPackagedApp();
  if (!allowOverrides) {
    return REMOTE_PUBLIC_KEY_PEM;
  }
  if (typeof overridePem === "string" && overridePem.trim()) {
    return overridePem.replace(/\\n/g, "\n").trim();
  }
  if (typeof process.env.PDF_GUARD_LEASE_PUBLIC_KEY === "string" && process.env.PDF_GUARD_LEASE_PUBLIC_KEY.trim()) {
    return process.env.PDF_GUARD_LEASE_PUBLIC_KEY.replace(/\\n/g, "\n").trim();
  }
  return REMOTE_PUBLIC_KEY_PEM;
}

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

function isValidSystemUuid(value) {
  const str = String(value || "").trim().toUpperCase();
  if (!str) return false;
  if (/^(?:0{8}-0{4}-0{4}-0{4}-0{12}|F{8}-F{4}-F{4}-F{4}-F{12}|0+|F+)$/i.test(str)) return false;
  if (/DEFAULT STRING|TO BE FILLED|NONE|SYSTEM SERIAL|NOT APPLICABLE|OEM/i.test(str)) return false;
  const hexOnly = str.replace(/[^0-9A-F]/g, "");
  return hexOnly.length >= 16;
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

function allCandidateMacAddresses() {
  const macs = new Set();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.internal || !address.mac || address.mac === "00:00:00:00:00:00") continue;
      macs.add(address.mac.toUpperCase().replace(/[^0-9A-F]/g, ""));
    }
  }
  macs.add(fallbackMacAddress().replace(/[^0-9A-F]/g, ""));
  macs.add("NO-WIRED-MAC");
  return Array.from(macs);
}

function computeMachineCode(board, cpu, mac) {
  const normBoard = normalizedHardwareValue(board, "NO-BOARD-SN");
  const normCpu = normalizedHardwareValue(cpu, "NO-CPU-ID");
  const normMac = normalizedHardwareValue(mac, "NO-WIRED-MAC").replace(/[^0-9A-F]/g, "");
  const digest = crypto
    .createHash("sha256")
    .update(`${PRODUCT_ID}|${normBoard}|${normCpu}|${normMac}`)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase();
  return digest.match(/.{1,4}/g).join("-");
}

function readWindowsRegistryValue(valueName) {
  if (process.platform !== "win32") return null;
  try {
    const result = spawnSync("reg.exe", ["query", WINDOWS_REG_KEY, "/v", valueName], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    if (result.status === 0 && result.stdout) {
      const match = result.stdout.match(new RegExp(`${valueName}\\s+REG_SZ\\s+(.+)`, "i"));
      return match ? match[1].trim() : null;
    }
  } catch {
    // Ignore registry read errors
  }
  return null;
}

function writeWindowsRegistryValue(valueName, valueData) {
  if (process.platform !== "win32" || !valueData) return false;
  try {
    const result = spawnSync("reg.exe", ["add", WINDOWS_REG_KEY, "/v", valueName, "/d", String(valueData), "/f"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function deleteWindowsRegistryValue(valueName) {
  if (process.platform !== "win32" || !valueName) return false;
  try {
    const result = spawnSync("reg.exe", ["delete", WINDOWS_REG_KEY, "/v", valueName, "/f"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function detectLegacyKeyType(licenseKey) {
  const normalized = String(licenseKey || "").replace(/\s+/g, "");
  if (normalized.startsWith(`${LICENSE_PREFIX}.`)) return LICENSE_PREFIX;
  if (normalized.startsWith(`${REMOTE_LICENSE_PREFIX}.`)) return REMOTE_LICENSE_PREFIX;
  return null;
}

async function windowsHardwareIdentity() {
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$board = Get-CimInstance Win32_BaseBoard -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty SerialNumber
$cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty ProcessorId
$uuid = Get-CimInstance Win32_ComputerSystemProduct -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty UUID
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
  uuid = $uuid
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

async function darwinHardwareIdentity() {
  let board = "";
  let cpu = "";

  // 1. 优先使用绝对路径 /usr/sbin/ioreg 与 PATH 中的 ioreg
  const ioregBins = ["/usr/sbin/ioreg", "ioreg"];
  for (const bin of ioregBins) {
    try {
      const { stdout } = await execFileAsync(bin, ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 5000,
      });
      board = stdout.match(/"IOPlatformSerialNumber"\s*=\s*"([^"]+)"/)?.[1] || "";
      cpu = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] || "";
      if (board && cpu) break;
    } catch {
      // Continue to next probe
    }
  }

  // 2. 备用尝试 system_profiler
  if (!board || !cpu) {
    const profilerBins = ["/usr/sbin/system_profiler", "system_profiler"];
    for (const bin of profilerBins) {
      try {
        const { stdout } = await execFileAsync(bin, ["SPHardwareDataType"], {
          encoding: "utf8",
          timeout: 6000,
        });
        if (!board) {
          board = stdout.match(/(?:Serial Number \(system\)|Serial Number)\s*:\s*([^\r\n]+)/i)?.[1]?.trim() || "";
        }
        if (!cpu) {
          cpu = stdout.match(/Hardware UUID\s*:\s*([^\r\n]+)/i)?.[1]?.trim() || "";
        }
        if (board && cpu) break;
      } catch {
        // Continue
      }
    }
  }

  // 3. 兜底保护：绝不退化为随网络环境漂移的 os.hostname()
  if (!board) board = "DARWIN-STABLE-BOARD";
  if (!cpu) cpu = os.cpus()[0]?.model || "APPLE-SILICON-OR-INTEL";

  // 4. 网卡部分：macOS 下由于 Private Wi-Fi MAC 随机轮换、VPN 虚拟网卡、Type-C 扩展坞热插拔，
  // 极易导致 MAC 变动。因此在 macOS 平台，将硬件基础固化为物理机特征 "DARWIN-PLATFORM"
  const mac = "DARWIN-PLATFORM";
  return { board, cpu, mac };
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
    return await darwinHardwareIdentity();
  }
  return { board, cpu, mac: fallbackMacAddress() };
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

function activationBackupDirs() {
  const dirs = [activationBackupDir()];
  if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Application Support", "PDF Guard Remover"));
    dirs.push(path.join(os.homedir(), ".pdf-guard-remover", "activation-backup"));
  } else if (process.platform === "win32") {
    const baseDir = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    dirs.push(path.join(baseDir, "PDF Guard Remover"));
  }
  return uniquePaths(dirs);
}

function tryHealDarwinLegacyMachineCode(board, cpu) {
  const fileName = "activation-license.json";
  const paths = [];
  for (const dir of activationBackupDirs()) {
    paths.push(path.join(dir, fileName));
  }
  const candidateMacs = allCandidateMacAddresses();
  for (const filePath of uniquePaths(paths)) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const data = readJsonFile(filePath);
      if (!data || !data.licenseKey) continue;
      for (const candidateMac of candidateMacs) {
        const candidateCode = computeMachineCode(board, cpu, candidateMac);
        const verification = verifyLicenseKey(data.licenseKey, candidateCode);
        if (verification.valid) {
          return candidateCode;
        }
      }
    } catch {
      // Ignore errors reading candidate license
    }
  }
  return null;
}

function tryHealWindowsLegacyMachineCode(board, cpu, uuid) {
  const candidateMacs = [];
  if (isValidSystemUuid(uuid)) {
    candidateMacs.push(`UUID-${uuid}`);
  }
  candidateMacs.push(...allCandidateMacAddresses());

  const licenseKeys = new Set();
  const fileName = "activation-license.json";
  const paths = [];
  for (const dir of activationBackupDirs()) {
    paths.push(path.join(dir, fileName));
  }
  for (const filePath of uniquePaths(paths)) {
    try {
      if (fs.existsSync(filePath)) {
        const data = readJsonFile(filePath);
        if (data?.licenseKey) licenseKeys.add(String(data.licenseKey).trim());
      }
    } catch {
      // Ignore
    }
  }
  const regLicenseKey = readWindowsRegistryValue("LicenseKey");
  if (regLicenseKey) licenseKeys.add(regLicenseKey);

  for (const licenseKey of licenseKeys) {
    for (const candidateMac of candidateMacs) {
      const candidateCode = computeMachineCode(board, cpu, candidateMac);
      const verification = verifyLicenseKey(licenseKey, candidateCode);
      if (verification.valid) {
        return candidateCode;
      }
    }
  }
  return null;
}

function identityCachePaths() {
  const fileName = "machine-identity-cache.json";
  const paths = [];
  for (const dir of activationBackupDirs()) {
    paths.push(path.join(dir, fileName));
  }
  return uniquePaths(paths);
}

function extractStableHardwareParts(hardware = {}) {
  const board = normalizedHardwareValue(
    hardware.board,
    normalizedHardwareValue(os.hostname(), "NO-BOARD-SN"),
  );
  const cpu = normalizedHardwareValue(
    hardware.cpu,
    normalizedHardwareValue(os.cpus()[0]?.model, "NO-CPU-ID"),
  );
  const uuid = isValidSystemUuid(hardware.uuid)
    ? normalizedHardwareValue(hardware.uuid, "")
    : "";
  return { board, cpu, uuid };
}

function computeHardwareAnchor(hardware = {}, platform = process.platform) {
  const { board, cpu, uuid } = extractStableHardwareParts(hardware);
  return crypto
    .createHash("sha256")
    .update(`${HARDWARE_ANCHOR_SALT}|${platform}|${board}|${cpu}|${uuid}`)
    .digest("hex");
}

function computeIdentityBindingTag(hardwareAnchor, machineCode) {
  return crypto
    .createHash("sha256")
    .update(`${HARDWARE_ANCHOR_SALT}|bind|${String(hardwareAnchor || "")}|${normalizeMachineCode(machineCode)}`)
    .digest("hex");
}

function collectLiveCandidateMacs(hardware = {}, platform = process.platform) {
  const candidates = [];
  if (platform === "win32") {
    if (hardware.mac) candidates.push(hardware.mac);
    if (isValidSystemUuid(hardware.uuid)) {
      candidates.push(`UUID-${hardware.uuid}`);
    }
    candidates.push(...allCandidateMacAddresses());
  } else if (platform === "darwin") {
    if (hardware.mac) candidates.push(hardware.mac);
    candidates.push("DARWIN-PLATFORM");
    candidates.push(...allCandidateMacAddresses());
  } else {
    if (hardware.mac) candidates.push(hardware.mac);
    candidates.push(...allCandidateMacAddresses());
  }
  return Array.from(new Set(candidates.map((c) => normalizedHardwareValue(c, "")).filter(Boolean)));
}

function doesMachineCodeMatchLiveHardware(machineCode, hardware = {}, platform = process.platform) {
  const normalizedTarget = normalizeMachineCode(machineCode);
  if (!/^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(normalizedTarget)) return false;
  const { board, cpu } = extractStableHardwareParts(hardware);
  const candidateMacs = collectLiveCandidateMacs(hardware, platform);
  for (const candidateMac of candidateMacs) {
    if (computeMachineCode(board, cpu, candidateMac) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

function readCachedIdentity() {
  const paths = identityCachePaths();
  let found = null;
  for (const filePath of paths) {
    try {
      const data = readJsonFile(filePath);
      if (data && typeof data.machineCode === "string" && /^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(data.machineCode)) {
        found = {
          machineCode: data.machineCode,
          hardwareComplete: Boolean(data.hardwareComplete),
          hardwareAnchor: typeof data.hardwareAnchor === "string" ? data.hardwareAnchor.trim() : "",
          bindingTag: typeof data.bindingTag === "string" ? data.bindingTag.trim() : "",
        };
        break;
      }
    } catch {
      // Ignore missing or invalid cache
    }
  }

  // Windows 注册表兜底自愈：如果文件全部被清理工具删空，但注册表里存有当时的 MachineCode
  if (!found && process.platform === "win32") {
    const regMachineCode = readWindowsRegistryValue("MachineCode");
    if (regMachineCode && /^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(regMachineCode)) {
      found = {
        machineCode: regMachineCode,
        hardwareComplete: true,
        hardwareAnchor: readWindowsRegistryValue("HardwareAnchor") || "",
        bindingTag: readWindowsRegistryValue("BindingTag") || "",
      };
    }
  }

  return found;
}

function writeCachedIdentity(identity) {
  if (!identity || !identity.machineCode) return;
  const payload = {
    machineCode: identity.machineCode,
    hardwareComplete: Boolean(identity.hardwareComplete),
    ...(identity.hardwareAnchor ? { hardwareAnchor: identity.hardwareAnchor } : {}),
    ...(identity.bindingTag ? { bindingTag: identity.bindingTag } : {}),
  };
  for (const filePath of identityCachePaths()) {
    safeWriteJson(filePath, payload);
  }
  if (process.platform === "win32") {
    writeWindowsRegistryValue("MachineCode", payload.machineCode);
    if (payload.hardwareAnchor) writeWindowsRegistryValue("HardwareAnchor", payload.hardwareAnchor);
    if (payload.bindingTag) writeWindowsRegistryValue("BindingTag", payload.bindingTag);
  }
}

async function probeLiveHardware() {
  try {
    if (process.platform === "win32") {
      return await windowsHardwareIdentity();
    }
    if (process.platform === "darwin") {
      return await darwinHardwareIdentity();
    }
    return await genericHardwareIdentity();
  } catch {
    return {};
  }
}

async function resolveMachineIdentity({
  probeHardware = probeLiveHardware,
  readCache = readCachedIdentity,
  writeCache = writeCachedIdentity,
  platform = process.platform,
} = {}) {
  const hardware = (await probeHardware()) || {};
  const hardwareComplete = Boolean(
    String(hardware.board || "").trim()
    && String(hardware.cpu || "").trim()
    && String(hardware.mac || hardware.uuid || "").trim(),
  );
  const { board, cpu } = extractStableHardwareParts(hardware);
  const currentAnchor = computeHardwareAnchor(hardware, platform);

  const cached = readCache();
  if (cached && /^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(cached.machineCode)) {
    const hasAnchorBinding = Boolean(cached.hardwareAnchor && cached.bindingTag);
    if (hasAnchorBinding) {
      const expectedTag = computeIdentityBindingTag(currentAnchor, cached.machineCode);
      if (cached.hardwareAnchor === currentAnchor && cached.bindingTag === expectedTag) {
        const verifiedIdentity = {
          machineCode: cached.machineCode,
          hardwareComplete: cached.hardwareComplete || hardwareComplete,
          hardwareAnchor: currentAnchor,
          bindingTag: expectedTag,
        };
        writeCache(verifiedIdentity);
        return verifiedIdentity;
      }
    } else if (doesMachineCodeMatchLiveHardware(cached.machineCode, hardware, platform)) {
      const upgradedIdentity = {
        machineCode: cached.machineCode,
        hardwareComplete: cached.hardwareComplete || hardwareComplete,
        hardwareAnchor: currentAnchor,
        bindingTag: computeIdentityBindingTag(currentAnchor, cached.machineCode),
      };
      writeCache(upgradedIdentity);
      return upgradedIdentity;
    }
  }

  let targetMachineCode;

  if (platform === "win32") {
    // 改造 1：主板 UUID 兜底防线（彻底解决笔记本机器码漂移）
    // 逻辑：如果笔记本没有物理有线网卡（hardware.mac 为空），不要退回到动态 Wi-Fi 网卡，而是退回到主板出厂 UUID！
    let effectiveMac = hardware.mac;
    if (!effectiveMac && isValidSystemUuid(hardware.uuid)) {
      effectiveMac = `UUID-${hardware.uuid}`;
    }
    const mac = normalizedHardwareValue(effectiveMac, fallbackMacAddress());
    targetMachineCode = computeMachineCode(board, cpu, mac);

    // Windows 老激活自愈回溯：如果检测到本地或注册表已存在合法激活，且用历史网卡组合能匹配上，自动认领并自愈
    const healedCode = tryHealWindowsLegacyMachineCode(board, cpu, hardware.uuid);
    if (healedCode) {
      targetMachineCode = healedCode;
    }
  } else if (platform === "darwin") {
    const mac = normalizedHardwareValue(hardware.mac, fallbackMacAddress());
    targetMachineCode = computeMachineCode(board, cpu, mac);
    const healedCode = tryHealDarwinLegacyMachineCode(board, cpu);
    if (healedCode) {
      targetMachineCode = healedCode;
    }
  } else {
    const mac = normalizedHardwareValue(hardware.mac, fallbackMacAddress());
    targetMachineCode = computeMachineCode(board, cpu, mac);
  }

  const identity = {
    machineCode: targetMachineCode,
    hardwareComplete,
    hardwareAnchor: currentAnchor,
    bindingTag: computeIdentityBindingTag(currentAnchor, targetMachineCode),
  };
  writeCache(identity);
  return identity;
}

let processIdentityPromise = null;

function resetMachineIdentityCache() {
  processIdentityPromise = null;
}

async function machineIdentity() {
  if (!processIdentityPromise) {
    processIdentityPromise = resolveMachineIdentity().catch((err) => {
      processIdentityPromise = null;
      throw err;
    });
  }
  return processIdentityPromise;
}

function decodeBase64Url(value) {
  return Buffer.from(value, "base64url");
}

function verifyLicenseKey(licenseKey, machineCode, options = {}) {
  const normalizedKey = String(licenseKey || "").replace(/\s+/g, "");
  if (normalizedKey.startsWith(`${PLAIN_LICENSE_PREFIX}.`)) {
    return { valid: false, error: "旧版无签名离线密钥已停用，请登录账号兑换卡密或联系客服换发签名密钥" };
  }
  if (normalizedKey.startsWith(`${REMOTE_LICENSE_PREFIX}.`)) {
    const parts = normalizedKey.split(".");
    if (parts.length !== 3) {
      return { valid: false, error: "激活密钥格式不正确" };
    }
    try {
      const payloadBytes = decodeBase64Url(parts[1]);
      const signature = decodeBase64Url(parts[2]);
      const validSignature = crypto.verify(
        null,
        payloadBytes,
        getRemotePublicKeyPem(options?.remotePublicKeyPem, { allowOverrides: options?.allowOverrides }),
        signature,
      );
      if (!validSignature) return { valid: false, error: "激活密钥签名无效" };
      const payload = JSON.parse(payloadBytes.toString("utf8"));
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

function safeWriteJson(targetPath, value, log = () => undefined) {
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

function trialChecksum(machineCode, trialExports) {
  return crypto
    .createHash("sha256")
    .update(`${TRIAL_CHECKSUM_SALT}|${machineCode}|${trialExports}`)
    .digest("hex");
}

function createActivationManager({
  getUserDataPath,
  getInstallDir = () => "",
  getBackupDir = () => activationBackupDir(),
  getIdentity = () => machineIdentity(),
  enableRegistry,
  allowOverrides,
  log = () => undefined,
}) {
  const effectiveAllowOverrides = allowOverrides !== undefined ? Boolean(allowOverrides) : !isPackagedApp();
  let identityPromise;
  const identity = () => {
    if (!identityPromise) identityPromise = Promise.resolve(getIdentity());
    return identityPromise;
  };

  const isCustomBackup = Boolean(getBackupDir && getBackupDir !== activationBackupDir && getBackupDir() !== activationBackupDir());
  const backupDirs = isCustomBackup ? [getBackupDir()] : activationBackupDirs();
  const useRegistry = enableRegistry !== undefined ? Boolean(enableRegistry) : !isCustomBackup;

  const activationPaths = (fileName) => {
    const paths = [
      path.join(getUserDataPath(), fileName),
    ];
    for (const dir of backupDirs) {
      paths.push(path.join(dir, fileName));
    }
    const installDir = getInstallDir();
    if (installDir) paths.push(path.join(installDir, fileName));
    return uniquePaths(paths);
  };
  const licensePaths = () => activationPaths("activation-license.json");
  const trialPaths = () => activationPaths("activation-trial-v2.json");
  const migratedMarkerPaths = () => activationPaths("legacy-license-migrated.json");

  function syncJsonToPaths(paths, value) {
    for (const filePath of paths) safeWriteJson(filePath, value, log);
  }

  function readLicense(machineCode) {
    const paths = licensePaths();
    // 1. 先从文件系统备份路径读取
    for (const filePath of paths) {
      try {
        const value = readJsonFile(filePath);
        const verification = verifyLicenseKey(value.licenseKey, machineCode, { allowOverrides: effectiveAllowOverrides });
        if (verification.valid) {
          syncJsonToPaths(paths, value);
          // 确保注册表也镜像同步一份
          if (useRegistry && process.platform === "win32") {
            writeWindowsRegistryValue("LicenseKey", value.licenseKey);
            if (value.activatedAt) writeWindowsRegistryValue("ActivatedAt", value.activatedAt);
            writeWindowsRegistryValue("MachineCode", machineCode);
          }
          return value;
        }
      } catch {
        // Try the paired activation store before treating the license as absent.
      }
    }

    // 2. 改造 2：Windows 注册表镜像自愈防线
    // 如果 AppData 被清理软件删空了，从注册表读取并毫秒级自动还原写回所有文件路径！
    if (useRegistry && process.platform === "win32") {
      const regLicenseKey = readWindowsRegistryValue("LicenseKey");
      if (regLicenseKey) {
        const verification = verifyLicenseKey(regLicenseKey, machineCode, { allowOverrides: effectiveAllowOverrides });
        if (verification.valid) {
          const activatedAt = readWindowsRegistryValue("ActivatedAt") || new Date().toISOString();
          const restoredValue = {
            licenseKey: regLicenseKey,
            activatedAt,
          };
          syncJsonToPaths(paths, restoredValue);
          return restoredValue;
        }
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
    if (useRegistry && process.platform === "win32") {
      const regMachineCode = readWindowsRegistryValue("TrialMachineCode");
      const regUsedRaw = readWindowsRegistryValue("TrialUsed");
      const regChecksum = readWindowsRegistryValue("TrialChecksum");
      if (regMachineCode || regUsedRaw !== null || regChecksum) {
        const regUsed = Number.parseInt(String(regUsedRaw ?? ""), 10);
        if (
          regMachineCode === machineCode
          && Number.isInteger(regUsed)
          && regChecksum === trialChecksum(machineCode, regUsed)
        ) {
          const normalizedReg = Math.max(0, Math.min(TRIAL_LIMIT, regUsed));
          if (bestExports === null || normalizedReg > bestExports) {
            bestExports = normalizedReg;
            bestValue = {
              machineCode,
              trialExports: normalizedReg,
              checksum: trialChecksum(machineCode, normalizedReg),
            };
          }
        } else if (regMachineCode === machineCode && (bestExports === null || TRIAL_LIMIT > bestExports)) {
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
    if (useRegistry && process.platform === "win32") {
      writeWindowsRegistryValue("TrialMachineCode", machineCode);
      writeWindowsRegistryValue("TrialUsed", String(restoredValue.trialExports));
      writeWindowsRegistryValue("TrialChecksum", restoredValue.checksum);
    }
    return bestExports;
  }

  function writeTrial(machineCode, trialExports) {
    const normalized = Math.max(0, Math.min(TRIAL_LIMIT, trialExports));
    const checksum = trialChecksum(machineCode, normalized);
    syncJsonToPaths(trialPaths(), {
      machineCode,
      trialExports: normalized,
      checksum,
    });
    if (useRegistry && process.platform === "win32") {
      writeWindowsRegistryValue("TrialMachineCode", machineCode);
      writeWindowsRegistryValue("TrialUsed", String(normalized));
      writeWindowsRegistryValue("TrialChecksum", checksum);
    }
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
    const verification = verifyLicenseKey(licenseKey, currentIdentity.machineCode, { allowOverrides: effectiveAllowOverrides });
    if (!verification.valid) return { ok: false, error: verification.error, state: await getState() };
    const activatedAt = new Date().toISOString();
    syncJsonToPaths(licensePaths(), {
      licenseKey: String(licenseKey).trim(),
      activatedAt,
    });
    // 改造 2：Windows 注册表同步写入镜像
    if (useRegistry && process.platform === "win32") {
      writeWindowsRegistryValue("LicenseKey", String(licenseKey).trim());
      writeWindowsRegistryValue("ActivatedAt", activatedAt);
      writeWindowsRegistryValue("MachineCode", currentIdentity.machineCode);
    }
    const nextState = await getState();
    if (!nextState.activated) {
      log("activation:persist-failed", { machineCode: currentIdentity.machineCode });
      return { ok: false, error: "本地激活凭据写入失败，请检查系统目录权限后重试", state: nextState };
    }
    log("activation:success", { machineCode: currentIdentity.machineCode });
    return { ok: true, state: nextState };
  }

  async function recordExports(count) {
    const currentIdentity = await identity();
    if (readLicense(currentIdentity.machineCode)) return getState();
    const current = readTrial(currentIdentity.machineCode);
    writeTrial(currentIdentity.machineCode, current + Math.max(0, Number(count) || 0));
    return getState();
  }

  async function getLegacyLicenseInfo() {
    const currentIdentity = await identity();
    const license = readLicense(currentIdentity.machineCode);
    if (!license || !license.licenseKey) {
      return {
        hasLegacyLicense: false,
        licenseKey: null,
        machineCode: currentIdentity.machineCode,
        keyType: null,
        activatedAt: null,
      };
    }
    return {
      hasLegacyLicense: true,
      licenseKey: String(license.licenseKey).trim(),
      machineCode: currentIdentity.machineCode,
      keyType: detectLegacyKeyType(license.licenseKey),
      activatedAt: license.activatedAt || null,
    };
  }

  async function consumeLegacyLicense() {
    const currentIdentity = await identity();
    const existing = readLicense(currentIdentity.machineCode);
    const keyType = existing ? detectLegacyKeyType(existing.licenseKey) : null;
    for (const filePath of licensePaths()) {
      try {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
      } catch (error) {
        log("activation:consume-legacy-delete-failed", { path: filePath, error: error.message });
      }
    }
    if (useRegistry && process.platform === "win32") {
      deleteWindowsRegistryValue("LicenseKey");
      deleteWindowsRegistryValue("ActivatedAt");
    }
    const migratedAt = new Date().toISOString();
    syncJsonToPaths(migratedMarkerPaths(), {
      machineCode: currentIdentity.machineCode,
      keyType,
      migratedAt,
    });
    log("activation:legacy-consumed", {
      machineCode: currentIdentity.machineCode,
      keyType,
      hadExisting: Boolean(existing),
    });
    return {
      ok: true,
      consumed: Boolean(existing),
      machineCode: currentIdentity.machineCode,
      keyType,
      migratedAt,
    };
  }

  return {
    getState,
    activate,
    recordExports,
    getLegacyLicenseInfo,
    consumeLegacyLicense,
    trialLimit: TRIAL_LIMIT,
  };
}

module.exports = {
  HARDWARE_ANCHOR_SALT,
  LICENSE_PREFIX,
  PLAIN_LICENSE_PREFIX,
  PRODUCT_ID,
  REMOTE_LICENSE_PREFIX,
  REMOTE_PUBLIC_KEY_PEM,
  TRIAL_LIMIT,
  WINDOWS_REG_KEY,
  activationBackupDir,
  activationBackupDirs,
  allCandidateMacAddresses,
  computeHardwareAnchor,
  computeIdentityBindingTag,
  computeMachineCode,
  createActivationManager,
  darwinHardwareIdentity,
  deleteWindowsRegistryValue,
  detectLegacyKeyType,
  doesMachineCodeMatchLiveHardware,
  getRemotePublicKeyPem,
  isPackagedApp,
  isValidSystemUuid,
  machineIdentity,
  normalizeMachineCode,
  readWindowsRegistryValue,
  resetMachineIdentityCache,
  resolveMachineIdentity,
  verifyLicenseKey,
  windowsHardwareIdentity,
  writeWindowsRegistryValue,
};
