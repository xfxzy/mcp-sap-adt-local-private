import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Dispatcher } from "undici";
import { z } from "zod";
import type { SapSystemConfig } from "../../config/types.js";
import type { CredentialStore } from "../../credentials/credential-store.js";
import type { RateLimiter } from "../../http/rate-limiter.js";
import type { SystemRegistry } from "../../systems/system-registry.js";
import { createSapDispatcher } from "../../tls/create-dispatcher.js";
import {
  AdtHttpClient,
  type AdtHttpConfig,
} from "../../vendor/adam/adt/http.js";
import {
  BreakpointsInputSchema,
  handleBreakpoints,
} from "../../vendor/adam/tools/breakpoints.js";
import type {
  SapConnection,
  ToolContext,
} from "../../vendor/adam/tools/connection.js";
import { handleDebugCapture } from "../../vendor/adam/tools/debug-capture.js";
import { DebugInputSchema } from "../../vendor/adam/tools/debug-input.js";
import { DEFAULT_LIMITS } from "../../vendor/adam/tools/debug-limits.js";
import { stopAllDebugging } from "../../vendor/adam/tools/debug-registry.js";
import { DebugSessionInputSchema } from "../../vendor/adam/tools/debug-session-input.js";
import {
  handleDebugSession,
  startDebugSession,
} from "../../vendor/adam/tools/debug-session.js";
import {
  describeError,
  errorResult,
  textResult,
  type ToolResult,
} from "../../vendor/adam/tools/result.js";

const systemId = z.string().trim().min(1);
const localLimits = {
  ...DEFAULT_LIMITS,
  maxSeconds: 180,
  maxResultKB: 80,
  sessionSeconds: 360,
  callSeconds: 35,
  maxSessions: 2,
  maxCaptures: 2,
};

interface DebugConnection {
  connection: SapConnection;
  dispatcher: Dispatcher;
  settings: AdtHttpConfig;
}

interface Dependencies {
  registry: SystemRegistry;
  credentials: CredentialStore;
  rateLimiterFor: (system: SapSystemConfig) => RateLimiter;
  configuredSystem: (id: string) => SapSystemConfig;
}

function debugJson(result: ToolResult): {
  session?: string;
  running?: boolean;
  userMessage?: string;
  hit?: boolean;
  position?: { program?: string };
  reason?: string;
} {
  return JSON.parse(result.content[0].text);
}

async function runApprovedReport(
  target: DebugConnection,
  report: NonNullable<SapSystemConfig["debugging"]>["reports"][number],
  variables: string[] | undefined,
  context: ToolContext,
): Promise<ToolResult> {
  const { connection, settings, dispatcher } = target;
  const name = report.name.toLowerCase();
  const source = await connection.http.get(
    `/sap/bc/adt/programs/programs/${name}/source/main`,
    { Accept: "text/plain" },
    { signal: context.signal, fetchTimeoutMs: 15_000 },
  );
  const digest = createHash("sha256")
    .update(source.body.replaceAll("\r\n", "\n").trim())
    .digest("hex");
  if (digest !== report.sourceSha256) {
    return errorResult(
      "The approved report source changed. SAP did not execute it.",
    );
  }
  const started = await startDebugSession(
    connection,
    {
      type: "PROG",
      name: report.name,
      line: report.line,
      trigger: "none",
      runFrom: "http",
      interactive: true,
      timeoutSeconds: 45,
      variables: variables ?? ["SY-REPID", "SY-MANDT"],
    },
    context,
  );
  if (started.isError) return started;
  const armed = debugJson(started);
  if (!armed.session || !armed.running || !armed.userMessage) return started;

  let attached = false;
  try {
    await delay(1500, undefined, { signal: context.signal });
    const trigger = new AdtHttpClient(settings, dispatcher)
      .post(
        `/sap/bc/adt/programs/programrun/${name}`,
        undefined,
        undefined,
        { Accept: "text/plain" },
        { fetchTimeoutMs: 465_000 },
      )
      .then(
        ({ statusCode }) => ({
          kind: "trigger" as const,
          detail: `HTTP ${statusCode}`,
        }),
        (error: unknown) => ({
          kind: "trigger" as const,
          detail: describeError(error),
        }),
      );
    let result: ToolResult;
    do {
      const wait = handleDebugSession(
        connection,
        { action: "wait", session: armed.session },
        context,
      ).then((answer) => ({ kind: "debug" as const, answer }));
      const first = await Promise.race([trigger, wait]);
      if (first.kind === "trigger") {
        return errorResult(
          `The report request ended before a debugger stop. ${first.detail}`,
        );
      }
      result = first.answer;
      if (result.isError) return result;
      const hit = debugJson(result);
      if (hit.hit && hit.position?.program === report.name) {
        attached = true;
        return textResult(
          JSON.stringify({
            ...hit,
            trigger: {
              kind: "adt_programrun",
              report: report.name,
              status: "paused",
            },
          }),
        );
      }
      if (!hit.running || context.signal?.aborted) {
        return errorResult(
          `No stop in ${report.name}. ${hit.reason ?? ""}`.trim(),
        );
      }
    } while (!context.signal?.aborted);
    return errorResult("The debugger call was cancelled.");
  } finally {
    if (!attached) {
      await handleDebugSession(
        connection,
        { action: "end", session: armed.session },
        { owner: context.owner },
      );
    }
  }
}

export function registerDebugTools(
  server: McpServer,
  dependencies: Dependencies,
) {
  const ownerPrefix = `${randomUUID()}:`;
  const connections = new Map<string, Promise<DebugConnection>>();
  let closing: Promise<void> | undefined;

  async function open(system: SapSystemConfig): Promise<DebugConnection> {
    const password = await dependencies.credentials.get(
      system.auth.credentialRef,
    );
    if (!password)
      throw new Error(
        `Credential is not configured for SAP system ${system.id}`,
      );
    if (closing) throw new Error("The SAP MCP is closing");
    const dispatcher = createSapDispatcher(system);
    const settings: AdtHttpConfig = {
      baseUrl: `${system.connection.protocol}://${system.connection.host}:${system.connection.port}`,
      client: system.connection.client,
      language: system.connection.language,
      username: system.auth.username,
      password,
      beforeRequest: () => dependencies.rateLimiterFor(system).acquire(),
    };
    return {
      dispatcher,
      settings,
      connection: {
        http: new AdtHttpClient(settings, dispatcher),
        logonUser: system.auth.username,
        limits: localLimits,
        sapGui: true,
      },
    };
  }

  function connectionFor(system: SapSystemConfig) {
    const existing = connections.get(system.id);
    if (existing) return existing;
    const pending = open(system).catch((error: unknown) => {
      connections.delete(system.id);
      throw error;
    });
    connections.set(system.id, pending);
    return pending;
  }

  async function run(
    id: string,
    signal: AbortSignal,
    invoke: (
      system: SapSystemConfig,
      context: ToolContext,
    ) => Promise<ToolResult>,
    cleanup = false,
  ): Promise<ToolResult> {
    try {
      const system = cleanup
        ? dependencies.configuredSystem(id)
        : dependencies.registry.requireActive(id);
      if (
        system.environment === "production" ||
        !system.access.read ||
        !system.debugging
      ) {
        throw new Error(`Debugging is not enabled for SAP system ${system.id}`);
      }
      if (closing) throw new Error("The SAP MCP is closing");
      if (cleanup && !connections.has(system.id)) {
        throw new Error(
          `No debugger session in this MCP connection for SAP system ${system.id}`,
        );
      }
      const result = await invoke(system, {
        signal,
        owner: ownerPrefix + system.id,
      });
      if (result.isError) return result;
      const data = {
        ...JSON.parse(result.content[0].text),
        systemId: system.id,
        client: system.connection.client,
      };
      return { ...textResult(JSON.stringify(data)), structuredContent: data };
    } catch (error) {
      return errorResult(describeError(error));
    }
  }

  server.registerTool(
    "abap_debug",
    {
      description:
        "Set an ABAP breakpoint and attach to a run on an active, debug-enabled SAP system. trigger=none waits for an explicitly started action by the same SAP user. Approved HTTP and ABAP Unit triggers are configured per system.",
      inputSchema: DebugInputSchema.safeExtend({
        systemId,
        trigger: DebugInputSchema.shape.trigger.default("none"),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ systemId: id, ...input }, { signal }) =>
      run(id, signal, async (system, context) => {
        const trigger = input.trigger ?? "none";
        if (
          trigger !== "none" &&
          !system.debugging?.autoTriggers.includes(trigger)
        ) {
          return errorResult(
            `Trigger ${trigger} is not enabled for SAP system ${system.id}`,
          );
        }
        const { connection } = await connectionFor(system);
        return input.interactive
          ? startDebugSession(connection, { ...input, trigger }, context)
          : handleDebugCapture(connection, { ...input, trigger }, context);
      }),
  );

  server.registerTool(
    "abap_debug_session",
    {
      description:
        "Wait, inspect the ABAP call stack, read variables or internal tables, step, continue, or end an existing debugger session. Pass the systemId and the session returned by abap_debug.",
      inputSchema: z.strictObject({
        ...DebugSessionInputSchema.shape,
        systemId,
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ systemId: id, ...input }, { signal }) =>
      run(
        id,
        signal,
        async (system, context) => {
          const parsed = DebugSessionInputSchema.safeParse(input);
          if (!parsed.success) {
            return errorResult(
              parsed.error.issues.map(({ message }) => message).join(" "),
            );
          }
          const connection = connections.get(system.id);
          if (!connection)
            return errorResult(
              `No debugger session in this MCP connection for SAP system ${system.id}`,
            );
          return handleDebugSession(
            (await connection).connection,
            input,
            context,
          );
        },
        input.action === "end",
      ),
  );

  server.registerTool(
    "abap_breakpoints",
    {
      description:
        "List or clean up this SAP MCP's debugger state for one active system.",
      inputSchema: BreakpointsInputSchema.safeExtend({ systemId }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ systemId: id, ...input }, { signal }) =>
      run(id, signal, async (system, context) => {
        if (input.listener)
          return errorResult(
            "Use abap_debug_session end to release this MCP's listener.",
          );
        return handleBreakpoints(
          (await connectionFor(system)).connection,
          input,
          context,
        );
      }),
  );

  server.registerTool(
    "abap_debug_report",
    {
      description:
        "Start one allowlisted, source-verified ABAP report through ADT and pause at its configured line. Report names are shown in list_systems. Use abap_debug_session to inspect and release the run.",
      inputSchema: z
        .object({
          systemId,
          name: z.string().trim().toUpperCase().min(1).max(40),
          variables: z.array(z.string().min(1).max(200)).max(20).optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ systemId: id, name, variables }, { signal }) =>
      run(id, signal, async (system, context) => {
        const report = system.debugging?.reports.find(
          (entry) => entry.name === name,
        );
        if (!report)
          return errorResult(
            `Report ${name} is not allowlisted for SAP system ${system.id}`,
          );
        return runApprovedReport(
          await connectionFor(system),
          report,
          variables,
          context,
        );
      }),
  );

  return () => {
    closing ??= (async () => {
      try {
        await stopAllDebugging(
          "the local SAP MCP disconnected",
          15_000,
          ownerPrefix,
        );
      } finally {
        await Promise.allSettled(
          [...connections.values()].map(async (connection) => {
            await (await connection).dispatcher.destroy();
          }),
        );
      }
    })();
    return closing;
  };
}
