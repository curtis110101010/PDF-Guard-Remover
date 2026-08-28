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

  // Test 4: Manager instance initialization
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-activation-test-"));
  try {
    const manager = createActivationManager({
      getUserDataPath: () => tempDir,
      getInstallDir: () => tempDir,
    });
    const state = await manager.getState();
    assert.strictEqual(state.trialLimit, TRIAL_LIMIT, `Trial limit should be ${TRIAL_LIMIT}`);
    assert.strictEqual(state.machineCode, identity.machineCode, "State machine code should match identity");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log("✓ All activation automated tests passed successfully!");
}

runTests().catch((err) => {
  console.error("Activation test failed:", err);
  process.exit(1);
});
