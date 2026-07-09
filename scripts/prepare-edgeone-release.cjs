const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const releaseDir = path.join(root, "release");
const targetDir = path.join(root, "edgeone-release");
const siteDir = path.join(root, "edgeone-site");
const siteUpdateDir = path.join(siteDir, "pdf-guard-remover");
const packageJson = require(path.join(root, "package.json"));
const productName = packageJson.build.productName;
const packageName = packageJson.name;
const version = packageJson.version;
const installerName = `${packageName}-setup-${version}.exe`;

const requiredPatterns = [
  /^latest\.yml$/i,
  new RegExp(`^${escapeRegExp(installerName)}$`, "i"),
  new RegExp(`^${escapeRegExp(installerName)}\\.blockmap$`, "i"),
];

if (!fs.existsSync(releaseDir)) {
  throw new Error("release directory does not exist. Run npm run dist:win first.");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

fs.rmSync(targetDir, { recursive: true, force: true });
fs.mkdirSync(targetDir, { recursive: true });
fs.rmSync(siteDir, { recursive: true, force: true });
fs.mkdirSync(siteUpdateDir, { recursive: true });

const copied = [];
for (const item of fs.readdirSync(releaseDir)) {
  if (!requiredPatterns.some((pattern) => pattern.test(item))) continue;
  fs.copyFileSync(path.join(releaseDir, item), path.join(targetDir, item));
  fs.copyFileSync(path.join(releaseDir, item), path.join(siteUpdateDir, item));
  copied.push(item);
}

if (!copied.some((item) => item.toLowerCase() === "latest.yml")) {
  throw new Error("latest.yml was not found in release directory.");
}

if (!copied.includes(installerName)) {
  throw new Error(`${installerName} was not found in release directory.`);
}

const latestPath = path.join(targetDir, "latest.yml");
const latestYml = fs.readFileSync(latestPath, "utf8");
const referencedFiles = new Set(
  Array.from(latestYml.matchAll(/^\s*(?:url|path):\s*['"]?(.+?)['"]?\s*$/gim), (match) => match[1]).filter(Boolean),
);
for (const referencedFile of referencedFiles) {
  if (!copied.includes(referencedFile)) {
    throw new Error(`latest.yml references "${referencedFile}", but it was not copied to edgeone-release.`);
  }
}

console.log("Prepared EdgeOne update files:");
for (const item of copied) {
  console.log(`- edgeone-release/${item}`);
  console.log(`- edgeone-site/pdf-guard-remover/${item}`);
}
