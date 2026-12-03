import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer, type McpToolDefinition } from "./protocol/mcp.js";
import { MCP_CALL_BUDGET_SEC } from "./utils/exec-utils.js";
import {
  readSavedEditsFormatSync,
  resolveHostCompat,
  type EditsFormatMode,
  type ResolvedHostCompat,
} from "./utils/host-compat.js";
import { runApplyEdits, type ApplyEditsInput } from "./tools/apply-edits.js";
import { runBatchSearch, type BatchSearchInput } from "./tools/batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./tools/read-slices.js";
import { runChecks, type RunChecksInput } from "./tools/run-checks.js";
import {
  canonicalizeDirSync,
  detectPluginInstallDir,
  isFullAbsolutePath,
} from "./utils/session-workspace.js";
import { createMcpTelemetryObserver } from "./utils/telemetry.js";

const SERVER_VERSION = "0.3.4";
const DEFAULT_PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export type AgyFastToolName = (typeof ALL_MCP_TOOLS)[number];
const ALL_MCP_TOOL_SET = new Set<string>(ALL_MCP_TOOLS);

export type SchemaCompatMode = "standard" | "minimal";

export interface AgyFastServerOptions {
  env?: NodeJS.ProcessEnv;
  configEditsFormat?: EditsFormatMode;
  schemaCompat?: SchemaCompatMode;
  processCwd?: () => string;
  pluginRoot?: string;
  tools?: readonly AgyFastToolName[] | ReadonlySet<AgyFastToolName>;
}

export function parseToolFilter(
  raw: string,
  sourceLabel = "--tools",
): Set<AgyFastToolName> {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((p) => !ALL_MCP_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(parts as AgyFastToolName[]);
}

function normalizeProvidedTools(
  tools: Iterable<AgyFastToolName>,
): Set<AgyFastToolName> {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid options.tools value (empty). Expected at least one tool from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = list.filter((name) => !ALL_MCP_TOOL_SET.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in options.tools: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(list);
}

const MINIMAL_SCHEMA_STRIPPED_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf",
]);

export function parseSchemaCompatMode(raw: unknown): SchemaCompatMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}

/**
 * Recursively strips JSON Schema range/length constraint keywords (minimum,
 * maximum, minItems, maxItems, etc.) while preserving schema structure and
 * property names (including properties literally named "pattern"). Runtime
 * argument validation inside every tool remains unchanged.
 */
export function sanitizeSchemaToMinimalSubset(
  node: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (
      key === "properties" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        props[propName] =
          propSchema !== null &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
            ? sanitizeSchemaToMinimalSubset(propSchema as Record<string, unknown>)
            : propSchema;
      }
      out.properties = props;
    } else if (
      key === "items" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.items = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sanitizeSchemaToMinimalSubset(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

type ParsedServerCliArgs =
  | { ok: true; help: true }
  | {
      ok: true;
      help: false;
      schemaCompat?: SchemaCompatMode;
      tools?: Set<AgyFastToolName>;
    }
  | { ok: false; error: string };

export function parseMcpServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedServerCliArgs {
  let schemaCompat: SchemaCompatMode | undefined;
  let tools: Set<AgyFastToolName> | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools: string;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
          };
        }
        rawTools = next;
        i++;
      }
      try {
        tools = parseToolFilter(rawTools, "--tools");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=")
        ? arg.slice("--schema-compat=".length)
        : argv[++i];
      if (rawValue === undefined || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal).",
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`,
        };
      }
      schemaCompat = parsed;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`,
    };
  }
  if (tools === undefined) {
    const envTools = env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      try {
        tools = parseToolFilter(envTools, "AGY_FAST_TOOLS");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  return { ok: true, help: false, schemaCompat, tools };
}

export function parseServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { help: boolean; schemaCompat?: SchemaCompatMode; tools?: Set<AgyFastToolName> } {
  const parsed = parseMcpServerCliArgs(argv, env);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (parsed.help) {
    return { help: true };
  }
  return {
    help: false,
    schemaCompat: parsed.schemaCompat,
    tools: parsed.tools,
  };
}

export function printMcpServerHelp(): void {
  process.stdout.write(
    [
      "agy-fast MCP stdio server",
      "",
      "Usage:",
      "  agy-fast-mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast-mcp --cli <search|outline|slice|edit|check> [args...]",
      "",
      "Options:",
      "  --tools <list>",
      "      Comma-separated subset of MCP tools to expose",
      `      (valid: ${ALL_MCP_TOOLS.join(", ")}; env: AGY_FAST_TOOLS).`,
      "  --schema-compat <standard|minimal>",
      "      Schema keyword profile for tools/list (env: AGY_FAST_SCHEMA_COMPAT).",
      "      'minimal' strips numeric/array range keywords (minimum/maximum/minItems/maxItems)",
      "      for strict JSON Schema subset hosts while keeping all runtime checks intact.",
      "  -h, --help",
      "      Show this help message.",
      "",
    ].join("\n"),
  );
}

function isSameDir(a: string, b: string): boolean {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function getHomeCandidates(env: NodeJS.ProcessEnv): string[] {
  const driveHome =
    process.platform === "win32" &&
    typeof env.HOMEDRIVE === "string" &&
    typeof env.HOMEPATH === "string" &&
    env.HOMEDRIVE.trim() &&
    env.HOMEPATH.trim()
      ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
      : "";
  const homes = [env.HOME, env.USERPROFILE, driveHome]
    .map((h) => (typeof h === "string" ? h.trim() : ""))
    .filter((h) => h && isFullAbsolutePath(h));
  if (homes.length === 0 && env === process.env) {
    try {
      const osHome = os.homedir();
      if (isFullAbsolutePath(osHome)) homes.push(osHome);
    } catch {
      // No home directory to compare against
    }
  }
  return homes;
}

function expandHomeForCwdCheck(
  rawPath: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const home = getHomeCandidates(env)[0];
  if (!home) return null;
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(home, rawPath.slice(2));
  }
  return null;
}

function normalizeFileCwdToDirSync(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    if (fs.statSync(resolved).isFile()) {
      return path.dirname(resolved);
    }
  } catch {
    // Nonexistent or inaccessible paths are validated by each tool directly
  }
  return candidate;
}

// A host that reports no MCP roots may start the server somewhere that is never a workspace:
// the filesystem root or the user's home directory itself. Resolving an omitted or relative
// `cwd` there writes files and runs commands outside any project, so ask for `cwd` instead.
function detectNonWorkspaceCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
): { dir: string; place: string } | null {
  const canonCwd = canonicalizeDirSync(currentCwd);
  if (path.parse(canonCwd).root === canonCwd) {
    return { dir: canonCwd, place: "the filesystem root" };
  }
  for (const home of getHomeCandidates(env)) {
    if (home && isSameDir(canonCwd, canonicalizeDirSync(home))) {
      return { dir: canonCwd, place: "the home directory" };
    }
  }
  return null;
}

function detectPluginInstallCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
  scriptPluginRoot: string,
): string | null {
  return detectPluginInstallDir(currentCwd, scriptPluginRoot, env);
}

function parseMaybeArrayForCwdCheck(raw: unknown, allowBareString = false): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    if (allowBareString) return [trimmed];
  }
  return null;
}

function extractLineRangePathPrefix(spec: string): string {
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return "";
  // Preserve Windows drive prefixes (e.g. C:\file.ts:1-10) by only stripping trailing line ranges
  const suffix = trimmed.slice(colonIdx + 1);
  if (!/^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(suffix)) return "";
  return trimmed.slice(0, colonIdx).trim();
}

function nearestExistingDirSync(targetPath: string): string | null {
  let cur = path.resolve(targetPath);
  for (let depth = 0; depth < 32; depth++) {
    try {
      const st = fs.statSync(cur);
      if (st.isDirectory()) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

function findCommonExistingDirSync(dirs: readonly string[]): string | null {
  if (dirs.length === 0) return null;
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  const norm = (segment: string): string =>
    caseInsensitive ? segment.toLowerCase() : segment;

  const first = path.resolve(dirs[0]!);
  const firstRoot = path.parse(first).root;
  const splitSegments = (dir: string, root: string): string[] => {
    const rest = dir.slice(root.length);
    return rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
  };

  let commonSegments = splitSegments(first, firstRoot);
  for (let i = 1; i < dirs.length; i++) {
    const cur = path.resolve(dirs[i]!);
    const curRoot = path.parse(cur).root;
    if (norm(curRoot) !== norm(firstRoot)) {
      return nearestExistingDirSync(first);
    }
    const segs = splitSegments(cur, curRoot);
    let matchLen = 0;
    const limit = Math.min(commonSegments.length, segs.length);
    while (
      matchLen < limit &&
      norm(commonSegments[matchLen]!) === norm(segs[matchLen]!)
    ) {
      matchLen++;
    }
    commonSegments = commonSegments.slice(0, matchLen);
  }

  const candidate =
    commonSegments.length === 0
      ? firstRoot
      : path.join(firstRoot, ...commonSegments);
  return nearestExistingDirSync(candidate) ?? nearestExistingDirSync(first);
}

/**
 * When a host omits MCP roots/list and starts the server in a non-workspace directory
 * (plugin dir / $HOME / root), allow omitting `cwd` ONLY if every target path in the call
 * is already an explicit full absolute path and no implicit workspace scan/command exists.
 */
function inferCwdFromExplicitAbsoluteTargets(
  toolName: AgyFastToolName,
  args: Record<string, unknown>,
): string | null {
  const absTargets: string[] = [];
  if (toolName === "quick_outline") {
    const rawPaths =
      args.paths !== undefined
        ? args.paths
        : args.outlines !== undefined
          ? args.outlines
          : args.files;
    const paths = parseMaybeArrayForCwdCheck(rawPaths, true);
    if (!paths || paths.length === 0) return null;
    for (const item of paths) {
      if (typeof item !== "string" || !isFullAbsolutePath(item.trim())) return null;
      absTargets.push(item.trim());
    }
  } else if (toolName === "read_slices") {
    const outlines = args.outlines !== undefined ? parseMaybeArrayForCwdCheck(args.outlines, true) : [];
    const slices = args.slices !== undefined ? parseMaybeArrayForCwdCheck(args.slices, false) : [];
    const lineRanges = args.lineRanges !== undefined ? parseMaybeArrayForCwdCheck(args.lineRanges, true) : [];
    if (!outlines || !slices || !lineRanges) return null;
    if (outlines.length === 0 && slices.length === 0 && lineRanges.length === 0) return null;
    for (const o of outlines) {
      if (typeof o !== "string" || !isFullAbsolutePath(o.trim())) return null;
      absTargets.push(o.trim());
    }
    for (const s of slices) {
      if (typeof s === "string") {
        const p = extractLineRangePathPrefix(s);
        if (!p || !isFullAbsolutePath(p)) return null;
        absTargets.push(p);
        continue;
      }
      if (!s || typeof s !== "object" || Array.isArray(s)) return null;
      const p = (s as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
    for (const lr of lineRanges) {
      if (typeof lr !== "string") return null;
      const p = extractLineRangePathPrefix(lr);
      if (!p || !isFullAbsolutePath(p)) return null;
      absTargets.push(p);
    }
  } else if (toolName === "apply_edits") {
    const hasVerify =
      args.verify !== undefined &&
      args.verify !== null &&
      (typeof args.verify !== "string" || args.verify.trim() !== "");
    if (hasVerify) {
      if (
        typeof args.verify === "object" &&
        !Array.isArray(args.verify) &&
        typeof (args.verify as Record<string, unknown>).cwd === "string" &&
        isFullAbsolutePath(((args.verify as Record<string, unknown>).cwd as string).trim())
      ) {
        absTargets.push(((args.verify as Record<string, unknown>).cwd as string).trim());
      } else {
        return null;
      }
    }
    const edits = parseMaybeArrayForCwdCheck(args.edits, false);
    if (!edits || edits.length === 0) return null;
    for (const e of edits) {
      if (!e || typeof e !== "object" || Array.isArray(e)) return null;
      const p = (e as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "batch_search") {
    const queries = parseMaybeArrayForCwdCheck(args.queries, false);
    if (!queries || queries.length === 0) return null;
    for (const q of queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const p = (q as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "run_checks") {
    const commands = parseMaybeArrayForCwdCheck(args.commands, false);
    if (!commands || commands.length === 0) return null;
    for (const c of commands) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const cCwd = (c as Record<string, unknown>).cwd;
      if (typeof cCwd !== "string" || !isFullAbsolutePath(cCwd.trim())) return null;
      absTargets.push(cCwd.trim());
    }
  }

  if (absTargets.length === 0) return null;
  const existingDirs = absTargets
    .map(nearestExistingDirSync)
    .filter((dir): dir is string => dir !== null);
  return findCommonExistingDirSync(existingDirs);
}

function formatCwdGuidance(toolName: AgyFastToolName, kind: "omitted" | "relative"): string {
  const base =
    kind === "omitted"
      ? "Pass the active workspace root explicitly in 'cwd'"
      : "Pass an absolute workspace root in 'cwd'";
  if (toolName === "batch_search") {
    return kind === "omitted"
      ? `${base} (or pass an absolute 'path' on every query).`
      : `${base} (or omit 'cwd' and pass an absolute 'path' on every query).`;
  }
  if (toolName === "run_checks") {
    return kind === "omitted"
      ? `${base} (or pass an absolute 'cwd' on every command).`
      : `${base} (or omit 'cwd' and pass an absolute 'cwd' on every command).`;
  }
  return `${base}.`;
}

const CWD_SCHEMA_DESCRIPTION =
  "Absolute workspace root (required if no roots/list unless all targets are abs)";

function buildApplyEditsToolDefinition(
  compat: ResolvedHostCompat,
): McpToolDefinition {
  const preferStringEdits = compat.editsFormat === "string";
  const editsSchema = preferStringEdits
    ? {
        type: "string",
        description:
          'JSON array string (1-50 files): [{"path","hunks"?:[{"target","replacement","startLine"?,"endLine"?,"replaceAll"?}],"create"?,"overwrite"?}]. Exact target in 1-based window (all if replaceAll). Nonempty hunks XOR full-file create. overwrite allows replacing via create. Native arrays also work, but call_mcp_tool can turn long ones into [].',
      }
    : {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            hunks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  target: { type: "string" },
                  replacement: { type: "string" },
                  startLine: { type: "integer", minimum: 1 },
                  endLine: { type: "integer", minimum: 1 },
                  replaceAll: { type: "boolean" },
                },
                required: ["target", "replacement"],
              },
            },
            create: { type: "string" },
            overwrite: { type: "boolean" },
          },
          required: ["path"],
        },
      };

  const baseDesc = `Batch >=2 files or >=2 hunks in 1 file (never serial/parallel edit_file/write_file). One edits entry per file; exact target. Omit line bounds for a unique target (1-based). bestEffort writes valid; dryRun checks. verify in cwd (60s/4k, ${MCP_CALL_BUDGET_SEC}s max). diff +-2L; 8800B max; abs cwd for external dirs.`;

  return {
    name: "apply_edits",
    description: preferStringEdits
      ? baseDesc
      : `${baseDesc} create XOR hunks; overwrite/replaceAll.`,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
        edits: editsSchema,
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        diff: { type: "boolean" },
        verify: { type: "string" },
        verifyTimeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MCP_CALL_BUDGET_SEC,
        },
        maxVerifyChars: {
          type: "integer",
          minimum: 300,
          maximum: 7500,
        },
      },
      required: ["edits"],
    },
  };
}

export function createAgyFastServer(
  options: AgyFastServerOptions = {},
): McpStdioServer {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;
  const savedEditsFormat =
    options.configEditsFormat ?? readSavedEditsFormatSync(env);
  const selectedTools =
    options.tools !== undefined ? normalizeProvidedTools(options.tools) : undefined;
  const shouldRegister = (name: AgyFastToolName): boolean =>
    !selectedTools || selectedTools.has(name);
  const schemaCompat: SchemaCompatMode =
    options.schemaCompat ??
    parseSchemaCompatMode(env.AGY_FAST_SCHEMA_COMPAT) ??
    "standard";
  const applySchemaCompat = (def: McpToolDefinition): McpToolDefinition =>
    schemaCompat === "minimal"
      ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) }
      : def;
  let hostCompat = resolveHostCompat({
    env,
    configEditsFormat: savedEditsFormat,
  });

  // agy starts plugin servers in the plugin directory; resolve omitted or relative
  // tool `cwd` values against the first valid workspace root without mutating process.cwd().
  // Never silently fall back to the installed plugin directory, the filesystem root or the
  // home directory when roots/list is unavailable.
  let defaultCwd: string | undefined;

  const resolveToolArgs = <T extends { cwd?: string }>(
    toolName: AgyFastToolName,
    args: Record<string, unknown>,
  ): { ok: true; value: T } | { ok: false; error: string } => {
    if (args.cwd !== undefined && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`,
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    const isHomePath =
      rawCwd === "~" || rawCwd.startsWith("~/") || rawCwd.startsWith("~\\");
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). ${formatCwdGuidance(toolName, "omitted")}`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. ${formatCwdGuidance(toolName, "omitted")}`,
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: undefined } as unknown as T,
      };
    }
    if (!path.isAbsolute(rawCwd) && !isHomePath) {
      if (defaultCwd) {
        return {
          ok: true,
          value: {
            ...args,
            cwd: normalizeFileCwdToDirSync(path.resolve(defaultCwd, rawCwd)),
          } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}. ${formatCwdGuidance(toolName, "relative")}`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}. ${formatCwdGuidance(toolName, "relative")}`,
        };
      }
      const resolvedRelative = path.resolve(getProcessCwd(), rawCwd);
      const normalized = normalizeFileCwdToDirSync(resolvedRelative);
      return {
        ok: true,
        value: {
          ...args,
          cwd: normalized === resolvedRelative ? rawCwd : normalized,
        } as unknown as T,
      };
    }
    if (isHomePath) {
      const expandedHome = expandHomeForCwdCheck(rawCwd, env);
      if (expandedHome) {
        const normalized = normalizeFileCwdToDirSync(expandedHome);
        if (normalized !== expandedHome) {
          return {
            ok: true,
            value: { ...args, cwd: normalized } as unknown as T,
          };
        }
      }
      return { ok: true, value: { ...args, cwd: rawCwd } as unknown as T };
    }
    return {
      ok: true,
      value: { ...args, cwd: normalizeFileCwdToDirSync(rawCwd) } as unknown as T,
    };
  };

  const server = new McpStdioServer({
    name: "agy-fast",
    version: SERVER_VERSION,
    onInitialize: ({ clientInfo }) => {
      hostCompat = resolveHostCompat({
        clientInfo,
        env,
        configEditsFormat: savedEditsFormat,
      });
    },
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== undefined && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      const trimmed = rawCwd.trim();
      const isHome =
        trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
      return !path.isAbsolute(trimmed) && !isHome;
    },
    onWorkspaceRoots: (paths) => {
      for (const candidate of paths) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
          // Ignore nonexistent or inaccessible root paths
        }
      }
    },
  });

  const telemetry = createMcpTelemetryObserver({
    env,
    pluginRoot: scriptPluginRoot,
  });

  const wrapTool = <T extends { cwd?: string }>(
    toolName: AgyFastToolName,
    handler: (input: T) => Promise<{ text: string; isError: boolean }>,
  ) => async (args: Record<string, unknown>) => {
    const startedAt = Date.now();
    const resolved = resolveToolArgs<T>(toolName, args);
    if (!resolved.ok) {
      const errResult = { text: resolved.error, isError: true };
      telemetry.observe({
        tool: toolName,
        rawArgs: args,
        workspaceDir: defaultCwd || getProcessCwd(),
        result: errResult,
        durationMs: Date.now() - startedAt,
      });
      return errResult;
    }
    const workspaceDir = resolved.value.cwd || defaultCwd || getProcessCwd();
    try {
      const result = await handler(resolved.value);
      telemetry.observe({
        tool: toolName,
        rawArgs: args,
        workspaceDir,
        result,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (err) {
      telemetry.observe({
        tool: toolName,
        rawArgs: args,
        workspaceDir,
        thrownError: err,
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
  };

  if (shouldRegister("batch_search")) {
    server.registerTool(
    applySchemaCompat({
      name: "batch_search",
      description:
        "Pack ALL queries (multi-repo/dir) in 1 call via per-query abs path (never parallel batch_search): text, regex, fuzzy, glob (*/{a,b}, no |), read-only git; exclude globs; noIgnore still skips .git/node_modules unless targeted.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["text", "regex", "glob", "fuzzy", "git"],
                },
                pattern: { type: "string" },
                path: { type: "string" },
                glob: { type: "string" },
                exclude: { type: "array", items: { type: "string" } },
                multiline: { type: "boolean" },
                outputMode: {
                  type: "string",
                  enum: ["content", "files_with_matches", "count"],
                },
                fileType: { type: "string" },
                sortBy: { type: "string", enum: ["path", "mtime"] },
                caseSensitive: { type: "boolean" },
                contextLines: { type: "integer", minimum: 0, maximum: 10 },
                maxResults: { type: "integer", minimum: 1, maximum: 200 },
                maxDepth: { type: "integer", minimum: 1, maximum: 32 },
                noIgnore: { type: "boolean" },
              },
              required: ["type", "pattern"],
            },
          },
          maxChars: { type: "integer", minimum: 500, maximum: 8800 },
        },
        required: ["queries"],
      },
    }),
    wrapTool<BatchSearchInput>("batch_search", runBatchSearch),
  );
  }

  if (shouldRegister("apply_edits")) {
    server.registerTool(
    () => applySchemaCompat(buildApplyEditsToolDefinition(hostCompat)),
    wrapTool<ApplyEditsInput>("apply_edits", runApplyEdits),
  );
  }

  if (shouldRegister("read_slices")) {
    server.registerTool(
    applySchemaCompat({
      name: "read_slices",
      description:
        "Batch outlines (TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; prefer 10-20, max 40) + tiny <=120-line slices. For >150 known lines total, prefer parallel read_file(StartLine, EndLine) if available (agy: 46KB/call, no remote check). Absolute cwd if no roots/list (Desktop 2.0 Hub). slices: 1-based inclusive [start,end]; lineRanges: 'path:start-end,s2-e2'. maxChars default 8500; 8800 UTF-8 bytes total.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
          outlines: {
            type: "array",
            maxItems: 40,
            items: { type: "string" },
          },
          slices: {
            type: "array",
            maxItems: 30,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                ranges: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "array",
                    minItems: 2,
                    maxItems: 2,
                    items: { type: "integer", minimum: 1 },
                  },
                },
              },
              required: ["path", "ranges"],
            },
          },
          lineRanges: {
            type: "array",
            maxItems: 30,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: 8800 },
        },
      },
    }),
    wrapTool<ReadSlicesInput>("read_slices", runReadSlices),
  );
  }

  if (shouldRegister("quick_outline")) {
    server.registerTool(
    applySchemaCompat({
      name: "quick_outline",
      description:
        "Fast symbol/section line-range outlines for large files (TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; prefer 10-20, max 40) before parallel ranged read_file(StartLine, EndLine). Flat paths-only schema. Absolute cwd if no roots/list (Desktop 2.0 Hub). maxChars default 8500; 8800 UTF-8 bytes total.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 40,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: 8800 },
        },
        required: ["paths"],
      },
    }),
    wrapTool<QuickOutlineInput>("quick_outline", runQuickOutline),
  );
  }

  if (shouldRegister("run_checks")) {
    server.registerTool(
    applySchemaCompat({
      name: "run_checks",
      description:
        `Batch ANY >=2 independent commands (NEVER parallel run_command) OR 1 noisy command (>10 KB); keep 1 short low-output command (<120s) and >150s/long jobs on run_command. Windows auto-routes .ps1/PowerShell; shell overrides. outputMode 'compact' (default): 1-line pass summary + failures; 'full': stdout. concurrency=4, timeoutSec=120, ${MCP_CALL_BUDGET_SEC}s shared budget. maxChars=8000 (8800B max).`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
          commands: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                command: { type: "string" },
                cwd: { type: "string" },
                timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
                shell: { type: "string", enum: ["auto", "powershell", "pwsh", "cmd"] },
              },
              required: ["command"],
            },
          },
          concurrency: { type: "integer", minimum: 1, maximum: 8 },
          timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
          outputMode: { type: "string", enum: ["compact", "full"] },
          shell: { type: "string", enum: ["auto", "powershell", "pwsh", "cmd"] },
          maxChars: { type: "integer", minimum: 500, maximum: 8800 },
        },
        required: ["commands"],
      },
    }),
    wrapTool<RunChecksInput>("run_checks", runChecks),
  );
  }

  return server;
}
