import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  captureSapGuiScreenshot,
  type DesktopWindowInfo,
  parsePngDimensions,
  resolveScreenshotPath,
  selectSapGuiWindow,
} from "../../src/desktop-gui/screenshot.js";

const script = await readFile(
  new URL("../../scripts/desktop-gui/bridge.js", import.meta.url),
  "utf8",
);
type Session = ReturnType<typeof mockSession>;

function mockSession(sid: string, client: string, user: string, id: string) {
  const presses: string[] = [];
  return {
    presses,
    getId: () => id,
    getInfo: () => ({
      getSystemName: () => sid,
      getClient: () => client,
      getUser: () => user,
      getTransaction: () => "ZIVL_WB_P",
      getProgram: () => "ZIVL_WB_P",
      getScreenNumber: () => "0100",
      isScriptingModeReadOnly: () => false,
    }),
    findById: (control: string) => ({ press: () => presses.push(control) }),
  };
}

function invoke(
  sessions: Session[],
  action: object,
  expiresAt = Date.now() + 10_000,
) {
  const collection = <T>(items: T[]) => ({
    getLength: () => items.length,
    elementAt: (index: number) => items[index],
  });
  let result = "";
  runInNewContext(script, {
    request: {
      sid: "S4D",
      client: "210",
      user: "CONSULTANT",
      action,
      expiresAt,
    },
    outputFile: "result.json",
    application: {
      getConnections: () =>
        collection([{ getSessions: () => collection(sessions) }]),
      getUtils: () => ({
        openFile: () => 1,
        writeLine: (_: number, line: string) => {
          result = line;
        },
        closeFile() {},
      }),
    },
  });
  return JSON.parse(result);
}

describe("SAP GUI for Java session binding", () => {
  const button = "wnd[0]/usr/btnSOURCE";
  const id = "/app/con[0]/ses[1]";
  const action = { kind: "press", transaction: "ZIVL_WB_P", controlId: button };

  it("presses the control only on the matching system, client and user", () => {
    const allowed = mockSession("S4D", "210", "CONSULTANT", id);
    const wrongUser = mockSession("S4D", "210", "OTHER", "/app/con[0]/ses[2]");
    const wrongClient = mockSession(
      "S4D",
      "610",
      "CONSULTANT",
      "/app/con[1]/ses[0]",
    );
    expect(invoke([wrongUser, wrongClient, allowed], action)).toMatchObject({
      ok: true,
      sessionId: id,
    });
    expect(allowed.presses).toEqual([button]);
    expect(wrongUser.presses).toEqual([]);
    expect(wrongClient.presses).toEqual([]);
  });

  it("requires an explicit session when the same user has two matches", () => {
    const first = mockSession("S4D", "210", "CONSULTANT", id);
    const second = mockSession(
      "S4D",
      "210",
      "CONSULTANT",
      "/app/con[0]/ses[2]",
    );
    expect(invoke([first, second], action)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/sessionId/),
    });
    expect(first.presses).toEqual([]);
    expect(second.presses).toEqual([]);
    expect(
      invoke([first, second], { ...action, sessionId: second.getId() }),
    ).toMatchObject({ ok: true, sessionId: second.getId() });
    expect(second.presses).toEqual([button]);
  });

  it("refuses an unexpected transaction or an expired request before pressing", () => {
    const session = mockSession("S4D", "210", "CONSULTANT", id);
    expect(invoke([session], { ...action, transaction: "SE37" })).toMatchObject(
      { ok: false, error: expect.stringMatching(/transaction/i) },
    );
    expect(invoke([session], action, 0)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/expired/i),
    });
    expect(session.presses).toEqual([]);
  });
});

function makeFakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("SAP GUI screenshot window selection", () => {
  const sampleWindows: DesktopWindowInfo[] = [
    {
      windowId: 101,
      title: "S4H (1) (400)",
      bounds: { x: 0, y: 33, width: 1470, height: 850 },
    },
    {
      windowId: 102,
      title: "SAP GUI for Java",
      bounds: { x: 0, y: 33, width: 1470, height: 850 },
    },
    {
      windowId: 103,
      title: "Global script: mcp-sap-gui.js",
      bounds: { x: 100, y: 100, width: 600, height: 400 },
    },
    {
      windowId: 104,
      title: "提示",
      bounds: { x: 400, y: 250, width: 420, height: 180 },
    },
  ];

  it("matches the configured SID and client window while excluding logon pad and script editor", () => {
    const selected = selectSapGuiWindow(sampleWindows, {
      sid: "S4H",
      client: "400",
    });
    expect(selected.window.windowId).toBe(101);
    expect(selected.otherWindows.map((w) => w.windowId)).toEqual([104]);
  });

  it("disambiguates multiple windows for the same SID/client using sessionId or fails clearly", () => {
    const multi: DesktopWindowInfo[] = [
      {
        windowId: 201,
        title: "S4H (1) (400)",
        bounds: { x: 0, y: 33, width: 1470, height: 850 },
      },
      {
        windowId: 202,
        title: "S4H (2) (400)",
        bounds: { x: 40, y: 60, width: 1470, height: 850 },
      },
    ];
    expect(() =>
      selectSapGuiWindow(multi, { sid: "S4H", client: "400" }),
    ).toThrow(/Multiple SAP GUI windows match S4H\/400/);

    const picked = selectSapGuiWindow(multi, {
      sid: "S4H",
      client: "400",
      sessionId: "/app/con[1]/ses[1]",
    });
    expect(picked.window.windowId).toBe(202);
  });

  it("allows targeting a modal popup by windowTitle or windowId", () => {
    const byTitle = selectSapGuiWindow(sampleWindows, {
      sid: "S4H",
      client: "400",
      windowTitle: "提示",
    });
    expect(byTitle.window.windowId).toBe(104);

    const byId = selectSapGuiWindow(sampleWindows, {
      sid: "S4H",
      client: "400",
      windowId: 104,
    });
    expect(byId.window.windowId).toBe(104);
  });

  it("reports missing Screen Recording permission when all SAP windows have empty titles", () => {
    const untitled: DesktopWindowInfo[] = [
      {
        windowId: 301,
        title: "",
        bounds: { x: 0, y: 33, width: 1470, height: 850 },
      },
    ];
    expect(() =>
      selectSapGuiWindow(untitled, { sid: "S4H", client: "400" }),
    ).toThrow(/Screen/i);
  });
});

describe("SAP GUI screenshot path and capture pipeline", () => {
  it("validates outputPath and generates a default PNG path when omitted", () => {
    const generated = resolveScreenshotPath("/tmp/sap-shots", "SAH");
    expect(generated).toMatch(/^\/tmp\/sap-shots\/SAH-\d{8}-\d{6}-[a-f0-9]{8}\.png$/);
    expect(resolveScreenshotPath("/tmp/sap-shots", "SAH", "/tmp/out/oby6.png")).toBe(
      "/tmp/out/oby6.png",
    );
    expect(() =>
      resolveScreenshotPath("/tmp/sap-shots", "SAH", "relative/oby6.png"),
    ).toThrow(/absolute/i);
    expect(() =>
      resolveScreenshotPath("/tmp/sap-shots", "SAH", "/tmp/out/oby6.jpg"),
    ).toThrow(/\.png/i);
  });

  it("parses PNG dimensions from IHDR header", () => {
    expect(parsePngDimensions(makeFakePng(2940, 1700))).toEqual({
      width: 2940,
      height: 1700,
    });
  });

  it("captures the matched window and returns both metadata and inline base64 PNG", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sap-shot-test-"));
    try {
      const targetPath = join(dir, "nested", "oby6.png");
      const png = makeFakePng(1440, 900);
      const capturedIds: number[] = [];

      const outcome = await captureSapGuiScreenshot(
        {
          systemId: "SAH",
          sid: "S4H",
          client: "400",
          defaultDir: join(dir, "default"),
          outputPath: targetPath,
          includeImage: true,
        },
        {
          listWindows: async () => [
            {
              windowId: 555,
              title: "S4H (1) (400)",
              bounds: { x: 0, y: 33, width: 1440, height: 900 },
            },
          ],
          captureWindow: async (windowId, filePath) => {
            capturedIds.push(windowId);
            await writeFile(filePath, png);
          },
        },
      );

      expect(capturedIds).toEqual([555]);
      expect(outcome.metadata).toMatchObject({
        ok: true,
        windowId: 555,
        windowTitle: "S4H (1) (400)",
        path: targetPath,
        width: 1440,
        height: 900,
        bytes: png.length,
        systemId: "SAH",
        sid: "S4H",
        client: "400",
        source: "SAP GUI for Java",
      });
      expect(outcome.imageBase64).toBe(png.toString("base64"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits inline image when includeImage is false and resizes only preview for oversized PNGs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sap-shot-large-"));
    try {
      const noImg = await captureSapGuiScreenshot(
        {
          systemId: "SAH",
          sid: "S4H",
          client: "400",
          defaultDir: join(dir, "default"),
          includeImage: false,
        },
        {
          listWindows: async () => [
            {
              windowId: 556,
              title: "S4H (1) (400)",
              bounds: { x: 0, y: 33, width: 1200, height: 800 },
            },
          ],
          captureWindow: async (_windowId, filePath) => {
            await writeFile(filePath, makeFakePng(1200, 800));
          },
        },
      );
      expect(noImg.imageBase64).toBeUndefined();
      expect(noImg.metadata.path.startsWith(join(dir, "default"))).toBe(true);

      const largePng = Buffer.concat([
        makeFakePng(3840, 2160),
        Buffer.alloc(1_600_000, 1),
      ]);
      const smallPreview = makeFakePng(1600, 900);
      let resized = false;
      const largeOutcome = await captureSapGuiScreenshot(
        {
          systemId: "SAH",
          sid: "S4H",
          client: "400",
          defaultDir: join(dir, "default"),
          includeImage: true,
        },
        {
          listWindows: async () => [
            {
              windowId: 556,
              title: "S4H (1) (400)",
              bounds: { x: 0, y: 33, width: 1920, height: 1080 },
            },
          ],
          captureWindow: async (_windowId, filePath) => {
            await writeFile(filePath, largePng);
          },
          resizeForPreview: async (_source, target) => {
            resized = true;
            await writeFile(target, smallPreview);
          },
        },
      );
      expect(resized).toBe(true);
      expect(largeOutcome.imageBase64).toBe(smallPreview.toString("base64"));
      expect((await readFile(largeOutcome.metadata.path)).length).toBe(
        largePng.length,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
