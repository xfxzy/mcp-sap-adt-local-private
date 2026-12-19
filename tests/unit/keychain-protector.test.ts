import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KeychainProtector } from "../../src/credentials/keychain-protector.js";

describe("KeychainProtector", () => {
  it("encrypts credentials with a key held outside the credential file", async () => {
    const protector = new KeychainProtector({
      getOrCreateKey: async () => Buffer.alloc(32, 7),
    });

    const protectedText = await protector.protect("sap-secret");

    expect(protectedText).not.toContain("sap-secret");
    expect(await protector.unprotect(protectedText)).toBe("sap-secret");
  });

  it("rejects ciphertext that was modified", async () => {
    const protector = new KeychainProtector({
      getOrCreateKey: async () => randomBytes(32),
    });
    const protectedText = await protector.protect("sap-secret");
    const payload = Buffer.from(protectedText, "base64");
    payload[payload.length - 1] ^= 1;

    await expect(
      protector.unprotect(payload.toString("base64")),
    ).rejects.toThrow(/decrypt|credential/i);
  });
});
