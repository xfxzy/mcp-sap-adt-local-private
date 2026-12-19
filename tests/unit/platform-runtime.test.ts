import { describe, expect, it } from "vitest";
import {
  credentialBackendForPlatform,
  defaultDataRootForPlatform,
} from "../../src/runtime/platform.js";

describe("platform runtime defaults", () => {
  it("uses macOS Keychain and Application Support on Darwin", () => {
    expect(credentialBackendForPlatform("darwin")).toBe("keychain");
    expect(
      defaultDataRootForPlatform("darwin", "/Users/tester", undefined, undefined),
    ).toBe("/Users/tester/Library/Application Support/mcp-sap-adt-local");
  });

  it("keeps DPAPI and LOCALAPPDATA behavior on Windows", () => {
    expect(credentialBackendForPlatform("win32")).toBe("dpapi");
    expect(
      defaultDataRootForPlatform(
        "win32",
        "C:/Users/tester",
        "C:/LocalAppData",
        "C:/AppData",
      ),
    ).toBe("C:/LocalAppData/mcp-sap-adt-local");
  });
});
