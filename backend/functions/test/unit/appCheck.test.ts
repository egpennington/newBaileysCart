import assert from "node:assert/strict";
import { test } from "node:test";
import { appCheckEnforced, callableOptions } from "../../src/callable/appCheck.js";

// BC-PLAY-READY-01 R1a (PL-PP-WP03-51 local part): App Check is enforced everywhere except the demo emulator.
test("App Check is enforced in any deployed or unrecognized runtime", () => {
  assert.equal(appCheckEnforced({}), true);
  assert.equal(appCheckEnforced({ GCLOUD_PROJECT: "bc-closedtest" }), true);
  assert.equal(appCheckEnforced({ FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "bc-closedtest" }), true);
  assert.equal(appCheckEnforced({ FUNCTIONS_EMULATOR: "false", GCLOUD_PROJECT: "demo-newbaileyscart" }), true);
  assert.equal(appCheckEnforced({ FUNCTIONS_EMULATOR: "TRUE", GCLOUD_PROJECT: "demo-newbaileyscart" }), true);
  assert.equal(appCheckEnforced({ GCLOUD_PROJECT: "demo-newbaileyscart" }), true);
  assert.deepEqual(callableOptions({}), { enforceAppCheck: true });
});

test("App Check is not enforced only in the Functions emulator with a demo- project", () => {
  assert.equal(appCheckEnforced({ FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "demo-newbaileyscart" }), false);
  assert.equal(appCheckEnforced({ FUNCTIONS_EMULATOR: "true", GCP_PROJECT: "demo-x" }), false);
  assert.deepEqual(callableOptions({ FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "demo-newbaileyscart" }), { enforceAppCheck: false });
});
