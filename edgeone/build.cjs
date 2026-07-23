const fs = require("fs");
const path = require("path");

const root = __dirname;
const source = path.join(root, "update.json");
const outputDir = path.join(root, "dist");

if (!fs.existsSync(source)) {
  throw new Error("update.json was not found.");
}

JSON.parse(fs.readFileSync(source, "utf8"));
fs.rmSync(outputDir, { recursive: true, force: true });
fs.mkdirSync(outputDir, { recursive: true });
fs.copyFileSync(source, path.join(outputDir, "update.json"));
