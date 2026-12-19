import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireReadAccess } from "../policy/access-policy.js";
import { localDataRoot } from "../runtime/context.js";
import type { SystemRegistry } from "../systems/system-registry.js";
import { captureSapGuiScreenshot } from "./screenshot.js";

const execute = promisify(execFile);
const bridgeScript = new URL(
  "../../scripts/desktop-gui/bridge.js",
  import.meta.url,
);
const sessionId = z
  .string()
  .regex(/^\/app\/con\[\d+\]\/ses\[\d+\]$/)
  .optional();
const transaction = z
  .string()
  .trim()
  .toUpperCase()
  .max(32)
  .regex(/^(?:[A-Z0-9_]+|\/[A-Z0-9_]+\/[A-Z0-9_]+)$/);
const controlId = z
  .string()
  .max(512)
  .regex(/^wnd\[\d+\](?:\/[A-Za-z0-9_[\],.:%~-]+)*$/);
const commandId = z.string().trim().min(1).max(80);
const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("sessions") }),
  z.strictObject({
    kind: z.literal("inspect"),
    sessionId,
    controlId: controlId.optional(),
    depth: z.number().int().min(0).max(8).default(5),
  }),
  z.strictObject({ kind: z.literal("read"), sessionId, controlId }),
  z.strictObject({
    kind: z.literal("grid"),
    sessionId,
    controlId,
    columns: z.array(commandId).min(1).max(20),
    offset: z.number().int().min(0).max(1_000_000).default(0),
    maxRows: z.number().int().min(1).max(100).default(30),
    format: z.enum(["json", "csv"]).default("json"),
  }),
  z.strictObject({ kind: z.literal("start"), sessionId, transaction }),
  z.strictObject({
    kind: z.literal("setText"),
    sessionId,
    transaction,
    controlId,
    text: z.string().max(4096),
  }),
  z.strictObject({
    kind: z.literal("press"),
    sessionId,
    transaction,
    controlId,
  }),
  z.strictObject({
    kind: z.literal("pressToolbar"),
    sessionId,
    transaction,
    controlId,
    button: commandId,
  }),
  z.strictObject({
    kind: z.literal("sendKey"),
    sessionId,
    transaction,
    controlId: z
      .string()
      .regex(/^wnd\[\d+\]$/)
      .default("wnd[0]"),
    key: z.number().int().min(0).max(127),
  }),
  z.strictObject({
    kind: z.literal("close"),
    sessionId: sessionId.unwrap(),
    transaction,
    confirmed: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal("screenshot"),
    sessionId,
    windowId: z.number().int().positive().optional(),
    windowTitle: z.string().trim().min(1).max(200).optional(),
    outputPath: z.string().trim().min(1).max(1024).optional(),
    includeImage: z.boolean().default(true),
  }),
]);

const outputSchema = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
});
const gridSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
});

export function registerDesktopGuiTools(
  server: McpServer,
  registry: SystemRegistry,
): void {
  if (process.platform !== "darwin") return;
  server.registerTool(
    "sap_desktop_gui",
    {
      description:
        "Operate signed-in SAP GUI for Java on the Mac desktop. Start with sessions; select an exact session if multiple match. Inspect returns live SAP control IDs. Read and grid retrieve values (grid can return CSV). Screenshot captures the matched SAP GUI window (or a specified windowTitle/windowId) to PNG without stealing focus and optionally returns the image inline. Start opens a transaction. SetText, press, pressToolbar and sendKey require the expected current transaction. Close requires the exact session and explicit confirmation. For a breakpoint, start the frontend action and continue it with the existing ADT debugger.",
      inputSchema: z.strictObject({
        systemId: z.string().trim().min(1),
        action,
        timeoutSeconds: z.number().int().min(5).max(120).default(35),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ systemId, action: input, timeoutSeconds }) => {
      const system = registry.requireActive(systemId);
      requireReadAccess(system);
      if (system.environment === "production" || !system.desktopGui) {
        throw new Error(
          `SAP desktop GUI is not enabled for system ${system.id}`,
        );
      }

      const runtime = join(localDataRoot(), "desktop-gui");
      if (input.kind === "screenshot") {
        const outcome = await captureSapGuiScreenshot({
          systemId: system.id,
          sid: system.desktopGui.sid,
          client: system.connection.client,
          defaultDir: join(runtime, "screenshots"),
          launcherPath: join(runtime, "sap-gui-launch"),
          sessionId: input.sessionId,
          windowId: input.windowId,
          windowTitle: input.windowTitle,
          outputPath: input.outputPath,
          includeImage: input.includeImage,
          timeoutMs: timeoutSeconds * 1000,
        });
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: JSON.stringify(outcome.metadata) }];
        if (outcome.imageBase64 !== undefined) {
          content.push({
            type: "image",
            data: outcome.imageBase64,
            mimeType: "image/png",
          });
        }
        return {
          content,
          structuredContent: outcome.metadata,
        };
      }

      const outputName = `mcp-sap-gui-${randomUUID()}.json`;
      const resultFile = join(
        process.env.MCP_SAP_GUI_SCRIPT_OUTPUT ?? join(homedir(), "scripts"),
        outputName,
      );
      await mkdir(runtime, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(join(runtime, "request-"));
      const scriptPath = join(temp, "mcp-sap-gui.js");
      const request = {
        sid: system.desktopGui.sid,
        client: system.connection.client,
        user: system.auth.username.toUpperCase(),
        action: input,
        expiresAt: Date.now() + (timeoutSeconds + 10) * 1000,
      };
      try {
        const source = await readFile(fileURLToPath(bridgeScript), "utf8");
        await writeFile(
          scriptPath,
          `var request = ${JSON.stringify(request)};\nvar outputFile = ${JSON.stringify(outputName)};\n${source}`,
          { mode: 0o600 },
        );
        let stdout: string;
        try {
          ({ stdout } = await execute(
            join(runtime, "sap-gui-launch"),
            [
              scriptPath,
              resultFile,
              join(runtime, "launcher.lock"),
              String(timeoutSeconds),
            ],
            { timeout: (timeoutSeconds + 18) * 1000, maxBuffer: 4_000_000 },
          ));
        } catch (error) {
          const failure = error as { code?: string | number; stderr?: string };
          if (failure.code === "ENOENT")
            throw new Error(
              "SAP GUI for Java launcher is missing. Install the macOS launcher.",
              { cause: error },
            );
          throw new Error(
            failure.stderr?.trim() ||
              "SAP GUI result unavailable. Check the desktop before retrying.",
            { cause: error },
          );
        }
        const response = outputSchema.parse(JSON.parse(stdout));
        const result = {
          ...response,
          systemId: system.id,
          sid: system.desktopGui.sid,
          client: system.connection.client,
          source: "SAP GUI for Java",
        };
        if (input.kind === "grid" && input.format === "csv" && result.ok) {
          const { columns, rows } = gridSchema.parse(response);
          const csv = [columns, ...rows]
            .map((row) =>
              row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","),
            )
            .join("\r\n");
          return {
            content: [{ type: "text" as const, text: csv }],
            structuredContent: result,
          };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
          ...(!response.ok && { isError: true }),
        };
      } finally {
        await Promise.all([
          rm(temp, { recursive: true, force: true }),
          rm(resultFile, { force: true }),
        ]);
      }
    },
  );
}
