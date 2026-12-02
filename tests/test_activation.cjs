const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const {
  createActivationManager,
  machineIdentity,
  resetMachineIdentityCache,
  resolveMachineIdentity,
  computeHardwareAnchor,
  computeIdentityBindingTag,
  doesMachineCodeMatchLiveHardware,
  detectLegacyKeyType,
  verifyLicenseKey,
  computeMachineCode,
  allCandidateMacAddresses,
  activationBackupDirs,
  isValidSystemUuid,
  readWindowsRegistryValue,
  writeWindowsRegistryValue,
  deleteWindowsRegistryValue,
  REMOTE_LICENSE_PREFIX,
  REMOTE_PUBLIC_KEY_PEM,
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

  // Test 8: PLAIN1 无签名激活密钥已彻底停用
  const samplePayload = {
    v: 2,
    product: "pdf-guard-remover",
    machineCode: darwinCode1,
    license: "permanent",
  };
  const base64UrlPayload = Buffer.from(JSON.stringify(samplePayload), "utf8").toString("base64url");
  const samplePlainKey = `PLAIN1.${base64UrlPayload}`;
  const plainVerify = verifyLicenseKey(samplePlainKey, darwinCode1);
  assert.strictEqual(plainVerify.valid, false, "Unsigned PLAIN1 key must be rejected");
  assert.strictEqual(detectLegacyKeyType(samplePlainKey), null, "detectLegacyKeyType must ignore PLAIN1");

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

  // 改造 2 验证：Windows 注册表镜像写入与自愈防线（使用带 Ed25519 签名的 PDFGR2 密钥）+ 试用次数注册表防篡改
  if (process.platform === "win32") {
    console.log("Testing Windows registry mirror & self-healing...");
    // 备份当前可能存在的注册表项以便测试后恢复
    const originalRegLicense = readWindowsRegistryValue("LicenseKey");
    const originalRegActivatedAt = readWindowsRegistryValue("ActivatedAt");
    const originalRegMachineCode = readWindowsRegistryValue("MachineCode");
    const originalRegTrialMachine = readWindowsRegistryValue("TrialMachineCode");
    const originalRegTrialUsed = readWindowsRegistryValue("TrialUsed");
    const originalRegTrialChecksum = readWindowsRegistryValue("TrialChecksum");
    const prevPubEnvForReg = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;

    const regTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-reg-heal-test-"));
    try {
      const { publicKey: regPub, privateKey: regPriv } = crypto.generateKeyPairSync("ed25519");
      process.env.PDF_GUARD_LEASE_PUBLIC_KEY = regPub.export({ type: "spki", format: "pem" }).toString();

      const regManager = createActivationManager({
        getUserDataPath: () => regTestDir,
        getInstallDir: () => regTestDir,
        getBackupDir: () => path.join(regTestDir, "backup"),
        enableRegistry: true,
      });

      // 生成测试用有效 Ed25519 签名密钥
      const testKeyPayload = Buffer.from(JSON.stringify({
        v: 2,
        product: "pdf-guard-remover",
        machineCode: identity.machineCode,
        license: "permanent",
        grantId: "grant_reg_test",
      }), "utf8");
      const testKeySig = crypto.sign(null, testKeyPayload, regPriv);
      const testKey = `${REMOTE_LICENSE_PREFIX}.${testKeyPayload.toString("base64url")}.${testKeySig.toString("base64url")}`;

      // 试用额度注册表镜像自愈测试（未激活前）
      const trialExportRes = await regManager.recordExports(1);
      assert.strictEqual(trialExportRes.trialUsed, 1);
      assert.strictEqual(readWindowsRegistryValue("TrialUsed"), "1");
      assert.strictEqual(readWindowsRegistryValue("TrialMachineCode"), identity.machineCode);
      const trialFileInUser = path.join(regTestDir, "activation-trial-v2.json");
      const trialFileInBackup = path.join(regTestDir, "backup", "activation-trial-v2.json");
      if (fs.existsSync(trialFileInUser)) fs.unlinkSync(trialFileInUser);
      if (fs.existsSync(trialFileInBackup)) fs.unlinkSync(trialFileInBackup);
      const healedTrialState = await regManager.getState();
      assert.strictEqual(healedTrialState.trialUsed, 1, "Trial quota must self-heal from Windows registry when files are deleted");
      assert.strictEqual(healedTrialState.trialRemaining, 0);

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

      // 验证 getLegacyLicenseInfo() 与 consumeLegacyLicense()
      const legacyInfoBefore = await regManager.getLegacyLicenseInfo();
      assert.strictEqual(legacyInfoBefore.hasLegacyLicense, true, "Should detect valid local legacy license");
      assert.strictEqual(legacyInfoBefore.licenseKey, testKey, "Legacy licenseKey should match");
      assert.strictEqual(legacyInfoBefore.machineCode, identity.machineCode, "Legacy machineCode should match");
      assert.strictEqual(legacyInfoBefore.keyType, "PDFGR2", "Legacy keyType should be PDFGR2");
      assert.ok(legacyInfoBefore.activatedAt, "Legacy activatedAt should be present");

      const consumeRes = await regManager.consumeLegacyLicense();
      assert.strictEqual(consumeRes.ok, true, "consumeLegacyLicense should succeed");
      assert.strictEqual(consumeRes.consumed, true, "consumeLegacyLicense should report consumed=true");
      assert.strictEqual(fs.existsSync(licenseFileInUser), false, "userData license file should be deleted");
      assert.strictEqual(fs.existsSync(licenseFileInBackup), false, "backup license file should be deleted");
      assert.strictEqual(readWindowsRegistryValue("LicenseKey"), null, "Registry LicenseKey should be deleted");
      assert.strictEqual(readWindowsRegistryValue("ActivatedAt"), null, "Registry ActivatedAt should be deleted");
      assert.strictEqual(readWindowsRegistryValue("MachineCode"), identity.machineCode, "Registry MachineCode should be preserved");

      const markerPath = path.join(regTestDir, "legacy-license-migrated.json");
      assert.strictEqual(fs.existsSync(markerPath), true, "Migration marker file should exist");
      const markerData = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      assert.strictEqual(markerData.machineCode, identity.machineCode, "Marker machineCode should match");
      assert.strictEqual(markerData.keyType, "PDFGR2", "Marker keyType should match");

      const legacyInfoAfter = await regManager.getLegacyLicenseInfo();
      assert.strictEqual(legacyInfoAfter.hasLegacyLicense, false, "Legacy license should no longer exist after consume");
      const stateAfterConsume = await regManager.getState();
      assert.strictEqual(stateAfterConsume.activated, false, "Activation state should be false after consuming legacy license");
      console.log("[OK] Windows registry self-healing and legacy consume verified successfully!");
    } finally {
      if (prevPubEnvForReg === undefined) {
        delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
      } else {
        process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevPubEnvForReg;
      }
      // 清理测试目录
      fs.rmSync(regTestDir, { recursive: true, force: true });
      // 恢复原注册表内容
      if (originalRegLicense) {
        writeWindowsRegistryValue("LicenseKey", originalRegLicense);
        if (originalRegActivatedAt) writeWindowsRegistryValue("ActivatedAt", originalRegActivatedAt);
        if (originalRegMachineCode) writeWindowsRegistryValue("MachineCode", originalRegMachineCode);
      } else {
        deleteWindowsRegistryValue("LicenseKey");
        deleteWindowsRegistryValue("ActivatedAt");
        if (originalRegMachineCode) {
          writeWindowsRegistryValue("MachineCode", originalRegMachineCode);
        }
      }
      if (originalRegTrialMachine && originalRegTrialUsed !== null && originalRegTrialChecksum) {
        writeWindowsRegistryValue("TrialMachineCode", originalRegTrialMachine);
        writeWindowsRegistryValue("TrialUsed", originalRegTrialUsed);
        writeWindowsRegistryValue("TrialChecksum", originalRegTrialChecksum);
      } else {
        deleteWindowsRegistryValue("TrialMachineCode");
        deleteWindowsRegistryValue("TrialUsed");
        deleteWindowsRegistryValue("TrialChecksum");
      }
    }
  }

  // Test 11: Non-registry legacy license inspection & consumption (signed PDFGR2)
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-legacy-consume-test-"));
  const prevPubEnv11 = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
  try {
    const { publicKey: pub11, privateKey: priv11 } = crypto.generateKeyPairSync("ed25519");
    process.env.PDF_GUARD_LEASE_PUBLIC_KEY = pub11.export({ type: "spki", format: "pem" }).toString();

    const customMachine = "AAAA-BBBB-CCCC-DDDD-1111-2222-3333-4444";
    const legacyManager = createActivationManager({
      getUserDataPath: () => legacyDir,
      getInstallDir: () => path.join(legacyDir, "install"),
      getBackupDir: () => path.join(legacyDir, "backup"),
      getIdentity: async () => ({ machineCode: customMachine, hardwareComplete: true }),
      enableRegistry: false,
    });

    const emptyLegacy = await legacyManager.getLegacyLicenseInfo();
    assert.strictEqual(emptyLegacy.hasLegacyLicense, false, "No legacy license initially");
    assert.strictEqual(emptyLegacy.keyType, null, "keyType should be null initially");

    const plainAttempt = await legacyManager.activate(`PLAIN1.${Buffer.from(JSON.stringify({
      v: 2,
      product: "pdf-guard-remover",
      machineCode: customMachine,
      license: "permanent",
    }), "utf8").toString("base64url")}`);
    assert.strictEqual(plainAttempt.ok, false, "PLAIN1 activation must be rejected");

    const pdfgr2PayloadBytes = Buffer.from(JSON.stringify({
      v: 2,
      product: "pdf-guard-remover",
      machineCode: customMachine,
      license: "permanent",
      grantId: "grant_nonreg_1",
    }), "utf8");
    const pdfgr2Sig = crypto.sign(null, pdfgr2PayloadBytes, priv11);
    const signedLegacyKey = `PDFGR2.${pdfgr2PayloadBytes.toString("base64url")}.${pdfgr2Sig.toString("base64url")}`;

    const actRes = await legacyManager.activate(signedLegacyKey);
    assert.strictEqual(actRes.ok, true, "Offline PDFGR2 activation should succeed");

    const info = await legacyManager.getLegacyLicenseInfo();
    assert.strictEqual(info.hasLegacyLicense, true);
    assert.strictEqual(info.keyType, "PDFGR2");
    assert.strictEqual(info.licenseKey, signedLegacyKey);

    await legacyManager.consumeLegacyLicense();
    const afterInfo = await legacyManager.getLegacyLicenseInfo();
    assert.strictEqual(afterInfo.hasLegacyLicense, false);
    assert.strictEqual(fs.existsSync(path.join(legacyDir, "activation-license.json")), false);
    assert.strictEqual(fs.existsSync(path.join(legacyDir, "backup", "activation-license.json")), false);
    assert.strictEqual(fs.existsSync(path.join(legacyDir, "install", "activation-license.json")), false);
    assert.strictEqual(fs.existsSync(path.join(legacyDir, "legacy-license-migrated.json")), true);
  } finally {
    if (prevPubEnv11 === undefined) {
      delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
    } else {
      process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevPubEnv11;
    }
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }

  // Test 12: PDFGR2 remote offline-permanent Ed25519 verification & lifecycle
  const pinnedRemoteKey = crypto.createPublicKey(REMOTE_PUBLIC_KEY_PEM);
  assert.strictEqual(pinnedRemoteKey.asymmetricKeyType, "ed25519", "REMOTE_PUBLIC_KEY_PEM must be Ed25519");
  const backendPubKeyPath = path.join(__dirname, "../cloudflare-backend/lease-public-key.pem");
  if (fs.existsSync(backendPubKeyPath)) {
    const backendPem = fs.readFileSync(backendPubKeyPath, "utf8").trim();
    assert.strictEqual(
      REMOTE_PUBLIC_KEY_PEM.trim(),
      backendPem,
      "REMOTE_PUBLIC_KEY_PEM must match cloudflare-backend/lease-public-key.pem",
    );
  }

  const pdfgr2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-pdfgr2-test-"));
  const prevLeasePubEnv = process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
  try {
    const { publicKey: testPub, privateKey: testPriv } = crypto.generateKeyPairSync("ed25519");
    const { privateKey: wrongPriv } = crypto.generateKeyPairSync("ed25519");
    process.env.PDF_GUARD_LEASE_PUBLIC_KEY = testPub.export({ type: "spki", format: "pem" }).toString();

    const machine2 = "1234-5678-9ABC-DEF0-1234-5678-9ABC-DEF0";
    const otherMachine = "0000-0000-0000-0000-0000-0000-0000-0001";
    const signPdfgr2 = (payload, privKey) => {
      const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
      const sigBytes = crypto.sign(null, payloadBytes, privKey);
      return `${REMOTE_LICENSE_PREFIX}.${payloadBytes.toString("base64url")}.${sigBytes.toString("base64url")}`;
    };

    const validPayload = {
      v: 2,
      product: "pdf-guard-remover",
      license: "permanent",
      machineCode: machine2,
      grantId: "grant_test_1",
      issuedAt: new Date().toISOString(),
    };
    const validKey = signPdfgr2(validPayload, testPriv);
    const verifyOk = verifyLicenseKey(validKey, machine2);
    assert.strictEqual(verifyOk.valid, true, "Valid PDFGR2 key must verify");
    assert.strictEqual(verifyOk.payload.grantId, "grant_test_1");

    // Wrong signature must fail
    const wrongSigKey = signPdfgr2(validPayload, wrongPriv);
    assert.strictEqual(verifyLicenseKey(wrongSigKey, machine2).valid, false, "Wrong Ed25519 signature must fail");

    // Tampered payload must fail
    const [prefix, , sig] = validKey.split(".");
    const tamperedB64 = Buffer.from(JSON.stringify({ ...validPayload, machineCode: otherMachine }), "utf8").toString("base64url");
    assert.strictEqual(verifyLicenseKey(`${prefix}.${tamperedB64}.${sig}`, otherMachine).valid, false, "Tampered PDFGR2 payload must fail");

    // Wrong machineCode must fail
    assert.strictEqual(verifyLicenseKey(validKey, otherMachine).valid, false, "Mismatched machineCode must fail");

    // Activate, inspect via getLegacyLicenseInfo, and consume via consumeLegacyLicense
    const mgr2 = createActivationManager({
      getUserDataPath: () => pdfgr2Dir,
      getInstallDir: () => path.join(pdfgr2Dir, "install"),
      getBackupDir: () => path.join(pdfgr2Dir, "backup"),
      getIdentity: async () => ({ machineCode: machine2, hardwareComplete: true }),
      enableRegistry: false,
    });
    const act2 = await mgr2.activate(validKey);
    assert.strictEqual(act2.ok, true, "PDFGR2 activation should succeed");
    assert.strictEqual(act2.state.activated, true);
    assert.strictEqual(act2.state.permanent, true);

    const legacy2 = await mgr2.getLegacyLicenseInfo();
    assert.strictEqual(legacy2.hasLegacyLicense, true);
    assert.strictEqual(legacy2.keyType, "PDFGR2");
    assert.strictEqual(legacy2.licenseKey, validKey);

    const consume2 = await mgr2.consumeLegacyLicense();
    assert.strictEqual(consume2.ok, true);
    assert.strictEqual(consume2.consumed, true);
    assert.strictEqual(consume2.keyType, "PDFGR2");
    const legacy2After = await mgr2.getLegacyLicenseInfo();
    assert.strictEqual(legacy2After.hasLegacyLicense, false);
    assert.strictEqual((await mgr2.getState()).activated, false);

    // Test 13: allowOverrides: false ignores PDF_GUARD_LEASE_PUBLIC_KEY & remotePublicKeyPem option
    const testPubPem = testPub.export({ type: "spki", format: "pem" }).toString();
    assert.strictEqual(
      verifyLicenseKey(validKey, machine2, { allowOverrides: false, remotePublicKeyPem: testPubPem }).valid,
      false,
      "allowOverrides: false must reject keys signed by test private key even with env & override PEM set"
    );
    console.log("[OK] PDFGR2 remote offline-permanent Ed25519 & allowOverrides lock tests passed!");
  } finally {
    if (prevLeasePubEnv === undefined) {
      delete process.env.PDF_GUARD_LEASE_PUBLIC_KEY;
    } else {
      process.env.PDF_GUARD_LEASE_PUBLIC_KEY = prevLeasePubEnv;
    }
    fs.rmSync(pdfgr2Dir, { recursive: true, force: true });
  }

  // Test 14: Hardware-anchor binding for machineIdentity cache (prevents cross-machine cloning)
  {
    const hwA = {
      board: "BOARD-ALPHA-001",
      cpu: "CPU-ALPHA-001",
      uuid: "11111111-2222-3333-4444-555555555555",
      mac: "AA:BB:CC:DD:EE:01",
    };
    const hwA_dongleChanged = {
      board: "BOARD-ALPHA-001",
      cpu: "CPU-ALPHA-001",
      uuid: "11111111-2222-3333-4444-555555555555",
      mac: "AA:BB:CC:DD:EE:99",
    };
    const hwB = {
      board: "BOARD-BETA-999",
      cpu: "CPU-BETA-999",
      uuid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      mac: "11:22:33:44:55:66",
    };

    let store = null;
    const idA = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwA,
      readCache: () => store,
      writeCache: (val) => { store = val; },
    });
    assert.ok(idA.hardwareAnchor && idA.bindingTag, "New identity must include hardwareAnchor and bindingTag");
    assert.strictEqual(
      idA.bindingTag,
      computeIdentityBindingTag(computeHardwareAnchor(hwA, "win32"), idA.machineCode),
    );

    // 14a. Same motherboard/CPU/UUID with changed NIC keeps cached machineCode
    const idA_replugged = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwA_dongleChanged,
      readCache: () => store,
      writeCache: (val) => { store = val; },
    });
    assert.strictEqual(idA_replugged.machineCode, idA.machineCode, "NIC change on same machine must preserve cached machineCode");

    // 14b. Copying cache onto foreign hardware rejects cloned cache and generates Machine B's code
    const clonedFromA = { ...store };
    let storeB = clonedFromA;
    const idB = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwB,
      readCache: () => storeB,
      writeCache: (val) => { storeB = val; },
    });
    assert.notStrictEqual(idB.machineCode, idA.machineCode, "Foreign hardware must reject cloned cache");

    // 14c. Tampering machineCode inside cache invalidates bindingTag
    let tamperedCache = { ...store, machineCode: "FFFF-FFFF-FFFF-FFFF-FFFF-FFFF-FFFF-FFFF" };
    const idTampered = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwA,
      readCache: () => tamperedCache,
      writeCache: (val) => { tamperedCache = val; },
    });
    assert.strictEqual(idTampered.machineCode, idA.machineCode, "Tampered machineCode must be ignored and recomputed");

    // 14d. Legacy un-anchored cache upgrades if matching live hardware, rejects if copied to foreign hardware
    const legacyCodeA = computeMachineCode(hwA.board, hwA.cpu, hwA.mac);
    let legacyStoreA = { machineCode: legacyCodeA, hardwareComplete: true };
    const upgradedA = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwA,
      readCache: () => legacyStoreA,
      writeCache: (val) => { legacyStoreA = val; },
    });
    assert.strictEqual(upgradedA.machineCode, legacyCodeA);
    assert.ok(upgradedA.hardwareAnchor && upgradedA.bindingTag, "Legacy matching cache should upgrade with hardwareAnchor");

    let legacyClonedOnB = { machineCode: legacyCodeA, hardwareComplete: true };
    const rejectedOnB = await resolveMachineIdentity({
      platform: "win32",
      probeHardware: async () => hwB,
      readCache: () => legacyClonedOnB,
      writeCache: (val) => { legacyClonedOnB = val; },
    });
    assert.notStrictEqual(rejectedOnB.machineCode, legacyCodeA, "Legacy un-anchored cache copied to foreign hardware must be rejected");
    assert.strictEqual(doesMachineCodeMatchLiveHardware(legacyCodeA, hwA, "win32"), true);
    assert.strictEqual(doesMachineCodeMatchLiveHardware(legacyCodeA, hwB, "win32"), false);
    resetMachineIdentityCache();
    console.log("[OK] Hardware-anchor cache binding tests passed!");
  }

  console.log("[OK] All activation automated tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Activation test failed:", err);
  process.exit(1);
});
