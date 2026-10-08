const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  createActivationManager,
  machineIdentity,
  verifyLicenseKey,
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

  console.log("✓ All activation automated tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Activation test failed:", err);
  process.exit(1);
});
