const fs = require("fs");
const path = require("path");
const JavaScriptObfuscator = require("javascript-obfuscator");

const ROOT_DIR = path.resolve(__dirname, "..");
const SOURCE_DIR = path.join(ROOT_DIR, "electron");
const OUTPUT_DIR = path.join(ROOT_DIR, "build", "electron-protected");

const OBFUSCATOR_OPTIONS = {
  target: "node",
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  log: false,
  numbersToExpressions: false,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 8,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayCallsTransformThreshold: 0.5,
  stringArrayEncoding: ["base64"],
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 1,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 2,
  stringArrayWrappersType: "variable",
  stringArrayThreshold: 0.8,
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

function obfuscateElectronSources() {
  if (!fs.existsSync(SOURCE_DIR)) {
    throw new Error(`Missing electron source directory: ${SOURCE_DIR}`);
  }

  fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const entries = fs.readdirSync(SOURCE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".cjs"))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (entries.length === 0) {
    throw new Error(`No .cjs files found in ${SOURCE_DIR}`);
  }

  const protectedFiles = [];
  for (const entry of entries) {
    const srcPath = path.join(SOURCE_DIR, entry.name);
    const outPath = path.join(OUTPUT_DIR, entry.name);
    const sourceCode = fs.readFileSync(srcPath, "utf8");
    const obfuscatedCode = JavaScriptObfuscator.obfuscate(sourceCode, OBFUSCATOR_OPTIONS).getObfuscatedCode();

    // Syntax self-check inside CommonJS wrapper
    new Function("exports", "require", "module", "__filename", "__dirname", obfuscatedCode);

    fs.writeFileSync(outPath, obfuscatedCode, "utf8");
    protectedFiles.push(entry.name);
  }

  console.log(`[obfuscate:electron] Obfuscated ${protectedFiles.length} files -> ${OUTPUT_DIR}: ${protectedFiles.join(", ")}`);
  return protectedFiles;
}

module.exports = async function beforePack() {
  obfuscateElectronSources();
};

module.exports.obfuscateElectronSources = obfuscateElectronSources;

if (require.main === module) {
  try {
    obfuscateElectronSources();
  } catch (err) {
    console.error("[obfuscate:electron] Failed:", err);
    process.exit(1);
  }
}
