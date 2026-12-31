/**
 * Connector ID derivation: the vector is shared with the provider
 * (persona's connector-provider) so both sides agree byte for byte.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveConnectorId, generateSecret } from "../src/identity.js";

test("derivation matches the shared test vector", () => {
  assert.equal(
    deriveConnectorId("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
    "hc1_2CEcDkLlmnRf3CmDyu-E_1bgEQ2IO4vKKDZYo0R2Y0Y",
  );
});

test("secrets are 32 random bytes in unpadded base64url and IDs have the hc1 shape", () => {
  const a = generateSecret();
  const b = generateSecret();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(a, "base64url").length, 32);
  assert.notEqual(a, b);
  const id = deriveConnectorId(a);
  assert.match(id, /^hc1_[A-Za-z0-9_-]{43}$/);
  assert.equal(id.length, 47);
  assert.notEqual(id, deriveConnectorId(b));
});
