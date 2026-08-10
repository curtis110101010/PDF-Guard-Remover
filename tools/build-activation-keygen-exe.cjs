const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const buildDir = path.join(rootDir, "build");
const blobPath = path.join(buildDir, "activation-key-generator.blob");
const exePath = path.join(buildDir, "activation-key-generator.exe");
const seaConfigPath = path.join(buildDir, "activation-key-generator.sea.json");
const postjectCliPath = path.join(rootDir, "node_modules", "postject", "dist", "cli.js");
const seaFuse = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

if (process.platform !== "win32") {
  throw new Error("activation-key-generator.exe 只能在 Windows 上构建");
}

fs.mkdirSync(buildDir, { recursive: true });
fs.writeFileSync(
  seaConfigPath,
  JSON.stringify({
    main: path.join(rootDir, "tools", "activation-key-generator.cjs"),
    output: blobPath,
    disableExperimentalSEAWarning: true,
  }, null, 2),
);

if (fs.existsSync(exePath)) fs.rmSync(exePath, { force: true });
if (fs.existsSync(blobPath)) fs.rmSync(blobPath, { force: true });

run(process.execPath, ["--experimental-sea-config", seaConfigPath]);
fs.copyFileSync(process.execPath, exePath);
run(process.execPath, [postjectCliPath, exePath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", seaFuse, "--overwrite"]);

console.log(`\n生成完成：${exePath}`);
