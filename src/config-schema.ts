import * as z from "zod/v4";
import { subagentsConfigSchema } from "./local-agent-config.js";

export const DEVSPACE_CONFIG_VERSION = 1 as const;
export const DEVSPACE_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json";

const serverConfigSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65_535).default(7676),
  publicBaseUrl: z.string().url().nullable().default(null),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  trustProxy: z.boolean().default(false),
}).strict().prefault({});

// Capped at ten years so every accepted value yields a valid Date cutoff.
const retentionHoursSchema = z.number().positive().max(87_600);

const workspacesConfigSchema = z.object({
  allowedRoots: z.array(z.string().trim().min(1)).default([]),
  worktreeRoot: z.string().trim().min(1).default("~/.devspace/worktrees"),
  worktreeRetention: z.object({
    idleHours: retentionHoursSchema.default(72),
    disposableIdleHours: retentionHoursSchema.optional()
      .describe("Clean worktrees at base or on a pushed commit are pruned after this many idle hours. Must not exceed idleHours."),
  }).strict().refine(
    (value) => value.disposableIdleHours === undefined || value.disposableIdleHours <= value.idleHours,
    { message: "disposableIdleHours must not exceed idleHours", path: ["disposableIdleHours"] },
  ).prefault({}),
}).strict().prefault({});

const storageConfigSchema = z.object({
  stateDir: z.string().trim().min(1).default("~/.local/share/devspace"),
}).strict().prefault({});

const machineConfigSchema = z.object({
  name: z.string().trim().min(1).max(40)
    .describe("Short machine name the user says, such as Oracle or MBP."),
  description: z.string().trim().min(1).max(300).optional()
    .describe("One line on what this machine is and what it is used for."),
}).strict()
  .describe("Model-facing machine label, so hosts connected to several DevSpace servers can tell them apart and find the right tools.");

const toolsConfigSchema = z.object({
  mode: z.enum(["claude", "codex"]).default("codex"),
  machine: machineConfigSchema.optional(),
}).strict().prefault({});

const uiConfigSchema = z.object({
  enabled: z.boolean().default(true),
}).strict().prefault({});

const artifactsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxFileBytes: z.number().int().positive().default(100 * 1024 * 1024),
}).strict().prefault({});

const skillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  paths: z.array(z.string().trim().min(1)).default([]),
  agentDir: z.string().trim().min(1).default("~/.codex"),
}).strict().prefault({});

const loggingConfigSchema = z.object({
  level: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  format: z.enum(["json", "pretty"]).default("json"),
  requests: z.boolean().default(true),
  assets: z.boolean().default(false),
  toolCalls: z.boolean().default(true),
  shellCommands: z.boolean().default(false),
}).strict().prefault({});

const oauthConfigSchema = z.object({
  accessTokenTtlSeconds: z.number().int().positive().default(60 * 60),
  refreshTokenTtlSeconds: z.number().int().positive().default(30 * 24 * 60 * 60),
  scopes: z.array(z.string().trim().min(1)).min(1).default(["devspace"]),
  allowedResourceUrls: z.array(z.string().trim().url().refine((value) => {
    const url = URL.parse(value);
    return url !== null && (url.protocol === "https:"
      || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  }, "Resource URLs must use HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]")
    .describe("Exact resource URL: HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]."))
    .default([]),
  allowedRedirectHosts: z.array(z.string().trim().min(1)).min(1).default([
    "chatgpt.com",
    "localhost",
    "127.0.0.1",
  ]),
}).strict().prefault({});

export const devspaceConfigSchema = z.object({
  $schema: z.string().url().default(DEVSPACE_CONFIG_SCHEMA_URL),
  configVersion: z.literal(DEVSPACE_CONFIG_VERSION),
  server: serverConfigSchema,
  workspaces: workspacesConfigSchema,
  storage: storageConfigSchema,
  events: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
  codexRemote: z.object({
    home: z.string().regex(/^(?:~?\/)/),
    userId: z.string().min(1),
    accountId: z.string().min(1),
    environmentId: z.string().min(1),
    gatewayGrants: z.array(z.string().min(1)).min(1),
    sandbox: z.enum(["read-only", "workspace-write"]).default("read-only"),
    roots: z.array(z.string().regex(/^(?:~?\/)/)).min(1),
  }).strict().optional().describe("Opt in to one existing Codex Remote login and its authorized project directories."),
  tools: toolsConfigSchema,
  ui: uiConfigSchema,
  artifacts: artifactsConfigSchema,
  skills: skillsConfigSchema,
  subagents: subagentsConfigSchema.default({
    enabled: false,
    instructions: "on-demand",
    providers: [],
  }),
  logging: loggingConfigSchema,
  oauth: oauthConfigSchema,
}).strict();

export type DevspaceConfig = z.output<typeof devspaceConfigSchema>;
export type DevspaceConfigInput = z.input<typeof devspaceConfigSchema>;
export type ToolMode = DevspaceConfig["tools"]["mode"];

export function defaultDevspaceConfig(): DevspaceConfig {
  return devspaceConfigSchema.parse({ configVersion: DEVSPACE_CONFIG_VERSION });
}

export function devspaceConfigJsonSchema(): object {
  return {
    $id: DEVSPACE_CONFIG_SCHEMA_URL,
    title: "DevSpace configuration",
    description: "Versioned configuration for a local DevSpace MCP server.",
    ...z.toJSONSchema(devspaceConfigSchema, {
      target: "draft-2020-12",
      io: "input",
    }),
  };
}
