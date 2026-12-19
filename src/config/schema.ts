import { z } from "zod";
import type { SapSystemConfig, SystemsConfig } from "./types.js";

const fingerprintSchema = z
  .string()
  .trim()
  .transform((value) => value.replaceAll(":", "").toUpperCase())
  .pipe(z.string().regex(/^[A-F0-9]{64}$/, "invalid SHA-256 fingerprint"))
  .transform((value) => value.match(/.{2}/g)?.join(":") ?? value);

const tlsSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("strict") }).strict(),
  z
    .object({
      mode: z.literal("custom-ca"),
      caFile: z.string().trim().min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal("pinned"),
      fingerprintSha256: fingerprintSchema,
      allowExpired: z.boolean().default(false),
    })
    .strict(),
  z.object({ mode: z.literal("insecure") }).strict(),
]);

const systemSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .regex(/^[A-Za-z0-9_-]+$/)
      .transform((value) => value.toUpperCase()),
    label: z.string().trim().min(1),
    kind: z.string().trim().min(1),
    environment: z.enum(["production", "non-production"]),
    connection: z
      .object({
        protocol: z.enum(["http", "https"]),
        host: z.string().trim().min(1),
        port: z.number().int().min(1).max(65535),
        client: z.string().regex(/^\d{3}$/, "SAP client must contain 3 digits"),
        language: z.string().trim().min(1).max(2),
        serverTimezone: z.string().trim().min(1),
      })
      .strict(),
    auth: z
      .object({
        type: z.literal("basic"),
        username: z.string().trim().min(1),
        credentialRef: z
          .string()
          .trim()
          .min(1)
          .transform((value) => value.toUpperCase()),
      })
      .strict(),
    tls: tlsSchema,
    access: z
      .object({
        read: z.boolean(),
        adtDevelopmentWrite: z.boolean(),
        businessApiWrite: z.boolean(),
      })
      .strict(),
    desktopGui: z
      .object({ sid: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3}$/) })
      .strict()
      .optional(),
    webgui: z
      .object({
        language: z.enum(["EN", "DE", "IT"]).default("EN"),
        dateFormat: z.enum(["%d.%m.%Y", "%m/%d/%Y", "%m-%d-%Y", "%Y.%m.%d", "%Y/%m/%d", "%Y-%m-%d"]).optional(),
        displayReports: z.array(z.string().trim().toUpperCase().regex(/^[A-Z0-9_/]{1,32}$/)).default([]),
      })
      .strict()
      .optional(),
    debugging: z
      .object({
        autoTriggers: z.array(z.enum(["http", "unittest"])).default([]),
        reports: z
          .array(
            z
              .object({
                name: z
                  .string()
                  .trim()
                  .toUpperCase()
                  .regex(/^[ZY][A-Z0-9_]{0,39}$/),
                line: z.number().int().positive(),
                sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
              })
              .strict(),
          )
          .default([]),
      })
      .strict()
      .optional(),
    development: z
      .object({
        objectNamePatterns: z.array(z.string().trim().min(1)).min(1),
        requireTransport: z.boolean(),
      })
      .strict(),
    businessApis: z
      .object({ enabledProfiles: z.array(z.string().trim().min(1)) })
      .strict(),
    limits: z
      .object({
        requestTimeoutMs: z.number().int().positive(),
        rateLimitPerMin: z.number().int().positive(),
        maxSourceLines: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();

const systemsConfigSchema = z
  .object({
    version: z.literal(1),
    systems: z.array(systemSchema).min(1),
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    for (const [index, system] of config.systems.entries()) {
      if (seen.has(system.id)) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "id"],
          message: `Duplicate system id: ${system.id}`,
        });
      }
      seen.add(system.id);
      if (system.desktopGui && (system.environment === "production" || !system.access.read)) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "desktopGui"],
          message: "SAP desktop GUI requires a non-production SAP system with read access",
        });
      }
      if (system.webgui && (system.connection.protocol !== "https" || system.tls.mode === "insecure" || !system.access.read)) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "webgui"],
          message: "SAP WebGUI requires HTTPS with certificate verification and read access",
        });
      }

      if (
        system.debugging &&
        (system.environment === "production" || !system.access.read)
      ) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "debugging"],
          message:
            "Debugging requires a non-production SAP system with read access",
        });
      }
      if (
        system.debugging &&
        new Set(system.debugging.reports.map((report) => report.name)).size !==
          system.debugging.reports.length
      ) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "debugging", "reports"],
          message: "Debug report names must be unique per SAP system",
        });
      }
      if (
        system.environment === "production" &&
        (system.access.adtDevelopmentWrite || system.access.businessApiWrite)
      ) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "access"],
          message: "Production systems must be read-only",
        });
      }

      if (
        system.connection.protocol === "http" &&
        (system.access.adtDevelopmentWrite || system.access.businessApiWrite)
      ) {
        context.addIssue({
          code: "custom",
          path: ["systems", index, "connection", "protocol"],
          message: "HTTP SAP connections are read-only",
        });
      }
    }
  });

export function parseSystemsConfig(input: unknown): SystemsConfig {
  return systemsConfigSchema.parse(input) as SystemsConfig;
}

export function getSystem(config: SystemsConfig, id: string): SapSystemConfig {
  const normalizedId = id.trim().toUpperCase();
  const system = config.systems.find(
    (candidate) => candidate.id === normalizedId,
  );
  if (!system) {
    throw new Error(
      `SAP system is not configured: ${normalizedId || "<empty>"}`,
    );
  }
  return system;
}
