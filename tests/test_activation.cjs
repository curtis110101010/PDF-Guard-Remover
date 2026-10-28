const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const {
  createActivationManager,
  machineIdentity,
  verifyLicenseKey,
  computeMachineCode,
  allCandidateMacAddresses,
  activationBackupDirs,
  isValidSystemUuid,
  readWindowsRegistryValue,
  writeWindowsRegistryValue,
  WINDOWS_REG_KEY,
  TRIAL_LIMIT,
} = require("../electron/activation.cjs");

async function runTests() {
  console.log("Running activation & security automated tests...");

  // Test 1: Machine Identity generation and format
  const identity = await machineIdentity();
  console.log("Detected Machine Code:", identity.machineCode);
  assert.ok(identity.machineCode, "Machine code should not be empty");
  assert.ok(
    /^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(identity.machineCode),
    `Machine code should be 32 hex digits in 8 blocks (got ${identity.machineCode})`
  );

  // Test 2: Machine Identity caching speed
  const startTime = Date.now();
  const cachedIdentity = await machineIdentity();
  const duration = Date.now() - startTime;
  assert.strictEqual(cachedIdentity.machineCode, identity.machineCode, "Cached identity should match");
  assert.ok(duration < 200, `Cached identity lookup should take < 200ms (took ${duration}ms)`);

  // Test 3: Invalid license verification
  const invalid1 = verifyLicenseKey("INVALID-KEY-12345", identity.machineCode);
  assert.strictEqual(invalid1.valid, false, "Arbitrary invalid key should fail");

  const invalid2 = verifyLicenseKey("PDFGR1.badpayload.badsig", identity.machineCode);
  assert.strictEqual(invalid2.valid, false, "Corrupted prefix/payload should fail");

  // Test 4: Manager instance initialization & trial quota
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-activation-test-"));
  try {
    const manager = createActivationManager({
      getUserDataPath: () => tempDir,
      getInstallDir: () => tempDir,
      getBackupDir: () => path.join(tempDir, "backup"),
    });
    const state = await manager.getState();
    assert.strictEqual(state.trialLimit, 1, `Trial limit should be 1 (got ${state.trialLimit})`);
    assert.strictEqual(state.trialUsed, 0, "Initial trial used should be 0");
    assert.strictEqual(state.trialRemaining, 1, "Initial trial remaining should be 1");
    assert.strictEqual(state.activated, false, "Initial state should not be activated");
    assert.strictEqual(state.machineCode, identity.machineCode, "State machine code should match identity");

    // Test 5: Trial export recording & quota deduction
    const afterOneExport = await manager.recordExports(1);
    assert.strictEqual(afterOneExport.trialUsed, 1, "Trial used should be 1 after recording 1 export");
    assert.strictEqual(afterOneExport.trialRemaining, 0, "Trial remaining should be 0 after recording 1 export");

    // Test 6: Subsequent exports remain capped at trial limit
    const afterMoreExports = await manager.recordExports(1);
    assert.strictEqual(afterMoreExports.trialUsed, 1, "Trial used should cap at trial limit of 1");
    assert.strictEqual(afterMoreExports.trialRemaining, 0, "Trial remaining should stay 0");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  // Test 7: macOS 专用平台机器码计算恒定性（解耦网卡 MAC 波动）
  const testBoard = "C02G1234MD6R";
  const testCpu = "51B69168-1234-5678-ABCD-EF0123456789";
  const darwinCode1 = computeMachineCode(testBoard, testCpu, "DARWIN-PLATFORM");
  const darwinCode2 = computeMachineCode(testBoard, testCpu, "DARWIN-PLATFORM");
  assert.strictEqual(darwinCode1, darwinCode2, "Darwin machine code should be 100% deterministic");
  assert.ok(/^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(darwinCode1), "Darwin code should follow standard 32-hex format");

  // Test 8: PLAIN1 激活密钥验证
  const samplePayload = {
    v: 2,
    product: "pdf-guard-remover",
    machineCode: darwinCode1,
    license: "permanent",
  };
  const base64UrlPayload = Buffer.from(JSON.stringify(samplePayload), "utf8").toString("base64url");
  const samplePlainKey = `PLAIN1.${base64UrlPayload}`;
  const plainVerifySuccess = verifyLicenseKey(samplePlainKey, darwinCode1);
  assert.strictEqual(plainVerifySuccess.valid, true, "PLAIN1 key should verify successfully with matching machine code");
  const plainVerifyMismatch = verifyLicenseKey(samplePlainKey, "0000-1111-2222-3333-4444-5555-6666-7777");
  assert.strictEqual(plainVerifyMismatch.valid, false, "PLAIN1 key should fail with mismatched machine code");

  // Test 9: 候选网卡枚举完整性
  const candidates = allCandidateMacAddresses();
  assert.ok(Array.isArray(candidates), "Candidates should be an array");
  assert.ok(candidates.includes("NO-WIRED-MAC"), "Candidates should include NO-WIRED-MAC");

  // Test 10: 多备份路径容灾配置有效性
  const backupDirs = activationBackupDirs();
  assert.ok(backupDirs.length >= 1, "Should have at least 1 backup directory");
  for (const bDir of backupDirs) {
    assert.ok(typeof bDir === "string" && bDir.length > 0, "Backup dir should be non-empty string");
  }

  // 改造 1 验证：主板 UUID 兜底防线（轻薄笔记本无有线网卡测试）
  console.log("Testing Windows motherboard UUID fallback...");
  assert.strictEqual(isValidSystemUuid("03C00218-044D-0521-DA06-930700080009"), true, "Valid GUID should pass");
  assert.strictEqual(isValidSystemUuid("4C4C4544-004B-4810-8057-C2C04F343832"), true, "Dell GUID should pass");
  assert.strictEqual(isValidSystemUuid("00000000-0000-0000-0000-000000000000"), false, "All zero GUID must fail");
  assert.strictEqual(isValidSystemUuid("FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"), false, "All F GUID must fail");
  assert.strictEqual(isValidSystemUuid("To be filled by O.E.M."), false, "OEM placeholder must fail");
  assert.strictEqual(isValidSystemUuid("Default string"), false, "Default string placeholder must fail");

  // 验证当笔记本无有线网卡时，使用出厂主板 UUID 计算机器码恒定不变
  const laptopBoard = "BaseBoard-123456";
  const laptopCpu = "BFEBFBFF000906EA";
  const laptopUuid = "4C4C4544-004B-4810-8057-C2C04F343832";
  const laptopCode1 = computeMachineCode(laptopBoard, laptopCpu, `UUID-${laptopUuid}`);
  const laptopCode2 = computeMachineCode(laptopBoard, laptopCpu, `UUID-${laptopUuid}`);
  assert.strictEqual(laptopCode1, laptopCode2, "Laptop UUID machine code should be 100% deterministic");
  assert.ok(/^(?:[0-9A-F]{4}-){7}[0-9A-F]{4}$/.test(laptopCode1), "Laptop code should follow 32-hex standard");

  // 改造 2 验证：Windows 注册表镜像写入与自愈防线
  if (process.platform === "win32") {
    console.log("Testing Windows registry mirror & self-healing...");
    // 备份当前可能存在的注册表项以便测试后恢复
    const originalRegLicense = readWindowsRegistryValue("LicenseKey");
    const originalRegActivatedAt = readWindowsRegistryValue("ActivatedAt");
    const originalRegMachineCode = readWindowsRegistryValue("MachineCode");

    const regTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-reg-heal-test-"));
    try {
      const regManager = createActivationManager({
        getUserDataPath: () => regTestDir,
        getInstallDir: () => regTestDir,
        getBackupDir: () => path.join(regTestDir, "backup"),
        enableRegistry: true,
      });

      // 生成测试用有效密钥
      const testKeyPayload = {
        v: 2,
        product: "pdf-guard-remover",
        machineCode: identity.machineCode,
        license: "permanent",
      };
      const testKey = `PLAIN1.${Buffer.from(JSON.stringify(testKeyPayload), "utf8").toString("base64url")}`;

      // 执行激活：应同时写入文件系统和 Windows 注册表
      const activateResult = await regManager.activate(testKey);
      assert.strictEqual(activateResult.ok, true, "Activation should succeed");

      // 验证注册表已镜像写入
      const regReadLicense = readWindowsRegistryValue("LicenseKey");
      assert.strictEqual(regReadLicense, testKey, "Registry should contain mirrored LicenseKey");
      const regReadCode = readWindowsRegistryValue("MachineCode");
      assert.strictEqual(regReadCode, identity.machineCode, "Registry should contain mirrored MachineCode");

      // 模拟极端场景：清理软件把整个 AppData 文件夹下的所有激活文件彻底删除！
      const licenseFileInUser = path.join(regTestDir, "activation-license.json");
      const licenseFileInBackup = path.join(regTestDir, "backup", "activation-license.json");
      if (fs.existsSync(licenseFileInUser)) fs.unlinkSync(licenseFileInUser);
      if (fs.existsSync(licenseFileInBackup)) fs.unlinkSync(licenseFileInBackup);
      assert.strictEqual(fs.existsSync(licenseFileInUser), false, "File in userData deleted");
      assert.strictEqual(fs.existsSync(licenseFileInBackup), false, "File in backup deleted");

      // 再次创建或读取 manager 状态：触发注册表毫秒级自愈！
      const healedState = await regManager.getState();
      assert.strictEqual(healedState.activated, true, "State should remain activated via registry self-healing");
      assert.strictEqual(healedState.permanent, true, "State should be permanent");

      // 验证文件系统已自动被注册表自愈还原！
      assert.strictEqual(fs.existsSync(licenseFileInUser), true, "File in userData should be restored from registry");
      const restoredJson = JSON.parse(fs.readFileSync(licenseFileInUser, "utf8"));
      assert.strictEqual(restoredJson.licenseKey, testKey, "Restored file content should match original license");
      console.log("✓ Windows registry self-healing verified successfully!");
    } finally {
      // 清理测试目录
      fs.rmSync(regTestDir, { recursive: true, force: true });
      // 恢复原注册表内容
      if (originalRegLicense) {
        writeWindowsRegistryValue("LicenseKey", originalRegLicense);
        writeWindowsRegistryValue("ActivatedAt", originalRegActivatedAt);
        writeWindowsRegistryValue("MachineCode", originalRegMachineCode);
      } else {
        spawnSync("reg.exe", ["delete", WINDOWS_REG_KEY, "/f"], { windowsHide: true });
      }
    }
  }

  console.log("✓ All activation automated tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Activation test failed:", err);
  process.exit(1);
});
