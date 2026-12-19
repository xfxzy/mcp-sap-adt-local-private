import { join } from "node:path";

export type CredentialBackend = "dpapi" | "keychain";

export function credentialBackendForPlatform(
  platform: NodeJS.Platform,
): CredentialBackend {
  if (platform === "win32") return "dpapi";
  if (platform === "darwin") return "keychain";
  throw new Error(`Unsupported credential platform: ${platform}`);
}

export function defaultDataRootForPlatform(
  platform: NodeJS.Platform,
  home: string,
  localAppData: string | undefined,
  appData: string | undefined,
): string {
  if (platform === "win32") {
    const base = localAppData ?? appData;
    if (!base) throw new Error("LOCALAPPDATA or APPDATA is required on Windows");
    return join(base, "mcp-sap-adt-local");
  }
  if (platform === "darwin") {
    if (!home) throw new Error("A home directory is required on macOS");
    return join(home, "Library", "Application Support", "mcp-sap-adt-local");
  }
  throw new Error(`Unsupported data platform: ${platform}`);
}
