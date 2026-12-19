import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
const MAX_INLINE_IMAGE_BYTES = 1_500_000;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface DesktopWindowInfo {
  windowId: number;
  title: string;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface SelectWindowOptions {
  sid: string;
  client: string;
  sessionId?: string;
  windowId?: number;
  windowTitle?: string;
}

export interface WindowSelection {
  window: DesktopWindowInfo;
  otherWindows: DesktopWindowInfo[];
}

export interface ScreenshotParams {
  systemId: string;
  sid: string;
  client: string;
  defaultDir: string;
  launcherPath?: string;
  sessionId?: string;
  windowId?: number;
  windowTitle?: string;
  outputPath?: string;
  includeImage: boolean;
  timeoutMs?: number;
}

export interface ScreenshotDependencies {
  listWindows: () => Promise<DesktopWindowInfo[]>;
  captureWindow: (windowId: number, outputPath: string) => Promise<void>;
  resizeForPreview?: (sourcePath: string, targetPath: string) => Promise<void>;
}

export interface ScreenshotOutcome {
  metadata: {
    ok: true;
    path: string;
    windowId: number;
    windowTitle: string;
    bounds: DesktopWindowInfo["bounds"];
    width: number | null;
    height: number | null;
    bytes: number;
    otherWindows: DesktopWindowInfo[];
    systemId: string;
    sid: string;
    client: string;
    source: "SAP GUI for Java";
  };
  imageBase64?: string;
}

const desktopWindowSchema = z.object({
  windowId: z.number().int().positive(),
  title: z.string(),
  bounds: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
});

function isScriptEditorTitle(title: string): boolean {
  return (
    title.startsWith("Global script:") ||
    title.startsWith("Local script:") ||
    /^\/app\/con\[\d+\]\/ses\[\d+\]:/.test(title)
  );
}

function isLogonPadTitle(title: string): boolean {
  return title.trim().toLowerCase() === "sap gui for java";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesSystemWindow(title: string, sid: string, client: string): boolean {
  const escapedSid = escapeRegExp(sid);
  const escapedClient = escapeRegExp(client);
  const sapJavaPattern = new RegExp(
    `^${escapedSid}\\s*\\(\\d+\\)\\s*\\(${escapedClient}\\)(?:\\s|$)`,
    "i",
  );
  if (sapJavaPattern.test(title.trim())) return true;
  const slashPattern = new RegExp(
    `\\b${escapedSid}(?:\\(\\d+\\))?\\s*(?:/|\\()\\s*${escapedClient}\\b`,
    "i",
  );
  return slashPattern.test(title);
}

function formatWindowList(windows: DesktopWindowInfo[]): string {
  if (windows.length === 0) return "none";
  return windows
    .map((entry) => `${entry.windowId}: "${entry.title || "(untitled)"}"`)
    .join(", ");
}

export function selectSapGuiWindow(
  windows: DesktopWindowInfo[],
  options: SelectWindowOptions,
): WindowSelection {
  if (windows.length === 0) {
    throw new Error(
      `No on-screen SAP GUI windows found for ${options.sid}/${options.client}. Ensure SAP GUI for Java is open, not minimized, and on the current desktop Space.`,
    );
  }

  const nonScriptWindows = windows.filter(
    (entry) => !isScriptEditorTitle(entry.title),
  );
  const sessionScopeWindows = nonScriptWindows.filter(
    (entry) => !isLogonPadTitle(entry.title),
  );

  let selected: DesktopWindowInfo;

  if (options.windowId !== undefined) {
    const exact = nonScriptWindows.find(
      (entry) => entry.windowId === options.windowId,
    );
    if (!exact) {
      throw new Error(
        `SAP GUI windowId ${options.windowId} was not found on screen. Visible SAP GUI windows: ${formatWindowList(nonScriptWindows)}`,
      );
    }
    selected = exact;
  } else if (options.windowTitle !== undefined) {
    const needle = options.windowTitle.toLowerCase();
    const matched = nonScriptWindows.filter((entry) =>
      entry.title.toLowerCase().includes(needle),
    );
    if (matched.length === 0) {
      throw new Error(
        `No SAP GUI window title matched "${options.windowTitle}". Visible SAP GUI windows: ${formatWindowList(nonScriptWindows)}`,
      );
    }
    if (matched.length > 1) {
      throw new Error(
        `Multiple SAP GUI windows matched "${options.windowTitle}". Specify windowId. Candidates: ${formatWindowList(matched)}`,
      );
    }
    selected = matched[0];
  } else {
    if (
      sessionScopeWindows.length > 0 &&
      sessionScopeWindows.every((entry) => entry.title.trim() === "")
    ) {
      throw new Error(
        "SAP GUI window titles are empty. Grant Screen & System Audio Recording permission in macOS System Settings > Privacy & Security, then restart the MCP host.",
      );
    }

    let matched = sessionScopeWindows.filter((entry) =>
      matchesSystemWindow(entry.title, options.sid, options.client),
    );

    if (matched.length === 0) {
      throw new Error(
        `No on-screen SAP GUI window matched ${options.sid}/${options.client}. Visible SAP GUI windows: ${formatWindowList(sessionScopeWindows)}`,
      );
    }

    if (matched.length > 1 && options.sessionId) {
      const sessionIndexMatch = /\/ses\[(\d+)\]$/.exec(options.sessionId);
      if (sessionIndexMatch) {
        const displayIndex = Number(sessionIndexMatch[1]) + 1;
        const narrowed = matched.filter((entry) =>
          entry.title.includes(`(${displayIndex})`),
        );
        if (narrowed.length === 1) {
          matched = narrowed;
        }
      }
    }

    if (matched.length > 1) {
      throw new Error(
        `Multiple SAP GUI windows match ${options.sid}/${options.client}. Specify windowId or windowTitle. Candidates: ${formatWindowList(matched)}`,
      );
    }

    selected = matched[0];
  }

  const otherWindows = sessionScopeWindows.filter(
    (entry) => entry.windowId !== selected.windowId,
  );
  return { window: selected, otherWindows };
}

function formatTimestamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function resolveScreenshotPath(
  defaultDir: string,
  systemId: string,
  outputPath?: string,
  now = new Date(),
): string {
  if (outputPath !== undefined) {
    if (outputPath.includes("\0")) {
      throw new Error("Screenshot outputPath contains an invalid null byte.");
    }
    if (!isAbsolute(outputPath)) {
      throw new Error(
        "Screenshot outputPath must be an absolute path ending with .png.",
      );
    }
    if (!outputPath.toLowerCase().endsWith(".png")) {
      throw new Error("Screenshot outputPath must end with .png.");
    }
    return resolve(outputPath);
  }
  const safeSystem = systemId.replace(/[^A-Za-z0-9_-]/g, "_") || "SAP";
  const shortId = randomUUID().replaceAll("-", "").slice(0, 8);
  return join(
    defaultDir,
    `${safeSystem}-${formatTimestamp(now)}-${shortId}.png`,
  );
}

export function parsePngDimensions(
  buffer: Buffer,
): { width: number; height: number } | null {
  if (
    buffer.length < 24 ||
    !buffer.subarray(0, 8).equals(PNG_SIGNATURE) ||
    buffer.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    return null;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

export async function listSapGuiWindows(
  launcherPath: string,
  timeoutMs = 10_000,
): Promise<DesktopWindowInfo[]> {
  try {
    const { stdout } = await execute(launcherPath, ["--windows"], {
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
    });
    return z.array(desktopWindowSchema).parse(JSON.parse(stdout));
  } catch (error) {
    const failure = error as { code?: string | number; stderr?: string };
    if (failure.code === "ENOENT") {
      throw new Error(
        "SAP GUI for Java launcher is missing. Install the macOS launcher.",
        { cause: error },
      );
    }
    throw new Error(
      failure.stderr?.trim() ||
        "Could not list SAP GUI for Java windows. Check that SAP GUI is running and macOS is unlocked.",
      { cause: error },
    );
  }
}

export async function captureMacWindow(
  windowId: number,
  outputPath: string,
  timeoutMs = 15_000,
): Promise<void> {
  try {
    await execute(
      "/usr/sbin/screencapture",
      ["-x", "-o", "-l", String(windowId), outputPath],
      { timeout: timeoutMs },
    );
  } catch (error) {
    const failure = error as { stderr?: string };
    throw new Error(
      failure.stderr?.trim() ||
        "macOS screencapture failed. Check Screen & System Audio Recording permission in System Settings > Privacy & Security.",
      { cause: error },
    );
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(outputPath);
  } catch {
    throw new Error(
      "macOS screencapture did not write an image file. Grant Screen & System Audio Recording permission in System Settings > Privacy & Security.",
    );
  }
  if (info.size === 0) {
    throw new Error(
      "macOS screencapture produced an empty file. Check Screen & System Audio Recording permission.",
    );
  }
}

async function defaultResizePreview(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  await execute(
    "/usr/bin/sips",
    ["-Z", "1600", sourcePath, "--out", targetPath],
    { timeout: 10_000 },
  );
}

export async function captureSapGuiScreenshot(
  params: ScreenshotParams,
  deps?: ScreenshotDependencies,
): Promise<ScreenshotOutcome> {
  const timeoutMs = params.timeoutMs ?? 15_000;
  const listWindows =
    deps?.listWindows ??
    (() => {
      if (!params.launcherPath) {
        throw new Error("SAP GUI launcher path is required.");
      }
      return listSapGuiWindows(params.launcherPath, Math.min(timeoutMs, 10_000));
    });
  const captureWindow =
    deps?.captureWindow ??
    ((windowId: number, outputPath: string) =>
      captureMacWindow(windowId, outputPath, timeoutMs));
  const resizeForPreview = deps?.resizeForPreview ?? defaultResizePreview;

  const windows = await listWindows();
  const { window, otherWindows } = selectSapGuiWindow(windows, {
    sid: params.sid,
    client: params.client,
    sessionId: params.sessionId,
    windowId: params.windowId,
    windowTitle: params.windowTitle,
  });

  const targetPath = resolveScreenshotPath(
    params.defaultDir,
    params.systemId,
    params.outputPath,
  );
  const isDefaultLocation = params.outputPath === undefined;
  await mkdir(dirname(targetPath), {
    recursive: true,
    ...(isDefaultLocation ? { mode: 0o700 } : {}),
  });

  await captureWindow(window.windowId, targetPath);
  if (isDefaultLocation) {
    await chmod(targetPath, 0o600);
  }

  const png = await readFile(targetPath);
  const dimensions = parsePngDimensions(png);

  let imageBase64: string | undefined;
  if (params.includeImage) {
    if (png.length > MAX_INLINE_IMAGE_BYTES) {
      const previewDir = await mkdtemp(join(tmpdir(), "mcp-sap-preview-"));
      const previewPath = join(previewDir, "preview.png");
      try {
        await resizeForPreview(targetPath, previewPath);
        imageBase64 = (await readFile(previewPath)).toString("base64");
      } catch {
        imageBase64 = png.toString("base64");
      } finally {
        await rm(previewDir, { recursive: true, force: true });
      }
    } else {
      imageBase64 = png.toString("base64");
    }
  }

  return {
    metadata: {
      ok: true,
      path: targetPath,
      windowId: window.windowId,
      windowTitle: window.title,
      bounds: window.bounds,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      bytes: png.length,
      otherWindows,
      systemId: params.systemId,
      sid: params.sid,
      client: params.client,
      source: "SAP GUI for Java",
    },
    ...(imageBase64 !== undefined ? { imageBase64 } : {}),
  };
}
