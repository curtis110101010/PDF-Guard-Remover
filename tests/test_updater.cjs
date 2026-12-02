const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const {
  compareVersions,
  getUpdateTargetKey,
  createAppUpdater,
} = require("../electron/updater.cjs");

function createStaticServer(rootDir, { delayChunkMs = 0, onRequest } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (onRequest) onRequest(req);
      const urlPath = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/+/, "");
      const filePath = path.join(rootDir, urlPath);
      if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const content = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": ext === ".json" ? "application/json" : "application/octet-stream",
        "Content-Length": content.length,
      });
      if (delayChunkMs > 0 && ext !== ".json") {
        const half = Math.floor(content.length / 2);
        res.write(content.subarray(0, half));
        setTimeout(() => {
          res.end(content.subarray(half));
        }, delayChunkMs);
      } else {
        res.end(content);
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function runTests() {
  console.log("Running updater & GitCode sync bundle automated tests...");

  // 1. Version comparison & target key resolution
  assert.strictEqual(compareVersions("0.2.9", "0.2.8"), 1);
  assert.strictEqual(compareVersions("v0.2.8", "0.2.8"), 0);
  assert.strictEqual(compareVersions("0.2.7", "0.2.8"), -1);
  assert.strictEqual(getUpdateTargetKey("win32", "x64"), "win32-x64");
  assert.strictEqual(getUpdateTargetKey("win32", "ia32"), "win32-ia32");
  assert.strictEqual(getUpdateTargetKey("darwin", "arm64"), "darwin-arm64");
  assert.strictEqual(getUpdateTargetKey("darwin", "x64"), "darwin-x64");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-updater-test-"));
  try {
    const artifactsDir = path.join(tempRoot, "artifacts");
    const stagingDir = path.join(tempRoot, "staging");
    const userDataDir = path.join(tempRoot, "userData");
    fs.mkdirSync(path.join(artifactsDir, "dist-win-x64"), { recursive: true });
    fs.mkdirSync(path.join(artifactsDir, "dist-win-ia32"), { recursive: true });
    fs.mkdirSync(path.join(artifactsDir, "dist-mac-arm64"), { recursive: true });
    fs.mkdirSync(path.join(artifactsDir, "dist-mac-x64"), { recursive: true });

    // Create deterministic mock installers (~260 KB each, split at 100 KB chunks)
    const winX64Bytes = crypto.randomBytes(260 * 1024);
    const winIa32Bytes = crypto.randomBytes(150 * 1024);
    const macArm64Bytes = crypto.randomBytes(210 * 1024);
    const macX64Bytes = crypto.randomBytes(210 * 1024);

    const winX64File = path.join(artifactsDir, "dist-win-x64", "pdf-guard-remover-setup-0.2.9-x64.exe");
    fs.writeFileSync(winX64File, winX64Bytes);
    fs.writeFileSync(path.join(artifactsDir, "dist-win-x64", "pdf-guard-remover-setup-0.2.9-x64.exe.blockmap"), "blockmap");
    fs.writeFileSync(path.join(artifactsDir, "dist-win-ia32", "pdf-guard-remover-setup-0.2.9-ia32.exe"), winIa32Bytes);
    fs.writeFileSync(path.join(artifactsDir, "dist-mac-arm64", "pdf-guard-remover-0.2.9-arm64.dmg"), macArm64Bytes);
    fs.writeFileSync(path.join(artifactsDir, "dist-mac-arm64", "pdf-guard-remover-0.2.9-arm64.zip"), Buffer.from("zip"));
    fs.writeFileSync(path.join(artifactsDir, "dist-mac-x64", "pdf-guard-remover-0.2.9-x64.dmg"), macX64Bytes);

    // 2. Test sync-gitcode-release bundle generation & GitCode release upload_url flow
    const syncModuleUrl = pathToFileURL(path.resolve(__dirname, "../scripts/sync-gitcode-release.mjs")).href;
    const { buildSyncBundle, publishGitCodeRelease } = await import(syncModuleUrl);
    const bundle = buildSyncBundle({
      artifactsDir,
      stagingDir,
      owner: "curtis110101010",
      repo: "pdf-guard-remover-released",
      tag: "v0.2.9",
      version: "0.2.9",
      publishedAt: "2026-12-01",
      releaseNotes: ["支持 GitCode 仓库自动更新", "修复若干问题"],
      chunkSize: 100 * 1024,
    });

    assert.strictEqual(bundle.manifest.version, "0.2.9");
    assert.strictEqual(Object.keys(bundle.manifest.targets).length, 4);
    assert.strictEqual(bundle.manifest.targets["win32-x64"].chunks.length, 3);
    assert.strictEqual(
      bundle.manifest.targets["win32-x64"].directUrl,
      "https://gitcode.com/curtis110101010/pdf-guard-remover-released/releases/download/v0.2.9/pdf-guard-remover-setup-0.2.9-x64.exe",
    );
    assert.strictEqual(bundle.releaseAssets.length, 5); // 4 primary + 1 mac zip
    assert.ok(fs.existsSync(path.join(stagingDir, "manifest.json")));
    assert.ok(fs.existsSync(path.join(stagingDir, "update.json")));
    assert.ok(fs.existsSync(path.join(stagingDir, "README.md")));

    // Re-point manifest rawBaseUrl to our local HTTP server for chunked end-to-end updater test
    const srv = await createStaticServer(stagingDir);
    try {
      const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(stagingDir, "manifest.json"), "utf8"));
      manifestOnDisk.rawBaseUrl = srv.baseUrl;
      for (const target of Object.values(manifestOnDisk.targets)) {
        delete target.directUrl;
      }
      fs.writeFileSync(path.join(stagingDir, "manifest.json"), JSON.stringify(manifestOnDisk, null, 2));

      let spawnedArgs = null;
      let quitCalled = false;
      const updater = createAppUpdater({
        getUserDataPath: () => userDataDir,
        getCurrentVersion: () => "0.2.8",
        platform: "win32",
        arch: "x64",
        releaseRawBase: srv.baseUrl,
        legacyUpdateJsonUrl: "",
        spawnProcess: (cmd, args, opts) => {
          spawnedArgs = { cmd, args, opts };
          return { unref: () => undefined };
        },
        quitApp: () => {
          quitCalled = true;
        },
      });

      // 3. Check update metadata
      const meta = await updater.getUpdateMetadata(true);
      assert.strictEqual(meta.ok, true);
      assert.strictEqual(meta.updateAvailable, true);
      assert.strictEqual(meta.version, "0.2.9");
      assert.strictEqual(meta.targetKey, "win32-x64");
      assert.strictEqual(meta.downloadSupported, true);
      assert.strictEqual(meta.packageInfo.chunkCount, 3);
      assert.strictEqual(meta.packageInfo.size, winX64Bytes.length);

      // 4. Download and assemble chunked installer
      const events = [];
      const downloadRes = await updater.downloadUpdate((payload) => events.push(payload));
      assert.strictEqual(downloadRes.ok, true, `downloadUpdate failed: ${downloadRes.message}`);
      assert.ok(fs.existsSync(downloadRes.path), "Assembled installer must exist");
      assert.ok(
        Buffer.compare(fs.readFileSync(downloadRes.path), winX64Bytes) === 0,
        "Reassembled installer bytes must match original installer byte-for-byte",
      );
      assert.ok(events.some((e) => e.status === "downloading"), "Should emit downloading progress");
      assert.strictEqual(events[events.length - 1].status, "downloaded", "Final event should be downloaded");

      // Verify part files were cleaned up after assembly
      const remainingParts = fs.readdirSync(path.join(userDataDir, "updates")).filter((n) => n.includes(".part"));
      assert.strictEqual(remainingParts.length, 0, "Chunk temp files should be removed after assembly");

      // 5. Launch silent auto-upgrade installer on Windows
      const installRes = await updater.installDownloadedUpdate();
      assert.strictEqual(installRes.ok, true);
      assert.strictEqual(installRes.action, "launched-installer");
      assert.strictEqual(spawnedArgs.cmd, downloadRes.path);
      assert.deepStrictEqual(spawnedArgs.args, ["/S", "--updated", "--force-run"]);
      assert.strictEqual(spawnedArgs.opts.detached, true);
      assert.strictEqual(spawnedArgs.opts.windowsHide, true);
      await new Promise((r) => setTimeout(r, 360));
      assert.strictEqual(quitCalled, true, "Windows update should quit app after launching NSIS installer");

      // 6. Test macOS install opens DMG
      let openedMacPath = "";
      const macUpdater = createAppUpdater({
        getUserDataPath: () => path.join(tempRoot, "userDataMac"),
        getCurrentVersion: () => "0.2.8",
        platform: "darwin",
        arch: "arm64",
        releaseRawBase: srv.baseUrl,
        openPath: async (p) => {
          openedMacPath = p;
          return "";
        },
      });
      const macDownload = await macUpdater.downloadUpdate();
      assert.strictEqual(macDownload.ok, true);
      assert.ok(Buffer.compare(fs.readFileSync(macDownload.path), macArm64Bytes) === 0);
      const macInstall = await macUpdater.installDownloadedUpdate();
      assert.strictEqual(macInstall.ok, true);
      assert.strictEqual(macInstall.action, "opened-dmg");
      assert.strictEqual(openedMacPath, macDownload.path);

      // 7. Test corrupted chunk detection (SHA-256 mismatch rejects tampered chunk)
      const part0Path = path.join(stagingDir, manifestOnDisk.targets["win32-x64"].chunks[0].path);
      const originalPart0 = fs.readFileSync(part0Path);
      const tampered = Buffer.from(originalPart0);
      tampered[0] = tampered[0] ^ 0xff;
      fs.writeFileSync(part0Path, tampered);

      const failUserData = path.join(tempRoot, "userDataFail");
      const failUpdater = createAppUpdater({
        getUserDataPath: () => failUserData,
        getCurrentVersion: () => "0.2.8",
        platform: "win32",
        arch: "x64",
        releaseRawBase: srv.baseUrl,
      });
      const failRes = await failUpdater.downloadUpdate();
      assert.strictEqual(failRes.ok, false, "Tampered chunk must fail SHA-256 verification");
      fs.writeFileSync(part0Path, originalPart0);

      // 8. Test cleanupOldUpdates removes old version installers
      const updatesDir = path.join(userDataDir, "updates");
      const staleInstaller = path.join(updatesDir, "pdf-guard-remover-setup-0.2.7-x64.exe");
      fs.writeFileSync(staleInstaller, "old");
      const currentUpdater = createAppUpdater({
        getUserDataPath: () => userDataDir,
        getCurrentVersion: () => "0.2.9",
        platform: "win32",
        arch: "x64",
        releaseRawBase: srv.baseUrl,
      });
      currentUpdater.cleanupOldUpdates();
      assert.strictEqual(fs.existsSync(staleInstaller), false, "Old version installer should be cleaned up");
      assert.strictEqual(fs.existsSync(downloadRes.path), false, "Already-installed version installer should be cleaned up");
    } finally {
      await srv.close();
    }

    // 9. Test cancellation during download
    const slowSrv = await createStaticServer(stagingDir, { delayChunkMs: 250 });
    try {
      const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(stagingDir, "manifest.json"), "utf8"));
      manifestOnDisk.rawBaseUrl = slowSrv.baseUrl;
      fs.writeFileSync(path.join(stagingDir, "manifest.json"), JSON.stringify(manifestOnDisk, null, 2));

      const cancelUserData = path.join(tempRoot, "userDataCancel");
      const cancelUpdater = createAppUpdater({
        getUserDataPath: () => cancelUserData,
        getCurrentVersion: () => "0.2.8",
        platform: "win32",
        arch: "x64",
        releaseRawBase: slowSrv.baseUrl,
      });
      const downloadPromise = cancelUpdater.downloadUpdate();
      setTimeout(() => {
        cancelUpdater.cancelDownload();
      }, 60);
      const cancelRes = await downloadPromise;
      assert.strictEqual(cancelRes.ok, false);
      assert.strictEqual(cancelRes.canceled, true);
    } finally {
      await slowSrv.close();
    }

    // 10. Test fallback to legacy update.json when manifest.json is missing
    const legacyDir = path.join(tempRoot, "legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "update.json"),
      JSON.stringify({ version: "0.2.9", publishedAt: "2026-12-01", releaseNotes: ["legacy note"] }),
    );
    const legacySrv = await createStaticServer(legacyDir);
    try {
      const legacyUpdater = createAppUpdater({
        getUserDataPath: () => path.join(tempRoot, "userDataLegacy"),
        getCurrentVersion: () => "0.2.8",
        releaseRawBase: `${legacySrv.baseUrl}/missing`,
        legacyUpdateJsonUrl: `${legacySrv.baseUrl}/update.json`,
      });
      const legacyMeta = await legacyUpdater.getUpdateMetadata(true);
      assert.strictEqual(legacyMeta.ok, true);
      assert.strictEqual(legacyMeta.updateAvailable, true);
      assert.strictEqual(legacyMeta.downloadSupported, false);
      assert.deepStrictEqual(legacyMeta.releaseNotes, ["legacy note"]);
    } finally {
      await legacySrv.close();
    }

    // 11. Test publishGitCodeRelease against mock GitCode API v5 (/upload_url + PUT)
    const uploadedFiles = {};
    let deletedAssetId = "";
    const apiSrv = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (req.method === "GET" && u.pathname === "/api/v5/repos/curtis110101010/pdf-guard-remover-released/releases/tags/v0.2.9") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            tag_name: "v0.2.9",
            assets: [{ id: 99, name: path.basename(winX64File) }],
          }));
          return;
        }
        if (req.method === "DELETE" && u.pathname === "/api/v5/repos/curtis110101010/pdf-guard-remover-released/releases/v0.2.9/attach_files/99") {
          deletedAssetId = "99";
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === "GET" && u.pathname === "/api/v5/repos/curtis110101010/pdf-guard-remover-released/releases/v0.2.9/upload_url") {
          const fname = u.searchParams.get("file_name");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            url: `http://127.0.0.1:${srv.address().port}/obs/${encodeURIComponent(fname)}`,
            headers: {
              "x-obs-acl": "public-read",
              "Content-Type": "application/octet-stream",
            },
          }));
          return;
        }
        if (req.method === "PUT" && u.pathname.startsWith("/obs/")) {
          const fname = decodeURIComponent(u.pathname.slice("/obs/".length));
          assert.strictEqual(req.headers["x-obs-acl"], "public-read");
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            uploadedFiles[fname] = Buffer.concat(chunks);
            res.writeHead(200);
            res.end();
          });
          return;
        }
        res.writeHead(404);
        res.end("Not found");
      });
      srv.listen(0, "127.0.0.1", () => resolve(srv));
    });

    try {
      const apiPort = apiSrv.address().port;
      const pubRes = await publishGitCodeRelease({
        owner: "curtis110101010",
        repo: "pdf-guard-remover-released",
        tag: "v0.2.9",
        tagCommitSha: "0123456789abcdef",
        releaseNotes: ["test note"],
        releaseAssets: bundle.releaseAssets,
        token: "fake-token",
        apiRoot: `http://127.0.0.1:${apiPort}/api/v5`,
      });
      assert.strictEqual(deletedAssetId, "99");
      assert.strictEqual(pubRes.uploadedCount, bundle.releaseAssets.length);
      assert.ok(Buffer.compare(uploadedFiles[path.basename(winX64File)], winX64Bytes) === 0);
    } finally {
      await new Promise((done) => apiSrv.close(done));
    }

    // 12. Test directUrl download (no ?t= cache-buster) & 403 chunk fallback
    const directSrv = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/manifest.json") {
          const base = `http://127.0.0.1:${srv.address().port}`;
          const sha = crypto.createHash("sha256").update(winX64Bytes).digest("hex");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            version: "0.3.2",
            tag: "v0.3.2",
            rawBaseUrl: base,
            targets: {
              "win32-x64": {
                filename: "pdf-guard-remover-setup-0.3.2-x64.exe",
                size: winX64Bytes.length,
                sha256: sha,
                directUrl: `${base}/releases/download/v0.3.2/pdf-guard-remover-setup-0.3.2-x64.exe`,
                chunks: [
                  {
                    path: "packages/win32-x64/pdf-guard-remover-setup-0.3.2-x64.exe.part000",
                    size: winX64Bytes.length,
                    sha256: sha,
                  },
                ],
              },
            },
          }));
          return;
        }
        if (u.pathname.endsWith(".part000")) {
          // Simulate GitCode raw 403 block on binary chunks
          res.writeHead(403, { "Content-Type": "text/plain;charset=utf-8" });
          res.end("暂不支持预览");
          return;
        }
        if (u.pathname === "/releases/download/v0.3.2/pdf-guard-remover-setup-0.3.2-x64.exe") {
          // Simulate GitCode release route returning 404 if unexpected ?t= param is appended
          if (u.search) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unexpected query string" }));
            return;
          }
          res.writeHead(302, { Location: "/cdn/pdf-guard-remover-setup-0.3.2-x64.exe?auth_key=mock" });
          res.end();
          return;
        }
        if (u.pathname === "/cdn/pdf-guard-remover-setup-0.3.2-x64.exe") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": winX64Bytes.length,
          });
          res.end(winX64Bytes);
          return;
        }
        res.writeHead(404);
        res.end("Not found");
      });
      srv.listen(0, "127.0.0.1", () => resolve(srv));
    });

    try {
      const directBase = `http://127.0.0.1:${directSrv.address().port}`;
      const directUserData = path.join(tempRoot, "userDataDirect");
      const directUpdater = createAppUpdater({
        getUserDataPath: () => directUserData,
        getCurrentVersion: () => "0.3.1",
        platform: "win32",
        arch: "x64",
        releaseRawBase: directBase,
        legacyUpdateJsonUrl: "",
      });
      const directMeta = await directUpdater.getUpdateMetadata(true);
      assert.strictEqual(directMeta.ok, true);
      assert.strictEqual(directMeta.downloadSupported, true);
      const directEvents = [];
      const directRes = await directUpdater.downloadUpdate((p) => directEvents.push(p));
      assert.strictEqual(directRes.ok, true, `directUrl download failed: ${directRes.message}`);
      assert.ok(Buffer.compare(fs.readFileSync(directRes.path), winX64Bytes) === 0);
      assert.strictEqual(directEvents[directEvents.length - 1].progress.downloadedBytes, winX64Bytes.length);
    } finally {
      await new Promise((done) => directSrv.close(done));
    }

    // 13. Test fallback to chunks when directUrl returns 404
    const fallbackSrv = await createStaticServer(stagingDir);
    try {
      const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(stagingDir, "manifest.json"), "utf8"));
      manifestOnDisk.rawBaseUrl = fallbackSrv.baseUrl;
      manifestOnDisk.targets["win32-x64"].directUrl = `${fallbackSrv.baseUrl}/missing-release-asset.exe`;
      fs.writeFileSync(path.join(stagingDir, "manifest.json"), JSON.stringify(manifestOnDisk, null, 2));

      const fallbackUpdater = createAppUpdater({
        getUserDataPath: () => path.join(tempRoot, "userDataFallback"),
        getCurrentVersion: () => "0.2.8",
        platform: "win32",
        arch: "x64",
        releaseRawBase: fallbackSrv.baseUrl,
        legacyUpdateJsonUrl: "",
      });
      const fallbackRes = await fallbackUpdater.downloadUpdate();
      assert.strictEqual(fallbackRes.ok, true, `fallback to chunks failed: ${fallbackRes.message}`);
      assert.ok(Buffer.compare(fs.readFileSync(fallbackRes.path), winX64Bytes) === 0);
    } finally {
      await fallbackSrv.close();
    }

    console.log("All updater & sync tests passed!");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
