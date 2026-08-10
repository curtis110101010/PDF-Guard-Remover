const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const electronDistDir = path.join(rootDir, "node_modules", "electron", "dist");
const outputDir = path.join(rootDir, "build", "activation-keygen-ui");
const appDir = path.join(outputDir, "resources", "app");
const appExeName = "PDF-Guard-Remover-Keygen.exe";

function ensureInsideRoot(targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`拒绝写入项目目录外路径：${resolvedTarget}`);
  }
  return resolvedTarget;
}

function copyFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

if (process.platform !== "win32") {
  throw new Error("UI 注册机目前只在 Windows 上构建");
}
if (!fs.existsSync(path.join(electronDistDir, "electron.exe"))) {
  throw new Error("找不到 Electron 运行时，请先执行 npm install");
}

ensureInsideRoot(outputDir);
fs.rmSync(outputDir, { recursive: true, force: true });
fs.cpSync(electronDistDir, outputDir, {
  recursive: true,
  filter: (source) => !source.endsWith(".pdb"),
});

fs.renameSync(path.join(outputDir, "electron.exe"), path.join(outputDir, appExeName));
fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(appDir, { recursive: true });

copyFile(path.join(rootDir, "tools", "activation-key-generator.cjs"), path.join(appDir, "tools", "activation-key-generator.cjs"));
fs.cpSync(path.join(rootDir, "tools", "activation-keygen-ui"), path.join(appDir, "tools", "activation-keygen-ui"), {
  recursive: true,
  filter: (source) => !source.endsWith("electron-builder.json"),
});
fs.writeFileSync(
  path.join(appDir, "package.json"),
  JSON.stringify({
    name: "pdf-guard-remover-keygen",
    version: require(path.join(rootDir, "package.json")).version,
    main: "tools/activation-keygen-ui/main.cjs",
  }, null, 2),
  "utf8",
);

console.log(`\n生成完成：${path.join(outputDir, appExeName)}`);
console.log(`请分发整个目录：${outputDir}`);
