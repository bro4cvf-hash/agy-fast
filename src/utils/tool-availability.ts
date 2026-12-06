import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export type AgyFastToolName = (typeof ALL_MCP_TOOLS)[number];

const ALL_MCP_TOOL_SET = new Set<string>(ALL_MCP_TOOLS);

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

export interface ToolAvailabilityOptions {
  pluginDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

export interface ToolAvailabilityResult {
  enabledTools: AgyFastToolName[];
  disabledTools: AgyFastToolName[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLenientToolList(raw: unknown): AgyFastToolName[] | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const out: AgyFastToolName[] = [];
    const seen = new Set<AgyFastToolName>();
    for (const part of trimmed.split(",")) {
      const name = part.trim();
      if (ALL_MCP_TOOL_SET.has(name) && !seen.has(name as AgyFastToolName)) {
        seen.add(name as AgyFastToolName);
        out.push(name as AgyFastToolName);
      }
    }
    return out;
  }
  if (Array.isArray(raw)) {
    const out: AgyFastToolName[] = [];
    const seen = new Set<AgyFastToolName>();
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const name = item.trim();
      if (ALL_MCP_TOOL_SET.has(name) && !seen.has(name as AgyFastToolName)) {
        seen.add(name as AgyFastToolName);
        out.push(name as AgyFastToolName);
      }
    }
    return out;
  }
  return null;
}

function extractArgsToolAllowlist(args: unknown): AgyFastToolName[] | null {
  if (!Array.isArray(args)) return null;
  let lastAllowlist: AgyFastToolName[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== "string") continue;
    if (arg.startsWith("--tools=")) {
      const parsed = parseLenientToolList(arg.slice("--tools=".length));
      if (parsed) lastAllowlist = parsed;
    } else if (arg === "--tools") {
      const next = args[i + 1];
      if (typeof next === "string" && !next.startsWith("-")) {
        const parsed = parseLenientToolList(next);
        if (parsed) lastAllowlist = parsed;
        i++;
      }
    }
  }
  return lastAllowlist;
}

function applyAllowlist(
  enabledSet: Set<AgyFastToolName>,
  allowed: Iterable<AgyFastToolName>,
): void {
  const allowSet = new Set<AgyFastToolName>(allowed);
  for (const tool of ALL_MCP_TOOLS) {
    if (!allowSet.has(tool)) {
      enabledSet.delete(tool);
    }
  }
}

function applyDenylist(
  enabledSet: Set<AgyFastToolName>,
  denied: Iterable<AgyFastToolName>,
): void {
  for (const tool of denied) {
    enabledSet.delete(tool);
  }
}

function applyToolsMap(
  enabledSet: Set<AgyFastToolName>,
  toolsMap: unknown,
): void {
  if (!isPlainObject(toolsMap)) return;
  for (const tool of ALL_MCP_TOOLS) {
    const entry = toolsMap[tool];
    if (entry === false) {
      enabledSet.delete(tool);
    } else if (
      isPlainObject(entry) &&
      (entry.disabled === true || entry.enabled === false)
    ) {
      enabledSet.delete(tool);
    }
  }
}

function inspectToolEntryRestrictions(
  enabledSet: Set<AgyFastToolName>,
  entry: Record<string, unknown>,
  allowServerDisabled: boolean,
): void {
  if (entry.disabled === true || entry.enabled === false) {
    if (allowServerDisabled) {
      enabledSet.clear();
    }
    return;
  }

  const argsAllow = extractArgsToolAllowlist(entry.args);
  if (argsAllow) applyAllowlist(enabledSet, argsAllow);

  if (isPlainObject(entry.env)) {
    const envAllow = parseLenientToolList(entry.env.AGY_FAST_TOOLS);
    if (envAllow) applyAllowlist(enabledSet, envAllow);
    const envDeny = parseLenientToolList(entry.env.AGY_FAST_DISABLED_TOOLS);
    if (envDeny) applyDenylist(enabledSet, envDeny);
  }

  if (
    Array.isArray(entry.enabledTools) ||
    typeof entry.enabledTools === "string"
  ) {
    const allow = parseLenientToolList(entry.enabledTools);
    if (allow) applyAllowlist(enabledSet, allow);
  }

  if (
    Array.isArray(entry.disabledTools) ||
    typeof entry.disabledTools === "string"
  ) {
    const deny = parseLenientToolList(entry.disabledTools);
    if (deny) applyDenylist(enabledSet, deny);
  }

  applyToolsMap(enabledSet, entry.tools);
}

function serverEntryPointsToAgyFast(entry: Record<string, unknown>): boolean {
  const parts: string[] = [];
  if (typeof entry.command === "string") parts.push(entry.command);
  if (Array.isArray(entry.args)) {
    for (const arg of entry.args) {
      if (typeof arg === "string") parts.push(arg);
    }
  }
  return parts.some((p) => /agy-fast|mcp-server\.mjs/i.test(p));
}

function classifyExternalServerMatch(
  key: string,
  entry: Record<string, unknown>,
): "namespaced" | "standalone" | null {
  const norm = key.trim().toLowerCase();
  if (norm === "agy-fast_fast" || norm === "agy-fast/fast") {
    return "namespaced";
  }
  if (norm === "agy-fast") {
    return "standalone";
  }
  if (serverEntryPointsToAgyFast(entry)) {
    return "standalone";
  }
  return null;
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  const driveHome =
    process.platform === "win32" &&
    typeof env.HOMEDRIVE === "string" &&
    typeof env.HOMEPATH === "string" &&
    env.HOMEDRIVE.trim() &&
    env.HOMEPATH.trim()
      ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
      : "";
  const rawHome =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || driveHome || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir();
  return path.resolve(rawHome);
}

function resolveGeminiDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const envGeminiHome = env.GEMINI_HOME?.trim();
  if (!envGeminiHome) {
    return path.join(homeDir, ".gemini");
  }
  if (envGeminiHome === "~") {
    return homeDir;
  }
  if (envGeminiHome.startsWith("~/") || envGeminiHome.startsWith("~\\")) {
    return path.resolve(path.join(homeDir, envGeminiHome.slice(2)));
  }
  return path.resolve(envGeminiHome);
}

function isAntigravityContext(
  options: ToolAvailabilityOptions,
  env: NodeJS.ProcessEnv,
): boolean {
  if (
    env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    env.ANTIGRAVITY_LS_VERSION?.trim() ||
    env.GEMINI_HOME?.trim() ||
    env.AGY_PLUGIN_ROOT?.trim()
  ) {
    return true;
  }
  const hostOverride = env.AGY_FAST_HOST?.trim();
  if (
    hostOverride &&
    /^(?:cli|desktop|app|antigravity|ide)(?:[@\-/\s]|$)/i.test(hostOverride)
  ) {
    return true;
  }
  for (const rawPath of [options.transcriptPath, options.artifactDirectoryPath]) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    if (
      /[/\\]\.gemini[/\\]antigravity(?:-(?:cli|ide|acp))?(?:[/\\]|$)/i.test(
        rawPath,
      ) ||
      /[/\\](?:antigravity-acp|providers[/\\]antigravity)(?:[/\\]|$)/i.test(
        rawPath,
      )
    ) {
      return true;
    }
  }
  return false;
}

function resolveAppDataProductDir(
  geminiDir: string,
  options: ToolAvailabilityOptions,
  env: NodeJS.ProcessEnv,
): string {
  const explicitAppData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicitAppData) {
    return path.resolve(explicitAppData);
  }
  for (const rawPath of [options.transcriptPath, options.artifactDirectoryPath]) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const match = /[/\\]\.gemini[/\\](antigravity(?:-cli|-ide|-acp)?)(?:[/\\]|$)/i.exec(
      rawPath,
    );
    if (match?.[1]) {
      return path.join(geminiDir, match[1].toLowerCase());
    }
    const rel = path.relative(geminiDir, path.resolve(rawPath));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const firstSeg = rel.split(/[/\\]/)[0]?.toLowerCase();
      if (firstSeg && /^antigravity(?:-cli|-ide|-acp)?$/.test(firstSeg)) {
        return path.join(geminiDir, firstSeg);
      }
    }
  }
  return path.join(geminiDir, "antigravity");
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function dedupePaths(paths: string[]): string[] {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const resolved = path.resolve(p);
    const key = caseInsensitive ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export async function resolveActiveAgyFastTools(
  options: ToolAvailabilityOptions = {},
): Promise<ToolAvailabilityResult> {
  const env = options.env ?? process.env;
  const enabledSet = new Set<AgyFastToolName>(ALL_MCP_TOOLS);

  const homeDir = resolveHomeDir(env);
  const geminiDir = resolveGeminiDir(homeDir, env);
  const cacheDir = env.AGY_FAST_CACHE_DIR?.trim()
    ? path.resolve(env.AGY_FAST_CACHE_DIR.trim())
    : path.join(geminiDir, "cache", "agy-fast");
  const appDataDir = resolveAppDataProductDir(geminiDir, options, env);
  const inAntigravity = isAntigravityContext(options, env);

  const envPluginRoot = env.PLUGIN_ROOT?.trim() || env.AGY_PLUGIN_ROOT?.trim();
  const pluginDirCandidates = dedupePaths(
    [envPluginRoot, options.pluginDir].filter(
      (p): p is string => typeof p === "string" && p.trim().length > 0,
    ),
  );

  const pluginMcpPaths = pluginDirCandidates.map((dir) =>
    path.join(dir, "mcp_config.json"),
  );
  const geminiConfigPath = path.join(geminiDir, "config", "config.json");
  const cacheConfigPath = path.join(cacheDir, "config.json");

  const workspaceMcpCandidates = options.workspaceDir
    ? [
        path.join(options.workspaceDir, ".mcp.json"),
        ...(inAntigravity
          ? []
          : [
              path.join(options.workspaceDir, ".vscode", "mcp.json"),
              path.join(options.workspaceDir, ".cursor", "mcp.json"),
            ]),
      ]
    : [];

  const externalMcpCandidates = dedupePaths([
    path.join(geminiDir, "config", "mcp_config.json"),
    path.join(appDataDir, "mcp_config.json"),
    ...workspaceMcpCandidates,
  ]).filter(
    (p) =>
      !pluginMcpPaths.some((pp) =>
        process.platform === "win32" || process.platform === "darwin"
          ? pp.toLowerCase() === p.toLowerCase()
          : pp === p,
      ),
  );

  const [pluginMcpConfigs, geminiConfig, cacheConfig, externalMcpConfigs] =
    await Promise.all([
      Promise.all(pluginMcpPaths.map(readJsonSafe)),
      readJsonSafe(geminiConfigPath),
      readJsonSafe(cacheConfigPath),
      Promise.all(externalMcpCandidates.map(readJsonSafe)),
    ]);

  let hasActivePluginServer = false;
  for (const cfg of pluginMcpConfigs) {
    if (!cfg || !isPlainObject(cfg.mcpServers)) continue;
    const servers = cfg.mcpServers;
    const matchedEntries: Array<[string, Record<string, unknown>]> = [];
    for (const key of ["fast", "agy-fast", "agy-fast_fast"]) {
      const entry = servers[key];
      if (isPlainObject(entry)) {
        matchedEntries.push([key, entry]);
      }
    }
    if (matchedEntries.length === 0) {
      for (const [key, entry] of Object.entries(servers)) {
        if (isPlainObject(entry) && serverEntryPointsToAgyFast(entry)) {
          matchedEntries.push([key, entry]);
        }
      }
    }
    for (const [, entry] of matchedEntries) {
      if (entry.disabled !== true && entry.enabled !== false) {
        hasActivePluginServer = true;
      }
      inspectToolEntryRestrictions(enabledSet, entry, true);
    }
    if (matchedEntries.length > 0) break;
  }

  if (geminiConfig && isPlainObject(geminiConfig.plugins)) {
    const pluginCfg = geminiConfig.plugins["agy-fast"];
    if (isPlainObject(pluginCfg)) {
      if (pluginCfg.enabled === false || pluginCfg.disabled === true) {
        enabledSet.clear();
        hasActivePluginServer = false;
      } else {
        inspectToolEntryRestrictions(enabledSet, pluginCfg, true);
      }
    }
  }

  if (cacheConfig) {
    inspectToolEntryRestrictions(enabledSet, cacheConfig, true);
  }

  for (const cfg of externalMcpConfigs) {
    if (!cfg) continue;
    const servers = isPlainObject(cfg.mcpServers)
      ? cfg.mcpServers
      : isPlainObject(cfg.servers)
        ? cfg.servers
        : null;
    if (!servers) continue;
    for (const [key, entry] of Object.entries(servers)) {
      if (!isPlainObject(entry)) continue;
      const matchKind = classifyExternalServerMatch(key, entry);
      if (!matchKind) continue;
      const allowServerDisabled =
        matchKind === "namespaced" || !hasActivePluginServer;
      inspectToolEntryRestrictions(enabledSet, entry, allowServerDisabled);
    }
  }

  const envAllow = parseLenientToolList(env.AGY_FAST_TOOLS);
  if (envAllow) applyAllowlist(enabledSet, envAllow);
  const envDeny = parseLenientToolList(env.AGY_FAST_DISABLED_TOOLS);
  if (envDeny) applyDenylist(enabledSet, envDeny);

  const enabledTools = ALL_MCP_TOOLS.filter((tool) => enabledSet.has(tool));
  const disabledTools = ALL_MCP_TOOLS.filter((tool) => !enabledSet.has(tool));
  return { enabledTools, disabledTools };
}

export function formatSessionStartToolNotice(
  availability: ToolAvailabilityResult,
): string | null {
  if (availability.disabledTools.length === 0) return null;
  if (availability.enabledTools.length === 0) {
    return `[agy-fast tools] all MCP tools disabled (${availability.disabledTools.join(", ")}) — skip agy-fast_fast and use built-in tools instead.`;
  }
  return `[agy-fast tools] disabled: ${availability.disabledTools.join(", ")} | enabled: ${availability.enabledTools.join(", ")} — skip disabled tools and use built-in tools instead.`;
}
