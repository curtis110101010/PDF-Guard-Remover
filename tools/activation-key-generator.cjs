const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const PRODUCT_ID = "pdf-guard-remover";
const LICENSE_PREFIX = "PDFGR1";
const DEFAULT_PRIVATE_KEY = path.join(os.homedir(), ".pdf-guard-remover-license", "activation-private.pem");

function normalizeMachineCode(value) {
  return String(value || "").trim().toUpperCase().replace(/[^0-9A-F]/g, "").match(/.{1,4}/g)?.join("-") || "";
}

function generateLicense(machineCode, privateKeyPath) {
  const normalizedMachineCode = normalizeMachineCode(machineCode);
  if (!/^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(normalizedMachineCode)) {
    throw new Error("机器码格式不正确，应为 32 位十六进制字符");
  }
  if (!fs.existsSync(privateKeyPath)) {
    throw new Error(`找不到激活私钥：${privateKeyPath}`);
  }
  const payloadBytes = Buffer.from(JSON.stringify({
    v: 1,
    product: PRODUCT_ID,
    machineCode: normalizedMachineCode,
    license: "permanent",
  }), "utf8");
  const signature = crypto.sign(null, payloadBytes, fs.readFileSync(privateKeyPath));
  return `${LICENSE_PREFIX}.${payloadBytes.toString("base64url")}.${signature.toString("base64url")}`;
}

async function main() {
  const privateKeyPath = process.env.PDF_GUARD_ACTIVATION_PRIVATE_KEY || DEFAULT_PRIVATE_KEY;
  let machineCode = process.argv[2];
  if (!machineCode) {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    machineCode = await new Promise((resolve) => prompt.question("请输入买家机器码：", resolve));
    prompt.close();
  }
  const licenseKey = generateLicense(machineCode, privateKeyPath);
  let clipboardMessage = "";
  if (process.platform === "win32") {
    const copied = spawnSync("clip.exe", [], { input: licenseKey, encoding: "utf8", windowsHide: true });
    if (!copied.error && copied.status === 0) clipboardMessage = "\n密钥已复制到剪贴板。";
  }
  process.stdout.write(`\n永久激活密钥：\n${licenseKey}\n${clipboardMessage}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`生成失败：${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_PRIVATE_KEY,
  LICENSE_PREFIX,
  PRODUCT_ID,
  generateLicense,
  normalizeMachineCode,
};
