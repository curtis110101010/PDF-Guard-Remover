const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");

function findPython() {
  const root = path.resolve(__dirname, "..");
  const venvPyWin = path.join(root, ".venv", "Scripts", "python.exe");
  const venvPyPosix = path.join(root, ".venv", "bin", "python");
  if (fs.existsSync(venvPyWin)) return venvPyWin;
  if (fs.existsSync(venvPyPosix)) return venvPyPosix;

  // In CI (GitHub Actions), use the exact python configured by setup-python on PATH
  if (process.env.CI || process.env.GITHUB_ACTIONS) {
    return process.platform === "win32" ? "python" : "python3";
  }

  if (process.platform === "win32") {
    const checkPy = spawnSync("py", ["-3.12", "-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (checkPy.status === 0 && checkPy.stdout.trim()) {
      return checkPy.stdout.trim();
    }
    return "python";
  }
  return "python3";
}

const root = path.resolve(__dirname, "..");
const python = findPython();
console.log(`[build:worker] Using Python: ${python}`);

const workerOutDir = path.join(root, "build", "worker");
if (fs.existsSync(workerOutDir)) {
  fs.rmSync(workerOutDir, { recursive: true, force: true });
}

const has64BitOnnx = spawnSync(
  python,
  ["-c", "import struct, importlib.util, sys; sys.exit(0 if struct.calcsize('P') == 8 and importlib.util.find_spec('onnxruntime') else 1)"],
  { windowsHide: true },
).status === 0;

if (!has64BitOnnx) {
  console.log("[build:worker] 32-bit Python or missing onnxruntime detected; building worker without onnxruntime.");
}

const args = [
  "-m",
  "PyInstaller",
  "--clean",
  "--noconfirm",
  "--onedir",
  "--name",
  "pdf-worker",
  "--distpath",
  "build/worker",
  "--workpath",
  "build/pyinstaller",
  "--specpath",
  "build",
  ...(has64BitOnnx ? ["--collect-all", "onnxruntime"] : []),
  "--collect-all",
  "cv2",
  "scripts/pdf_worker.py",
];

const result = spawnSync(python, args, {
  stdio: "inherit",
  shell: false,
  cwd: root,
});

if (result.error) {
  console.error(`[build:worker] Failed to run PyInstaller:`, result.error);
  process.exit(1);
}

process.exit(result.status ?? 0);
