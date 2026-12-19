import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { execFile } from "node:child_process";

const VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyProvider {
  getOrCreateKey(): Promise<Buffer>;
}

type SecurityRunner = (args: string[]) => Promise<string>;

function runSecurity(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      args,
      { encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(new Error("macOS Keychain operation failed"));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

export class MacKeychainKeyProvider implements KeyProvider {
  constructor(
    private readonly service = "mcp-sap-adt-local",
    private readonly account = "credential-encryption-key-v1",
    private readonly run: SecurityRunner = runSecurity,
  ) {}

  async getOrCreateKey(): Promise<Buffer> {
    try {
      return this.decodeKey(
        await this.run([
          "find-generic-password",
          "-a",
          this.account,
          "-s",
          this.service,
          "-w",
        ]),
      );
    } catch {
      const encoded = randomBytes(KEY_BYTES).toString("base64");
      await this.run([
        "add-generic-password",
        "-a",
        this.account,
        "-s",
        this.service,
        "-w",
        encoded,
        "-U",
      ]);
      return this.decodeKey(encoded);
    }
  }

  private decodeKey(encoded: string): Buffer {
    const key = Buffer.from(encoded, "base64");
    if (key.length !== KEY_BYTES) {
      throw new Error("macOS Keychain credential key is invalid");
    }
    return key;
  }
}

export class KeychainProtector {
  constructor(private readonly keys: KeyProvider = new MacKeychainKeyProvider()) {}

  async protect(value: string): Promise<string> {
    const key = await this.keys.getOrCreateKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([VERSION]), iv, tag, ciphertext]).toString(
      "base64",
    );
  }

  async unprotect(value: string): Promise<string> {
    try {
      const payload = Buffer.from(value, "base64");
      if (payload.length < 1 + IV_BYTES + TAG_BYTES || payload[0] !== VERSION) {
        throw new Error("invalid payload");
      }
      const key = await this.keys.getOrCreateKey();
      const iv = payload.subarray(1, 1 + IV_BYTES);
      const tag = payload.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
      const ciphertext = payload.subarray(1 + IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new Error("Credential decryption failed");
    }
  }
}
