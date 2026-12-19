import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireReadAccess } from "../policy/access-policy.js";
import type { SystemRegistry } from "../systems/system-registry.js";
import type { WebGuiOperation, WebGuiWorker } from "./worker.js";

const systemId = z.string().trim().min(1);
const date = z.iso.date().optional();
const filter = z.string().trim().min(1).max(120);
const dates = { fromDate: date, toDate: date };
const validDateRange = ({ fromDate, toDate }: { fromDate?: string; toDate?: string }) =>
  !fromDate || !toDate || fromDate <= toDate;

export function registerWebGuiTools(server: McpServer, registry: SystemRegistry, worker: WebGuiWorker) {
  const run = async (id: string, operation: WebGuiOperation, args: Record<string, unknown>, signal: AbortSignal) => {
    const system = registry.requireActive(id);
    requireReadAccess(system);
    if (!system.webgui) throw new Error(`WebGUI is not enabled for SAP system ${system.id}`);
    if (operation === "report" && (!system.webgui.displayReports.includes(String(args.transaction)) || system.environment === "production")) {
      throw new Error(`Report transaction is not allowlisted for SAP system ${system.id}`);
    }
    const payload = await worker.call(system, operation, args, signal);
    const result = { ...payload, systemId: system.id, client: system.connection.client, source: "SAP WebGUI" };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result) }],
      structuredContent: result,
      ...(payload.success === false && { isError: true }),
    };
  };
  const readOnly = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("sap_sm37_lookup", {
    description: "Search SAP SM37 background jobs. To read the job log, narrow the filters to exactly one job. Dates use the SAP system's local date.",
    inputSchema: z.strictObject({
      systemId, jobName: filter.default("*"), user: filter.default("*"),
      status: z.array(z.enum(["scheduled", "released", "ready", "active", "finished", "canceled"])).min(1).max(6).optional(),
      ...dates, includeLog: z.boolean().default(true),
    }).refine(validDateRange, "fromDate must be on or before toDate"),
    annotations: readOnly,
  }, ({ systemId: id, ...args }, { signal }) => run(id, "sm37", args, signal));
  server.registerTool("sap_slg1_lookup", {
    description: "Search SAP SLG1 application logs by object, subobject, external ID and date. Supply an exact returned log number to read its messages.",
    inputSchema: z.strictObject({ systemId, object: filter, subobject: filter.optional(), externalId: filter.optional(), logNumber: z.string().regex(/^\d{20}$/).optional(), ...dates })
      .refine(validDateRange, "fromDate must be on or before toDate"),
    annotations: readOnly,
  }, ({ systemId: id, ...args }, { signal }) => run(id, "slg1", args, signal));
  server.registerTool("sap_spro_search", {
    description: "Search the SAP Reference IMG through SPRO without opening activities. Use a keyword in the WebGUI logon language; results include activity and area, with parent when SAP supplies it.",
    inputSchema: z.strictObject({ systemId, query: filter }),
    annotations: readOnly,
  }, ({ systemId: id, ...args }, { signal }) => run(id, "spro", args, signal));
  server.registerTool("sap_gui_run_report", {
    description: "Run an allowlisted display report transaction in WebGUI with verified selection fields and return ALV rows or status. Arm any ADT breakpoint before calling; continue the ADT session while the GUI waits.",
    inputSchema: z.strictObject({
      systemId,
      transaction: z.string().trim().toUpperCase().regex(/^[A-Z0-9_/]{1,32}$/),
      fields: z.record(filter, z.string().max(255)).refine((value) => Object.keys(value).length <= 30),
      maxRows: z.number().int().min(1).max(100).default(30),
    }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, ({ systemId: id, ...args }, { signal }) => run(id, "report", args, signal));
}
