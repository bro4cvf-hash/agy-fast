import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import {
  execBinaryAsync,
  isRipgrepAvailable,
  resolveRipgrepPath,
  withNonInteractiveGitEnv,
  type ExecResult,
} from "../utils/exec-utils.js";
import { rankFuzzyPaths } from "../utils/fuzzy-match.js";
import {
  DEFAULT_IGNORE_DIRS,
  globToRegExp,
  isLikelyBinary,
  resolvePath,
  toPosixPath,
  walkFiles,
} from "../utils/fs-utils.js";
import {
  computeWaterFillBudgets,
  DEFAULT_INLINE_MAX_BYTES,
  fitSectionsToByteBudget,
  sliceSafeChars,
} from "../utils/output-filter.js";
import { reserveSpill } from "../utils/spill.js";

export type SearchQueryType = "text" | "regex" | "glob" | "fuzzy" | "git";

export interface SearchQuery {
  type: SearchQueryType;
  pattern: string;
  path?: string;
  glob?: string;
  exclude?: string[];
  fileType?: string;
  multiline?: boolean;
  outputMode?: "content" | "files_with_matches" | "count";
  sortBy?: "path" | "mtime";
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
  maxDepth?: number;
  noIgnore?: boolean;
  includeDirs?: boolean;
  onlyDirs?: boolean;
}

export interface BatchSearchInput {
  cwd?: string;
  queries: SearchQuery[];
  maxChars?: number;
}

export const MAX_CONTEXT_LINES = 10;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_QUERY_CONCURRENCY = 6;
const DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_WALK_TIMEOUT_MS = 12_000;
const DEFAULT_WALK_MAX_DIRS = 20_000;

export interface BatchSearchRuntimeOptions {
  forceNodeFallback?: boolean;
  /** Wall-clock soft budget for the entire batch_search call (default 60_000 ms). */
  callTimeoutMs?: number;
  /** Soft wall-clock budget for each walkFiles scan (default 12_000 ms). */
  walkTimeoutMs?: number;
  /** Max directories visited per walkFiles scan (default 20_000). */
  walkMaxDirs?: number;
}

interface CachedDirList {
  filesRelFromRoot: string[];
  truncated: boolean;
  timedOut?: boolean;
  dirsTruncated?: boolean;
}

interface QueryBudgetContext {
  callDeadline: number;
  walkTimeoutMs: number;
  walkMaxDirs: number;
  dirListCache: Map<string, Promise<CachedDirList | null>>;
  dirListKeyCounts: Map<string, number>;
}

function getRemainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function getEffectiveWalkTimeoutMs(budget: QueryBudgetContext): number {
  return Math.min(budget.walkTimeoutMs, getRemainingMs(budget.callDeadline));
}

function resolveDefaultContentMaxResults(summary: boolean, batchSize: number): number {
  if (summary || batchSize <= 1) return 40;
  if (batchSize === 2) return 25;
  if (batchSize <= 4) return 18;
  return 12;
}

function resolveDefaultGlobMaxResults(batchSize: number): number {
  if (batchSize <= 1) return 80;
  if (batchSize === 2) return 50;
  if (batchSize <= 4) return 35;
  return 25;
}

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "shortlog",
  "describe",
  "tag",
  "remote",
]);

const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
  "-c",
  "--config",
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--textconv",
  "--output",
  "--exec",
  "--upload-pack",
  "--git-dir",
  "--work-tree",
]);

const ALLOWED_BRANCH_BOOL_FLAGS = new Set([
  "--all",
  "--remotes",
  "--verbose",
  "--list",
  "--show-current",
  "--no-abbrev",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
  "--quiet",
]);

const ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--abbrev",
  "--color",
  "--column",
]);

const ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_BRANCH_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_BRANCH_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_BRANCH_SHORT_CHARS = new Set(["a", "r", "v", "l", "q", "i"]);

const ALLOWED_TAG_BOOL_FLAGS = new Set([
  "--list",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
]);

const ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--color",
  "--column",
]);

const ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_TAG_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_TAG_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_TAG_SHORT_CHARS = new Set(["l", "i"]);

const ALLOWED_REMOTE_SUBCOMMANDS = new Set(["show", "get-url"]);

export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error("Unterminated quote in git query");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function validateReadonlyGitArgs(pattern: string): string[] {
  const rawTokens = tokenizeArgs(pattern.trim());
  const tokens = rawTokens[0] === "git" ? rawTokens.slice(1) : rawTokens;
  if (tokens.length === 0) {
    throw new Error("Empty git query. Example: 'status --short' or 'log -n 5 --oneline'");
  }

  const subcmd = tokens[0]!;
  if (subcmd.startsWith("-")) {
    throw new Error(
      `Git query must start with a read-only subcommand (got '${subcmd}')`,
    );
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (read-only only: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")})`,
    );
  }

  const rest = tokens.slice(1);
  for (const arg of rest) {
    if (arg === "&&" || arg === "||" || arg === ";" || arg === "|") {
      throw new Error(
        `Shell operator '${arg}' is not supported in git queries; split chained commands into separate batch_search queries`,
      );
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (
      FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagName) ||
      arg.startsWith("--output=") ||
      flagName === "--ext" ||
      flagName.startsWith("--ext-") ||
      flagName.startsWith("--textc") ||
      (arg.startsWith("-c") && arg.length > 2)
    ) {
      throw new Error(`Flag '${arg}' is not allowed in read-only git query`);
    }
  }

  if (subcmd === "status") {
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (flagName.startsWith("--v")) {
          throw new Error(
            `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
          );
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          // -u[<mode>] and -M[<n>] consume the remainder of the token as their value
          if (ch === "u" || ch === "M") break;
          if (ch === "v") {
            throw new Error(
              `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
            );
          }
        }
      }
    }
  } else if (subcmd === "branch") {
    let hasListFlag = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!hasListFlag) {
          throw new Error(
            "Positional branch arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_BRANCH_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
        } else if (ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_BRANCH_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          hasListFlag = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (!ALLOWED_BRANCH_SHORT_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
          if (ch === "l") hasListFlag = true;
        }
      } else if (!hasListFlag) {
        throw new Error(
          `Positional branch argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "tag") {
    let allowsPositionals = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!allowsPositionals) {
          throw new Error(
            "Positional tag arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_TAG_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
          }
        } else if (ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_TAG_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          allowsPositionals = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        if (/^-n\d*$/.test(arg)) {
          allowsPositionals = true;
        } else {
          for (const ch of arg.slice(1)) {
            if (!ALLOWED_TAG_SHORT_CHARS.has(ch)) {
              throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
            }
            if (ch === "l") allowsPositionals = true;
          }
        }
      } else if (!allowsPositionals) {
        throw new Error(
          `Positional tag argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "remote") {
    let remoteSubcmd: string | null = null;
    for (const arg of rest) {
      if (!remoteSubcmd) {
        if (arg === "-v" || arg === "--verbose") continue;
        if (arg.startsWith("-")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git remote query`);
        }
        if (!ALLOWED_REMOTE_SUBCOMMANDS.has(arg)) {
          throw new Error(`Mutating git remote subcommand '${arg}' is not allowed`);
        }
        remoteSubcmd = arg;
      } else if (arg.startsWith("-")) {
        const okFlag =
          (remoteSubcmd === "show" && arg === "-n") ||
          (remoteSubcmd === "get-url" && (arg === "--push" || arg === "--all"));
        if (!okFlag) {
          throw new Error(
            `Flag '${arg}' is not allowed for read-only git remote ${remoteSubcmd}`,
          );
        }
      } else if (
        arg.includes("://") ||
        arg.includes(":") ||
        arg.includes("/") ||
        arg.includes("\\")
      ) {
        throw new Error(
          `Remote target '${arg}' must be a configured remote name, not a URL or path`,
        );
      }
    }
  }

  return ["--no-pager", subcmd, ...rest];
}

const FILE_TYPE_GLOBS: Record<string, string[]> = {
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  typescript: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  javascript: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  py: ["*.py", "*.pyi"],
  python: ["*.py", "*.pyi"],
  go: ["*.go"],
  gd: ["*.gd"],
  gdscript: ["*.gd"],
  rust: ["*.rs"],
  rs: ["*.rs"],
  java: ["*.java"],
  kt: ["*.kt", "*.kts"],
  kotlin: ["*.kt", "*.kts"],
  c: ["*.c", "*.h"],
  cpp: ["*.cc", "*.cpp", "*.cxx", "*.hpp", "*.hh", "*.hxx", "*.h"],
  cs: ["*.cs"],
  csharp: ["*.cs"],
  swift: ["*.swift"],
  rb: ["*.rb"],
  ruby: ["*.rb"],
  php: ["*.php"],
  css: ["*.css", "*.scss", "*.sass", "*.less"],
  html: ["*.html", "*.htm"],
  vue: ["*.vue"],
  svelte: ["*.svelte"],
  md: ["*.md", "*.mdx", "*.markdown"],
  markdown: ["*.md", "*.mdx", "*.markdown"],
  json: ["*.json", "*.jsonc"],
  yaml: ["*.yml", "*.yaml"],
  yml: ["*.yml", "*.yaml"],
  toml: ["*.toml"],
  xml: ["*.xml"],
  sql: ["*.sql"],
  sh: ["*.sh", "*.bash", "*.zsh"],
  shell: ["*.sh", "*.bash", "*.zsh"],
};

function resolveFileTypeGlobs(fileType?: string): string[] | null {
  if (fileType === undefined) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped!;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}

function fileTypeMatcher(fileType?: string): (file: string) => boolean {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path.basename(file)));
}

interface SearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
}

interface MatchedLineInfo {
  lineIndex: number;
  matchStart?: number;
  matchEnd?: number;
}

interface FileMatches {
  file: string;
  lines: SearchLine[];
  count?: number;
}

interface TextSearchResult {
  files: FileMatches[];
  totalMatches: number;
  truncated: boolean;
  budgetExceeded?: boolean;
  skipReason?: string;
}

interface TargetStatInfo {
  isFile: boolean;
  size: number;
}

async function resolveTargetStat(
  searchRoot: string,
  targetStat?: TargetStatInfo,
): Promise<TargetStatInfo> {
  if (targetStat) return targetStat;
  const st = await fs.stat(searchRoot);
  return { isFile: st.isFile(), size: st.size };
}

const RG_NO_IGNORE_NOISE_DIRS = [".git", "node_modules"] as const;

function formatSkipFileSize(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const roundedOne = mib.toFixed(1);
  if (bytes > MAX_SEARCH_FILE_BYTES) {
    if (mib < 2.005) {
      return `${bytes.toLocaleString("en-US")} bytes`;
    }
    if (roundedOne === "2.0") {
      return `${mib.toFixed(2)} MiB`;
    }
  }
  return `${roundedOne} MiB`;
}

function matchesSingleFileGlob(glob: string, relPosix: string, filePath: string): boolean {
  const negated = glob.startsWith("!");
  const rawGlob = negated ? glob.slice(1) : glob;
  const globRe = globToRegExp(rawGlob);
  const matched = globRe.test(relPosix) || globRe.test(path.basename(filePath));
  return negated ? !matched : matched;
}

async function checkExplicitFileTargetSkip(params: {
  query: SearchQuery;
  searchRoot: string;
  relPosix: string;
  fileSize: number;
  typeGlobs: string[] | null;
  matchesType: (file: string) => boolean;
  excludeMatcher: ExcludeMatcher;
}): Promise<string | null> {
  const { query, searchRoot, relPosix, fileSize, typeGlobs, matchesType, excludeMatcher } = params;
  if (typeGlobs && !matchesType(searchRoot)) {
    return `Skipped ${relPosix}: does not match fileType '${query.fileType}'`;
  }
  if (excludeMatcher.hasExcludes && excludeMatcher.isSingleFileExcluded(relPosix)) {
    return `Skipped ${relPosix}: matched exclude pattern`;
  }
  if (query.glob && !matchesSingleFileGlob(query.glob, relPosix, searchRoot)) {
    return `Skipped ${relPosix}: does not match glob '${query.glob}'`;
  }
  if (fileSize > MAX_SEARCH_FILE_BYTES) {
    return `Skipped ${relPosix}: exceeds 2.0 MiB file-size limit (${formatSkipFileSize(fileSize)}; max 2.0 MiB) — use read_file(StartLine, EndLine) or rg instead.`;
  }
  const fh = await fs.open(searchRoot, "r");
  try {
    const head = Buffer.alloc(Math.min(fileSize, 8192));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (isLikelyBinary(head.subarray(0, bytesRead))) {
      return `Skipped ${relPosix}: binary file (detected NUL bytes)`;
    }
  } finally {
    await fh.close();
  }
  return null;
}

function hasSlashInsideGroup(pattern: string): boolean {
  let braceDepth = 0;
  let inBracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (inBracket) {
      if (ch === "]") inBracket = false;
      else if (ch === "/") return true;
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "/" && braceDepth > 0) return true;
  }
  return false;
}

/**
 * Compiles a directory-pruning predicate from a positive glob pattern that
 * includes a literal/globbed directory prefix (e.g. `src/api/*.ts`, `src/**\/*.ts`).
 * Returns `null` when pruning cannot safely be narrowed (e.g. `*.ts`, `**\/*.ts`).
 */
function compileGlobDirFilter(pattern: string): ((relPosixDir: string) => boolean) | null {
  const normalized = pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/)+/g, "**/");
  const trailingSlash = normalized.length > 1 && normalized.endsWith("/");
  const body = trailingSlash ? normalized.slice(0, -1) : normalized;
  if (!body || (!body.includes("/") && !trailingSlash) || hasSlashInsideGroup(body)) {
    return null;
  }
  const segments = body.split("/");
  if (segments.some((seg) => seg === "")) {
    return null;
  }
  const starStarIdx = segments.findIndex((seg) => seg.includes("**"));
  if (starStarIdx === 0) {
    return null;
  }
  const prefixCount = starStarIdx === -1 ? segments.length - 1 : starStarIdx;
  const dirRegexes: RegExp[] = [];
  for (let i = 0; i < prefixCount; i++) {
    dirRegexes.push(globToRegExp(segments[i]!));
  }
  const hasRecursive = starStarIdx !== -1;
  return (relPosixDir: string): boolean => {
    const parts = relPosixDir.split("/");
    if (!hasRecursive && parts.length >= segments.length) {
      return false;
    }
    const checkCount = Math.min(parts.length, dirRegexes.length);
    for (let i = 0; i < checkCount; i++) {
      if (!dirRegexes[i]!.test(parts[i]!)) {
        return false;
      }
    }
    return true;
  };
}

function combineDirFilters(
  a?: (relPosixDir: string, dirName: string) => boolean,
  b?: (relPosixDir: string, dirName: string) => boolean,
): ((relPosixDir: string, dirName: string) => boolean) | undefined {
  if (a && b) return (relPosixDir, dirName) => a(relPosixDir, dirName) && b(relPosixDir, dirName);
  return a ?? b;
}

function buildFastRelDisplayMapper(
  baseCwd: string,
  searchRoot: string,
): (relFromRoot: string) => string {
  const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
  const useFastPrefix = Boolean(
    rootRel === "" || (!rootRel.startsWith("..") && !path.isAbsolute(rootRel)),
  );
  if (useFastPrefix) {
    return (rel) => (rootRel ? `${rootRel}/${rel}` : rel);
  }
  return (rel) => relativeFile(baseCwd, path.join(searchRoot, rel));
}

function computeRgThreads(batchSize: number): number {
  if (batchSize < 3) return 0;
  const cpus =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.max(2, Math.min(4, Math.floor((cpus || 4) / 2)));
}

function resolveRgTargetContext(baseCwd: string, searchRoot: string): {
  relRoot: string;
  isInsideBaseCwd: boolean;
  rgSearchTarget: string;
  rootSegments: string[];
} {
  const relNative = path.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd =
    relRoot === "" || (relRoot !== ".." && !relRoot.startsWith("../") && !path.isAbsolute(relRoot));
  const rgSearchTarget = isInsideBaseCwd
    ? !relNative
      ? "."
      : relNative === "-"
        ? `.${path.sep}-`
        : relNative
    : searchRoot;
  const rootSegments = isInsideBaseCwd
    ? (relRoot ? relRoot.split("/") : [])
    : toPosixPath(searchRoot).split("/").filter(Boolean);
  return { relRoot, isInsideBaseCwd, rgSearchTarget, rootSegments };
}

function appendRgNoiseAndExcludeArgs(
  args: string[],
  noIgnore: boolean,
  rootSegments: string[],
  positiveGlob: string | null,
  excludeMatcher: ExcludeMatcher,
): void {
  const rgNoiseDirs = noIgnore ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS;
  for (const dir of rgNoiseDirs) {
    if (
      !rootSegments.includes(dir) &&
      !(positiveGlob && globTargetsDir(positiveGlob, dir))
    ) {
      args.push(`--glob=!**/${dir}/**`);
    }
  }
  for (const globArg of excludeMatcher.rgGlobs) {
    args.push(globArg);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length <= 1 || concurrency >= items.length) {
    return Promise.all(items.map(fn));
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        results[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return results;
}

interface ExcludeMatcher {
  hasExcludes: boolean;
  isFileExcluded: (relPosix: string) => boolean;
  isDirExcluded: (relPosixDir: string, dirName: string) => boolean;
  isSingleFileExcluded: (relPosix: string) => boolean;
  rgGlobs: string[];
}

function normalizeQueryExclude(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const parsed = parseMaybeJsonArray(raw);
  if (!parsed.ok) {
    throw new Error(
      withValidationExample(
        "'exclude' must be an array of glob strings.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
    );
  }
  const out: string[] = [];
  for (const item of parsed.value) {
    if (typeof item !== "string") {
      throw new Error(
        withValidationExample(
          "'exclude' must be an array of glob strings.",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function normalizeExcludePattern(raw: string): string {
  let pat = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const hadTrailingSlash = pat.endsWith("/");
  pat = pat.replace(/\/+$/, "").replace(/^\/+/, "");
  if (!pat) return "";
  if (hadTrailingSlash && !pat.endsWith("/**")) {
    return `${pat}/**`;
  }
  return pat;
}

function compileExcludeMatcher(
  excludes: string[],
  baseCwd: string,
  searchRoot: string,
): ExcludeMatcher {
  if (excludes.length === 0) {
    return {
      hasExcludes: false,
      isFileExcluded: () => false,
      isDirExcluded: () => false,
      isSingleFileExcluded: () => false,
      rgGlobs: [],
    };
  }

  const relNative = path.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd =
    relRoot === "" || (relRoot !== ".." && !relRoot.startsWith("../") && !path.isAbsolute(relRoot));
  const cwdPrefix = isInsideBaseCwd && relRoot ? relRoot : "";

  const fileChecks: Array<(relPosix: string, base: string, cwdRel: string | null) => boolean> = [];
  const dirChecks: Array<(relPosixDir: string, dirName: string, cwdRelDir: string | null) => boolean> = [];
  const rgGlobs: string[] = [];

  for (const raw of excludes) {
    const pat = normalizeExcludePattern(raw);
    if (!pat) continue;

    if (!pat.includes("/")) {
      const re = globToRegExp(pat);
      fileChecks.push(
        (relPosix, base, cwdRel) =>
          re.test(base) || re.test(relPosix) || (cwdRel !== null && re.test(cwdRel)),
      );
      dirChecks.push(
        (relPosixDir, dirName, cwdRelDir) =>
          re.test(dirName) || re.test(relPosixDir) || (cwdRelDir !== null && re.test(cwdRelDir)),
      );
      rgGlobs.push(`--glob=!${pat}`, `--glob=!**/${pat}/**`);
      continue;
    }

    const fileRe = globToRegExp(pat);
    const endsWithDeepGlob = pat.endsWith("/**");
    const dirPat = endsWithDeepGlob ? pat.slice(0, -3) : pat;
    const dirRe = dirPat ? globToRegExp(dirPat) : null;

    fileChecks.push(
      (relPosix, _base, cwdRel) =>
        fileRe.test(relPosix) || (cwdRel !== null && fileRe.test(cwdRel)),
    );
    dirChecks.push(
      (relPosixDir, _dirName, cwdRelDir) =>
        (dirRe !== null &&
          (dirRe.test(relPosixDir) || (cwdRelDir !== null && dirRe.test(cwdRelDir)))) ||
        fileRe.test(relPosixDir) ||
        (cwdRelDir !== null && fileRe.test(cwdRelDir)),
    );

    rgGlobs.push(`--glob=!${pat}`);
    if (endsWithDeepGlob && dirPat) {
      // Anchor single-segment dirPat (e.g. `dist/**` -> `!/dist`) so rg does not
      // treat `!dist` as matching nested `other/dist` unless `**/dist/**` was used.
      rgGlobs.push(dirPat.includes("/") ? `--glob=!${dirPat}` : `--glob=!/${dirPat}`);
    }
    if (
      cwdPrefix &&
      !pat.startsWith("**/") &&
      pat !== cwdPrefix &&
      !pat.startsWith(`${cwdPrefix}/`)
    ) {
      rgGlobs.push(`--glob=!${cwdPrefix}/${pat}`);
      if (endsWithDeepGlob && dirPat) {
        rgGlobs.push(`--glob=!${cwdPrefix}/${dirPat}`);
      }
    }
  }

  if (fileChecks.length === 0) {
    return {
      hasExcludes: false,
      isFileExcluded: () => false,
      isDirExcluded: () => false,
      isSingleFileExcluded: () => false,
      rgGlobs: [],
    };
  }

  const isFileExcluded = (relPosix: string): boolean => {
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    const cwdRel = cwdPrefix ? `${cwdPrefix}/${relPosix}` : null;
    return fileChecks.some((fn) => fn(relPosix, base, cwdRel));
  };

  const isDirExcluded = (relPosixDir: string, dirName: string): boolean => {
    const cwdRelDir = cwdPrefix ? `${cwdPrefix}/${relPosixDir}` : null;
    return dirChecks.some((fn) => fn(relPosixDir, dirName, cwdRelDir));
  };

  const isSingleFileExcluded = (relPosix: string): boolean => {
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    if (fileChecks.some((fn) => fn(relPosix, base, null))) {
      return true;
    }
    const parts = relPosix.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const dirName = parts[i]!;
      const relDir = parts.slice(0, i + 1).join("/");
      if (dirChecks.some((fn) => fn(relDir, dirName, null))) {
        return true;
      }
    }
    return false;
  };

  return {
    hasExcludes: true,
    isFileExcluded,
    isDirExcluded,
    isSingleFileExcluded,
    rgGlobs,
  };
}

interface RgStreamFileState {
  keptMatches: number;
  lastKeptMatchLine: number;
  fileCapped: boolean;
  lines: Map<number, SearchLine>;
}

interface RgStreamedResult {
  exitCode: number | null;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderr: string;
  error?: string;
  earlyStopped: boolean;
  orderedFiles: string[];
  byFile: Map<string, RgStreamFileState>;
  sawExtraMatch: boolean;
  anyFileTruncated: boolean;
}

function runRgJsonStream(params: {
  rgBin: string;
  args: string[];
  cwd: string;
  baseCwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  maxResults: number;
  perFileCap: number;
  contextLines: number;
  multiline: boolean;
  matchesType: (file: string) => boolean;
}): Promise<RgStreamedResult> {
  const {
    rgBin,
    args,
    cwd,
    baseCwd,
    timeoutMs,
    maxOutputBytes,
    maxResults,
    perFileCap,
    contextLines,
    multiline,
    matchesType,
  } = params;

  return new Promise<RgStreamedResult>((resolve) => {
    const orderedFiles: string[] = [];
    const byFile = new Map<string, RgStreamFileState>();
    let totalKeptMatches = 0;
    let sawExtraMatch = false;
    let anyFileTruncated = false;
    let skipCurrentFile = false;

    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let timedOut = false;
    let earlyStopped = false;
    let settled = false;
    let pendingChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rgBin, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: null,
        timedOut: false,
        stdoutTruncated: false,
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
        earlyStopped: false,
        orderedFiles,
        byFile,
        sawExtraMatch,
        anyFileTruncated,
      });
      return;
    }

    let killFallbackTimer: NodeJS.Timeout | null = null;
    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      resolve({
        exitCode,
        timedOut,
        stdoutTruncated,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error,
        earlyStopped,
        orderedFiles,
        byFile,
        sawExtraMatch,
        anyFileTruncated,
      });
    };

    const stopChild = (isTimeout: boolean): void => {
      if (isTimeout) timedOut = true;
      else earlyStopped = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited
      }
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          finish(null);
        }, 300);
        killFallbackTimer.unref();
      }
    };

    const timer = setTimeout(() => {
      stopChild(true);
    }, Math.max(250, timeoutMs));
    timer.unref();

    const processJsonLine = (rawLine: string): boolean => {
      if (!rawLine.trim()) return true;
      let ev: {
        type?: string;
        data?: {
          path?: { text?: string; bytes?: string };
          line_number?: number;
          lines?: { text?: string; bytes?: string };
          submatches?: Array<{ start?: number; end?: number }>;
        };
      };
      try {
        ev = JSON.parse(rawLine);
      } catch {
        return true;
      }

      if (ev.type === "begin") {
        const rawFile =
          ev.data?.path?.text ??
          (ev.data?.path?.bytes
            ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8")
            : undefined);
        skipCurrentFile = Boolean(!rawFile || !matchesType(rawFile));
        return true;
      }

      if (ev.type === "end") {
        skipCurrentFile = false;
        if (totalKeptMatches >= maxResults && sawExtraMatch) {
          stopChild(false);
          return false;
        }
        return true;
      }

      if (skipCurrentFile || (ev.type !== "match" && ev.type !== "context")) {
        return true;
      }

      const rawFile =
        ev.data?.path?.text ??
        (ev.data?.path?.bytes
          ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8")
          : undefined);
      const lineNumber = ev.data?.line_number;
      if (!rawFile || typeof lineNumber !== "number" || !matchesType(rawFile)) {
        return true;
      }

      const relFile = relativeFile(baseCwd, rawFile);
      let fileState = byFile.get(relFile);
      if (!fileState) {
        if (totalKeptMatches >= maxResults && ev.type === "context") {
          return true;
        }
        fileState = {
          keptMatches: 0,
          lastKeptMatchLine: -1,
          fileCapped: false,
          lines: new Map<number, SearchLine>(),
        };
        byFile.set(relFile, fileState);
        orderedFiles.push(relFile);
      }

      const rawBuf = ev.data?.lines?.bytes ? Buffer.from(ev.data.lines.bytes, "base64") : null;
      const rawText = ev.data?.lines?.text ?? (rawBuf ? rawBuf.toString("utf8") : "");
      const lineText = rawText.replace(/\r?\n$/, "");

      if (ev.type === "context") {
        if (fileState.fileCapped || totalKeptMatches >= maxResults) {
          if (
            fileState.lastKeptMatchLine !== -1 &&
            lineNumber <= fileState.lastKeptMatchLine + contextLines
          ) {
            if (!fileState.lines.has(lineNumber)) {
              fileState.lines.set(lineNumber, { lineNumber, text: lineText, isMatch: false });
            }
          } else if (totalKeptMatches >= maxResults && sawExtraMatch) {
            stopChild(false);
            return false;
          }
        } else if (!fileState.lines.has(lineNumber)) {
          fileState.lines.set(lineNumber, { lineNumber, text: lineText, isMatch: false });
        }
        return true;
      }

      // ev.type === "match"
      const submatchRanges: Array<{ start: number; end: number }> = [];
      if (Array.isArray(ev.data?.submatches) && ev.data.submatches.length > 0) {
        let utf8Buf = rawBuf;
        const isAsciiOnly = !utf8Buf && Buffer.byteLength(rawText, "utf8") === rawText.length;
        const byteToChar = (byteOffset: number): number => {
          if (byteOffset <= 0) return 0;
          if (isAsciiOnly) return Math.min(byteOffset, rawText.length);
          if (!utf8Buf) utf8Buf = Buffer.from(rawText, "utf8");
          const clamped = Math.min(byteOffset, utf8Buf.length);
          return utf8Buf.subarray(0, clamped).toString("utf8").length;
        };
        for (const sm of ev.data.submatches) {
          if (typeof sm?.start !== "number") continue;
          const start = byteToChar(sm.start);
          const end = typeof sm.end === "number" ? Math.max(start, byteToChar(sm.end)) : start;
          submatchRanges.push({ start, end });
        }
      }

      // A multiline match event spans several lines; each one counts as a match.
      const segments = multiline ? lineText.split(/\r?\n/) : [lineText];
      let segStart = 0;
      for (const [offset, text] of segments.entries()) {
        const segEnd = segStart + text.length;
        const line = lineNumber + offset;
        if (!fileState.lines.get(line)?.isMatch) {
          const atGlobalCap = totalKeptMatches >= maxResults;
          const atFileCap = fileState.keptMatches >= perFileCap;
          if (atGlobalCap || atFileCap) {
            sawExtraMatch = true;
            if (atFileCap) {
              anyFileTruncated = true;
              fileState.fileCapped = true;
            }
            if (
              fileState.lastKeptMatchLine !== -1 &&
              line <= fileState.lastKeptMatchLine + contextLines &&
              !fileState.lines.has(line)
            ) {
              fileState.lines.set(line, { lineNumber: line, text, isMatch: false });
            }
            if (
              atGlobalCap &&
              (fileState.lastKeptMatchLine === -1 || line > fileState.lastKeptMatchLine + contextLines)
            ) {
              stopChild(false);
              return false;
            }
          } else {
            let matchStart: number | undefined;
            let matchEnd: number | undefined;
            if (submatchRanges.length > 0) {
              const hit = submatchRanges.find((r) =>
                r.start === r.end
                  ? r.start >= segStart && r.start <= segEnd
                  : r.start <= segEnd && r.end > segStart,
              );
              if (hit) {
                matchStart = Math.max(0, Math.min(hit.start - segStart, text.length));
                matchEnd = Math.max(matchStart, Math.min(hit.end - segStart, text.length));
              }
            }
            fileState.lines.set(line, {
              lineNumber: line,
              text,
              isMatch: true,
              ...(matchStart !== undefined ? { matchStart, matchEnd } : {}),
            });
            fileState.keptMatches += 1;
            fileState.lastKeptMatchLine = line;
            totalKeptMatches += 1;
          }
        }
        segStart = segEnd;
        if (rawText[segStart] === "\r" && rawText[segStart + 1] === "\n") {
          segStart += 2;
        } else if (rawText[segStart] === "\n") {
          segStart += 1;
        }
      }
      return true;
    };

    const processCompleteText = (text: string): void => {
      let start = 0;
      while (start < text.length) {
        const nl = text.indexOf("\n", start);
        const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
        if (!processJsonLine(line)) return;
        if (nl === -1) break;
        start = nl + 1;
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (earlyStopped || timedOut || stdoutTruncated) return;
      let slice = chunk;
      if (stdoutBytes + chunk.length > maxOutputBytes) {
        const remaining = maxOutputBytes - stdoutBytes;
        slice = remaining > 0 ? chunk.subarray(0, remaining) : Buffer.alloc(0);
        stdoutBytes = maxOutputBytes;
        stdoutTruncated = true;
      } else {
        stdoutBytes += chunk.length;
      }

      if (slice.length > 0) {
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl === -1) {
          pendingChunks.push(slice);
        } else {
          const completeBuf =
            pendingChunks.length > 0
              ? Buffer.concat([...pendingChunks, slice.subarray(0, lastNl + 1)])
              : slice.subarray(0, lastNl + 1);
          pendingChunks = lastNl + 1 < slice.length ? [slice.subarray(lastNl + 1)] : [];
          processCompleteText(completeBuf.toString("utf8"));
        }
      }

      if (stdoutTruncated && !earlyStopped && !timedOut) {
        pendingChunks = [];
        stopChild(true);
        // stdoutTruncated should not mark timedOut=true
        timedOut = false;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 64 * 1024) return;
      const remaining = 64 * 1024 - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (err) => {
      finish(null, err.message);
    });

    child.on("close", (code) => {
      if (!earlyStopped && !timedOut && !stdoutTruncated && pendingChunks.length > 0) {
        processCompleteText(Buffer.concat(pendingChunks).toString("utf8"));
        pendingChunks = [];
      }
      finish(code);
    });
  });
}

async function runTextOrRegexWithRg(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
  queryMaxDepth?: number,
  batchSize = 1,
  excludes: string[] = [],
  targetStat?: TargetStatInfo,
): Promise<TextSearchResult> {
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const defaultMaxResults = resolveDefaultContentMaxResults(summary, batchSize);
  const maxResults = clampInt(query.maxResults, 1, 200, defaultMaxResults);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const resolvedStat = await resolveTargetStat(searchRoot, targetStat);
  const isFileTarget = resolvedStat.isFile;
  if (isFileTarget) {
    const relPosix = relativeFile(baseCwd, searchRoot);
    const skipReason = await checkExplicitFileTargetSkip({
      query,
      searchRoot,
      relPosix,
      fileSize: resolvedStat.size,
      typeGlobs,
      matchesType,
      excludeMatcher,
    });
    if (skipReason) {
      return { files: [], totalMatches: 0, truncated: false, skipReason };
    }
  }
  const perFileCap = isFileTarget ? maxResults : Math.min(maxResults, 50);

  const positiveGlob =
    query.glob && !query.glob.startsWith("!") ? query.glob : null;
  const args = ["--no-config", "--no-messages", "--max-filesize", "2M", "--crlf"];
  if (query.noIgnore === true || isFileTarget) {
    args.push("--no-ignore");
  }
  if (!isFileTarget && positiveGlob && patternTargetsHidden(positiveGlob)) {
    args.push("--hidden");
  }
  if (query.multiline) args.push("--multiline", "--multiline-dotall");
  if (!isFileTarget && typeGlobs) {
    for (const glob of typeGlobs) args.push("--type-add", `agyfilter:${glob}`);
    args.push("--type", "agyfilter");
  }

  if (query.type === "text") {
    args.push("--fixed-strings");
  }
  if (query.caseSensitive === false) {
    args.push("--ignore-case");
  }
  if (!isFileTarget && query.glob) {
    args.push(`--glob=${query.glob}`);
  }
  if (!isFileTarget && queryMaxDepth !== undefined) {
    args.push("--max-depth", String(queryMaxDepth));
  }
  const rgThreads = !isFileTarget ? computeRgThreads(batchSize) : 0;
  if (rgThreads > 0) {
    args.push("--threads", String(rgThreads));
  }
  const { rgSearchTarget, rootSegments } = resolveRgTargetContext(baseCwd, searchRoot);
  if (!isFileTarget) {
    // Always skip heavy vendor/build noise directories unless explicitly targeted
    // by searchRoot (including paths outside baseCwd) or a positive query.glob.
    // Emit default exclusions AFTER user query.glob so positive globs like `*.mjs`
    // cannot override them under ripgrep's last-match-wins precedence.
    appendRgNoiseAndExcludeArgs(
      args,
      query.noIgnore === true,
      rootSegments,
      positiveGlob,
      excludeMatcher,
    );
  }

  const rgBin = (await resolveRipgrepPath()) ?? "rg";
  let rgTimedOut = false;
  const runRg = async (
    runArgs: string[],
    opts?: { allowPartialError?: boolean },
  ): Promise<ExecResult> => {
    const remainingMs = getRemainingMs(budget.callDeadline);
    if (remainingMs <= 0) {
      rgTimedOut = true;
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    }
    const res = await execBinaryAsync(rgBin, runArgs, {
      cwd: baseCwd,
      timeoutMs: Math.max(250, Math.min(15_000, remainingMs)),
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (res.timedOut) {
      rgTimedOut = true;
    }
    if (res.error) {
      throw new Error(`rg spawn error: ${res.error}`);
    }
    if (res.exitCode === 2 && !(opts?.allowPartialError && !res.stderr.trim())) {
      throw new Error(res.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
    }
    return res;
  };
  const cutShort = (res: ExecResult): boolean =>
    res.truncated || res.timedOut || res.exitCode === null;

  if (summary) {
    const res = await runRg([
      ...args,
      ...(query.outputMode === "count"
        ? [query.multiline ? "--count-matches" : "--count", "--with-filename", "--null"]
        : ["--files-with-matches", "--null"]),
      "--",
      query.pattern,
      rgSearchTarget,
    ]);
    const files: FileMatches[] = [];
    const out = res.stdout;
    let pos = 0;
    while (pos < out.length) {
      const nul = out.indexOf("\0", pos);
      if (nul === -1) break;
      const rawFile = out.slice(pos, nul);
      let count = 0;
      if (query.outputMode === "count") {
        const nl = out.indexOf("\n", nul + 1);
        if (nl === -1) break;
        const rawCount = out.slice(nul + 1, nl).trim();
        count = Number(rawCount);
        pos = nl + 1;
      } else {
        pos = nul + 1;
      }
      if (!rawFile || !matchesType(rawFile)) continue;
      files.push({ file: relativeFile(baseCwd, rawFile), lines: [], count: Number.isFinite(count) ? count : 0 });
    }
    files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return {
      files: files.slice(0, maxResults),
      totalMatches: 0,
      truncated: files.length > maxResults || cutShort(res),
      ...(rgTimedOut ? { budgetExceeded: true } : {}),
    };
  }

  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
  }

  // Request perFileCap + 1 so hitting the per-file cap still shows as `truncated`.
  const maxCountArgs = ["--max-count", String(perFileCap + 1)];
  const sortArgs = !isFileTarget
    ? [query.sortBy === "mtime" ? "--sortr=modified" : "--sort=path"]
    : [];
  const streamRes = await runRgJsonStream({
    rgBin,
    args: [
      ...args,
      ...sortArgs,
      ...maxCountArgs,
      "--json",
      ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
      "--",
      query.pattern,
      rgSearchTarget,
    ],
    cwd: baseCwd,
    baseCwd,
    timeoutMs: Math.min(15_000, remainingMs),
    maxOutputBytes: 2 * 1024 * 1024,
    maxResults,
    perFileCap,
    contextLines,
    multiline: Boolean(query.multiline),
    matchesType,
  });

  if (streamRes.timedOut) {
    rgTimedOut = true;
  }
  if (streamRes.error) {
    throw new Error(`rg spawn error: ${streamRes.error}`);
  }
  if (
    !streamRes.earlyStopped &&
    !streamRes.timedOut &&
    !streamRes.stdoutTruncated &&
    streamRes.exitCode === 2 &&
    (isFileTarget || streamRes.stderr.trim())
  ) {
    throw new Error(streamRes.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
  }

  const files: FileMatches[] = [];
  let totalMatches = 0;
  let truncated =
    streamRes.sawExtraMatch ||
    streamRes.anyFileTruncated ||
    streamRes.stdoutTruncated ||
    streamRes.timedOut ||
    (!streamRes.earlyStopped && streamRes.exitCode === null);

  for (const relFile of streamRes.orderedFiles) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const state = streamRes.byFile.get(relFile);
    if (!state || state.keptMatches === 0) continue;
    const budgetRemaining = Math.min(perFileCap, maxResults - totalMatches);
    const sorted = [...state.lines.values()].sort((a, b) => a.lineNumber - b.lineNumber);
    const lines: SearchLine[] = [];
    let kept = 0;
    let lastKeptMatchLine = -1;
    for (const line of sorted) {
      if (line.isMatch) {
        if (kept === budgetRemaining) {
          truncated = true;
          if (
            lastKeptMatchLine !== -1 &&
            line.lineNumber <= lastKeptMatchLine + contextLines
          ) {
            lines.push({ lineNumber: line.lineNumber, text: line.text, isMatch: false });
          }
          continue;
        }
        kept += 1;
        lastKeptMatchLine = line.lineNumber;
        lines.push(line);
      } else if (kept < budgetRemaining || line.lineNumber <= lastKeptMatchLine + contextLines) {
        lines.push(line);
      }
    }
    if (kept === 0) continue;
    files.push({ file: relFile, lines });
    totalMatches += kept;
  }

  return {
    files,
    totalMatches,
    truncated,
    ...(rgTimedOut ? { budgetExceeded: true } : {}),
  };
}

function* multilineMatches(content: string, regex: RegExp): Generator<RegExpMatchArray> {
  let previousEnd = -1;
  for (const match of content.matchAll(regex)) {
    const start = match.index!;
    if (start === content.length && (content.length === 0 || content.endsWith("\n"))) break;
    if (match[0] === "") {
      // Match rg's CRLF boundaries and omit empty matches adjacent to the prior match.
      if (start === previousEnd || (content[start - 1] === "\r" && content[start] === "\n")) continue;
    }
    previousEnd = start + match[0].length;
    yield match;
  }
}

function multilineMatchLines(
  content: string,
  regex: RegExp,
  limit: number,
): MatchedLineInfo[] {
  const results: MatchedLineInfo[] = [];
  let line = 0;
  let lineStart = 0;
  let nextBreak = content.indexOf("\n");

  // Matches arrive in offset order. Track line boundaries as the matches advance.
  for (const match of multilineMatches(content, regex)) {
    const start = match.index!;
    const rawEnd = start + match[0].length;
    const end = start + Math.max(0, match[0].length - 1);
    while (nextBreak !== -1 && nextBreak < start) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
    while (true) {
      if (results.at(-1)?.lineIndex !== line) {
        const rawLineEnd = nextBreak === -1 ? content.length : nextBreak;
        const lineEnd =
          rawLineEnd > lineStart && content[rawLineEnd - 1] === "\r"
            ? rawLineEnd - 1
            : rawLineEnd;
        const lineLen = lineEnd - lineStart;
        const matchStart = Math.max(0, Math.min(start - lineStart, lineLen));
        const matchEnd = Math.max(matchStart, Math.min(rawEnd - lineStart, lineLen));
        results.push({ lineIndex: line, matchStart, matchEnd });
      }
      if (results.length >= limit) return results;
      if (nextBreak === -1 || nextBreak >= end) break;
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
  }
  return results;
}

async function runTextOrRegexWithNode(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
  queryMaxDepth?: number,
  queryBatchSize = 1,
  excludes: string[] = [],
  targetStat?: TargetStatInfo,
): Promise<TextSearchResult> {
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const defaultMaxResults = resolveDefaultContentMaxResults(summary, queryBatchSize);
  const maxResults = clampInt(query.maxResults, 1, 200, defaultMaxResults);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const flags = (query.caseSensitive === false ? "i" : "") + (query.multiline ? "gmsu" : "");

  let regex: RegExp;
  if (query.type === "regex") {
    try {
      regex = new RegExp(query.pattern, flags);
    } catch (err) {
      // Retry without strict Unicode 'u' mode so ripgrep-valid identity escapes
      // (e.g. `\:` or `\#`) remain compatible in multiline Node fallback.
      if (flags.includes("u")) {
        try {
          regex = new RegExp(query.pattern, flags.replace("u", ""));
        } catch {
          throw new Error(
            `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        throw new Error(
          `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    const escaped = query.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(escaped, flags);
  }

  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  let discoveryTruncated = false;
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const globMatchesFile = (relPosix: string): boolean => {
    if (!matchesType(relPosix)) return false;
    if (!globRegex) return true;
    let matched = globRegex.test(relPosix);
    // Also match basename when pattern has no slash (like '*.ts' or '!*.ts')
    if (!matched && !rawGlob!.includes("/")) {
      const base = relPosix.split("/").pop() ?? relPosix;
      matched = globRegex.test(base);
    }
    return globNegated ? !matched : matched;
  };

  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const resolvedStat = await resolveTargetStat(searchRoot, targetStat);
  const perFileCap = resolvedStat.isFile ? maxResults : Math.min(maxResults, 50);
  let targetFiles: Array<{ abs: string; rel: string }>;
  let discoveryBudgetExceeded = false;
  if (resolvedStat.isFile) {
    const relPosix = relativeFile(baseCwd, searchRoot);
    const skipReason = await checkExplicitFileTargetSkip({
      query,
      searchRoot,
      relPosix,
      fileSize: resolvedStat.size,
      typeGlobs,
      matchesType,
      excludeMatcher,
    });
    if (skipReason) {
      return { files: [], totalMatches: 0, truncated: false, skipReason };
    }
    targetFiles = [{ abs: searchRoot, rel: relPosix }];
  } else {
    const includeHidden = Boolean(
      rawGlob && !globNegated && patternTargetsHidden(rawGlob),
    );
    const ignoreDirs = resolveWalkIgnoreDirs(
      query.noIgnore === true,
      searchRoot,
      rawGlob && !globNegated ? rawGlob : null,
    );
    const walkMaxDepth = queryMaxDepth !== undefined ? queryMaxDepth - 1 : undefined;
    const globDirFilter = rawGlob && !globNegated ? compileGlobDirFilter(rawGlob) : null;
    const targetedIgnoreDirs =
      rawGlob && !globNegated
        ? [...(query.noIgnore === true ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS)].filter(
            (dir) => globTargetsDir(rawGlob, dir),
          )
        : [];
    const cacheKey = buildDirCacheKey({
      searchRoot,
      noIgnore: query.noIgnore === true,
      maxDepth: queryMaxDepth,
      includeHidden,
      excludes,
      targetedIgnoreDirs,
    });
    const canUseCache =
      budget.dirListCache.has(cacheKey) ||
      (!globDirFilter &&
        ((!rawGlob && !typeGlobs) || (budget.dirListKeyCounts.get(cacheKey) ?? 0) >= 2));

    let walked: { files: string[]; truncated: boolean; timedOut?: boolean; dirsTruncated?: boolean } | null =
      null;
    if (canUseCache) {
      const cached = await getOrPopulateSharedDirList({
        cacheKey,
        searchRoot,
        baseCwd,
        noIgnore: query.noIgnore === true,
        includeHidden,
        ignoreDirs,
        queryMaxDepth,
        batchSize: queryBatchSize,
        excludeMatcher,
        budget,
        useRg: false,
      });
      if (cached) {
        const needsNarrowFallback =
          cached.truncated &&
          !cached.timedOut &&
          !cached.dirsTruncated &&
          Boolean(rawGlob || typeGlobs);
        if (!needsNarrowFallback) {
          const filtered =
            rawGlob || typeGlobs
              ? cached.filesRelFromRoot.filter(globMatchesFile)
              : cached.filesRelFromRoot;
          walked = {
            files: filtered,
            truncated: cached.truncated,
            ...(cached.timedOut ? { timedOut: true } : {}),
            ...(cached.dirsTruncated ? { dirsTruncated: true } : {}),
          };
        }
      }
    }

    if (!walked) {
      const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
      if (walkRemainingMs <= 0) {
        return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
      }
      const combinedDirFilter = combineDirFilters(
        excludeMatcher.hasExcludes
          ? (relPosixDir, dirName) => !excludeMatcher.isDirExcluded(relPosixDir, dirName)
          : undefined,
        globDirFilter ?? undefined,
      );
      walked = await walkFiles(searchRoot, {
        maxFiles: 8000,
        includeHidden,
        ignoreDirs,
        fileFilter: excludeMatcher.hasExcludes
          ? (relPosix) => globMatchesFile(relPosix) && !excludeMatcher.isFileExcluded(relPosix)
          : globMatchesFile,
        ...(combinedDirFilter ? { dirFilter: combinedDirFilter } : {}),
        timeoutMs: walkRemainingMs,
        maxDirs: budget.walkMaxDirs,
        ...(walkMaxDepth !== undefined ? { maxDepth: walkMaxDepth } : {}),
      });
    }
    discoveryTruncated = walked.truncated;
    if (walked.timedOut || walked.dirsTruncated) {
      discoveryBudgetExceeded = true;
    }
    const toDisplayRel = buildFastRelDisplayMapper(baseCwd, searchRoot);
    targetFiles = walked.files.map((rel) => ({
      abs: path.join(searchRoot, rel),
      rel: toDisplayRel(rel),
    }));
    targetFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  }

  // Fast whole-buffer / whole-file prechecks skip UTF-8 decoding and line splitting
  // on non-matching files while staying 100% faithful to line-by-line matching.
  const canBufPrecheck =
    query.type === "text" &&
    query.caseSensitive !== false &&
    !query.multiline &&
    query.pattern.length > 0 &&
    !query.pattern.includes("\uFFFD");
  const patternBuf = canBufPrecheck ? Buffer.from(query.pattern, "utf8") : null;
  const canTextCaseInsensitivePrecheck =
    query.type === "text" &&
    query.caseSensitive === false &&
    !query.multiline &&
    query.pattern.length > 0;
  let wholeFileRegex: RegExp | null = null;
  const regexHasDollar = query.type === "regex" && query.pattern.includes("$");
  // Whole-file /m precheck can false-negative on lookarounds matching whitespace/newlines
  // across line boundaries (e.g. `foo(?!\s)` or `(?<!\s)foo`) or inline modifiers disabling
  // multiline mode (e.g. `(?-m:^foo)`), so skip precheck for them.
  const regexUnsafeForWholeFile =
    query.type === "regex" && /\(\?<?[=!]|\(\?[a-z]*-[a-z]*m/.test(query.pattern);
  if (query.type === "regex" && !query.multiline && !regexUnsafeForWholeFile) {
    try {
      wholeFileRegex = new RegExp(
        regex.source,
        `${query.caseSensitive === false ? "i" : ""}m`,
      );
    } catch {
      wholeFileRegex = null;
    }
  }

  const files: FileMatches[] = [];
  let totalMatches = 0;
  let truncated = false;

  const buildFileMatches = (
    relFile: string,
    allLines: string[],
    keptMatches: MatchedLineInfo[],
  ): FileMatches => {
    const lineMap = new Map<number, SearchLine>();
    for (const match of keptMatches) {
      const mIdx = match.lineIndex;
      const from = Math.max(0, mIdx - contextLines);
      const to = Math.min(allLines.length - 1, mIdx + contextLines);
      for (let j = from; j <= to; j++) {
        const ln = j + 1;
        const prev = lineMap.get(ln);
        if (j === mIdx) {
          if (!prev?.isMatch) {
            lineMap.set(ln, {
              lineNumber: ln,
              text: allLines[j]!,
              isMatch: true,
              ...(match.matchStart !== undefined
                ? { matchStart: match.matchStart, matchEnd: match.matchEnd }
                : {}),
            });
          }
        } else if (!prev) {
          lineMap.set(ln, {
            lineNumber: ln,
            text: allLines[j]!,
            isMatch: false,
          });
        }
      }
    }
    return {
      file: relFile,
      lines: [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber),
    };
  };

  const batchSize = 16;
  let anyFileTruncated = false;
  let scanTimedOut = false;
  let skippedLargeCount = 0;
  let firstSkippedLargeFile = "";
  for (let i = 0; i < targetFiles.length && !truncated; i += batchSize) {
    if (Date.now() >= budget.callDeadline) {
      scanTimedOut = true;
      truncated = true;
      break;
    }
    const batch = targetFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async ({ abs: absFile, rel: relFile }): Promise<{ relFile: string; lines: string[]; matchedLines: MatchedLineInfo[]; count: number; fileTruncated: boolean } | null> => {
        try {
          const fh = await fs.open(absFile, "r");
          let buf: Buffer;
          try {
            const st = await fh.stat();
            if (st.size === 0) return null;
            if (st.size > MAX_SEARCH_FILE_BYTES) {
              skippedLargeCount++;
              if (!firstSkippedLargeFile) firstSkippedLargeFile = relFile;
              return null;
            }
            const headLen = Math.min(st.size, 8192);
            const head = Buffer.allocUnsafe(headLen);
            const { bytesRead } = await fh.read(head, 0, headLen, 0);
            if (bytesRead === 0) return null;
            const headSlice = bytesRead === headLen ? head : head.subarray(0, bytesRead);
            if (isLikelyBinary(headSlice)) return null;
            if (st.size <= bytesRead) {
              buf = headSlice;
            } else {
              const full = Buffer.allocUnsafe(st.size);
              headSlice.copy(full, 0);
              let offset = bytesRead;
              while (offset < st.size) {
                const { bytesRead: more } = await fh.read(full, offset, st.size - offset, offset);
                if (more === 0) break;
                offset += more;
              }
              buf = offset === st.size ? full : full.subarray(0, offset);
            }
          } finally {
            await fh.close();
          }
          if (patternBuf && buf.indexOf(patternBuf) === -1) return null;

          const content = buf.toString("utf8");
          if (canTextCaseInsensitivePrecheck && !regex.test(content)) return null;
          if (wholeFileRegex && (!regexHasDollar || buf.indexOf(0x0d) === -1)) {
            if (!wholeFileRegex.test(content)) return null;
          }

          let lines: string[] = [];
          let matchedLines: MatchedLineInfo[] = [];
          let count = 0;
          let fileTruncated = false;
          if (query.multiline && summary) {
            for (const _match of multilineMatches(content, regex)) {
              count++;
              if (query.outputMode === "files_with_matches") break;
            }
          } else if (query.multiline) {
            matchedLines = multilineMatchLines(content, regex, maxResults + 1);
            count = matchedLines.length;
            if (count > 0) {
              lines = content.split(/\r?\n/);
              if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            }
          } else if (summary) {
            // Avoid allocating a full line array in summary modes.
            let pos = 0;
            const len = content.length;
            while (pos < len) {
              const nl = content.indexOf("\n", pos);
              const rawEnd = nl === -1 ? len : nl;
              const lineEnd =
                rawEnd > pos && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
              const line = content.slice(pos, lineEnd);
              if (regex.test(line)) {
                count++;
                if (query.outputMode === "files_with_matches") break;
              }
              if (nl === -1) break;
              pos = nl + 1;
            }
          } else {
            lines = content.split(/\r?\n/);
            if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx]!;
              const m = regex.exec(line);
              if (m) {
                if (matchedLines.length >= perFileCap) {
                  fileTruncated = true;
                  break;
                }
                matchedLines.push({
                  lineIndex: idx,
                  matchStart: m.index,
                  matchEnd: m.index + m[0].length,
                });
              }
            }
            count = matchedLines.length;
          }
          if (!count) return null;
          return {
            relFile,
            lines: summary ? [] : lines,
            matchedLines,
            count,
            fileTruncated,
          };
        } catch {
          return null;
        }
      }),
    );

    for (const item of results) {
      if (!item) continue;
      if (summary) {
        if (files.length === maxResults) {
          truncated = true;
          break;
        }
        files.push({ file: item.relFile, lines: [], count: item.count });
        continue;
      }
      if (item.fileTruncated) {
        anyFileTruncated = true;
      }
      if (totalMatches + item.matchedLines.length > maxResults) {
        const remaining = maxResults - totalMatches;
        if (remaining > 0) {
          const kept = item.matchedLines.slice(0, remaining);
          files.push(buildFileMatches(item.relFile, item.lines, kept));
          totalMatches += kept.length;
        }
        truncated = true;
        break;
      }
      files.push(buildFileMatches(item.relFile, item.lines, item.matchedLines));
      totalMatches += item.matchedLines.length;
    }
  }

  const dirSkipReason =
    files.length === 0 &&
    skippedLargeCount > 0 &&
    !discoveryBudgetExceeded &&
    !scanTimedOut
      ? `(no matches; skipped ${skippedLargeCount} file(s) > 2.0 MiB, e.g. ${firstSkippedLargeFile})`
      : undefined;

  return {
    files,
    totalMatches,
    truncated: truncated || anyFileTruncated || discoveryTruncated,
    ...(discoveryBudgetExceeded || scanTimedOut ? { budgetExceeded: true } : {}),
    ...(dirSkipReason ? { skipReason: dirSkipReason } : {}),
  };
}

interface GlobFallbackPlan {
  match: (relPosix: string, base: string) => boolean;
  matchedNote: string;
  emptyMessage: string;
}

function buildGlobFallbackPlan(
  pattern: string,
  entryNoun: "files" | "directories" | "entries" = "files",
): GlobFallbackPlan | null {
  // Case 1: Regex alternation (`a|b|c`) accidentally passed to a glob query
  if (!pattern.includes("{") && pattern.includes("|")) {
    const terms = pattern
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    if (terms.length >= 2) {
      const termMatchers = terms.map((term) => {
        const hasGlobMeta = /[*?[\]{}]/.test(term);
        if (hasGlobMeta) {
          try {
            const re = globToRegExp(term);
            const matchBase = !term.includes("/");
            return (relPosix: string, base: string) =>
              re.test(relPosix) || (matchBase && re.test(base));
          } catch {
            // Fall through to case-insensitive substring matching
          }
        }
        const needle = term.toLowerCase();
        return (relPosix: string) => relPosix.toLowerCase().includes(needle);
      });
      const allBare = terms.every((t) => !/[*?[\]{}/]/.test(t));
      const label = allBare ? `**/*{${terms.join(",")}}*` : `{${terms.join(",")}}`;
      return {
        match: (relPosix, base) => termMatchers.some((fn) => fn(relPosix, base)),
        matchedNote: `[note: exact glob matched 0 ${entryNoun}; auto-expanded regex '|' to "${label}" (glob uses * and {a,b}, not |)]`,
        emptyMessage: `(no ${entryNoun} matched; hint: glob uses * and {a,b}, not regex |)`,
      };
    }
  }

  // Case 2: Bare keyword without glob wildcards, slashes, or extension dot (e.g. "proxy")
  if (/^[A-Za-z0-9_-]+$/.test(pattern)) {
    const needle = pattern.toLowerCase();
    return {
      match: (relPosix) => relPosix.toLowerCase().includes(needle),
      matchedNote: `[note: exact glob "${pattern}" matched 0 ${entryNoun}; showing case-insensitive path matches for "*${pattern}*"]`,
      emptyMessage: `(no ${entryNoun} matched)`,
    };
  }

  return null;
}

type WalkEntryMode = "files" | "dirs" | "both";

function resolveGlobEntryMode(query: Pick<SearchQuery, "includeDirs" | "onlyDirs">): WalkEntryMode {
  if (query.onlyDirs === true) return "dirs";
  if (query.includeDirs === true) return "both";
  return "files";
}

function buildDirCacheKey(params: {
  searchRoot: string;
  noIgnore: boolean;
  maxDepth: number | undefined;
  includeHidden: boolean;
  excludes: string[];
  targetedIgnoreDirs: string[];
  entryMode?: WalkEntryMode;
}): string {
  const normExcludes = params.excludes
    .map(normalizeExcludePattern)
    .filter(Boolean)
    .sort();
  const normTargeted = [...params.targetedIgnoreDirs].sort();
  return JSON.stringify([
    params.searchRoot,
    params.noIgnore,
    params.maxDepth ?? null,
    params.includeHidden,
    normExcludes,
    normTargeted,
    params.entryMode ?? "files",
  ]);
}

async function runRgFiles(params: {
  searchRoot: string;
  baseCwd: string;
  noIgnore: boolean;
  includeHidden: boolean;
  queryMaxDepth?: number;
  batchSize: number;
  excludeMatcher: ExcludeMatcher;
  budget: QueryBudgetContext;
  typeGlobs?: string[] | null;
  matchesType?: (file: string) => boolean;
  positiveRgGlob?: string | null;
  sortByMtime?: boolean;
}): Promise<{ files: string[]; truncated: boolean; timedOut: boolean } | null> {
  const remainingMs = getRemainingMs(params.budget.callDeadline);
  if (remainingMs <= 0) {
    return { files: [], truncated: true, timedOut: true };
  }
  const rgBin = (await resolveRipgrepPath()) ?? "rg";
  const { rootSegments } = resolveRgTargetContext(params.baseCwd, params.searchRoot);
  const args = ["--files", "--null", "--no-config", "--no-messages"];
  if (params.noIgnore) {
    args.push("--no-ignore");
  }
  if (params.includeHidden) {
    args.push("--hidden");
  }
  if (params.typeGlobs) {
    for (const glob of params.typeGlobs) args.push("--type-add", `agyfilter:${glob}`);
    args.push("--type", "agyfilter");
  }
  if (params.positiveRgGlob) {
    args.push(`--glob=${params.positiveRgGlob}`);
  }
  if (params.queryMaxDepth !== undefined) {
    args.push("--max-depth", String(params.queryMaxDepth));
  }
  if (params.sortByMtime) {
    args.push("--sortr=modified");
  }
  const rgThreads = computeRgThreads(params.batchSize);
  if (rgThreads > 0) {
    args.push("--threads", String(rgThreads));
  }
  appendRgNoiseAndExcludeArgs(
    args,
    params.noIgnore,
    rootSegments,
    params.positiveRgGlob ?? null,
    params.excludeMatcher,
  );
  args.push("--", ".");

  const res = await execBinaryAsync(rgBin, args, {
    cwd: params.searchRoot,
    timeoutMs: Math.max(250, Math.min(15_000, remainingMs)),
    maxOutputBytes: 2 * 1024 * 1024,
  });
  const rgErrored =
    Boolean(res.error) ||
    (res.exitCode === 2 && !res.stdout && Boolean(res.stderr.trim()));
  if (rgErrored) {
    return null;
  }

  const files: string[] = [];
  const out = res.stdout;
  let pos = 0;
  while (pos < out.length) {
    const nul = out.indexOf("\0", pos);
    if (nul === -1) break;
    const rawFile = out.slice(pos, nul);
    pos = nul + 1;
    if (!rawFile) continue;
    const relPosix = toPosixPath(rawFile).replace(/^\.\//, "");
    if (!relPosix) continue;
    if (params.matchesType && !params.matchesType(relPosix)) continue;
    if (params.excludeMatcher.hasExcludes && params.excludeMatcher.isFileExcluded(relPosix)) {
      continue;
    }
    files.push(relPosix);
  }
  return {
    files,
    truncated: res.truncated || res.timedOut || res.exitCode === null,
    timedOut: res.timedOut,
  };
}

function getOrPopulateSharedDirList(params: {
  cacheKey: string;
  searchRoot: string;
  baseCwd: string;
  noIgnore: boolean;
  includeHidden: boolean;
  ignoreDirs: Set<string> | undefined;
  queryMaxDepth?: number;
  batchSize: number;
  excludeMatcher: ExcludeMatcher;
  budget: QueryBudgetContext;
  useRg: boolean;
  entryMode?: WalkEntryMode;
}): Promise<CachedDirList | null> {
  const existing = params.budget.dirListCache.get(params.cacheKey);
  if (existing) return existing;

  const entryMode = params.entryMode ?? "files";
  const promise = (async (): Promise<CachedDirList | null> => {
    if (entryMode === "files" && params.useRg && params.budget.walkMaxDirs === DEFAULT_WALK_MAX_DIRS) {
      const rgRes = await runRgFiles({
        searchRoot: params.searchRoot,
        baseCwd: params.baseCwd,
        noIgnore: params.noIgnore,
        includeHidden: params.includeHidden,
        queryMaxDepth: params.queryMaxDepth,
        batchSize: params.batchSize,
        excludeMatcher: params.excludeMatcher,
        budget: params.budget,
      });
      if (rgRes) {
        return {
          filesRelFromRoot: rgRes.files,
          truncated: rgRes.truncated,
          ...(rgRes.timedOut ? { timedOut: true } : {}),
        };
      }
    }

    const walkRemainingMs = getEffectiveWalkTimeoutMs(params.budget);
    if (walkRemainingMs <= 0) {
      return { filesRelFromRoot: [], truncated: true, timedOut: true };
    }
    const walkMaxDepth =
      params.queryMaxDepth !== undefined ? params.queryMaxDepth - 1 : undefined;
    const walked = await walkFiles(params.searchRoot, {
      maxFiles: 8000,
      includeHidden: params.includeHidden,
      ignoreDirs: params.ignoreDirs,
      ...(entryMode === "dirs"
        ? { onlyDirs: true }
        : entryMode === "both"
          ? { includeDirs: true }
          : {}),
      ...(params.excludeMatcher.hasExcludes
        ? {
            fileFilter: (relPosix) => !params.excludeMatcher.isFileExcluded(relPosix),
            dirFilter: (relPosixDir, dirName) =>
              !params.excludeMatcher.isDirExcluded(relPosixDir, dirName),
          }
        : {}),
      timeoutMs: walkRemainingMs,
      maxDirs: params.budget.walkMaxDirs,
      ...(walkMaxDepth !== undefined ? { maxDepth: walkMaxDepth } : {}),
    });
    return {
      filesRelFromRoot: walked.files,
      truncated: walked.truncated,
      ...(walked.timedOut ? { timedOut: true } : {}),
      ...(walked.dirsTruncated ? { dirsTruncated: true } : {}),
    };
  })();

  params.budget.dirListCache.set(params.cacheKey, promise);
  return promise;
}

async function formatGlobWalkResult(
  walked: {
    files: string[];
    truncated: boolean;
    timedOut?: boolean;
    dirsTruncated?: boolean;
    preSortedMtime?: boolean;
  },
  searchRoot: string,
  baseCwd: string,
  maxResults: number,
  sortBy: SearchQuery["sortBy"],
  notePrefix?: string,
  entryNoun: "files" | "directories" | "entries" = "files",
): Promise<string> {
  const relPrefix = toPosixPath(path.relative(baseCwd, searchRoot));
  const sortedFiles = [...walked.files];
  if (sortBy === "mtime") {
    if (!walked.preSortedMtime) {
      const mtimes = new Map<string, number>();
      for (let i = 0; i < sortedFiles.length; i += 64) {
        await Promise.all(sortedFiles.slice(i, i + 64).map(async (file) => {
          const statTarget = file.endsWith("/") ? file.slice(0, -1) : file;
          const stat = await fs.lstat(path.join(searchRoot, statTarget)).catch(() => undefined);
          mtimes.set(file, stat?.mtimeMs ?? -Infinity);
        }));
      }
      sortedFiles.sort((a, b) => mtimes.get(b)! - mtimes.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
    }
  } else {
    sortedFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const items = sortedFiles.slice(0, maxResults).map((f) => {
    if (!relPrefix || relPrefix === ".") return f;
    return `${relPrefix}/${f}`;
  });
  const truncated = walked.truncated || sortedFiles.length > maxResults;
  const header = notePrefix ? `${notePrefix}\n` : "";

  if (!truncated) {
    return `${header}${items.join("\n")}`;
  }

  // Summarize omitted matches by top-level directory so callers can scope follow-ups
  const omitted = sortedFiles.slice(maxResults);
  const dirCounts = new Map<string, number>();
  for (const f of omitted) {
    const slash = f.indexOf("/");
    const bucket = slash === -1 ? "(root)" : `${f.slice(0, slash)}/`;
    dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 6)
    .map(([dir, cnt]) => `${dir} (${cnt})`);
  const totalLabel = walked.truncated
    ? `${walked.files.length}+`
    : String(walked.files.length);
  const dirSummary =
    topDirs.length > 0 ? `; omitted dirs: ${topDirs.join(", ")}` : "";
  const budgetNote =
    walked.timedOut || walked.dirsTruncated
      ? "; scan budget reached — narrow 'path' or 'glob'"
      : "";
  const suffix = `\n... [truncated at ${maxResults} of ${totalLabel} ${entryNoun}${dirSummary}${budgetNote}]`;
  return `${header}${items.join("\n")}${suffix}`;
}

async function runGlobQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
  queryMaxDepth?: number,
  batchSize = 1,
  excludes: string[] = [],
  useRg = false,
): Promise<string> {
  const defaultMaxResults = resolveDefaultGlobMaxResults(batchSize);
  const maxResults = clampInt(query.maxResults, 1, 300, defaultMaxResults);
  const walkMaxDepth = queryMaxDepth !== undefined ? queryMaxDepth - 1 : undefined;
  const pattern = query.pattern.trim() || "**/*";
  const matcher = globToRegExp(pattern);
  const matchBasename = !pattern.includes("/");
  const includeHidden = patternTargetsHidden(pattern);
  const entryMode = resolveGlobEntryMode(query);
  const onlyDirs = entryMode === "dirs";
  const includeDirs = entryMode !== "files";
  const entryNoun: "files" | "directories" | "entries" =
    onlyDirs ? "directories" : includeDirs ? "entries" : "files";
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const ignoreDirs = resolveWalkIgnoreDirs(
    query.noIgnore === true,
    searchRoot,
    query.noIgnore === true ? pattern : null,
  );
  const fallback = buildGlobFallbackPlan(pattern, entryNoun);

  if (isFileTarget) {
    if (onlyDirs) {
      return `(no ${entryNoun} matched)`;
    }
    const rel = relativeFile(baseCwd, searchRoot);
    if (excludeMatcher.hasExcludes && excludeMatcher.isSingleFileExcluded(rel)) {
      return `Skipped ${rel}: matched exclude pattern`;
    }
    const base = path.basename(searchRoot);
    const matched = matcher.test(rel) || (matchBasename && matcher.test(base));
    if (matched) return rel;
    if (fallback) {
      return fallback.match(rel, base)
        ? `${fallback.matchedNote}\n${rel}`
        : fallback.emptyMessage;
    }
    return `(no ${entryNoun} matched)`;
  }

  const scanLimit =
    query.sortBy === "mtime"
      ? Math.max(maxResults + 1, 1000)
      : Math.max(maxResults + 1, Math.min(600, maxResults * 6));
  const globDirFilter = !fallback ? compileGlobDirFilter(pattern) : null;
  const patternEndsWithSlash = /\/$/.test(pattern.replace(/\\/g, "/"));
  const matchesCandidate = (relPosix: string): boolean => {
    const isDir = relPosix.endsWith("/");
    if (isDir) {
      if (patternEndsWithSlash) {
        return matcher.test(relPosix);
      }
      const cleanRel = relPosix.slice(0, -1);
      const slash = cleanRel.lastIndexOf("/");
      const base = slash === -1 ? cleanRel : cleanRel.slice(slash + 1);
      return matcher.test(cleanRel) || (matchBasename && matcher.test(base));
    }
    if (patternEndsWithSlash) return false;
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    return matcher.test(relPosix) || (matchBasename && matcher.test(base));
  };

  const evaluateCandidateList = (
    candidates: string[],
    listTruncated: boolean,
    timedOut?: boolean,
    dirsTruncated?: boolean,
    preSortedMtime?: boolean,
  ): Promise<string> | string => {
    const exactMatches: string[] = [];
    const fallbackMatches: string[] = [];
    let exactTruncated = false;
    let fallbackHitLimit = false;
    for (const relPosix of candidates) {
      const cleanRel = relPosix.endsWith("/") ? relPosix.slice(0, -1) : relPosix;
      const slash = cleanRel.lastIndexOf("/");
      const base = slash === -1 ? cleanRel : cleanRel.slice(slash + 1);
      if (matchesCandidate(relPosix)) {
        if (query.sortBy === "mtime" && !preSortedMtime) {
          exactMatches.push(relPosix);
        } else if (exactMatches.length < scanLimit) {
          exactMatches.push(relPosix);
        } else {
          exactTruncated = true;
          break;
        }
      } else if (fallback && exactMatches.length === 0 && !fallbackHitLimit && fallback.match(cleanRel, base)) {
        if (fallbackMatches.length < scanLimit) {
          fallbackMatches.push(relPosix);
        } else {
          fallbackHitLimit = true;
        }
      }
    }

    if (exactMatches.length > 0) {
      return formatGlobWalkResult(
        {
          files: exactMatches,
          truncated: exactTruncated || listTruncated,
          ...(timedOut ? { timedOut: true } : {}),
          ...(dirsTruncated ? { dirsTruncated: true } : {}),
          ...(preSortedMtime ? { preSortedMtime: true } : {}),
        },
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        undefined,
        entryNoun,
      );
    }

    if (fallback && fallbackMatches.length > 0) {
      return formatGlobWalkResult(
        {
          files: fallbackMatches,
          truncated: fallbackHitLimit || listTruncated,
          ...(timedOut ? { timedOut: true } : {}),
          ...(dirsTruncated ? { dirsTruncated: true } : {}),
          ...(preSortedMtime ? { preSortedMtime: true } : {}),
        },
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        fallback.matchedNote,
        entryNoun,
      );
    }

    if (timedOut || dirsTruncated) {
      return `(no ${entryNoun} matched before scan budget reached — narrow 'path' or 'glob')`;
    }
    return fallback ? fallback.emptyMessage : `(no ${entryNoun} matched)`;
  };

  // Check shared intra-batch directory/file cache across glob, fuzzy, and Node queries
  const targetedIgnoreDirs =
    query.noIgnore === true
      ? RG_NO_IGNORE_NOISE_DIRS.filter((dir) => globTargetsDir(pattern, dir))
      : [];
  const cacheKey = buildDirCacheKey({
    searchRoot,
    noIgnore: query.noIgnore === true,
    maxDepth: queryMaxDepth,
    includeHidden,
    excludes,
    targetedIgnoreDirs,
    entryMode,
  });
  const isBroadPattern = pattern === "*" || pattern === "**/*";
  const canUseCache =
    budget.dirListCache.has(cacheKey) ||
    (!globDirFilter && (budget.dirListKeyCounts.get(cacheKey) ?? 0) >= 2);

  if (canUseCache) {
    const cached = await getOrPopulateSharedDirList({
      cacheKey,
      searchRoot,
      baseCwd,
      noIgnore: query.noIgnore === true,
      includeHidden,
      ignoreDirs,
      queryMaxDepth,
      batchSize,
      excludeMatcher,
      budget,
      useRg,
      entryMode,
    });
    if (cached) {
      const needsTargetedRescan =
        cached.truncated &&
        !cached.timedOut &&
        !cached.dirsTruncated &&
        !isBroadPattern &&
        !cached.filesRelFromRoot.some(matchesCandidate);
      if (!needsTargetedRescan) {
        return evaluateCandidateList(
          cached.filesRelFromRoot,
          cached.truncated,
          cached.timedOut,
          cached.dirsTruncated,
          false,
        );
      }
    }
  }

  // Fast path via ripgrep `--files` when available, files-only, and default directory budget applies
  if (entryMode === "files" && useRg && budget.walkMaxDirs === DEFAULT_WALK_MAX_DIRS) {
    const normalizedRgGlob = pattern
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\*{3,}/g, "**")
      .replace(/(?:\*\*\/)+/g, "**/");
    const positiveRgGlob =
      !fallback && !pattern.startsWith("!") && normalizedRgGlob ? normalizedRgGlob : null;
    const rgRes = await runRgFiles({
      searchRoot,
      baseCwd,
      noIgnore: query.noIgnore === true,
      includeHidden,
      queryMaxDepth,
      batchSize,
      excludeMatcher,
      budget,
      positiveRgGlob,
      sortByMtime: query.sortBy === "mtime",
    });
    if (rgRes) {
      return evaluateCandidateList(
        rgRes.files,
        rgRes.truncated,
        rgRes.timedOut,
        false,
        query.sortBy === "mtime",
      );
    }
  }

  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (walkRemainingMs <= 0) {
    return `(no ${entryNoun} matched before scan budget reached — narrow 'path' or 'glob')`;
  }

  const fallbackFiles: string[] = [];
  let fallbackTruncated = false;

  const excludeDirFilter = excludeMatcher.hasExcludes
    ? (relPosixDir: string, dirName: string) => !excludeMatcher.isDirExcluded(relPosixDir, dirName)
    : undefined;

  const walked = await walkFiles(searchRoot, {
    maxFiles: scanLimit,
    includeHidden,
    ignoreDirs,
    ...(onlyDirs ? { onlyDirs: true } : includeDirs ? { includeDirs: true } : {}),
    ...(excludeDirFilter ? { dirFilter: excludeDirFilter } : {}),
    ...(globDirFilter ? { dirDescendFilter: (relPosixDir) => globDirFilter(relPosixDir) } : {}),
    ...(includeDirs
      ? {
          dirEntryFilter: (relPosixDir, dirName) => {
            if (matchesCandidate(`${relPosixDir}/`)) {
              return true;
            }
            if (fallback && !fallbackTruncated && fallback.match(relPosixDir, dirName)) {
              if (fallbackFiles.length < scanLimit) {
                fallbackFiles.push(`${relPosixDir}/`);
              } else {
                fallbackTruncated = true;
              }
            }
            return false;
          },
        }
      : {}),
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    ...(walkMaxDepth !== undefined ? { maxDepth: walkMaxDepth } : {}),
    shouldStop: () => fallbackTruncated,
    fileFilter: (relPosix) => {
      if (excludeMatcher.hasExcludes && excludeMatcher.isFileExcluded(relPosix)) {
        return false;
      }
      const slash = relPosix.lastIndexOf("/");
      const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
      if (matcher.test(relPosix) || (matchBasename && matcher.test(base))) {
        return true;
      }
      if (fallback && !fallbackTruncated && fallback.match(relPosix, base)) {
        if (fallbackFiles.length < scanLimit) {
          fallbackFiles.push(relPosix);
        } else {
          fallbackTruncated = true;
        }
      }
      return false;
    },
  });

  if (walked.files.length > 0) {
    return formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, query.sortBy, undefined, entryNoun);
  }

  if (fallback && fallbackFiles.length > 0) {
    return formatGlobWalkResult(
      {
        files: fallbackFiles,
        truncated: fallbackTruncated || Boolean(walked.timedOut || walked.dirsTruncated),
        ...(walked.timedOut ? { timedOut: true } : {}),
        ...(walked.dirsTruncated ? { dirsTruncated: true } : {}),
      },
      searchRoot,
      baseCwd,
      maxResults,
      query.sortBy,
      fallback.matchedNote,
      entryNoun,
    );
  }

  if (walked.timedOut || walked.dirsTruncated) {
    return `(no ${entryNoun} matched before scan budget reached — narrow 'path' or 'glob')`;
  }

  if (fallback) {
    return fallback.emptyMessage;
  }

  return `(no ${entryNoun} matched)`;
}

function relativeFile(baseCwd: string, file: string): string {
  return toPosixPath(path.relative(baseCwd, path.resolve(baseCwd, file))) || path.basename(file);
}

async function runFuzzyQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
  queryMaxDepth?: number,
  excludes: string[] = [],
  useRg = false,
  batchSize = 1,
): Promise<string> {
  const pattern = query.pattern.trim();
  if (!pattern) throw new Error("Fuzzy pattern must not be blank");
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const maxResults = clampInt(query.maxResults, 1, 200, 30);
  const walkMaxDepth = queryMaxDepth !== undefined ? queryMaxDepth - 1 : undefined;
  const includeHidden = patternTargetsHidden(pattern);
  const ignoreDirs = resolveWalkIgnoreDirs(query.noIgnore === true, searchRoot);
  if (isFileTarget) {
    const rel = relativeFile(baseCwd, searchRoot);
    if (excludeMatcher.hasExcludes && excludeMatcher.isSingleFileExcluded(rel)) {
      return `Skipped ${rel}: matched exclude pattern`;
    }
    if (typeGlobs && !matchesType(rel)) {
      return `Skipped ${rel}: does not match fileType '${query.fileType}'`;
    }
    const { matches } = rankFuzzyPaths(pattern, [rel], maxResults);
    return matches.length > 0 ? matches[0]!.path : "(no files matched)";
  }

  let candidates: string[] | null = null;
  let candidatesTruncated = false;
  let budgetHit = false;

  const toDisplayRel = buildFastRelDisplayMapper(baseCwd, searchRoot);
  const cacheKey = buildDirCacheKey({
    searchRoot,
    noIgnore: query.noIgnore === true,
    maxDepth: queryMaxDepth,
    includeHidden,
    excludes,
    targetedIgnoreDirs: [],
  });

  if (budget.dirListCache.has(cacheKey) || !typeGlobs || (budget.dirListKeyCounts.get(cacheKey) ?? 0) >= 2) {
    const cached = await getOrPopulateSharedDirList({
      cacheKey,
      searchRoot,
      baseCwd,
      noIgnore: query.noIgnore === true,
      includeHidden,
      ignoreDirs,
      queryMaxDepth,
      batchSize,
      excludeMatcher,
      budget,
      useRg,
    });
    if (cached) {
      const needsTargetedTypeScan =
        cached.truncated && !cached.timedOut && !cached.dirsTruncated && Boolean(typeGlobs);
      if (!needsTargetedTypeScan) {
        const filtered = typeGlobs
          ? cached.filesRelFromRoot.filter(matchesType)
          : cached.filesRelFromRoot;
        candidates = filtered.map(toDisplayRel);
        candidatesTruncated = cached.truncated;
        budgetHit = Boolean(cached.timedOut || cached.dirsTruncated);
      }
    }
  }

  if (candidates === null && useRg && budget.walkMaxDirs === DEFAULT_WALK_MAX_DIRS) {
    const rgRes = await runRgFiles({
      searchRoot,
      baseCwd,
      noIgnore: query.noIgnore === true,
      includeHidden,
      queryMaxDepth,
      batchSize,
      excludeMatcher,
      budget,
      typeGlobs,
      matchesType,
    });
    if (rgRes) {
      candidates = rgRes.files.map(toDisplayRel);
      candidatesTruncated = rgRes.truncated;
      budgetHit = rgRes.timedOut;
    }
  }

  if (candidates === null) {
    const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (walkRemainingMs <= 0) {
      return "(no files matched before scan budget reached — narrow 'path')";
    }
    const walked = await walkFiles(searchRoot, {
      maxFiles: 8000,
      includeHidden,
      ignoreDirs,
      fileFilter: excludeMatcher.hasExcludes
        ? (relPosix) => matchesType(relPosix) && !excludeMatcher.isFileExcluded(relPosix)
        : matchesType,
      ...(excludeMatcher.hasExcludes
        ? { dirFilter: (relPosixDir, dirName) => !excludeMatcher.isDirExcluded(relPosixDir, dirName) }
        : {}),
      timeoutMs: walkRemainingMs,
      maxDirs: budget.walkMaxDirs,
      ...(walkMaxDepth !== undefined ? { maxDepth: walkMaxDepth } : {}),
    });
    candidates = walked.files.map(toDisplayRel);
    candidatesTruncated = walked.truncated;
    budgetHit = Boolean(walked.timedOut || walked.dirsTruncated);
  }

  const { matches, totalMatched } = rankFuzzyPaths(pattern, candidates, maxResults);
  if (matches.length === 0) {
    return budgetHit
      ? "(no files matched before scan budget reached — narrow 'path')"
      : "(no files matched)";
  }
  const body = matches.map((match) => match.path).join("\n");
  const budgetNote = budgetHit ? "; scan budget reached — narrow 'path'" : "";
  const footer = candidatesTruncated || totalMatched > maxResults
    ? `\n... [truncated; showing ${matches.length} files${budgetNote}]`
    : "";
  return body + footer;
}

const SHORTLOG_VALUE_FLAGS = new Set([
  "--group",
  "--format",
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--max-count",
  "--skip",
]);

const SHORTLOG_REV_SELECTOR_FLAGS = new Set([
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--glob",
  "--stdin",
]);

function hardenGitExecArgs(validatedArgs: string[]): string[] {
  // validatedArgs is ["--no-pager", subcmd, ...rest]
  const subcmd = validatedArgs[1];
  const rest = validatedArgs.slice(2);
  let subArgs = rest;

  if (subcmd === "diff" || subcmd === "log" || subcmd === "show") {
    subArgs = ["--no-ext-diff", "--no-textconv", ...rest];
  } else if (subcmd === "blame") {
    subArgs = ["--no-textconv", ...rest];
  } else if (subcmd === "remote") {
    const remoteSubIdx = rest.findIndex((a) => !a.startsWith("-"));
    if (remoteSubIdx !== -1 && rest[remoteSubIdx] === "show" && !rest.includes("-n")) {
      subArgs = [...rest.slice(0, remoteSubIdx + 1), "-n", ...rest.slice(remoteSubIdx + 1)];
    }
  } else if (subcmd === "shortlog") {
    // With stdin ignored (/dev/null), `git shortlog` without a revision reads empty stdin
    // unless HEAD (or an explicit rev/selector) is provided.
    let hasRev = false;
    let expectVal = false;
    let dashDashIdx = -1;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (expectVal) {
        expectVal = false;
        continue;
      }
      if (a === "--") {
        dashDashIdx = i;
        break;
      }
      if (a.startsWith("-")) {
        const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
        if (SHORTLOG_REV_SELECTOR_FLAGS.has(flagName)) {
          hasRev = true;
        } else if (!a.includes("=") && SHORTLOG_VALUE_FLAGS.has(flagName)) {
          expectVal = true;
        }
        continue;
      }
      hasRev = true;
    }
    if (!hasRev) {
      subArgs =
        dashDashIdx === -1
          ? [...rest, "HEAD"]
          : [...rest.slice(0, dashDashIdx), "HEAD", ...rest.slice(dashDashIdx)];
    }
    subArgs = ["--no-ext-diff", "--no-textconv", ...subArgs];
  }

  return [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.external=",
    "-c",
    "gpg.program=false",
    "-c",
    "gpg.openpgp.program=false",
    "-c",
    "gpg.ssh.program=false",
    "-c",
    "gpg.x509.program=false",
    "--no-pager",
    ...(subcmd ? [subcmd, ...subArgs] : subArgs),
  ];
}

async function runGitQuery(
  query: SearchQuery,
  searchRoot: string,
  budget: QueryBudgetContext,
): Promise<string> {
  const gitArgs = validateReadonlyGitArgs(query.pattern);
  const execArgs = hardenGitExecArgs(gitArgs);
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    throw new Error("git query timed out");
  }
  const res = await execBinaryAsync("git", execArgs, {
    cwd: searchRoot,
    timeoutMs: Math.max(250, Math.min(10_000, remainingMs)),
    maxOutputBytes: 512 * 1024,
    env: withNonInteractiveGitEnv(),
  });

  if (res.error) {
    throw new Error(`git execution error: ${res.error}`);
  }
  if (res.timedOut) {
    throw new Error("git query timed out");
  }
  if (res.exitCode !== 0) {
    const msg = (res.stderr || res.stdout).trim();
    throw new Error(msg || `git exited with code ${res.exitCode}`);
  }

  const out = res.stdout.trimEnd();
  return out || "(empty output)";
}

const MAX_SEARCH_LINE_CHARS = 240;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function formatLineSnippet(line: SearchLine, maxChars = MAX_SEARCH_LINE_CHARS): string {
  const text = line.text;
  if (text.length <= maxChars) return text;
  if (!line.isMatch || line.matchStart === undefined) {
    return `${sliceSafeChars(text, maxChars)}...`;
  }

  const len = text.length;
  const mStart = clampInt(line.matchStart, 0, len);
  const mEnd =
    line.matchEnd !== undefined ? clampInt(line.matchEnd, mStart, len) : mStart;

  // Keep existing prefix truncation whenever the matched span fits inside [0, maxChars]
  const prefix = sliceSafeChars(text, maxChars);
  if (mStart < prefix.length && mEnd <= prefix.length) {
    return `${prefix}...`;
  }

  // Center a ~maxChars window around [mStart, mEnd] while keeping the match start visible
  const matchLen = mEnd - mStart;
  const lead =
    matchLen >= maxChars
      ? Math.min(Math.floor(maxChars * 0.1), mStart)
      : Math.min(
          Math.min(80, Math.floor(maxChars * 0.35)),
          Math.floor((maxChars - matchLen) / 2),
        );

  let winStart = Math.max(0, mStart - lead);
  let winEnd = Math.min(len, winStart + maxChars);
  if (winEnd === len) {
    winStart = Math.max(0, winEnd - maxChars);
  }

  // Keep both boundaries UTF-16 surrogate-pair safe
  if (winStart > 0 && winStart < len && isLowSurrogate(text.charCodeAt(winStart))) {
    if (winStart === mStart && isHighSurrogate(text.charCodeAt(winStart - 1))) {
      winStart -= 1;
    } else {
      winStart += 1;
    }
  }
  if (winEnd < len && winEnd > winStart && isHighSurrogate(text.charCodeAt(winEnd - 1))) {
    winEnd -= 1;
  }
  if (winEnd < winStart) winEnd = winStart;

  const leadEllipsis = winStart > 0 ? "..." : "";
  const trailEllipsis = winEnd < len ? "..." : "";
  return `${leadEllipsis}${text.slice(winStart, winEnd)}${trailEllipsis}`;
}

function formatFileMatches(
  files: FileMatches[],
  totalMatches: number,
  truncated: boolean,
): string {
  if (files.length === 0) {
    return "(no matches)";
  }
  const blocks: string[] = [];
  for (const fm of files) {
    const lines = fm.lines.map((l) => {
      const sep = l.isMatch ? ":" : "-";
      return `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
    });
    blocks.push(`${fm.file}\n${lines.join("\n")}`);
  }
  const footer = truncated ? `\n... [truncated at ${totalMatches} matches]` : "";
  return `${blocks.join("\n")}${footer}`;
}

interface TextCost {
  chars: number;
  bytes: number;
}

function measureCost(text: string): TextCost {
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}

interface BudgetedLineEntry {
  lineNumber: number;
  isMatch: boolean;
  formatted: string;
  cost: TextCost;
}

interface BudgetedFileState {
  file: string;
  headerCost: TextCost;
  matchEntries: BudgetedLineEntry[];
  contextEntries: BudgetedLineEntry[];
  firstMatchLine: SearchLine;
  shownMatches: number;
  selectedContexts: BudgetedLineEntry[];
  selectedLineNums: Set<number>;
}

function fileOmissionMarker(omitted: number): string {
  if (omitted <= 0) return "";
  return `\n  ... (+${omitted} more ${omitted === 1 ? "match" : "matches"})`;
}

function buildTruncatedNotice(
  shownMatches: number,
  totalMatches: number,
  shownFiles: number,
  totalFiles: number,
  maxResultsTruncated: boolean,
  omittedContextOnly: boolean,
): string {
  const totalLabel = maxResultsTruncated ? `${totalMatches}+` : `${totalMatches}`;
  const filesLabel =
    shownFiles < totalFiles
      ? `across ${shownFiles} of ${totalFiles} files`
      : totalFiles === 1
        ? "in 1 file"
        : `across ${totalFiles} files`;
  if (omittedContextOnly) {
    return `\n... [truncated: showed all ${shownMatches} ${shownMatches === 1 ? "match" : "matches"} ${filesLabel}; omitted context lines${maxResultsTruncated ? `; capped at ${totalMatches} matches` : ""}]`;
  }
  return `\n... [truncated: showed ${shownMatches} of ${totalLabel} matches ${filesLabel}]`;
}

function fitShrunkMatchLine(
  line: SearchLine,
  maxChars: number,
  maxBytes: number,
): string | null {
  const prefix = `  ${line.lineNumber}: `;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const availChars = maxChars - prefix.length;
  const availBytes = maxBytes - prefixBytes;
  if (availChars < 24 || availBytes < 24) return null;

  let winBudget = Math.min(
    MAX_SEARCH_LINE_CHARS,
    Math.max(16, Math.min(availChars, availBytes) - 6),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const snippet = formatLineSnippet(line, winBudget);
    const full = `${prefix}${snippet}`;
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (full.length <= maxChars && fullBytes <= maxBytes) {
      return full;
    }
    const ratio = Math.min(
      availChars / Math.max(1, snippet.length),
      availBytes / Math.max(1, fullBytes - prefixBytes),
    );
    const nextWin = Math.floor(Math.min(winBudget, snippet.length) * ratio) - 4;
    if (nextWin < 16 || nextWin >= winBudget) break;
    winBudget = nextWin;
  }
  return null;
}

function formatBudgetedContentSection(params: {
  header: string;
  files: FileMatches[];
  totalMatches: number;
  maxResultsTruncated: boolean;
  contextLines: number;
  charBudget: number;
  byteBudget: number;
}): string | null {
  const {
    header,
    files,
    totalMatches,
    maxResultsTruncated,
    contextLines,
    charBudget,
    byteBudget,
  } = params;

  const headerCost = measureCost(header);
  if (charBudget <= headerCost.chars + 40 || byteBudget <= headerCost.bytes + 40) {
    return null;
  }

  const states: BudgetedFileState[] = [];
  let totalContextCount = 0;
  for (const fm of files) {
    const matchEntries: BudgetedLineEntry[] = [];
    const contextEntries: BudgetedLineEntry[] = [];
    let firstMatchLine: SearchLine | undefined;
    for (const l of fm.lines) {
      const sep = l.isMatch ? ":" : "-";
      const formatted = `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
      const entry: BudgetedLineEntry = {
        lineNumber: l.lineNumber,
        isMatch: l.isMatch,
        formatted,
        cost: {
          chars: 1 + formatted.length,
          bytes: 1 + Buffer.byteLength(formatted, "utf8"),
        },
      };
      if (l.isMatch) {
        if (!firstMatchLine) firstMatchLine = l;
        matchEntries.push(entry);
      } else {
        contextEntries.push(entry);
        totalContextCount += 1;
      }
    }
    if (matchEntries.length === 0 || !firstMatchLine) continue;
    states.push({
      file: fm.file,
      headerCost: {
        chars: 1 + fm.file.length,
        bytes: 1 + Buffer.byteLength(fm.file, "utf8"),
      },
      matchEntries,
      contextEntries,
      firstMatchLine,
      shownMatches: 0,
      selectedContexts: [],
      selectedLineNums: new Set<number>(),
    });
  }

  if (states.length === 0) return null;

  const totalFiles = states.length;
  const effectiveTotalMatches = states.reduce((acc, s) => acc + s.matchEntries.length, 0);
  const actualTotalMatches = Math.max(totalMatches, effectiveTotalMatches);

  let usedChars = headerCost.chars;
  let usedBytes = headerCost.bytes;
  let shownMatches = 0;
  let shownContexts = 0;
  let shownFiles = 0;

  // Phase 1: File coverage first — ensure as many matched files as fit get header + first real match line
  let allFilesFirstChars = headerCost.chars;
  let allFilesFirstBytes = headerCost.bytes;
  for (const st of states) {
    const first = st.matchEntries[0]!;
    const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
    allFilesFirstChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
    allFilesFirstBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
  }
  const allShownInitialNotice = measureCost(
    buildTruncatedNotice(
      totalFiles,
      actualTotalMatches,
      totalFiles,
      totalFiles,
      maxResultsTruncated,
      totalFiles === actualTotalMatches,
    ),
  );

  if (
    allFilesFirstChars + allShownInitialNotice.chars <= charBudget &&
    allFilesFirstBytes + allShownInitialNotice.bytes <= byteBudget
  ) {
    for (const st of states) {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      st.shownMatches = 1;
      st.selectedLineNums.add(first.lineNumber);
      usedChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
      usedBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      shownMatches += 1;
      shownFiles += 1;
    }
  } else {
    const worstTruncNotice = measureCost(
      buildTruncatedNotice(
        actualTotalMatches,
        actualTotalMatches,
        totalFiles,
        totalFiles,
        maxResultsTruncated,
        false,
      ),
    );
    const minOmittedNotice =
      totalFiles > 1
        ? measureCost(
            `\n... [+${totalFiles} more files; use outputMode: "files_with_matches"]`,
          )
        : { chars: 0, bytes: 0 };
    const bodyChars = Math.max(0, charBudget - headerCost.chars - worstTruncNotice.chars);
    const bodyBytes = Math.max(0, byteBudget - headerCost.bytes - worstTruncNotice.bytes);
    const targetOmittedChars =
      totalFiles > 1
        ? Math.max(minOmittedNotice.chars, Math.min(220, Math.floor(bodyChars * 0.25)))
        : 0;
    const targetOmittedBytes =
      totalFiles > 1
        ? Math.max(minOmittedNotice.bytes, Math.min(220, Math.floor(bodyBytes * 0.25)))
        : 0;

    const tryAddFirstMatch = (
      st: BudgetedFileState,
      reserveChars: number,
      reserveBytes: number,
    ): boolean => {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
      const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      if (
        usedChars + addChars + worstTruncNotice.chars + reserveChars <= charBudget &&
        usedBytes + addBytes + worstTruncNotice.bytes + reserveBytes <= byteBudget
      ) {
        st.shownMatches = 1;
        st.selectedLineNums.add(first.lineNumber);
        usedChars += addChars;
        usedBytes += addBytes;
        shownMatches += 1;
        shownFiles += 1;
        return true;
      }
      return false;
    };

    for (const st of states) {
      if (tryAddFirstMatch(st, targetOmittedChars, targetOmittedBytes)) {
        continue;
      }
      if (shownFiles === 0) {
        if (tryAddFirstMatch(st, minOmittedNotice.chars, minOmittedNotice.bytes)) {
          break;
        }
        const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
        const availLineChars =
          charBudget -
          usedChars -
          st.headerCost.chars -
          markerCost.chars -
          worstTruncNotice.chars -
          minOmittedNotice.chars -
          1;
        const availLineBytes =
          byteBudget -
          usedBytes -
          st.headerCost.bytes -
          markerCost.bytes -
          worstTruncNotice.bytes -
          minOmittedNotice.bytes -
          1;
        const shrunk = fitShrunkMatchLine(st.firstMatchLine, availLineChars, availLineBytes);
        if (shrunk) {
          const shrunkCost: TextCost = {
            chars: 1 + shrunk.length,
            bytes: 1 + Buffer.byteLength(shrunk, "utf8"),
          };
          st.matchEntries[0] = {
            ...st.matchEntries[0]!,
            formatted: shrunk,
            cost: shrunkCost,
          };
          st.shownMatches = 1;
          st.selectedLineNums.add(st.matchEntries[0]!.lineNumber);
          usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
          usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
          shownMatches += 1;
          shownFiles += 1;
        }
      }
      break;
    }

    if (shownFiles === 0) {
      return null;
    }
  }

  // Phase 2: Fair expansion when all matched files are covered (additional match lines first, then adjacent context)
  if (shownFiles === totalFiles) {
    const matchExhausted = new Array<boolean>(totalFiles).fill(false);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let f = 0; f < totalFiles; f++) {
        if (matchExhausted[f]) continue;
        const st = states[f]!;
        if (st.shownMatches >= st.matchEntries.length) {
          matchExhausted[f] = true;
          continue;
        }
        const entry = st.matchEntries[st.shownMatches]!;
        const prevMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - st.shownMatches),
        );
        const nextMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - (st.shownMatches + 1)),
        );
        const deltaChars = entry.cost.chars + nextMarkerCost.chars - prevMarkerCost.chars;
        const deltaBytes = entry.cost.bytes + nextMarkerCost.bytes - prevMarkerCost.bytes;
        const nextShownMatches = shownMatches + 1;
        const nextNoticeCost = measureCost(
          buildTruncatedNotice(
            nextShownMatches,
            actualTotalMatches,
            shownFiles,
            totalFiles,
            maxResultsTruncated,
            nextShownMatches === actualTotalMatches,
          ),
        );
        if (
          usedChars + deltaChars + nextNoticeCost.chars <= charBudget &&
          usedBytes + deltaBytes + nextNoticeCost.bytes <= byteBudget
        ) {
          st.shownMatches += 1;
          st.selectedLineNums.add(entry.lineNumber);
          usedChars += deltaChars;
          usedBytes += deltaBytes;
          shownMatches = nextShownMatches;
          progressed = true;
        } else {
          matchExhausted[f] = true;
        }
      }
    }

    if (contextLines > 0 && totalContextCount > 0) {
      const eligibleByFile: BudgetedLineEntry[][] = states.map((st) => {
        if (st.contextEntries.length === 0) return [];
        const renderedMatches = st.matchEntries.slice(0, st.shownMatches).map((m) => m.lineNumber);
        const unrenderedSet = new Set(
          st.matchEntries.slice(st.shownMatches).map((m) => m.lineNumber),
        );
        const eligible: Array<{ entry: BudgetedLineEntry; dist: number }> = [];
        for (const ctx of st.contextEntries) {
          let bestDist = Number.POSITIVE_INFINITY;
          for (const mLn of renderedMatches) {
            const dist = Math.abs(ctx.lineNumber - mLn);
            if (dist > contextLines || dist >= bestDist) continue;
            const lo = Math.min(ctx.lineNumber, mLn);
            const hi = Math.max(ctx.lineNumber, mLn);
            let blocked = false;
            for (let ln = lo + 1; ln < hi; ln++) {
              if (unrenderedSet.has(ln)) {
                blocked = true;
                break;
              }
            }
            if (!blocked) {
              bestDist = dist;
            }
          }
          if (bestDist <= contextLines) {
            eligible.push({ entry: ctx, dist: bestDist });
          }
        }
        eligible.sort((a, b) => a.dist - b.dist || a.entry.lineNumber - b.entry.lineNumber);
        return eligible.map((e) => e.entry);
      });

      const noticeCost = measureCost(
        buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          shownMatches === actualTotalMatches,
        ),
      );
      const pickedCtxIdx = states.map(() => new Set<number>());
      let ctxProgressed = true;
      while (ctxProgressed) {
        ctxProgressed = false;
        for (let f = 0; f < totalFiles; f++) {
          const candidates = eligibleByFile[f]!;
          if (candidates.length === 0) continue;
          const st = states[f]!;
          const picked = pickedCtxIdx[f]!;
          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            if (picked.has(cIdx)) continue;
            const ctx = candidates[cIdx]!;
            if (
              !st.selectedLineNums.has(ctx.lineNumber - 1) &&
              !st.selectedLineNums.has(ctx.lineNumber + 1)
            ) {
              continue;
            }
            if (
              usedChars + ctx.cost.chars + noticeCost.chars <= charBudget &&
              usedBytes + ctx.cost.bytes + noticeCost.bytes <= byteBudget
            ) {
              picked.add(cIdx);
              st.selectedContexts.push(ctx);
              st.selectedLineNums.add(ctx.lineNumber);
              usedChars += ctx.cost.chars;
              usedBytes += ctx.cost.bytes;
              shownContexts += 1;
              ctxProgressed = true;
              break;
            }
          }
        }
      }
    }
  }

  // Phase 3: Render chosen lines, per-file omission markers, remaining-files summary, and truncated notice
  const parts: string[] = [header];
  for (let f = 0; f < shownFiles; f++) {
    const st = states[f]!;
    parts.push(`\n${st.file}`);
    const chosenLines = [
      ...st.matchEntries.slice(0, st.shownMatches),
      ...st.selectedContexts,
    ].sort((a, b) => a.lineNumber - b.lineNumber);
    for (const line of chosenLines) {
      parts.push(`\n${line.formatted}`);
    }
    const omittedInFile = st.matchEntries.length - st.shownMatches;
    if (omittedInFile > 0) {
      parts.push(fileOmissionMarker(omittedInFile));
    }
  }

  const omittedContextOnly =
    shownFiles === totalFiles &&
    shownMatches === actualTotalMatches &&
    shownContexts < totalContextCount;
  const truncLine =
    shownFiles < totalFiles ||
    shownMatches < actualTotalMatches ||
    shownContexts < totalContextCount
      ? buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          omittedContextOnly,
        )
      : maxResultsTruncated
        ? `\n... [truncated at ${totalMatches} matches]`
        : "";

  let omittedFilesLine = "";
  if (shownFiles < totalFiles) {
    const bodySoFar = parts.join("");
    const truncCost = measureCost(truncLine);
    const remChars = charBudget - bodySoFar.length - truncCost.chars;
    const remBytes = byteBudget - Buffer.byteLength(bodySoFar, "utf8") - truncCost.bytes;
    const unshown = states.slice(shownFiles);

    const allItems = unshown.map((st) => `${st.file} (${st.matchEntries.length})`);
    const allLine = `\n... [more files: ${allItems.join(", ")}]`;
    if (
      allLine.length <= remChars &&
      Buffer.byteLength(allLine, "utf8") <= remBytes
    ) {
      omittedFilesLine = allLine;
    } else {
      const named: string[] = [];
      let bestLine = "";
      for (let i = 0; i < unshown.length; i++) {
        const item = allItems[i]!;
        const leftAfter = unshown.length - (i + 1);
        const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
        const suffix =
          leftAfter > 0
            ? `, +${leftAfter} more ${leftAfter === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`
            : "]";
        const candidate = `\n... [more files: ${list}${suffix}`;
        if (
          candidate.length <= remChars &&
          Buffer.byteLength(candidate, "utf8") <= remBytes
        ) {
          named.push(item);
          bestLine = candidate;
        } else {
          break;
        }
      }
      if (bestLine) {
        omittedFilesLine = bestLine;
      } else {
        const fallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`;
        const shortFallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}]`;
        if (
          fallback.length <= remChars &&
          Buffer.byteLength(fallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = fallback;
        } else if (
          shortFallback.length <= remChars &&
          Buffer.byteLength(shortFallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = shortFallback;
        }
      }
    }
  }

  const result = `${parts.join("")}${omittedFilesLine}${truncLine}`;
  if (result.length <= charBudget && Buffer.byteLength(result, "utf8") <= byteBudget) {
    return result;
  }
  return null;
}

interface ExecutedQuerySection {
  text: string;
  header: string;
  contentResult?: {
    files: FileMatches[];
    totalMatches: number;
    truncated: boolean;
    contextLines: number;
  };
}

async function executeSingleQuery(
  query: SearchQuery,
  index: number,
  baseCwd: string,
  useRg: boolean,
  budget: QueryBudgetContext,
  batchSize = 1,
): Promise<ExecutedQuerySection> {
  const header = `## Query ${index + 1} [${query.type}] ${query.pattern}${query.path ? ` (in ${query.path})` : ""}`;
  try {
    if (!query.pattern || typeof query.pattern !== "string") {
      throw new Error(
        withValidationExample(
          "Query 'pattern' must be a non-empty string",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.multiline !== undefined && typeof query.multiline !== "boolean") {
      throw new Error(
        withValidationExample(
          "multiline must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.outputMode !== undefined && !["content", "files_with_matches", "count"].includes(query.outputMode)) {
      throw new Error(
        withValidationExample(
          "Invalid outputMode",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.sortBy !== undefined && !["path", "mtime"].includes(query.sortBy)) {
      throw new Error(
        withValidationExample(
          "Invalid sortBy",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (
      query.noIgnore !== undefined &&
      query.noIgnore !== null &&
      typeof query.noIgnore !== "boolean"
    ) {
      throw new Error(
        withValidationExample(
          "'noIgnore' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (
      query.includeDirs !== undefined &&
      query.includeDirs !== null &&
      typeof query.includeDirs !== "boolean"
    ) {
      throw new Error(
        withValidationExample(
          "'includeDirs' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (
      query.onlyDirs !== undefined &&
      query.onlyDirs !== null &&
      typeof query.onlyDirs !== "boolean"
    ) {
      throw new Error(
        withValidationExample(
          "'onlyDirs' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    const queryMaxDepth = normalizeQueryMaxDepth(query.maxDepth);
    const excludes = normalizeQueryExclude(query.exclude);
    const searchRoot = query.path ? resolvePath(query.path, baseCwd) : baseCwd;
    let targetStat;
    try {
      targetStat = await fs.stat(searchRoot);
    } catch {
      throw new Error(`Path does not exist: ${query.path || baseCwd}`);
    }

    if (query.type === "git") {
      const gitCwd = targetStat.isFile() ? path.dirname(searchRoot) : searchRoot;
      const out = await runGitQuery(query, gitCwd, budget);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "glob") {
      const out = await runGlobQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget, queryMaxDepth, batchSize, excludes, useRg);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "fuzzy") {
      const out = await runFuzzyQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget, queryMaxDepth, excludes, useRg, batchSize);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "text" || query.type === "regex") {
      const targetInfo: TargetStatInfo = { isFile: targetStat.isFile(), size: targetStat.size };
      let res: TextSearchResult;
      if (useRg) {
        try {
          res = await runTextOrRegexWithRg(query, searchRoot, baseCwd, budget, queryMaxDepth, batchSize, excludes, targetInfo);
        } catch (err) {
          // Only fallback on spawn error; surface regex errors directly
          if (err instanceof Error && err.message.startsWith("rg spawn error:")) {
            res = await runTextOrRegexWithNode(query, searchRoot, baseCwd, budget, queryMaxDepth, batchSize, excludes, targetInfo);
          } else {
            throw err;
          }
        }
      } else {
        res = await runTextOrRegexWithNode(query, searchRoot, baseCwd, budget, queryMaxDepth, batchSize, excludes, targetInfo);
      }
      if (res.skipReason && res.files.length === 0) {
        return { header, text: `${header}\n${res.skipReason}` };
      }
      const budgetNote = res.budgetExceeded ? "; scan budget reached — narrow 'path' or 'glob'" : "";
      if (query.outputMode === "count" || query.outputMode === "files_with_matches") {
        const body = res.files.map(({ file, count }) => query.outputMode === "count"
          ? `${file}: ${count} ${query.multiline ? "matches" : "matching lines"}`
          : file).join("\n") || (res.budgetExceeded ? "(no matches before scan budget reached — narrow 'path' or 'glob')" : "(no matches)");
        const footer = res.truncated && res.files.length > 0
          ? `\n... [truncated; showing ${res.files.length} files${budgetNote}]`
          : "";
        return { header, text: `${header}\n${body}${footer}` };
      }
      const formattedBody =
        res.files.length === 0 && res.budgetExceeded
          ? "(no matches before scan budget reached — narrow 'path' or 'glob')"
          : formatFileMatches(res.files, res.totalMatches, res.truncated) +
            (res.budgetExceeded && res.files.length > 0
              ? "\n... [scan budget reached — narrow 'path' or 'glob']"
              : "");
      const text = `${header}\n${formattedBody}`;
      return {
        header,
        text,
        contentResult:
          res.files.length > 0
            ? {
                files: res.files,
                totalMatches: res.totalMatches,
                truncated: res.truncated,
                contextLines: clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0),
              }
            : undefined,
      };
    }

    throw new Error(
      withValidationExample(
        `Unsupported query type: ${String(query.type)}`,
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
    );
  } catch (err) {
    return { header, text: `${header}\nERROR: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function runBatchSearch(
  input: BatchSearchInput,
  options: BatchSearchRuntimeOptions = {},
): Promise<{ text: string; isError: boolean }> {
  const parsedQueries = parseMaybeJsonArray(input?.queries);
  if (!parsedQueries.ok) {
    if (
      parsedQueries.kind === "corrupted_literal" ||
      (parsedQueries.kind === "wrong_type" &&
        (typeof input?.queries === "boolean" || input?.queries === null))
    ) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "batch_search",
          items: [
            {
              label: "queries",
              value:
                parsedQueries.kind === "corrupted_literal" ? parsedQueries.value : input.queries,
              expected: "an array of query objects",
            },
          ],
          fallbackAdvice:
            "split into smaller queries or use a single compound read-only run_command.",
        }),
        isError: true,
      };
    }
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  const rawQueries = parsedQueries.value;
  if (rawQueries.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  if (rawQueries.length > 20) {
    return {
      text: "Error: 'queries' supports at most 20 queries per call.",
      isError: true,
    };
  }

  const corruptedQueries: CorruptedItem[] = [];
  for (let i = 0; i < rawQueries.length; i++) {
    if (!isPlainObject(rawQueries[i])) {
      corruptedQueries.push({
        label: `queries[${i}]`,
        value: rawQueries[i],
        expected: "a query object ({ type, pattern, ... })",
      });
    }
  }
  if (corruptedQueries.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "batch_search",
        items: corruptedQueries,
        fallbackAdvice:
          "split into smaller queries or use a single compound read-only run_command.",
      }),
      isError: true,
    };
  }
  const queries = rawQueries as unknown as SearchQuery[];

  let baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs.stat(baseCwd);
    if (st.isFile()) {
      baseCwd = path.dirname(baseCwd);
    } else if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8_500);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const needsRg = queries.some(
    (q) =>
      q.type === "text" ||
      q.type === "regex" ||
      q.type === "fuzzy" ||
      (q.type === "glob" && q.includeDirs !== true && q.onlyDirs !== true),
  );
  const useRg =
    needsRg && !options.forceNodeFallback && (await isRipgrepAvailable());

  const callTimeoutMs =
    options.callTimeoutMs !== undefined &&
    Number.isFinite(options.callTimeoutMs) &&
    options.callTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.callTimeoutMs))
      : DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS;
  const walkTimeoutMs =
    options.walkTimeoutMs !== undefined &&
    Number.isFinite(options.walkTimeoutMs) &&
    options.walkTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.walkTimeoutMs))
      : DEFAULT_WALK_TIMEOUT_MS;
  const walkMaxDirs =
    options.walkMaxDirs !== undefined &&
    Number.isFinite(options.walkMaxDirs) &&
    options.walkMaxDirs > 0
      ? Math.max(1, Math.trunc(options.walkMaxDirs))
      : DEFAULT_WALK_MAX_DIRS;

  const dirListKeyCounts = new Map<string, number>();
  for (const q of queries) {
    if (!q || typeof q !== "object") continue;
    if (
      q.type !== "glob" &&
      q.type !== "fuzzy" &&
      (useRg || (q.type !== "text" && q.type !== "regex"))
    ) {
      continue;
    }
    try {
      const maxDepth = normalizeQueryMaxDepth(q.maxDepth);
      const excludes = normalizeQueryExclude(q.exclude);
      const searchRoot = typeof q.path === "string" && q.path ? resolvePath(q.path, baseCwd) : baseCwd;
      const noIgnore = q.noIgnore === true;
      let includeHidden = false;
      let rawPattern: string | null = null;
      if (q.type === "glob" && typeof q.pattern === "string") {
        const pat = q.pattern.trim() || "**/*";
        includeHidden = patternTargetsHidden(pat);
        if (noIgnore) rawPattern = pat;
      } else if (q.type === "fuzzy" && typeof q.pattern === "string") {
        includeHidden = patternTargetsHidden(q.pattern.trim());
      } else if ((q.type === "text" || q.type === "regex") && typeof q.glob === "string") {
        const g = q.glob.trim();
        if (g && !g.startsWith("!")) {
          includeHidden = patternTargetsHidden(g);
          rawPattern = g;
        }
      }
      const targetedIgnoreDirs = rawPattern
        ? [...(noIgnore ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS)].filter((dir) =>
            globTargetsDir(rawPattern!, dir),
          )
        : [];
      const key = buildDirCacheKey({
        searchRoot,
        noIgnore,
        maxDepth,
        includeHidden,
        excludes,
        targetedIgnoreDirs,
        entryMode: q.type === "glob" ? resolveGlobEntryMode(q) : "files",
      });
      dirListKeyCounts.set(key, (dirListKeyCounts.get(key) ?? 0) + 1);
    } catch {
      // Validation errors will be surfaced per query in executeSingleQuery.
    }
  }

  const budget: QueryBudgetContext = {
    callDeadline: Date.now() + callTimeoutMs,
    walkTimeoutMs,
    walkMaxDirs,
    dirListCache: new Map(),
    dirListKeyCounts,
  };

  const batchSize = queries.length;
  const executed = await mapWithConcurrency(
    queries,
    MAX_BATCH_QUERY_CONCURRENCY,
    (q, idx) => executeSingleQuery(q, idx, baseCwd, useRg, budget, batchSize),
  );

  const separator = "\n\n";
  const rawSections = executed.map((e) => e.text);
  const joined = rawSections.join(separator);
  const joinedBytes = Buffer.byteLength(joined, "utf8");
  const sepChars = separator.length * Math.max(0, rawSections.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, rawSections.length - 1);
  const rawCharLens = rawSections.map((s) => s.length);
  const rawByteLens = rawSections.map((s) => Buffer.byteLength(s, "utf8"));

  const broadScanTip =
    '\n... [tip: for broad scans, use outputMode: "files_with_matches" or "count"]';
  const broadScanTipBytes = Buffer.byteLength(broadScanTip, "utf8");
  const overBaseChars = joined.length > maxChars;
  const overBaseBytes = joinedBytes > maxBytes;
  const hasBroadContentTruncation = executed.some(
    (ex) =>
      Boolean(ex.contentResult) &&
      ((ex.contentResult!.truncated && ex.contentResult!.totalMatches >= 40) ||
        ((overBaseChars || overBaseBytes) &&
          (ex.contentResult!.totalMatches >= 10 ||
            (ex.contentResult!.totalMatches >= 4 && ex.text.length >= 1200)))),
  );

  const renderFittedSections = (targetMaxChars: number, targetMaxBytes: number): string => {
    const overChars = joined.length > targetMaxChars;
    const overBytes = joinedBytes > targetMaxBytes;

    let finalSections = rawSections;
    if (overChars || overBytes) {
      const byteBudgets = overBytes
        ? computeWaterFillBudgets(rawByteLens, Math.max(0, targetMaxBytes - sepBytes))
        : rawByteLens.map(() => targetMaxBytes);
      const charBudgets = overChars
        ? computeWaterFillBudgets(rawCharLens, Math.max(0, targetMaxChars - sepChars))
        : computeWaterFillBudgets(
            rawCharLens.map((len, idx) =>
              rawByteLens[idx]! > byteBudgets[idx]! ? targetMaxChars : len,
            ),
            Math.max(0, targetMaxChars - sepChars),
          );

      finalSections = executed.map((ex, idx) => {
        const charBudget = charBudgets[idx] ?? 0;
        const byteBudget = byteBudgets[idx] ?? 0;
        if (
          !ex.contentResult ||
          (rawCharLens[idx]! <= charBudget && rawByteLens[idx]! <= byteBudget)
        ) {
          return ex.text;
        }
        const budgeted = formatBudgetedContentSection({
          header: ex.header,
          files: ex.contentResult.files,
          totalMatches: ex.contentResult.totalMatches,
          maxResultsTruncated: ex.contentResult.truncated,
          contextLines: ex.contentResult.contextLines,
          charBudget,
          byteBudget,
        });
        return budgeted ?? ex.text;
      });
    }

    // Allocate budget fairly across queries via water-filling within targetMaxChars & UTF-8 byte ceiling
    return fitSectionsToByteBudget(finalSections, targetMaxChars, targetMaxBytes, separator);
  };

  const hasInlineFilesModeHint = (text: string): boolean =>
    text.includes('use outputMode: "files_with_matches"]');

  const renderWithOptionalTip = (
    targetMaxChars: number,
    targetMaxBytes: number,
    allowShrinkForTip: boolean,
  ): string => {
    if (!allowShrinkForTip) {
      if (
        hasBroadContentTruncation &&
        !hasInlineFilesModeHint(initialFitted) &&
        initialFitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(initialFitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${initialFitted}${broadScanTip}`;
      }
      return initialFitted;
    }
    if (
      hasBroadContentTruncation &&
      targetMaxChars >= 400 + broadScanTip.length &&
      targetMaxBytes >= 400 + broadScanTipBytes
    ) {
      const fitted = renderFittedSections(
        targetMaxChars - broadScanTip.length,
        targetMaxBytes - broadScanTipBytes,
      );
      if (
        !hasInlineFilesModeHint(fitted) &&
        fitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(fitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${fitted}${broadScanTip}`;
      }
    }
    return renderFittedSections(targetMaxChars, targetMaxBytes);
  };

  const initialFitted = renderFittedSections(maxChars, maxBytes);
  const wasTruncated = overBaseChars || overBaseBytes || initialFitted !== joined;

  if (wasTruncated) {
    const spillContent = joined.endsWith("\n") ? joined : `${joined}\n`;
    const reservation = reserveSpill({
      tool: "batch_search",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: Math.max(0, maxChars - sepChars),
      availableBodyBytes: Math.max(0, maxBytes - sepBytes),
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reducedText = renderWithOptionalTip(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
          true,
        );
        const withFooter = `${reducedText}${footer}`;
        if (
          withFooter.length <= maxChars &&
          Buffer.byteLength(withFooter, "utf8") <= maxBytes
        ) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }

  return {
    text: renderWithOptionalTip(maxChars, maxBytes, wasTruncated),
    isError: false,
  };
}

function patternTargetsHidden(pattern: string): boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return /(?:^|[/,{])\.[^./]/.test(normalized);
}

function globTargetsDir(glob: string, dir: string): boolean {
  const normalized = glob
    .replace(/\\/g, "/")
    .replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}

function resolveWalkIgnoreDirs(
  noIgnore: boolean,
  searchRoot: string,
  rawPattern?: string | null,
): Set<string> | undefined {
  if (noIgnore) {
    const rootSegments = toPosixPath(searchRoot).split("/").filter(Boolean);
    const ignoreDirs = new Set<string>();
    for (const dir of RG_NO_IGNORE_NOISE_DIRS) {
      if (
        !rootSegments.includes(dir) &&
        !(rawPattern && globTargetsDir(rawPattern, dir))
      ) {
        ignoreDirs.add(dir);
      }
    }
    return ignoreDirs;
  }
  if (rawPattern) {
    let ignoreDirs: Set<string> | null = null;
    for (const dir of DEFAULT_IGNORE_DIRS) {
      if (globTargetsDir(rawPattern, dir)) {
        if (!ignoreDirs) ignoreDirs = new Set(DEFAULT_IGNORE_DIRS);
        ignoreDirs.delete(dir);
      }
    }
    if (ignoreDirs) return ignoreDirs;
  }
  return DEFAULT_IGNORE_DIRS;
}

function normalizeQueryMaxDepth(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < 1
  ) {
    throw new Error(
      withValidationExample(
        "'maxDepth' must be an integer >= 1",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
    );
  }
  return raw;
}

function clampInt(val: unknown, min: number, max: number, fallback = min): number {
  const num =
    typeof val === "number"
      ? val
      : typeof val === "string" && val.trim() !== ""
        ? Number(val)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
