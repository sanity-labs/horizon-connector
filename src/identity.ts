/**
 * Authenticated connector identity (HRZN-910). The daemon keeps a private
 * secret in its config file and derives the public Connector ID from it; the
 * provider recomputes the derivation from the `Authorization: Bearer <secret>`
 * upgrade header, so only the secret holder can open an uplink for the ID.
 * The derivation must stay byte-identical to the provider's.
 */

import { createHash, randomBytes } from "node:crypto";

/** Domain-separation prefix for the ID derivation; shared with the provider. */
export const CONNECTOR_ID_DERIVATION_PREFIX = "horizon-connector-id:v1:";

/** A fresh daemon secret: 32 random bytes, base64url without padding (43 chars). */
export function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** `hc1_` + base64url(sha256(prefix + secret)), where `secret` is the base64url string itself. */
export function deriveConnectorId(secret: string): string {
  return "hc1_" + createHash("sha256").update(CONNECTOR_ID_DERIVATION_PREFIX + secret).digest("base64url");
}
