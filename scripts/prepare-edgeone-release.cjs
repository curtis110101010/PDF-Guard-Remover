const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const siteDir = path.join(root, "edgeone-site");
const metadataDir = path.join(root, "edgeone");
const packageJson = require(path.join(root, "package.json"));
const version = packageJson.version;

fs.rmSync(siteDir, { recursive: true, force: true });
fs.mkdirSync(siteDir, { recursive: true });

const requiredFiles = ["update.json", "package.json", "build.cjs"];
for (const fileName of requiredFiles) {
  if (!fs.existsSync(path.join(metadataDir, fileName))) {
    throw new Error(`edgeone/${fileName} was not found.`);
  }
}

const metadataSourcePath = path.join(metadataDir, "update.json");
if (!fs.existsSync(metadataSourcePath)) {
  throw new Error("edgeone/update.json was not found.");
}
const metadata = JSON.parse(fs.readFileSync(metadataSourcePath, "utf8"));
if (metadata.version !== version) {
  throw new Error(`edgeone/update.json version (${metadata.version}) must match package.json version (${version}).`);
}
for (const fileName of requiredFiles) {
  fs.copyFileSync(path.join(metadataDir, fileName), path.join(siteDir, fileName));
}

require(path.join(siteDir, "build.cjs"));
console.log("Prepared EdgeOne Pages project:");
console.log("- edgeone-site/package.json");
console.log("- edgeone-site/build.cjs");
console.log("- edgeone-site/update.json");
console.log("- edgeone-site/dist/update.json");
