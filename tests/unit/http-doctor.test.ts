import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(async () => ({ reachable: true, systemInformationAvailable: false })),
  inspectCertificate: vi.fn(),
  context: {
    config: {
      systems: [{
        id: "HTTP",
        connection: { protocol: "http" },
        auth: { credentialRef: "HTTP" },
        access: { read: true, adtDevelopmentWrite: false, businessApiWrite: false },
      }],
    },
    credentialStore: { has: vi.fn(async () => true) },
  },
}));

vi.mock("../../src/runtime/context.js", () => ({
  createRuntimeContext: vi.fn(async () => mocks.context),
}));
vi.mock("../../src/tls/certificate.js", () => ({
  inspectCertificate: mocks.inspectCertificate,
}));
vi.mock("../../src/tools/read/system-tools.js", () => ({
  AdtSystemHealthProbe: class { inspect = mocks.inspect; },
}));

import { buildCli } from "../../src/cli/commands.js";

afterEach(() => vi.restoreAllMocks());

describe("HTTP diagnostics", () => {
  it("checks ADT reachability and reports TLS as not applicable", async () => {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await buildCli().parseAsync(["node", "cli", "doctor", "HTTP"]);
    const result = JSON.parse(String(output.mock.calls[0][0]));
    expect(result).toMatchObject([{
      systemId: "HTTP",
      protocol: "http",
      credentialPresent: true,
      reachable: true,
      tls: { applicable: false, writeAllowed: false },
    }]);
    expect(mocks.inspect).toHaveBeenCalledWith(mocks.context.config.systems[0]);
    expect(mocks.inspectCertificate).not.toHaveBeenCalled();
  });
});
