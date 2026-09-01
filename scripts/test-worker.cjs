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

const python = findPython();
console.log(`[test:worker] Using Python: ${python}`);

const result = spawnSync(python, ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"], {
  stdio: "inherit",
  shell: false,
  cwd: path.resolve(__dirname, ".."),
});

if (result.error) {
  console.error(`[test:worker] Failed to run tests:`, result.error);
  process.exit(1);
}

process.exit(result.status ?? 0);
