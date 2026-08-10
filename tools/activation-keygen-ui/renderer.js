const privateKeyPathInput = document.querySelector("#private-key-path");
const privateKeyStatus = document.querySelector("#private-key-status");
const selectPrivateKeyButton = document.querySelector("#select-private-key");
const machineCodeInput = document.querySelector("#machine-code");
const generateButton = document.querySelector("#generate");
const clearButton = document.querySelector("#clear");
const licenseKeyOutput = document.querySelector("#license-key");
const message = document.querySelector("#message");

function setMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("error", isError);
}

function normalizeMachineCode(value) {
  const normalized = String(value || "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
  return normalized.match(/.{1,4}/g)?.join("-") || "";
}

function updateMachineCodeFormat() {
  const formatted = normalizeMachineCode(machineCodeInput.value);
  if (formatted !== machineCodeInput.value) machineCodeInput.value = formatted;
}

async function loadDefaults() {
  try {
    const result = await window.keygenApi.defaultPrivateKey();
    privateKeyPathInput.value = result.privateKeyPath;
    privateKeyStatus.textContent = result.privateKeyExists ? "私钥已就绪" : "未找到私钥";
    privateKeyStatus.classList.toggle("missing", !result.privateKeyExists);
  } catch (error) {
    privateKeyStatus.textContent = "检查失败";
    privateKeyStatus.classList.add("missing");
    setMessage(error.message || "读取默认私钥失败", true);
  }
}

async function selectPrivateKey() {
  const selected = await window.keygenApi.selectPrivateKey();
  if (!selected) return;
  privateKeyPathInput.value = selected;
  privateKeyStatus.textContent = "已选择私钥";
  privateKeyStatus.classList.remove("missing");
}

async function generate() {
  updateMachineCodeFormat();
  setMessage("");
  licenseKeyOutput.value = "";
  generateButton.disabled = true;
  try {
    const result = await window.keygenApi.generate({
      machineCode: machineCodeInput.value,
      privateKeyPath: privateKeyPathInput.value,
    });
    machineCodeInput.value = result.machineCode;
    licenseKeyOutput.value = result.licenseKey;
    licenseKeyOutput.select();
    setMessage("已生成永久激活密钥，并复制到剪贴板。");
  } catch (error) {
    setMessage(error.message || "生成失败", true);
  } finally {
    generateButton.disabled = false;
  }
}

machineCodeInput.addEventListener("blur", updateMachineCodeFormat);
machineCodeInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") generate();
});
selectPrivateKeyButton.addEventListener("click", selectPrivateKey);
generateButton.addEventListener("click", generate);
clearButton.addEventListener("click", () => {
  machineCodeInput.value = "";
  licenseKeyOutput.value = "";
  setMessage("");
  machineCodeInput.focus();
});

loadDefaults();
