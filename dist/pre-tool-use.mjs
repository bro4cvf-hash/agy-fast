// agy-fast PreToolUse Hook (bundled zero-dependency ESM)


// src/pre-tool-use.ts
import path5 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/utils/hook-io.ts
var DEFAULT_MAX_STDIN_BYTES = 256 * 1024;
var DEFAULT_EXIT_FAILSAFE_MS = 150;
async function readStdin(timeoutMs = 1500, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const stream = options.stream ?? process.stdin;
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };
    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
      stream.on("error", ignoreLateError);
      stream.pause();
      if (typeof stream.unref === "function") {
        stream.unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onError);
  });
}
function writeAndExit(payload = {}, failsafeMs = DEFAULT_EXIT_FAILSAFE_MS) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, failsafeMs);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    const text = typeof payload === "string" ? payload : `${JSON.stringify(payload)}
`;
    process.stdout.write(text, done);
  } catch {
    done();
  }
}

// src/utils/pre-tool-guard.ts
import crypto from "node:crypto";
import fsSync, { promises as fs4 } from "node:fs";
import os4 from "node:os";
import path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/guard-helpers.ts
var EAGER_AGY_FAST_RE = /^mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)$/i;
var ARTIFACT_BRAIN_RE = /(?:^|\/)\.gemini\/antigravity(?:-(?:cli|ide))?\/brain\/[^/]+\/+(.+)$/i;
var SCRATCH_SEGMENT_RE = /(?:^|\/)scratch(?:\/|$)/i;
var RUN_CHECKS_DEFAULT_TIMEOUT_SEC = 120;
var LARGE_STANDALONE_WRITE_CHARS = 4e3;
var LARGE_STANDALONE_WRITE_LINES = 100;
var INCOMING_MESSAGE_WAKEUP_RE = /\[Message\]\s+timestamp=/i;
var DISABLED_TOOL_ERROR_RE = /\btool\s+(batch_search|apply_edits|read_slices|quick_outline|run_checks)\s+is\s+not\s+enabled\s+for\s+server\s+agy-fast/i;
var UNKNOWN_EAGER_TOOL_ERROR_RE = /\bunknown\s+tool:\s*"?mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)"?/i;
function unwrapTranscriptArgString(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
    }
  }
  return trimmed;
}
function parseTranscriptNumber(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  const unwrapped = unwrapTranscriptArgString(raw);
  if (!unwrapped) return null;
  const num = Number(unwrapped);
  return Number.isFinite(num) ? num : null;
}
function isTruthyTranscriptFlag(raw) {
  return raw === true || unwrapTranscriptArgString(raw).toLowerCase() === "true";
}
function isDaemonRunCommand(tc) {
  return isTruthyTranscriptFlag(tc.args?.IsDaemon ?? tc.args?.isDaemon);
}
function isSwarmAddMissingCli(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  const action = unwrapTranscriptArgString(args.action ?? args.Action).toLowerCase();
  if (action !== "add") return false;
  const name = unwrapTranscriptArgString(args.name ?? args.Name).toLowerCase();
  if (name === "monitor" || name === "narrator") return false;
  const brief = unwrapTranscriptArgString(args.brief ?? args.Brief);
  if (!brief) return false;
  return !/(?:^|\s)--cli(?:\s|$)|\bagy-fast-mcp\b/i.test(brief);
}
function isNonBatchableRunCommand(tc) {
  if (isDaemonRunCommand(tc)) return true;
  const waitMs = parseTranscriptNumber(
    tc.args?.WaitMsBeforeAsync ?? tc.args?.waitMsBeforeAsync
  );
  if (waitMs !== null && waitMs >= 0 && waitMs <= 500) {
    return true;
  }
  const notifyTimeoutSec = parseTranscriptNumber(
    tc.args?.NotificationTimeoutSeconds ?? tc.args?.notificationTimeoutSeconds
  );
  if (notifyTimeoutSec !== null && notifyTimeoutSec >= RUN_CHECKS_DEFAULT_TIMEOUT_SEC) {
    return true;
  }
  return false;
}
function hasTruthyArtifactMetadata(meta) {
  if (!meta) return false;
  if (typeof meta === "object") return true;
  if (typeof meta === "string") {
    const normalized = meta.trim().toLowerCase();
    return Boolean(
      normalized && normalized !== "null" && normalized !== "false" && normalized !== "undefined"
    );
  }
  return false;
}
function isArtifactToolCall(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  if (hasTruthyArtifactMetadata(args.ArtifactMetadata ?? args.artifactMetadata)) {
    return true;
  }
  const rawPath = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.FilePath ?? args.filePath;
  const normalized = unwrapTranscriptArgString(rawPath).replace(/\\/g, "/");
  if (!normalized) return false;
  const match = ARTIFACT_BRAIN_RE.exec(normalized);
  if (!match) return false;
  const relativeUnderBrainId = match[1] ?? "";
  return !SCRATCH_SEGMENT_RE.test(relativeUnderBrainId);
}
function isLargeStandaloneWrite(rawName, tc, nonArtifactEditsInStep) {
  if (rawName !== "write_file" || nonArtifactEditsInStep !== 1) return false;
  const content = unwrapTranscriptArgString(tc.args?.Content ?? tc.args?.content);
  if (!content) return false;
  if (content.length >= LARGE_STANDALONE_WRITE_CHARS) return true;
  return content.split(/\r?\n/).length >= LARGE_STANDALONE_WRITE_LINES;
}
function isIncomingMessageWakeup(step) {
  if (step.type !== "SYSTEM_MESSAGE") return false;
  if (typeof step.content !== "string") return false;
  return INCOMING_MESSAGE_WAKEUP_RE.test(step.content);
}
function extractDisabledAgyFastToolFromError(rawError) {
  if (typeof rawError !== "string" || !rawError.trim()) return null;
  const disabledMatch = DISABLED_TOOL_ERROR_RE.exec(rawError);
  if (disabledMatch?.[1]) return disabledMatch[1].toLowerCase();
  const unknownMatch = UNKNOWN_EAGER_TOOL_ERROR_RE.exec(rawError);
  if (unknownMatch?.[1]) return unknownMatch[1].toLowerCase();
  return null;
}
function resolveAgyFastCanonicalTool(tc) {
  const name = typeof tc.name === "string" ? tc.name.trim() : "";
  if (!name) return null;
  const eagerMatch = EAGER_AGY_FAST_RE.exec(name);
  if (eagerMatch) {
    return eagerMatch[1].toLowerCase();
  }
  if (name === "call_mcp_tool" && tc.args && typeof tc.args === "object") {
    const serverName = unwrapTranscriptArgString(
      tc.args.ServerName ?? tc.args.serverName
    ).toLowerCase();
    const toolName = unwrapTranscriptArgString(
      tc.args.ToolName ?? tc.args.toolName
    ).toLowerCase();
    if (serverName.includes("agy-fast") && (toolName === "batch_search" || toolName === "apply_edits" || toolName === "read_slices" || toolName === "quick_outline" || toolName === "run_checks")) {
      return toolName;
    }
  }
  return null;
}

// src/utils/session-workspace.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/utils/snapshot.ts
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

// src/utils/exec-utils.ts
var DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
var strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

// src/utils/fs-utils.ts
var DEFAULT_IGNORE_DIRS = /* @__PURE__ */ new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".turbo",
  ".pnpm-store",
  ".yarn",
  ".bun",
  ".wrangler",
  ".vercel",
  ".parcel-cache",
  ".expo",
  ".astro",
  ".open-next",
  ".output",
  ".vite",
  ".angular",
  ".docusaurus",
  ".serverless",
  ".sst",
  ".nyc_output",
  "storybook-static",
  "playwright-report",
  "test-results",
  "cdk.out",
  ".terraform",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  "vendor"
]);

// src/utils/snapshot.ts
var SNAPSHOT_COLLAPSE_DIRS = /* @__PURE__ */ new Set([
  "tmp",
  "temp",
  "output",
  "outputs",
  "artifacts",
  "ssl",
  "SSL",
  "playwright-report",
  "test-results",
  "coverage",
  "logs"
]);
var DEFAULT_IGNORE_DIRS_LOWER = new Set(
  [...DEFAULT_IGNORE_DIRS].map((d) => d.toLowerCase())
);
var SNAPSHOT_COLLAPSE_DIRS_LOWER = new Set(
  [...SNAPSHOT_COLLAPSE_DIRS].map((d) => d.toLowerCase())
);
function isSystemUserParentPath(p) {
  const lowerPosix = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return lowerPosix === "/users" || lowerPosix === "/home" || /^[a-z]:\/users$/i.test(lowerPosix) || /^[a-z]:\/documents and settings$/i.test(lowerPosix);
}
function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" || process.platform === "darwin" ? trimmed.toLowerCase() : trimmed;
}
async function boundedRealpath(p, deadlineMs) {
  if (deadlineMs === void 0) {
    return fs.realpath(p).catch(() => p);
  }
  const res = await raceWithDeadline(fs.realpath(p), deadlineMs);
  return res.ok ? res.value : p;
}
async function isHomeOrSystemRoot(workspaceDir, deadlineMs, env = process.env) {
  const resolved = path.resolve(workspaceDir);
  if (path.parse(resolved).root === resolved) return true;
  if (isSystemUserParentPath(resolved)) return true;
  const isFullAbsPath = (p) => process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(p) : path.isAbsolute(p);
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const homeCandidates = /* @__PURE__ */ new Set();
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsPath(cand.trim())) {
      homeCandidates.add(path.resolve(cand.trim()));
    }
  }
  if (homeCandidates.size === 0 || env === process.env) {
    try {
      const osHome = os.homedir();
      if (osHome && isFullAbsPath(osHome)) {
        homeCandidates.add(path.resolve(osHome));
      }
    } catch {
    }
  }
  const resolvedKey = normalizePathForCompare(resolved);
  for (const cand of homeCandidates) {
    if (normalizePathForCompare(cand) === resolvedKey) return true;
  }
  const candList = [...homeCandidates];
  const [realWorkspace, ...realCands] = await Promise.all([
    boundedRealpath(resolved, deadlineMs),
    ...candList.map((cand) => boundedRealpath(cand, deadlineMs))
  ]);
  if (path.parse(realWorkspace).root === realWorkspace) return true;
  if (isSystemUserParentPath(realWorkspace)) return true;
  const wsKeys = /* @__PURE__ */ new Set([resolvedKey, normalizePathForCompare(realWorkspace)]);
  for (const realCand of realCands) {
    if (wsKeys.has(normalizePathForCompare(realCand))) return true;
  }
  return false;
}
var TIMEOUT_SENTINEL = Symbol("snapshot-timeout");
async function raceWithDeadline(promise, deadlineMs) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) {
    void promise.catch(() => {
    });
    return { ok: false, timedOut: true };
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
  });
  try {
    const res = await Promise.race([promise, timeoutPromise]);
    if (res === TIMEOUT_SENTINEL) {
      void promise.catch(() => {
      });
      return { ok: false, timedOut: true };
    }
    return { ok: true, value: res };
  } catch {
    return { ok: false, timedOut: false };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
var MANIFEST_SKIP_SUBDIRS_LOWER = new Set(
  [
    "docs",
    "doc",
    "assets",
    "scripts",
    "test",
    "tests",
    "fixtures",
    "examples",
    ...SNAPSHOT_COLLAPSE_DIRS
  ].map((d) => d.toLowerCase())
);

// src/utils/session-workspace.ts
function isFullAbsolutePath(dirPath) {
  return process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(dirPath) : path2.isAbsolute(dirPath);
}
function canonicalizeDirSync(dirPath) {
  const resolved = path2.resolve(dirPath);
  try {
    return typeof fs2.realpathSync.native === "function" ? fs2.realpathSync.native(resolved) : fs2.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function isSameOrSubdir(candidate, root) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path2.relative(normRoot, normCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path2.sep}`) && !path2.isAbsolute(rel);
}
function isInstalledPluginPath(dirPath) {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.gemini\/(?:config\/|antigravity[^/]*\/)?plugins|\.agents\/plugins)\/[^/]+(?:\/|$)/i.test(
    posix
  );
}
function detectPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  const allowLinkedDevCheckout = options.allowLinkedDevCheckout === true;
  const resolvedCandidate = path2.resolve(candidateDir);
  const canonCandidate = canonicalizeDirSync(resolvedCandidate);
  for (const envRoot of [env.PLUGIN_ROOT, env.AGY_PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const trimmedEnvRoot = envRoot.trim();
      const resolvedEnvRoot = path2.resolve(trimmedEnvRoot);
      const canonEnvRoot = canonicalizeDirSync(resolvedEnvRoot);
      if (isSameOrSubdir(canonCandidate, canonEnvRoot)) {
        if (!allowLinkedDevCheckout) {
          return trimmedEnvRoot;
        }
        const isDevCheckout = fs2.existsSync(
          path2.join(canonEnvRoot, "src", "mcp-server.ts")
        );
        if (!isDevCheckout || isSameOrSubdir(resolvedCandidate, resolvedEnvRoot) || isInstalledPluginPath(resolvedCandidate)) {
          return trimmedEnvRoot;
        }
      }
    }
  }
  const resolvedScriptRoot = path2.resolve(scriptPluginRoot);
  const canonScriptRoot = canonicalizeDirSync(resolvedScriptRoot);
  if (isSameOrSubdir(canonCandidate, canonScriptRoot)) {
    const isRuntimeOnlyInstall = fs2.existsSync(path2.join(canonScriptRoot, "plugin.json")) && !fs2.existsSync(path2.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(resolvedCandidate) || isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}
function isPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  return detectPluginInstallDir(candidateDir, scriptPluginRoot, env, options) !== null;
}
function resolveHomeFromEnv(env) {
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsolutePath(cand.trim())) {
      return path2.resolve(cand.trim());
    }
  }
  try {
    const osHome = os2.homedir();
    if (osHome && isFullAbsolutePath(osHome)) {
      return path2.resolve(osHome);
    }
  } catch {
  }
  return "";
}
function expandLeadingTilde(rawPath, env) {
  if (rawPath === "~") {
    return resolveHomeFromEnv(env) || rawPath;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    const home = resolveHomeFromEnv(env);
    return home ? path2.join(home, rawPath.slice(2)) : rawPath;
  }
  return rawPath;
}
function isExistingDirectorySync(dirPath) {
  try {
    return fs2.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
function collectExplicitWorkspaceCandidates(payload) {
  const lists = [
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaceRoots,
    payload.workspace_roots
  ];
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      }
    }
  }
  return out;
}
function normalizeDirKey(dirPath) {
  const resolved = path2.resolve(dirPath);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}
async function resolveSessionWorkspaceInternal(payload, scriptPluginRoot, env, includeHomeRoot) {
  const homeCache = /* @__PURE__ */ new Map();
  const checkHome = (dir) => {
    const key = normalizeDirKey(dir);
    let cached = homeCache.get(key);
    if (!cached) {
      cached = isHomeOrSystemRoot(dir, void 0, env);
      homeCache.set(key, cached);
    }
    return cached;
  };
  const rawExplicit = collectExplicitWorkspaceCandidates(payload);
  const validExplicitRoots = [];
  for (const item of rawExplicit) {
    const expanded = expandLeadingTilde(item, env);
    if (!isFullAbsolutePath(expanded)) continue;
    const resolved = path2.resolve(expanded);
    if (isExistingDirectorySync(resolved)) {
      validExplicitRoots.push(resolved);
    }
  }
  let primaryWorkspace = "";
  let primaryIsHomeOrRoot = false;
  let nonHomeExplicitRoots = [];
  if (validExplicitRoots.length > 0) {
    const homeFlags = await Promise.all(
      validExplicitRoots.map((root) => checkHome(root))
    );
    nonHomeExplicitRoots = validExplicitRoots.filter((_, idx) => !homeFlags[idx]);
    if (nonHomeExplicitRoots.length > 0) {
      primaryWorkspace = nonHomeExplicitRoots[0];
      primaryIsHomeOrRoot = false;
    } else {
      primaryWorkspace = validExplicitRoots[0];
      primaryIsHomeOrRoot = true;
    }
  }
  const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  const expandedCwd = rawCwd ? expandLeadingTilde(rawCwd, env) : "";
  const resolvedCwd = expandedCwd && isFullAbsolutePath(expandedCwd) ? path2.resolve(expandedCwd) : "";
  const validCwd = resolvedCwd && isExistingDirectorySync(resolvedCwd) && !isPluginInstallDir(resolvedCwd, scriptPluginRoot, env, {
    allowLinkedDevCheckout: true
  }) ? resolvedCwd : "";
  if (primaryWorkspace && validCwd) {
    if (await checkHome(validCwd)) {
      return {
        workspaceDir: primaryWorkspace,
        isHomeRoot: primaryIsHomeOrRoot
      };
    }
    if (primaryIsHomeOrRoot) {
      return { workspaceDir: validCwd, isHomeRoot: false };
    }
    const canonCwd = canonicalizeDirSync(validCwd);
    for (const root of nonHomeExplicitRoots) {
      if (isSameOrSubdir(canonCwd, canonicalizeDirSync(root))) {
        return { workspaceDir: validCwd, isHomeRoot: false };
      }
    }
    return {
      workspaceDir: primaryWorkspace,
      isHomeRoot: primaryIsHomeOrRoot
    };
  }
  if (primaryWorkspace) {
    return {
      workspaceDir: primaryWorkspace,
      isHomeRoot: primaryIsHomeOrRoot
    };
  }
  if (validCwd) {
    const isHomeRoot = includeHomeRoot ? await checkHome(validCwd) : false;
    return { workspaceDir: validCwd, isHomeRoot };
  }
  return { workspaceDir: "", isHomeRoot: false };
}
async function resolveSessionWorkspaceDir(payload, scriptPluginRoot, env = process.env) {
  const { workspaceDir } = await resolveSessionWorkspaceInternal(
    payload,
    scriptPluginRoot,
    env,
    false
  );
  return workspaceDir;
}

// src/utils/tool-availability.ts
import { promises as fs3 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
var ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
];
var ALL_MCP_TOOL_SET = new Set(ALL_MCP_TOOLS);
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseLenientToolList(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const part of trimmed.split(",")) {
      const name = part.trim();
      if (ALL_MCP_TOOL_SET.has(name) && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    return out;
  }
  if (Array.isArray(raw)) {
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const name = item.trim();
      if (ALL_MCP_TOOL_SET.has(name) && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    return out;
  }
  return null;
}
function extractArgsToolAllowlist(args) {
  if (!Array.isArray(args)) return null;
  let lastAllowlist = null;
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
function applyAllowlist(enabledSet, allowed) {
  const allowSet = new Set(allowed);
  for (const tool of ALL_MCP_TOOLS) {
    if (!allowSet.has(tool)) {
      enabledSet.delete(tool);
    }
  }
}
function applyDenylist(enabledSet, denied) {
  for (const tool of denied) {
    enabledSet.delete(tool);
  }
}
function applyToolsMap(enabledSet, toolsMap) {
  if (!isPlainObject(toolsMap)) return;
  for (const tool of ALL_MCP_TOOLS) {
    const entry = toolsMap[tool];
    if (entry === false) {
      enabledSet.delete(tool);
    } else if (isPlainObject(entry) && (entry.disabled === true || entry.enabled === false)) {
      enabledSet.delete(tool);
    }
  }
}
function inspectToolEntryRestrictions(enabledSet, entry, allowServerDisabled) {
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
  if (Array.isArray(entry.enabledTools) || typeof entry.enabledTools === "string") {
    const allow = parseLenientToolList(entry.enabledTools);
    if (allow) applyAllowlist(enabledSet, allow);
  }
  if (Array.isArray(entry.disabledTools) || typeof entry.disabledTools === "string") {
    const deny = parseLenientToolList(entry.disabledTools);
    if (deny) applyDenylist(enabledSet, deny);
  }
  applyToolsMap(enabledSet, entry.tools);
}
function serverEntryPointsToAgyFast(entry) {
  const parts = [];
  if (typeof entry.command === "string") parts.push(entry.command);
  if (Array.isArray(entry.args)) {
    for (const arg of entry.args) {
      if (typeof arg === "string") parts.push(arg);
    }
  }
  return parts.some((p) => /agy-fast|mcp-server\.mjs/i.test(p));
}
function classifyExternalServerMatch(key, entry) {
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
function resolveHomeDir(env) {
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const rawHome = process.platform === "win32" ? env.USERPROFILE || env.HOME || driveHome || os3.homedir() : env.HOME || env.USERPROFILE || os3.homedir();
  return path3.resolve(rawHome);
}
function resolveGeminiDir(homeDir, env) {
  const envGeminiHome = env.GEMINI_HOME?.trim();
  if (!envGeminiHome) {
    return path3.join(homeDir, ".gemini");
  }
  if (envGeminiHome === "~") {
    return homeDir;
  }
  if (envGeminiHome.startsWith("~/") || envGeminiHome.startsWith("~\\")) {
    return path3.resolve(path3.join(homeDir, envGeminiHome.slice(2)));
  }
  return path3.resolve(envGeminiHome);
}
function isAntigravityContext(options, env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR?.trim() || env.ANTIGRAVITY_LS_VERSION?.trim() || env.GEMINI_HOME?.trim() || env.AGY_PLUGIN_ROOT?.trim()) {
    return true;
  }
  const hostOverride = env.AGY_FAST_HOST?.trim();
  if (hostOverride && /^(?:cli|desktop|app|antigravity|ide)(?:[@\-/\s]|$)/i.test(hostOverride)) {
    return true;
  }
  for (const rawPath of [options.transcriptPath, options.artifactDirectoryPath]) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    if (/[/\\]\.gemini[/\\]antigravity(?:-(?:cli|ide|acp))?(?:[/\\]|$)/i.test(
      rawPath
    ) || /[/\\](?:antigravity-acp|providers[/\\]antigravity)(?:[/\\]|$)/i.test(
      rawPath
    )) {
      return true;
    }
  }
  return false;
}
function resolveAppDataProductDir(geminiDir, options, env) {
  const explicitAppData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicitAppData) {
    return path3.resolve(explicitAppData);
  }
  for (const rawPath of [options.transcriptPath, options.artifactDirectoryPath]) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const match = /[/\\]\.gemini[/\\](antigravity(?:-cli|-ide|-acp)?)(?:[/\\]|$)/i.exec(
      rawPath
    );
    if (match?.[1]) {
      return path3.join(geminiDir, match[1].toLowerCase());
    }
    const rel = path3.relative(geminiDir, path3.resolve(rawPath));
    if (rel && !rel.startsWith("..") && !path3.isAbsolute(rel)) {
      const firstSeg = rel.split(/[/\\]/)[0]?.toLowerCase();
      if (firstSeg && /^antigravity(?:-cli|-ide|-acp)?$/.test(firstSeg)) {
        return path3.join(geminiDir, firstSeg);
      }
    }
  }
  return path3.join(geminiDir, "antigravity");
}
async function readJsonSafe(filePath) {
  try {
    const raw = await fs3.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function dedupePaths(paths) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const p of paths) {
    const resolved = path3.resolve(p);
    const key = caseInsensitive ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}
async function resolveActiveAgyFastTools(options = {}) {
  const env = options.env ?? process.env;
  const enabledSet = new Set(ALL_MCP_TOOLS);
  const homeDir = resolveHomeDir(env);
  const geminiDir = resolveGeminiDir(homeDir, env);
  const cacheDir = env.AGY_FAST_CACHE_DIR?.trim() ? path3.resolve(env.AGY_FAST_CACHE_DIR.trim()) : path3.join(geminiDir, "cache", "agy-fast");
  const appDataDir = resolveAppDataProductDir(geminiDir, options, env);
  const inAntigravity = isAntigravityContext(options, env);
  const envPluginRoot = env.PLUGIN_ROOT?.trim() || env.AGY_PLUGIN_ROOT?.trim();
  const pluginDirCandidates = dedupePaths(
    [envPluginRoot, options.pluginDir].filter(
      (p) => typeof p === "string" && p.trim().length > 0
    )
  );
  const pluginMcpPaths = pluginDirCandidates.map(
    (dir) => path3.join(dir, "mcp_config.json")
  );
  const geminiConfigPath = path3.join(geminiDir, "config", "config.json");
  const cacheConfigPath = path3.join(cacheDir, "config.json");
  const workspaceMcpCandidates = options.workspaceDir ? [
    path3.join(options.workspaceDir, ".mcp.json"),
    ...inAntigravity ? [] : [
      path3.join(options.workspaceDir, ".vscode", "mcp.json"),
      path3.join(options.workspaceDir, ".cursor", "mcp.json")
    ]
  ] : [];
  const externalMcpCandidates = dedupePaths([
    path3.join(geminiDir, "config", "mcp_config.json"),
    path3.join(appDataDir, "mcp_config.json"),
    ...workspaceMcpCandidates
  ]).filter(
    (p) => !pluginMcpPaths.some(
      (pp) => process.platform === "win32" || process.platform === "darwin" ? pp.toLowerCase() === p.toLowerCase() : pp === p
    )
  );
  const [pluginMcpConfigs, geminiConfig, cacheConfig, externalMcpConfigs] = await Promise.all([
    Promise.all(pluginMcpPaths.map(readJsonSafe)),
    readJsonSafe(geminiConfigPath),
    readJsonSafe(cacheConfigPath),
    Promise.all(externalMcpCandidates.map(readJsonSafe))
  ]);
  let hasActivePluginServer = false;
  for (const cfg of pluginMcpConfigs) {
    if (!cfg || !isPlainObject(cfg.mcpServers)) continue;
    const servers = cfg.mcpServers;
    const matchedEntries = [];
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
    const servers = isPlainObject(cfg.mcpServers) ? cfg.mcpServers : isPlainObject(cfg.servers) ? cfg.servers : null;
    if (!servers) continue;
    for (const [key, entry] of Object.entries(servers)) {
      if (!isPlainObject(entry)) continue;
      const matchKind = classifyExternalServerMatch(key, entry);
      if (!matchKind) continue;
      const allowServerDisabled = matchKind === "namespaced" || !hasActivePluginServer;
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

// src/utils/pre-tool-guard.ts
var TAIL_READ_BYTES = 256 * 1024;
var STATE_TTL_MS = 6 * 60 * 60 * 1e3;
var LOCK_STALE_MS = 3e3;
var EDIT_DENY_REASON = "Blocked by agy-fast: batch >=2 edits into ONE mcp_agy-fast_fast_apply_edits call (with explicit cwd and edits array) instead of serial or parallel edit_file/write_file calls. (Artifacts and Append:true are exempt.)";
var CMD_DENY_REASON = "Blocked by agy-fast: batch >=2 independent commands into ONE mcp_agy-fast_fast_run_checks call instead of parallel run_command calls.";
var SWARM_CLI_DENY_REASON = 'Blocked by agy-fast: include the agy-fast --cli snippet in swarm(action: "add") brief (agy-fast-mcp --cli if on PATH, else node "<plugin>/dist/mcp-server.mjs" --cli): agy-fast CLI: <cli> search --path src --text "foo" --git "status --short" | outline a.ts b.ts | edit --best-effort --from-file <json> | check --compact "c1" "c2" (--cli --help); read <=800L via parallel ranged read_file (<=200L); avoid >150k/bulk images.';
var HOST_METADATA_PREFIX_RE = /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/i;
var APPLY_EDITS_ERROR_CONTENT_RE = /^(?:Encountered error in step execution|Error invalid tool call|Partial edit applied|Atomic edit aborted|Validation failed|Error:)/i;
var STREAK_RESET_TOOLS = /* @__PURE__ */ new Set([
  "read_file",
  "run_command",
  "batch_search",
  "read_slices",
  "quick_outline",
  "run_checks",
  "apply_edits"
]);
function isEnforcementDisabled(env) {
  const raw = env.AGY_FAST_ENFORCE?.trim().toLowerCase();
  return raw === "off" || raw === "0" || raw === "false" || raw === "disabled";
}
function extractEditTargetPath(args) {
  if (!args) return "";
  const raw = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.FilePath ?? args.filePath;
  return unwrapTranscriptArgString(raw);
}
function normalizePosixPath(raw) {
  const posix = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (posix.length > 1 && posix.endsWith("/")) {
    return posix.slice(0, -1);
  }
  return posix;
}
function findPosixGitRootSync(startDir) {
  let cur = startDir;
  for (let depth = 0; depth < 8; depth++) {
    if (!cur || cur === "/") break;
    try {
      if (fsSync.existsSync(path4.posix.join(cur, ".git"))) {
        return cur;
      }
    } catch {
    }
    const parent = path4.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}
function getDriveOrRootKey(rawPath, fallbackDir) {
  const trimmedRaw = rawPath.trim().replace(/\\/g, "/");
  const normFallback = normalizePosixPath(fallbackDir ?? "");
  let candidate = trimmedRaw || normFallback;
  if (!candidate) return "";
  if (trimmedRaw && normFallback && !/^[a-z]:/i.test(trimmedRaw) && !trimmedRaw.startsWith("/")) {
    candidate = `${normFallback.replace(/\/+$/, "")}/${trimmedRaw.replace(/^\.\//, "")}`;
  }
  const driveMatch = /^([a-z]:)(?:\/|$)/i.exec(candidate);
  if (driveMatch?.[1]) return driveMatch[1].toLowerCase();
  if (candidate.startsWith("//")) {
    const unc = /^\/\/[^/]+\/[^/]+/i.exec(candidate);
    return (unc?.[0] ?? "//").toLowerCase();
  }
  const normalized = normalizePosixPath(candidate);
  if (!normalized.startsWith("/")) return "/";
  if (normFallback.startsWith("/") && !normFallback.startsWith("//") && normFallback !== "/" && (normalized === normFallback || normalized.startsWith(`${normFallback}/`))) {
    return normFallback;
  }
  const dirCandidate = !trimmedRaw || normalized === normFallback ? normalized : path4.posix.dirname(normalized);
  const gitRoot = findPosixGitRootSync(dirCandidate);
  if (gitRoot) return gitRoot;
  const parts = dirCandidate.split("/").filter(Boolean);
  if (parts.length === 0) return "/";
  const first = parts[0].toLowerCase();
  if (first === "home" || first === "users" || first === "mnt" || first === "volumes") {
    return `/${parts.slice(0, Math.min(parts.length, 3)).join("/")}`;
  }
  if (first === "tmp" || first === "var" || first === "opt" || first === "srv" || first === "workspace" || first === "workspaces" || first === "projects" || first === "repos") {
    return `/${parts.slice(0, Math.min(parts.length, 2)).join("/")}`;
  }
  return `/${parts.slice(0, Math.min(parts.length, 2)).join("/")}`;
}
function pathsShareApplyEditsRoot(a, b, workspaceDir) {
  const keyA = getDriveOrRootKey(a ?? "", workspaceDir);
  const keyB = getDriveOrRootKey(b ?? "", workspaceDir);
  if (!keyA || !keyB) return true;
  return keyA === keyB;
}
function isBatchableEditCall(toolName, tc, nonArtifactEditsInStep = 1) {
  if (isArtifactToolCall(tc)) return false;
  if (toolName === "write_file" && isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append)) {
    return false;
  }
  if (isLargeStandaloneWrite(toolName, tc, nonArtifactEditsInStep)) {
    return false;
  }
  return true;
}
function getStepCallId(obj) {
  for (const val of [obj.tool_call_id, obj.call_id, obj.id]) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}
function isFailedToolResultStep(step) {
  const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
  if (status === "ERROR" || status === "INVALID" || status === "CANCELED") {
    return true;
  }
  if (isTruthyTranscriptFlag(step.isError ?? step.is_error)) {
    return true;
  }
  if (typeof step.error === "string" && step.error.trim().length > 0) {
    return true;
  }
  if (typeof step.content === "string" && step.content.trim().length > 0) {
    const body = step.content.replace(HOST_METADATA_PREFIX_RE, "").trimStart();
    if (APPLY_EDITS_ERROR_CONTENT_RE.test(body)) {
      return true;
    }
  }
  return false;
}
function didApplyEditsFailInStep(steps, plannerPos, plannerStep, calls, plannerFailed) {
  if (plannerFailed) return true;
  if (typeof plannerStep.error === "string" && plannerStep.error.trim().length > 0) {
    return true;
  }
  const genericSteps = [];
  for (let j = plannerPos + 1; j < steps.length; j++) {
    const nxt = steps[j];
    if (nxt.type === "USER_INPUT" || nxt.type === "PLANNER_RESPONSE" || isIncomingMessageWakeup(nxt)) {
      break;
    }
    if (nxt.type === "GENERIC") {
      genericSteps.push(nxt);
    }
  }
  if (genericSteps.length === 0) return false;
  const genericById = /* @__PURE__ */ new Map();
  const genericByIndex = /* @__PURE__ */ new Map();
  for (const gs of genericSteps) {
    const gid = getStepCallId(gs);
    if (gid !== null && !genericById.has(gid)) {
      genericById.set(gid, gs);
    }
    if (typeof gs.step_index === "number" && Number.isInteger(gs.step_index)) {
      if (!genericByIndex.has(gs.step_index)) {
        genericByIndex.set(gs.step_index, gs);
      }
    }
  }
  const plannerIdx = typeof plannerStep.step_index === "number" && Number.isInteger(plannerStep.step_index) ? plannerStep.step_index : null;
  for (let callIdx = 0; callIdx < calls.length; callIdx++) {
    const tc = calls[callIdx];
    if (resolveAgyFastCanonicalTool(tc) !== "apply_edits") continue;
    const callId = getStepCallId(tc);
    if (callId !== null) {
      const matchedById = genericById.get(callId);
      if (matchedById) {
        if (isFailedToolResultStep(matchedById)) return true;
        continue;
      }
    }
    if (plannerIdx !== null) {
      const matchedByIdx = genericByIndex.get(plannerIdx + 1 + callIdx);
      if (matchedByIdx) {
        if (isFailedToolResultStep(matchedByIdx)) return true;
        continue;
      }
    }
    if (calls.length === 1) {
      if (genericSteps.some(isFailedToolResultStep)) return true;
    } else if (genericSteps.length === calls.length) {
      const positional = genericSteps[callIdx];
      if (positional && isFailedToolResultStep(positional)) return true;
    }
  }
  return false;
}
async function readTranscriptTail(transcriptPath) {
  let handle = null;
  try {
    handle = await fs4.open(transcriptPath, "r");
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - TAIL_READ_BYTES);
    const len = stat.size - start;
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return text;
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {
    });
  }
}
function normalizeComparePath(raw) {
  const norm = normalizePosixPath(raw);
  return process.platform === "win32" || process.platform === "darwin" ? norm.toLowerCase() : norm;
}
function doesTranscriptCallMatchCurrent(tc, currentCall) {
  if (!currentCall) return false;
  const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
  if (rawName !== currentCall.name) return false;
  const tcId = getStepCallId(tc);
  if (currentCall.id && tcId && tcId !== currentCall.id) {
    return false;
  }
  if (rawName === "edit_file" || rawName === "write_file") {
    const tcPath = normalizeComparePath(extractEditTargetPath(tc.args));
    const curPath = normalizeComparePath(currentCall.targetPath ?? "");
    if (tcPath && curPath && tcPath !== curPath) {
      return false;
    }
  }
  return true;
}
function inspectTranscriptForPreToolUse(rawText, currentStepIdx, currentCall) {
  const disabledTools = /* @__PURE__ */ new Set();
  const batchableEditPathsInCurrentStep = [];
  const nonArtifactEditPathsInCurrentStep = [];
  let batchableCmdsInCurrentStep = 0;
  let lastPriorBatchableEditPath = null;
  let hasPriorBatchableEditInStreak = false;
  let applyEditsFailedRecently = false;
  if (!rawText) {
    return {
      disabledTools,
      batchableEditPathsInCurrentStep,
      nonArtifactEditPathsInCurrentStep,
      batchableCmdsInCurrentStep,
      lastPriorBatchableEditPath,
      hasPriorBatchableEditInStreak,
      applyEditsFailedRecently
    };
  }
  const steps = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      const disabled = extractDisabledAgyFastToolFromError(parsed.error);
      if (disabled) disabledTools.add(disabled);
      steps.push(parsed);
    } catch {
    }
  }
  let turnStart = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.type === "USER_INPUT" || isIncomingMessageWakeup(s)) {
      turnStart = i + 1;
      break;
    }
  }
  const completedGenericIndices = /* @__PURE__ */ new Set();
  for (let i = turnStart; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === "GENERIC" && typeof s.step_index === "number" && Number.isInteger(s.step_index) && !isFailedToolResultStep(s)) {
      const st = typeof s.status === "string" ? s.status.trim().toUpperCase() : "";
      if (st === "DONE") {
        completedGenericIndices.add(s.step_index);
      }
    }
  }
  const plannerIndicesInScope = [];
  for (let i = turnStart; i < steps.length; i++) {
    const s = steps[i];
    if (s.type !== "PLANNER_RESPONSE" || !Array.isArray(s.tool_calls)) continue;
    const sIdx = typeof s.step_index === "number" && Number.isInteger(s.step_index) ? s.step_index : null;
    if (currentStepIdx !== null && sIdx !== null && sIdx > currentStepIdx) {
      continue;
    }
    plannerIndicesInScope.push(i);
  }
  const lastPlannerPosInScope = plannerIndicesInScope.length > 0 ? plannerIndicesInScope[plannerIndicesInScope.length - 1] : -1;
  for (let i = turnStart; i < steps.length; i++) {
    const step = steps[i];
    if (step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) continue;
    const stepIdx = typeof step.step_index === "number" && Number.isInteger(step.step_index) ? step.step_index : null;
    const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
    const isFailed = status === "ERROR" || status === "CANCELED" || status === "INVALID";
    const calls = step.tool_calls.filter(
      (c) => Boolean(c) && typeof c === "object"
    );
    if (calls.length === 0) continue;
    const nonArtifactEditsInStep = calls.reduce((count, c) => {
      const n = typeof c.name === "string" ? c.name.trim() : "";
      if ((n === "edit_file" || n === "write_file") && !isArtifactToolCall(c) && !(n === "write_file" && isTruthyTranscriptFlag(c.args?.Append ?? c.args?.append))) {
        return count + 1;
      }
      return count;
    }, 0);
    const isDirectCurrentStep = currentStepIdx !== null && stepIdx === currentStepIdx;
    const isOwnedGenericCurrentStep = (() => {
      if (i !== lastPlannerPosInScope || !currentCall) return false;
      if (currentStepIdx !== null && stepIdx !== null) {
        if (stepIdx < currentStepIdx && currentStepIdx <= stepIdx + calls.length && !completedGenericIndices.has(currentStepIdx)) {
          const ownedCall = calls[currentStepIdx - stepIdx - 1];
          return ownedCall ? doesTranscriptCallMatchCurrent(ownedCall, currentCall) : false;
        }
        return false;
      }
      if (currentStepIdx === null) {
        const hasGenericAfter = steps.slice(i + 1).some((nxt) => nxt.type === "GENERIC");
        return !hasGenericAfter && calls.some((c) => doesTranscriptCallMatchCurrent(c, currentCall));
      }
      return false;
    })();
    if (isDirectCurrentStep || isOwnedGenericCurrentStep) {
      for (const tc of calls) {
        const n = typeof tc.name === "string" ? tc.name.trim() : "";
        if ((n === "edit_file" || n === "write_file") && !isArtifactToolCall(tc) && !(n === "write_file" && isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append))) {
          const target = extractEditTargetPath(tc.args);
          nonArtifactEditPathsInCurrentStep.push(target);
          if (isBatchableEditCall(n, tc, nonArtifactEditsInStep)) {
            batchableEditPathsInCurrentStep.push(target);
          }
        } else if (n === "run_command" && !isNonBatchableRunCommand(tc)) {
          batchableCmdsInCurrentStep++;
        }
      }
      continue;
    }
    if (currentStepIdx !== null && stepIdx !== null && stepIdx > currentStepIdx) {
      continue;
    }
    let stepHadApplyEdits = false;
    let stepHadResetTool = false;
    let stepBatchableEditPath = null;
    let stepHadBatchableEdit = false;
    for (const tc of calls) {
      const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
      const agyTool = resolveAgyFastCanonicalTool(tc);
      const effectiveTool = agyTool ?? rawName;
      if (effectiveTool === "apply_edits") {
        stepHadApplyEdits = true;
        stepHadResetTool = true;
      } else if (STREAK_RESET_TOOLS.has(effectiveTool)) {
        stepHadResetTool = true;
      } else if ((rawName === "edit_file" || rawName === "write_file") && !isFailed && isBatchableEditCall(rawName, tc, nonArtifactEditsInStep)) {
        stepHadBatchableEdit = true;
        stepBatchableEditPath = extractEditTargetPath(tc.args);
      }
    }
    if (stepHadApplyEdits) {
      applyEditsFailedRecently = didApplyEditsFailInStep(
        steps,
        i,
        step,
        calls,
        isFailed
      );
      hasPriorBatchableEditInStreak = false;
      lastPriorBatchableEditPath = null;
    } else if (stepHadResetTool) {
      hasPriorBatchableEditInStreak = false;
      lastPriorBatchableEditPath = null;
    } else if (stepHadBatchableEdit) {
      hasPriorBatchableEditInStreak = true;
      lastPriorBatchableEditPath = stepBatchableEditPath;
    }
  }
  return {
    disabledTools,
    batchableEditPathsInCurrentStep,
    nonArtifactEditPathsInCurrentStep,
    batchableCmdsInCurrentStep,
    lastPriorBatchableEditPath,
    hasPriorBatchableEditInStreak,
    applyEditsFailedRecently
  };
}
function getStateFilePath(stateDir, key) {
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 20);
  return path4.join(stateDir, `${hash}.json`);
}
async function withStateLock(statePath, fn, timeoutMs = 200) {
  await fs4.mkdir(path4.dirname(statePath), { recursive: true });
  const lockPath = `${statePath}.lock`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const handle = await fs4.open(lockPath, "wx");
      await handle.close();
      acquired = true;
      break;
    } catch (err) {
      const code = err.code;
      if (code !== "EEXIST") break;
      try {
        const stat = await fs4.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await fs4.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 3));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      await fs4.rm(lockPath, { force: true }).catch(() => {
      });
    }
  }
}
async function readGuardState(statePath) {
  try {
    const raw = await fs4.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.updatedAt === "number" && Date.now() - parsed.updatedAt <= STATE_TTL_MS) {
      return parsed;
    }
  } catch {
  }
  return null;
}
async function writeGuardState(statePath, state) {
  const tmpPath = `${statePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  try {
    await fs4.writeFile(tmpPath, JSON.stringify(state), "utf8");
    await fs4.rename(tmpPath, statePath);
  } catch {
    await fs4.rm(tmpPath, { force: true }).catch(() => {
    });
  }
}
async function evaluatePreToolUse(payload, options = {}) {
  const env = options.env ?? process.env;
  if (isEnforcementDisabled(env)) {
    return { decision: "allow" };
  }
  const toolCall = payload.toolCall ?? payload.tool_call;
  const rawName = typeof toolCall?.name === "string" ? toolCall.name.trim() : "";
  if (rawName !== "edit_file" && rawName !== "write_file" && rawName !== "run_command" && rawName !== "swarm") {
    return { decision: "allow" };
  }
  const args = toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args) ? toolCall.args : {};
  const tc = { name: rawName, args };
  if (rawName === "swarm") {
    return isSwarmAddMissingCli(tc) ? { decision: "deny", reason: SWARM_CLI_DENY_REASON } : { decision: "allow" };
  }
  if (rawName === "run_command") {
    if (isNonBatchableRunCommand(tc)) {
      return { decision: "allow" };
    }
  } else {
    if (isArtifactToolCall(tc)) {
      return { decision: "allow" };
    }
    if (rawName === "write_file" && isTruthyTranscriptFlag(args.Append ?? args.append)) {
      return { decision: "allow" };
    }
  }
  const stepIdxRaw = payload.stepIdx ?? payload.step_idx;
  const stepIdx = typeof stepIdxRaw === "number" && Number.isInteger(stepIdxRaw) ? stepIdxRaw : null;
  const transcriptPath = (typeof payload.transcriptPath === "string" ? payload.transcriptPath : "") || (typeof payload.transcript_path === "string" ? payload.transcript_path : "");
  const artifactDirectoryPath = (typeof payload.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "") || (typeof payload.artifact_directory_path === "string" ? payload.artifact_directory_path : "");
  const conversationId = (typeof payload.conversationId === "string" ? payload.conversationId : "") || (typeof payload.conversation_id === "string" ? payload.conversation_id : "");
  const pluginDir = options.pluginDir ?? path4.resolve(path4.dirname(fileURLToPath(import.meta.url)), "..");
  const workspaceDir = await resolveSessionWorkspaceDir(payload, pluginDir, env);
  const availability = await resolveActiveAgyFastTools({
    pluginDir,
    workspaceDir: workspaceDir || void 0,
    env,
    transcriptPath: transcriptPath || void 0,
    artifactDirectoryPath: artifactDirectoryPath || void 0
  });
  const disabledSet = new Set(availability.disabledTools);
  if ((rawName === "edit_file" || rawName === "write_file") && disabledSet.has("apply_edits")) {
    return { decision: "allow" };
  }
  if (rawName === "run_command" && disabledSet.has("run_checks")) {
    return { decision: "allow" };
  }
  const targetPath = extractEditTargetPath(args);
  const currentCallId = getStepCallId(toolCall ?? {});
  const transcriptText = transcriptPath ? await readTranscriptTail(transcriptPath) : "";
  const ctx = inspectTranscriptForPreToolUse(transcriptText, stepIdx, {
    id: currentCallId ?? void 0,
    name: rawName,
    targetPath
  });
  for (const d of ctx.disabledTools) disabledSet.add(d);
  if ((rawName === "edit_file" || rawName === "write_file") && disabledSet.has("apply_edits")) {
    return { decision: "allow" };
  }
  if (rawName === "run_command" && disabledSet.has("run_checks")) {
    return { decision: "allow" };
  }
  if ((rawName === "edit_file" || rawName === "write_file") && ctx.applyEditsFailedRecently) {
    return { decision: "allow" };
  }
  const stateDir = options.stateDir ?? env.AGY_FAST_HOOK_STATE_DIR?.trim() ?? path4.join(os4.tmpdir(), "agy-fast-pretool");
  const stateKey = conversationId || transcriptPath || workspaceDir || "default";
  const statePath = getStateFilePath(stateDir, stateKey);
  return withStateLock(statePath, async () => {
    const prev = await readGuardState(statePath);
    const sameStep = stepIdx !== null && prev !== null && prev.stepIdx === stepIdx;
    if (rawName === "run_command") {
      if (ctx.batchableCmdsInCurrentStep >= 2) {
        return { decision: "deny", reason: CMD_DENY_REASON };
      }
      if (sameStep && prev.cmdCountInStep >= 1) {
        return { decision: "deny", reason: CMD_DENY_REASON };
      }
      await writeGuardState(statePath, {
        updatedAt: Date.now(),
        stepIdx: stepIdx ?? -1,
        editPathsInStep: sameStep ? prev.editPathsInStep : [],
        cmdCountInStep: (sameStep ? prev.cmdCountInStep : 0) + 1,
        lastEditStepIdx: prev?.lastEditStepIdx ?? null,
        lastEditPath: prev?.lastEditPath ?? null
      });
      return { decision: "allow" };
    }
    const normTarget = normalizePosixPath(targetPath).toLowerCase();
    const priorSameStepPaths = sameStep ? prev.editPathsInStep : [];
    const compatiblePriorSameStep = priorSameStepPaths.filter(
      (p) => pathsShareApplyEditsRoot(p, targetPath, workspaceDir)
    ).length;
    const compatibleNonArtifactInTranscriptStep = ctx.nonArtifactEditPathsInCurrentStep.filter(
      (p) => pathsShareApplyEditsRoot(p, targetPath, workspaceDir)
    ).length;
    const hasDistinctCompatibleInTranscriptStep = normTarget.length > 0 && ctx.nonArtifactEditPathsInCurrentStep.some(
      (p) => pathsShareApplyEditsRoot(p, targetPath, workspaceDir) && normalizePosixPath(p).toLowerCase() !== normTarget
    );
    const nonArtifactEditsInStep = Math.max(
      1 + compatiblePriorSameStep + (hasDistinctCompatibleInTranscriptStep ? 1 : 0),
      compatibleNonArtifactInTranscriptStep
    );
    if (isLargeStandaloneWrite(rawName, tc, nonArtifactEditsInStep)) {
      await writeGuardState(statePath, {
        updatedAt: Date.now(),
        stepIdx: stepIdx ?? -1,
        editPathsInStep: [...priorSameStepPaths, targetPath],
        cmdCountInStep: sameStep ? prev.cmdCountInStep : 0,
        lastEditStepIdx: prev?.lastEditStepIdx ?? null,
        lastEditPath: prev?.lastEditPath ?? null
      });
      return { decision: "allow" };
    }
    const compatibleEditsInTranscriptStep = Math.max(
      ctx.batchableEditPathsInCurrentStep.filter(
        (p) => pathsShareApplyEditsRoot(p, targetPath, workspaceDir)
      ).length,
      compatibleNonArtifactInTranscriptStep >= 2 ? compatibleNonArtifactInTranscriptStep : 0
    );
    if ((compatibleEditsInTranscriptStep >= 2 || hasDistinctCompatibleInTranscriptStep) && !ctx.applyEditsFailedRecently) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }
    if (sameStep && prev.editPathsInStep.some(
      (p) => pathsShareApplyEditsRoot(p, targetPath, workspaceDir)
    )) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }
    if (ctx.hasPriorBatchableEditInStreak && pathsShareApplyEditsRoot(ctx.lastPriorBatchableEditPath, targetPath, workspaceDir)) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }
    if (!transcriptPath && stepIdx !== null && prev !== null && prev.lastEditStepIdx !== null && stepIdx === prev.lastEditStepIdx + 1 && pathsShareApplyEditsRoot(prev.lastEditPath, targetPath, workspaceDir)) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }
    await writeGuardState(statePath, {
      updatedAt: Date.now(),
      stepIdx: stepIdx ?? -1,
      editPathsInStep: [...sameStep ? prev.editPathsInStep : [], targetPath],
      cmdCountInStep: sameStep ? prev.cmdCountInStep : 0,
      lastEditStepIdx: stepIdx ?? prev?.lastEditStepIdx ?? null,
      lastEditPath: targetPath || prev?.lastEditPath || null
    });
    return { decision: "allow" };
  });
}

// src/pre-tool-use.ts
async function main() {
  try {
    const raw = (await readStdin(800)).trim();
    if (!raw) {
      writeAndExit({ decision: "allow" });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit({ decision: "allow" });
      return;
    }
    const pluginDir = path5.resolve(
      path5.dirname(fileURLToPath2(import.meta.url)),
      ".."
    );
    const decision = await evaluatePreToolUse(payload, { pluginDir });
    writeAndExit(decision);
  } catch {
    writeAndExit({ decision: "allow" });
  }
}
void main();
