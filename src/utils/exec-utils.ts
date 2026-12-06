import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}

export type ShellPreference = "auto" | "powershell" | "pwsh" | "cmd";

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  shell?: ShellPreference;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB

const WINDOWS_CODEPAGE_LABELS: Record<number, string> = {
  437: "ibm437",
  850: "ibm850",
  852: "ibm852",
  866: "ibm866",
  874: "windows-874",
  936: "gb18030",
  54936: "gb18030",
  950: "big5",
  932: "shift_jis",
  949: "euc-kr",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  65001: "utf-8",
};

// Node's built-in TextDecoder omits IBM437/850/852; map bytes 0x80-0xFF directly.
const OEM_HIGH_BYTE_TABLES: Record<string, string> = {
  ibm437:
    "\xc7\xfc\xe9\xe2\xe4\xe0\xe5\xe7\xea\xeb\xe8\xef\xee\xec\xc4\xc5" +
    "\xc9\xe6\xc6\xf4\xf6\xf2\xfb\xf9\xff\xd6\xdc\xa2\xa3\xa5\u20a7\u0192" +
    "\xe1\xed\xf3\xfa\xf1\xd1\xaa\xba\xbf\u2310\xac\xbd\xbc\xa1\xab\xbb" +
    "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567" +
    "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580" +
    "\u03b1\xdf\u0393\u03c0\u03a3\u03c3\xb5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229" +
    "\u2261\xb1\u2265\u2264\u2320\u2321\xf7\u2248\xb0\u2219\xb7\u221a\u207f\xb2\u25a0\xa0",
  ibm850:
    "\xc7\xfc\xe9\xe2\xe4\xe0\xe5\xe7\xea\xeb\xe8\xef\xee\xec\xc4\xc5" +
    "\xc9\xe6\xc6\xf4\xf6\xf2\xfb\xf9\xff\xd6\xdc\xf8\xa3\xd8\xd7\u0192" +
    "\xe1\xed\xf3\xfa\xf1\xd1\xaa\xba\xbf\xae\xac\xbd\xbc\xa1\xab\xbb" +
    "\u2591\u2592\u2593\u2502\u2524\xc1\xc2\xc0\xa9\u2563\u2551\u2557\u255d\xa2\xa5\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\xe3\xc3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\xa4" +
    "\xf0\xd0\xca\xcb\xc8\u0131\xcd\xce\xcf\u2518\u250c\u2588\u2584\xa6\xcc\u2580" +
    "\xd3\xdf\xd4\xd2\xf5\xd5\xb5\xfe\xde\xda\xdb\xd9\xfd\xdd\xaf\xb4" +
    "\xad\xb1\u2017\xbe\xb6\xa7\xf7\xb8\xb0\xa8\xb7\xb9\xb3\xb2\u25a0\xa0",
  ibm852:
    "\xc7\xfc\xe9\xe2\xe4\u016f\u0107\xe7\u0142\xeb\u0150\u0151\xee\u0179\xc4\u0106" +
    "\xc9\u0139\u013a\xf4\xf6\u013d\u013e\u015a\u015b\xd6\xdc\u0164\u0165\u0141\xd7\u010d" +
    "\xe1\xed\xf3\xfa\u0104\u0105\u017d\u017e\u0118\u0119\xac\u017a\u010c\u015f\xab\xbb" +
    "\u2591\u2592\u2593\u2502\u2524\xc1\xc2\u011a\u015e\u2563\u2551\u2557\u255d\u017b\u017c\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\u0102\u0103\u255a\u2554\u2569\u2566\u2560\u2550\u256c\xa4" +
    "\u0111\u0110\u010e\xcb\u010f\u0147\xcd\xce\u011b\u2518\u250c\u2588\u2584\u0162\u016e\u2580" +
    "\xd3\xdf\xd4\u0143\u0144\u0148\u0160\u0161\u0154\xda\u0155\u0170\xfd\xdd\u0163\xb4" +
    "\xad\u02dd\u02db\u02c7\u02d8\xa7\xf7\xb8\xb0\xa8\u02d9\u0171\u0158\u0159\u25a0\xa0",
};

interface ByteDecoder {
  decode(input: Uint8Array): string;
}

function createOemDecoder(table: string): ByteDecoder {
  return {
    decode(input: Uint8Array): string {
      let out = "";
      for (let i = 0; i < input.length; i++) {
        const b = input[i]!;
        out += b < 0x80 ? String.fromCharCode(b) : table[b - 0x80]!;
      }
      return out;
    },
  };
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
let cachedWindowsFallbackEncoding: string | null | undefined;
const fallbackDecoderCache = new Map<string, ByteDecoder>();

export function parseWindowsCodePage(output: string): string | null {
  const match = /\b(\d{3,5})\b/.exec(output);
  if (!match) return null;
  const cp = Number.parseInt(match[1]!, 10);
  const mapped = WINDOWS_CODEPAGE_LABELS[cp];
  return mapped && mapped !== "utf-8" ? mapped : null;
}

function stripLeadingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = 0;
  const maxSkip = Math.min(3, buf.length);
  while (i < maxSkip && (buf[i]! & 0xc0) === 0x80) {
    i++;
  }
  return i > 0 ? buf.subarray(i) : buf;
}

function stripTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i]!;
  if ((lead & 0x80) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}

function getWindowsSystem32Binary(name: string): { bin: string; cwd: string } {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "";
  if (systemRoot) {
    return {
      bin: path.join(systemRoot, "System32", name),
      cwd: systemRoot,
    };
  }
  return { bin: name, cwd: process.cwd() };
}

function getWindowsFallbackEncoding(): string | null {
  if (cachedWindowsFallbackEncoding !== undefined) {
    return cachedWindowsFallbackEncoding;
  }
  try {
    const { bin: chcpBin, cwd } = getWindowsSystem32Binary("chcp.com");
    const res = spawnSync(chcpBin, [], {
      cwd,
      encoding: "latin1",
      timeout: 1500,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) {
      const mapped = parseWindowsCodePage(res.stdout || "");
      if (mapped) {
        cachedWindowsFallbackEncoding = mapped;
        return cachedWindowsFallbackEncoding;
      }
    }
  } catch {
    // Ignore probe errors and fall back to UTF-8
  }
  cachedWindowsFallbackEncoding = null;
  return null;
}

/**
 * Decodes child-process stdout/stderr buffers as UTF-8 first, falling back to
 * the Windows active console codepage (e.g. `gb18030` for CP936) per line when
 * non-UTF-8 bytes are present so valid UTF-8 lines in mixed-encoding output do
 * not turn into mojibake.
 */
export function decodeProcessOutput(
  buf: Buffer,
  truncated = false,
  fallbackEncoding?: string,
): string {
  if (buf.length === 0) return "";
  const candidate = truncated ? stripTrailingIncompleteUtf8(buf) : buf;
  try {
    return strictUtf8Decoder.decode(candidate);
  } catch {
    const label =
      fallbackEncoding ??
      (process.platform === "win32" ? getWindowsFallbackEncoding() : null);
    if (!label || label === "utf-8") {
      return buf.toString("utf8");
    }
    let decoder: ByteDecoder;
    try {
      const cached = fallbackDecoderCache.get(label);
      if (cached) {
        decoder = cached;
      } else {
        const oemTable = OEM_HIGH_BYTE_TABLES[label];
        decoder = oemTable ? createOemDecoder(oemTable) : new TextDecoder(label);
        fallbackDecoderCache.set(label, decoder);
      }
    } catch {
      return buf.toString("utf8");
    }
    if (buf.indexOf(0x0a) === -1) {
      return decoder.decode(buf);
    }
    const parts: string[] = [];
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      const end = nl === -1 ? buf.length : nl + 1;
      const line = buf.subarray(offset, end);
      const lineCandidate =
        truncated && end === buf.length ? stripTrailingIncompleteUtf8(line) : line;
      try {
        parts.push(strictUtf8Decoder.decode(lineCandidate));
      } catch {
        parts.push(decoder.decode(line));
      }
      offset = end;
    }
    return parts.join("");
  }
}

/**
 * agy aborts an MCP tool call after 180 s ("timed out after 3m0s") and drops
 * its result. All commands of one tool call share this budget; the remaining
 * 30 s cover Windows process-tree kill grace, host scheduling, and formatting.
 */
export const MCP_CALL_BUDGET_SEC = 150;

function killChildTree(pid: number | undefined, detached: boolean): NodeJS.Timeout | null {
  if (!pid) return null;
  if (process.platform === "win32") {
    const fallbackKill = (): void => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited
      }
    };
    try {
      const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
      const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
        cwd,
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", fallbackKill);
      killer.unref();
    } catch {
      fallbackKill();
    }
    return null;
  }

  try {
    if (detached) {
      process.kill(-pid, "SIGTERM");
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // Process may already have exited
  }
  const sigkillTimer = setTimeout(() => {
    try {
      if (detached) {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Already exited
    }
  }, 400);
  sigkillTimer.unref();
  return sigkillTimer;
}

export function execBinaryAsync(
  bin: string,
  args: string[],
  options: ExecOptions,
): Promise<ExecResult> {
  return spawnAndCollect(bin, args, false, options);
}

export type WindowsPowerShellBin = "pwsh" | "powershell.exe";
export type WindowsShellProbe = (bin: WindowsPowerShellBin) => Promise<boolean>;

const WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE =
  /(?<![\\`])(?:\$env:[A-Za-z_][A-Za-z0-9_]*|\$(?:LASTEXITCODE|PSVersionTable|PSScriptRoot|PROFILE)\b)/i;
const WINDOWS_PS_UNQUOTED_SYNTAX_RE =
  /(?<![\\`])\$(?:HOME|PWD|null|true|false|_)\b|\$\([^)]|@\(|(?:^|[;\r\n])\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=/im;
const WINDOWS_PS_CMDLET_RE =
  /(?:^|[;|&({\r\n]\s*)(?:Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Group|Measure|Compare|ConvertTo|ConvertFrom|Export|Import|Invoke|Start|Stop|Restart|Wait|Read|Write|Out|Format|Resolve|Join|Split|Copy|Move|Rename|Clear|Add|Push|Pop|Enable|Disable)-[A-Z][A-Za-z0-9]*\b(?!-)/;
const WINDOWS_CMD_ENV_VAR_RE = /%[A-Za-z_][A-Za-z0-9_()]*%/;
const WINDOWS_CMD_UNQUOTED_SYNTAX_RE =
  /(?:^|[;&|(\r\n])\s*@?(?:set\s+(?:\/[ap]\s+|[A-Za-z_][A-Za-z0-9_]*=)|(?:setlocal|endlocal|rem|call|goto)\b(?!-)|::|(?:cd|chdir)\s+\/d\b|if\s+(?:\/i\s+(?:not\s+)?|(?:not\s+)?(?:errorlevel\s+\d|exist\s|defined\s|cmdextversion\s+\d|[^(\r\n;&|]*==))|for\s+(?:\/[dflr]\b|%%?[A-Za-z]\s+in\b))|(?<![\\`])(?:>>?|<)\s*nul(?=$|[\s;&|)])/i;
const WINDOWS_CMD_QUOTED_SET_AT_POS_RE =
  /^@?set[ \t]+(?:\/[ap][ \t]+)?"[A-Za-z_][A-Za-z0-9_]*=/i;
const WINDOWS_PS51_CHAIN_OPERATOR_RE = /&&|\|\|/;
const EXPLICIT_POWERSHELL_INVOCATION_RE =
  /^\s*(?:["']?)(?:pwsh|powershell)(?:\.exe)?(?:["']?)(?:\s|$)/i;
const PS_NON_INVOCATION_TAIL_RE =
  /^(?:[|;&+}=),*?]|(?:[1-6*])?>|-(?:c|i)?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|in|notin|contains|notcontains|is|isnot|as|and|or|xor|shl|shr|band|bor|bxor)\b|-f\b|$)/i;
const PS_UTF8_PREFIX =
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue';";

const WINDOWS_PS_WRAPPER_BIN_RE =
  /^(?:"(?:pwsh|powershell)(?:\.exe)?"|'(?:pwsh|powershell)(?:\.exe)?'|(?:pwsh|powershell)(?:\.exe)?)(?=\s)/i;

const WINDOWS_PS_BENIGN_FLAGS = new Set([
  "-noprofile",
  "-nop",
  "-noninteractive",
  "-noni",
  "-nologo",
  "-nol",
]);

const WINDOWS_UNWRAP_SAFE_BINS = new Set([
  "git",
  "rg",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "pip",
  "pip3",
  "pytest",
  "uv",
  "ruff",
  "mypy",
  "flake8",
  "black",
  "go",
  "cargo",
  "rustc",
  "rustup",
  "java",
  "javac",
  "mvn",
  "gradle",
  "tsc",
  "tsx",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "biome",
  "dotnet",
  "cmake",
  "make",
  "ninja",
  "gcc",
  "g++",
  "clang",
  "gh",
  "docker",
  "kubectl",
  "terraform",
  "agy",
]);

const WINDOWS_UNWRAP_FORBIDDEN_META_RE =
  /[|;&><`$(){}@%!^*\r\n'#,?\[\]~\x00-\x08\x0b\x0c\x0e-\x1f\u0085\u00a0\u2013-\u2015\u2018-\u201f\u2028\u2029\u3000]/;

function hasSafeBalancedDoubleQuotes(text: string): boolean {
  if (/\\+"/.test(text)) return false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') count++;
  }
  return count % 2 === 0;
}

interface ParsedWindowsPowerShellWrapper {
  requestedBin: WindowsPowerShellBin;
  payload: string;
  outerQuote: '"' | "'" | null;
  inner: string;
}

/**
 * Shared parser for standalone `powershell`/`pwsh` `[-NoProfile...] -Command/-c <payload>`
 * wrapper invocations used by both `unwrapTrivialWindowsPowerShellCommand` and
 * `extractExplicitWindowsPowerShellInvocation`.
 */
function parseWindowsPowerShellWrapper(
  command: string,
): ParsedWindowsPowerShellWrapper | null {
  const trimmed = command.trim();
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return null;

  const rawBinToken = binMatch[0].replace(/^["']|["']$/g, "").toLowerCase();
  const requestedBin: WindowsPowerShellBin = rawBinToken.startsWith("pwsh")
    ? "pwsh"
    : "powershell.exe";

  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return null;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return null;
    const tok = tokMatch[1]!;
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^\s/.test(rest)) return null;
      sawCommandFlag = true;
      break;
    }
    if (!WINDOWS_PS_BENIGN_FLAGS.has(lower)) {
      return null;
    }
  }
  if (!sawCommandFlag) return null;

  const payload = rest.trim();
  if (!payload) return null;

  let outerQuote: '"' | "'" | null = null;
  let inner: string;
  if (payload[0] === '"' || payload[0] === "'") {
    outerQuote = payload[0];
    if (payload.length < 2 || payload.indexOf(outerQuote, 1) !== payload.length - 1) {
      return null;
    }
    const rawInner = payload.slice(1, -1);
    if (outerQuote === '"' && rawInner.endsWith("\\")) {
      return null;
    }
    inner = rawInner.trim();
  } else {
    inner = payload;
  }

  if (!inner) return null;
  return { requestedBin, payload, outerQuote, inner };
}

/**
 * Unwraps trivial `powershell -Command "..."` / `pwsh -c "..."` wrappers around
 * single allowlisted cross-platform CLI binaries (e.g. `git`, `npm`, `node`,
 * `rg`, `pytest`, `cargo`) so Windows avoids paying PowerShell startup latency.
 *
 * PowerShell cmdlets, aliases (`del`, `rm`, `ls`, `echo`, `curl`, etc.), pipes,
 * redirections, variables, quoting edge cases, or non-benign PowerShell flags
 * are NEVER unwrapped so shell semantics remain 100% faithful.
 */
export function unwrapTrivialWindowsPowerShellCommand(command: string): string {
  const parsed = parseWindowsPowerShellWrapper(command);
  if (!parsed) return command;

  const { payload, outerQuote, inner } = parsed;
  if (outerQuote === "'") {
    if (inner.includes('"') && !hasSafeBalancedDoubleQuotes(inner)) {
      return command;
    }
  } else if (outerQuote === null) {
    if (/^[-&./\\]/.test(payload)) return command;
    if (payload.includes('"') && !hasSafeBalancedDoubleQuotes(payload)) {
      return command;
    }
  }

  if (WINDOWS_UNWRAP_FORBIDDEN_META_RE.test(inner)) {
    return command;
  }

  const firstTok = /^(\S+)/.exec(inner)?.[1];
  if (!firstTok || !/^[A-Za-z0-9_+.-]+$/.test(firstTok)) {
    return command;
  }
  const baseBin = firstTok.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (!WINDOWS_UNWRAP_SAFE_BINS.has(baseBin)) {
    return command;
  }
  if (needsPowerShellOnWindows(inner)) {
    return command;
  }
  return inner;
}

interface QuotedSpanScanResult {
  endIndex: number;
  closed: boolean;
  decoded: string;
}

/**
 * Shared quote-span scanner for PowerShell and mixed cmd/PowerShell command lines.
 * Starts at an opening `'` or `"` index and returns the closing quote index
 * (or `command.length - 1` if unclosed), whether it closed, and decoded content.
 */
function scanQuotedSpan(
  command: string,
  start: number,
  options: {
    doubleQuoteEscapeMode?: "mixed" | "powershell";
    collectDecoded?: boolean;
  } = {},
): QuotedSpanScanResult {
  const quote = command[start]!;
  const doubleMode = options.doubleQuoteEscapeMode ?? "mixed";
  const collect = options.collectDecoded ?? false;
  let decoded = "";
  let i = start + 1;

  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          if (collect) decoded += "'";
          i += 2;
          continue;
        }
        return { endIndex: i, closed: true, decoded };
      }
      if (collect) decoded += ch;
      i++;
      continue;
    }

    if (doubleMode === "powershell") {
      if (ch === "`" && i + 1 < command.length) {
        if (collect) decoded += next!;
        i += 2;
        continue;
      }
    } else if ((ch === "\\" || ch === "`") && (next === ch || next === '"')) {
      if (collect) decoded += next!;
      i += 2;
      continue;
    }

    if (ch === '"') {
      if (next === '"') {
        if (collect) decoded += '"';
        i += 2;
        continue;
      }
      return { endIndex: i, closed: true, decoded };
    }
    if (collect) decoded += ch;
    i++;
  }

  return { endIndex: command.length - 1, closed: false, decoded };
}

interface PsHereStringScanResult {
  quote: "'" | '"';
  body: string;
  endIndex: number;
  closed: boolean;
}

/**
 * Scans a PowerShell here-string (`@'...'@` or `@"..."@`) starting at `@`.
 * Opening delimiter requires `@'` / `@"` followed only by `[ \t]*\r?\n`;
 * closing delimiter requires `'<@` / `"<@` at column 0 of a subsequent line.
 */
function scanPsHereString(
  command: string,
  start: number,
): PsHereStringScanResult | null {
  if (command[start] !== "@") return null;
  const quote = command[start + 1];
  if (quote !== "'" && quote !== '"') return null;

  let i = start + 2;
  while (i < command.length && (command[i] === " " || command[i] === "\t")) {
    i++;
  }
  if (command[i] === "\r" && command[i + 1] === "\n") {
    i += 2;
  } else if (command[i] === "\n") {
    i += 1;
  } else {
    return null;
  }

  const bodyStart = i;
  while (i <= command.length) {
    if (
      (i === bodyStart || command[i - 1] === "\n") &&
      command[i] === quote &&
      command[i + 1] === "@"
    ) {
      let bodyEnd = i;
      if (i > bodyStart && command[i - 1] === "\n") {
        bodyEnd = i - 2 >= bodyStart && command[i - 2] === "\r" ? i - 2 : i - 1;
      }
      return {
        quote,
        body: command.slice(bodyStart, bodyEnd),
        endIndex: i + 1,
        closed: true,
      };
    }
    const nl = command.indexOf("\n", i);
    if (nl === -1) break;
    i = nl + 1;
  }

  return {
    quote,
    body: command.slice(bodyStart),
    endIndex: command.length - 1,
    closed: false,
  };
}

/**
 * Detects unquoted PowerShell `; ` statement chaining while keeping legitimate
 * `cmd.exe` commands (e.g. `%VAR%`, compact `key=a;b` / `-cp a.jar;b.jar`,
 * `set FOO=...`, `if errorlevel ...`, `2>nul`) and commands mixing `;` with
 * PowerShell 5.1-incompatible chain operators (`&&`, `||`, cmd `&`) on `cmd.exe`.
 */
function hasPowerShellSemicolonChaining(
  command: string,
  withoutSingle: string,
  unquoted: string,
): boolean {
  if (
    WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) ||
    WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) ||
    WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)
  ) {
    return false;
  }

  let sawLeadingToken = false;
  let atStatementStart = true;
  let hasSemicolonChain = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(command, i).endIndex;
      sawLeadingToken = true;
      atStatementStart = false;
      continue;
    }
    if (ch === ";") {
      const prev = i > 0 ? command[i - 1] : "";
      const prevPrev = i > 1 ? command[i - 2] : "";
      const isEscaped =
        prev === "^" ||
        prev === "`" ||
        (prev === "\\" && (i === 1 || /\s/.test(prevPrev!)));
      if (sawLeadingToken && !isEscaped && (next === " " || next === "\t")) {
        let j = i + 1;
        while (j < command.length && (command[j] === " " || command[j] === "\t")) {
          j++;
        }
        if (
          j < command.length &&
          command[j] !== "\r" &&
          command[j] !== "\n" &&
          command[j] !== ";"
        ) {
          hasSemicolonChain = true;
        }
      }
      atStatementStart = true;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      if (prev !== ">" && !atStatementStart) {
        return false;
      }
      if (atStatementStart) {
        sawLeadingToken = true;
        atStatementStart = false;
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      sawLeadingToken = false;
      atStatementStart = true;
      continue;
    }
    if (ch === "|" || ch === "(" || ch === "{") {
      atStatementStart = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      continue;
    }
    if (atStatementStart && WINDOWS_CMD_QUOTED_SET_AT_POS_RE.test(command.slice(i))) {
      return false;
    }
    sawLeadingToken = true;
    atStatementStart = false;
  }

  return hasSemicolonChain;
}

export interface ExplicitWindowsPowerShellInvocation {
  requestedBin: WindowsPowerShellBin;
  script: string;
}

/**
 * Extracts standalone `powershell`/`pwsh` `-Command`/`-c` invocations that could
 * not be unwrapped to `cmd.exe` (because they use cmdlets, pipelines, `;`, etc.)
 * so Windows can spawn PowerShell directly (`shell: false`) with `-NoLogo`,
 * `-NoProfile`, `-NonInteractive`, and UTF-8 OutputEncoding — avoiding an extra
 * `cmd.exe` wrapper, `$PROFILE` startup errors/latency, and legacy codepage mojibake.
 *
 * Returns `null` whenever non-benign flags (`-ExecutionPolicy`, `-File`,
 * `-EncodedCommand`, `-WorkingDirectory`, etc.), outer `cmd.exe` chains/pipes
 * after the closing quote, inner quote escapes, `%VAR%` expansions, or newlines
 * are present so specialized invocations preserve exact `cmd.exe` semantics.
 */
export function extractExplicitWindowsPowerShellInvocation(
  command: string,
): ExplicitWindowsPowerShellInvocation | null {
  if (/[\r\n\x00]/.test(command)) return null;
  const parsed = parseWindowsPowerShellWrapper(command);
  if (!parsed) return null;

  const { requestedBin, payload, outerQuote, inner } = parsed;
  if (WINDOWS_CMD_ENV_VAR_RE.test(payload)) {
    return null;
  }
  if (outerQuote === null && (payload.startsWith("-") || /[&|<>^"`']/.test(payload))) {
    return null;
  }

  return { requestedBin, script: inner };
}

function stripQuotedSpans(command: string, stripDoubleQuotes: boolean): string {
  let out = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "@" && (command[i + 1] === "'" || command[i + 1] === '"')) {
      const hs = scanPsHereString(command, i);
      if (hs) {
        if (hs.quote === "'" || stripDoubleQuotes) {
          out += hs.closed ? "  " : " ";
        } else {
          out += command.slice(i, hs.endIndex + 1);
        }
        i = hs.endIndex;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const span = scanQuotedSpan(command, i);
      if (ch === "'" || stripDoubleQuotes) {
        out += span.closed ? "  " : " ";
      } else {
        out += command.slice(i, span.endIndex + 1);
      }
      i = span.endIndex;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Quote-aware scan that detects whether any statement in `command` invokes a
 * `.ps1` script in command position (e.g. `.\scripts\foo.ps1 arg`,
 * `"C:\my scripts\foo.ps1"`, `& ".\foo.ps1"`, `echo hi; .\foo.ps1`) while
 * ignoring `.ps1` paths passed as arguments or inside quoted strings.
 */
function hasCommandPositionPs1Script(command: string): boolean {
  let atCommandStart = true;

  for (let i = 0; i < command.length; ) {
    const ch = command[i]!;

    if (atCommandStart) {
      if (
        ch === " " ||
        ch === "\t" ||
        ch === ";" ||
        ch === "|" ||
        ch === "&" ||
        ch === "(" ||
        ch === "{" ||
        ch === "\r" ||
        ch === "\n"
      ) {
        i++;
        continue;
      }
      // Read the first token at command start (supporting quoted and unquoted segments)
      let token = "";
      while (i < command.length) {
        const c = command[i]!;
        if (c === "'" || c === '"') {
          const span = scanQuotedSpan(command, i, { collectDecoded: true });
          token += span.decoded;
          i = span.endIndex + 1;
          continue;
        }
        if (
          c === " " ||
          c === "\t" ||
          c === "\r" ||
          c === "\n" ||
          c === ";" ||
          c === "|" ||
          c === "&" ||
          c === "(" ||
          c === ")" ||
          c === "{" ||
          c === "}"
        ) {
          break;
        }
        token += c;
        i++;
      }
      if (token.length > 4 && token.toLowerCase().endsWith(".ps1")) {
        return true;
      }
      atCommandStart = false;
      continue;
    }

    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(command, i).endIndex + 1;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === "{" ||
      ch === "\r" ||
      ch === "\n"
    ) {
      atCommandStart = true;
    }
    i++;
  }

  return false;
}

/**
 * Detects PowerShell's call operator `&` at statement/expression start
 * (e.g. `& "C:\tool.exe"`, `& 'tool.ps1'`, `& $var`, `echo hi; & "tool.exe"`,
 * `echo hi | & "tool.exe"`) while ignoring `cmd.exe` binary `&` separators
 * (`echo a & echo b`), `&&`, redirections (`2>&1`), and quoted `&`.
 */
function hasPowerShellCallOperator(command: string): boolean {
  let atStatementStart = true;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(command, i).endIndex;
      atStatementStart = false;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "(" ||
      ch === "{" ||
      ch === "\r" ||
      ch === "\n"
    ) {
      atStatementStart = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        i++;
        atStatementStart = true;
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      if (atStatementStart && prev !== ">") {
        let j = i + 1;
        while (j < command.length && (command[j] === " " || command[j] === "\t")) {
          j++;
        }
        if (j < command.length && !/[;|&)}\r\n]/.test(command[j]!)) {
          return true;
        }
      }
      atStatementStart = false;
      continue;
    }
    atStatementStart = false;
  }

  return false;
}

function hasSingleQuotedInlinePayload(command: string): boolean {
  let i = 0;
  let atCommandStart = true;

  while (i < command.length) {
    const ch = command[i]!;
    if (atCommandStart) {
      if (
        ch === " " ||
        ch === "\t" ||
        ch === ";" ||
        ch === "|" ||
        ch === "&" ||
        ch === "(" ||
        ch === "{" ||
        ch === "\r" ||
        ch === "\n"
      ) {
        i++;
        continue;
      }

      let binRaw = "";
      if (ch === '"' || ch === "'") {
        const span = scanQuotedSpan(command, i, { collectDecoded: true });
        if (span.closed) binRaw = span.decoded;
        i = span.endIndex + 1;
      } else {
        const start = i;
        while (i < command.length && !/[\s;|&(){}\r\n]/.test(command[i]!)) {
          i++;
        }
        binRaw = command.slice(start, i);
      }

      const codeFlags = binRaw
        ? getInlineCodeFlags(path.win32.basename(binRaw).toLowerCase())
        : null;
      if (!codeFlags) {
        atCommandStart = false;
        continue;
      }

      while (i < command.length) {
        while (i < command.length && (command[i] === " " || command[i] === "\t")) {
          i++;
        }
        if (i >= command.length) break;
        const cur = command[i]!;
        if (/[\r\n;|&)}]/.test(cur)) break;
        if (cur === '"' || cur === "'") {
          i = scanQuotedSpan(command, i).endIndex + 1;
          continue;
        }
        const flagStart = i;
        while (i < command.length && !/[\s;|&(){}\r\n]/.test(command[i]!)) {
          i++;
        }
        const flagTok = command.slice(flagStart, i);
        if (codeFlags.has(flagTok)) {
          while (i < command.length && (command[i] === " " || command[i] === "\t")) {
            i++;
          }
          if (command[i] === "'" && scanQuotedSpan(command, i).closed) {
            return true;
          }
          break;
        }
        if (!STANDALONE_SAFE_FLAG_RE.test(flagTok)) break;
      }

      atCommandStart = false;
      continue;
    }

    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(command, i).endIndex + 1;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === "{" ||
      ch === "\r" ||
      ch === "\n"
    ) {
      atCommandStart = true;
    }
    i++;
  }

  return false;
}

/**
 * Detects whether a Windows command uses PowerShell syntax (multiline scripts,
 * `$env:VAR`, automatic variables, subexpressions, PascalCase `Verb-Noun`
 * cmdlets, `.ps1` scripts in command position, statement-start `&` call
 * operators, unquoted `; ` statement chaining, or single-quoted inline
 * payloads outside cmd.exe-only syntax) so cross-platform/cmd commands keep
 * fast `cmd.exe` execution without altering quoting behavior.
 */
export function needsPowerShellOnWindows(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  if (/\r?\n/.test(trimmed)) {
    return true;
  }
  if (EXPLICIT_POWERSHELL_INVOCATION_RE.test(trimmed)) {
    return false;
  }
  if (hasCommandPositionPs1Script(command) || hasPowerShellCallOperator(command)) {
    return true;
  }
  const withoutSingle = stripQuotedSpans(command, false);
  if (WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE.test(withoutSingle)) {
    return true;
  }
  const unquoted = stripQuotedSpans(command, true);
  if (
    WINDOWS_PS_UNQUOTED_SYNTAX_RE.test(unquoted) ||
    WINDOWS_PS_CMDLET_RE.test(unquoted) ||
    hasPowerShellSemicolonChaining(command, withoutSingle, unquoted)
  ) {
    return true;
  }
  if (
    hasSingleQuotedInlinePayload(command) &&
    !WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) &&
    !WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) &&
    !WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)
  ) {
    return true;
  }
  return false;
}

/**
 * Prepends `&` when a PowerShell command starts with a quoted executable path
 * followed by whitespace + arguments (e.g. `"C:\Program Files\nodejs\node.exe" -v`),
 * or a quoted `.ps1` script path (even with no trailing arguments or followed by
 * `|`, `;`, redirection, or EOL), while leaving PowerShell string expressions
 * (`"$Env:PATH".Split(';')`, `"$Env:FOO" > out.txt`, `'it''s' + $Env:FOO`, etc.)
 * untouched.
 */
export function formatPowerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== "'")) {
    return command;
  }
  const span = scanQuotedSpan(trimmed, 0, { doubleQuoteEscapeMode: "powershell" });
  if (!span.closed) {
    return command;
  }
  const inner = trimmed.slice(1, span.endIndex);
  const isPs1Script = inner.length > 4 && inner.toLowerCase().endsWith(".ps1");
  const afterQuote = trimmed.slice(span.endIndex + 1);
  const rest = afterQuote.replace(/^[ \t]+/, "");
  if (isPs1Script && (!rest || /^[\r\n]/.test(rest) || /^(?:[|;&]|(?:[1-6*])?>)/.test(rest))) {
    return `& ${trimmed}`;
  }
  if (rest.length === afterQuote.length || !rest || /^[\r\n]/.test(rest)) {
    return command;
  }
  if (!PS_NON_INVOCATION_TAIL_RE.test(rest)) {
    return `& ${trimmed}`;
  }
  return command;
}

export const MAX_PS_ENCODED_COMMAND_ARG_LEN = 24_000;

function skipPsWhitespaceAndComments(script: string, start: number): number {
  let i = start;
  while (i < script.length) {
    const ch = script[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < script.length && script[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (ch === "<" && script[i + 1] === "#") {
      const close = script.indexOf("#>", i + 2);
      i = close === -1 ? script.length : close + 2;
      continue;
    }
    break;
  }
  return i;
}

function skipPsBalanced(
  script: string,
  start: number,
  openChar: "(" | "[",
  closeChar: ")" | "]",
): number {
  let depth = 0;
  for (let i = start; i < script.length; ) {
    const ch = script[i]!;
    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(script, i, { doubleQuoteEscapeMode: "powershell" }).endIndex + 1;
      continue;
    }
    if (ch === "#") {
      while (i < script.length && script[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (ch === "<" && script[i + 1] === "#") {
      const close = script.indexOf("#>", i + 2);
      i = close === -1 ? script.length : close + 2;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

/**
 * Finds the end offset of any leading PowerShell `using ...` directives and/or
 * `[Attr(...)] param(...)` block (ignoring leading whitespace and `#` / `<# #>` comments)
 * so `PS_UTF8_PREFIX` is never injected before mandatory top-of-script directives.
 */
function findPowerShellPreambleEnd(script: string): number {
  let pos = skipPsWhitespaceAndComments(script, 0);
  let preambleEnd = 0;

  // 1. Consume leading `using namespace|module|assembly ...` statements
  while (pos < script.length) {
    if (!/^using[ \t]+(?:namespace|module|assembly)\b/i.test(script.slice(pos))) {
      break;
    }
    let i = pos;
    while (i < script.length) {
      const ch = script[i]!;
      if (ch === "'" || ch === '"') {
        i = scanQuotedSpan(script, i, { doubleQuoteEscapeMode: "powershell" }).endIndex + 1;
        continue;
      }
      if (ch === ";" || ch === "\r" || ch === "\n") {
        if (ch === ";") i++;
        break;
      }
      i++;
    }
    preambleEnd = i;
    pos = skipPsWhitespaceAndComments(script, i);
  }

  // 2. Consume optional `[CmdletBinding()]` / `[OutputType(...)]` attributes + `param(...)`
  let paramPos = pos;
  while (paramPos < script.length && script[paramPos] === "[") {
    const afterAttr = skipPsBalanced(script, paramPos, "[", "]");
    if (afterAttr === -1) break;
    paramPos = skipPsWhitespaceAndComments(script, afterAttr);
  }

  if (/^param\b/i.test(script.slice(paramPos))) {
    const parenPos = skipPsWhitespaceAndComments(script, paramPos + 5);
    if (script[parenPos] === "(") {
      const afterParam = skipPsBalanced(script, parenPos, "(", ")");
      if (afterParam !== -1) {
        preambleEnd = afterParam;
      }
    }
  }

  return preambleEnd;
}

export function buildPowerShellUtf8Command(command: string): string {
  const formatted = formatPowerShellCommand(command);
  const preambleEnd = findPowerShellPreambleEnd(formatted);
  if (preambleEnd === 0) {
    return `${PS_UTF8_PREFIX} ${formatted}`;
  }
  const head = formatted.slice(0, preambleEnd);
  const tail = formatted.slice(preambleEnd);
  if (head.endsWith(";")) {
    return `${head} ${PS_UTF8_PREFIX}${tail ? (/^[\s;]/.test(tail) ? tail : `; ${tail}`) : ""}`;
  }
  const trimmedTail = tail.replace(/^[ \t]+/, "");
  if (trimmedTail.startsWith(";")) {
    return `${head}; ${PS_UTF8_PREFIX}${trimmedTail}`;
  }
  if (!trimmedTail) {
    return `${head}\n${PS_UTF8_PREFIX}`;
  }
  if (trimmedTail.startsWith("\r") || trimmedTail.startsWith("\n")) {
    return `${head}\n${PS_UTF8_PREFIX}${trimmedTail}`;
  }
  return `${head}\n${PS_UTF8_PREFIX}\n${trimmedTail}`;
}

export function buildPowerShellArgs(
  modeArgs: string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    ...(platform === "win32" ? ["-ExecutionPolicy", "Bypass"] : []),
    ...modeArgs,
  ];
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

const INLINE_PYTHON_BINS = new Set([
  "python",
  "python.exe",
  "python3",
  "python3.exe",
  "py",
  "py.exe",
]);
const INLINE_NODE_BINS = new Set(["node", "node.exe"]);
const STANDALONE_SAFE_FLAG_RE = /^-[A-Za-z0-9._-]+$|^--[A-Za-z0-9._-]+(?:=[A-Za-z0-9._-]+)?$/;
const STANDALONE_SAFE_TRAILING_ARG_RE = /^[A-Za-z0-9_./:=+-]+$/;

export interface StandaloneInlineScriptCommand {
  bin: string;
  args: string[];
}

function getInlineCodeFlags(baseBin: string): Set<string> | null {
  const lower = baseBin.toLowerCase();
  if (INLINE_PYTHON_BINS.has(lower)) return new Set(["-c"]);
  if (INLINE_NODE_BINS.has(lower)) return new Set(["-e", "--eval", "-p", "--print"]);
  return null;
}

/**
 * Extracts standalone `python`/`python3`/`py -c '...'` or `node -e/-p '...'`
 * invocations without shell operators so Windows can spawn the binary directly
 * (`shell: false`), completely bypassing both `cmd.exe` single-quote splitting
 * and Windows PowerShell 5.1's native-argument double-quote stripping.
 */
export function extractStandaloneInlineScriptCommand(
  command: string,
): StandaloneInlineScriptCommand | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  let i = 0;
  let bin = "";
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    if (end === -1) return null;
    bin = trimmed.slice(1, end);
    i = end + 1;
    if (!bin || /[|;&><`$%^*!?\r\n]/.test(bin)) return null;
  } else {
    while (i < trimmed.length && !/\s/.test(trimmed[i]!)) {
      i++;
    }
    bin = trimmed.slice(0, i);
    if (!bin || !/^[A-Za-z0-9_.:/\\-]+$/.test(bin)) return null;
  }

  const baseBin = path.win32.basename(bin).toLowerCase();
  const codeFlags = getInlineCodeFlags(baseBin);
  if (!codeFlags) return null;

  const args: string[] = [];
  let sawCodePayload = false;

  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) {
      i++;
    }
    if (i >= trimmed.length) break;

    if (!sawCodePayload) {
      let tokEnd = i;
      while (tokEnd < trimmed.length && !/\s/.test(trimmed[tokEnd]!)) {
        tokEnd++;
      }
      const flagTok = trimmed.slice(i, tokEnd);
      i = tokEnd;

      if (codeFlags.has(flagTok)) {
        args.push(flagTok);
        while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) {
          i++;
        }
        if (trimmed[i] === "@" && trimmed[i + 1] === "'") {
          const hs = scanPsHereString(trimmed, i);
          if (!hs || !hs.closed) return null;
          args.push(hs.body);
          i = hs.endIndex + 1;
          if (i < trimmed.length && !/\s/.test(trimmed[i]!)) return null;
          sawCodePayload = true;
          continue;
        }
        if (trimmed[i] !== "'") return null;
        const closeQuote = trimmed.indexOf("'", i + 1);
        if (closeQuote === -1) return null;
        // If PS-style '' doubled quotes appear, fall back to PowerShell semantics
        let scan = i + 1;
        while (scan < trimmed.length) {
          if (trimmed[scan] === "'") {
            if (trimmed[scan + 1] === "'") return null;
            break;
          }
          scan++;
        }
        if (scan >= trimmed.length) return null;
        args.push(trimmed.slice(i + 1, scan));
        i = scan + 1;
        if (i < trimmed.length && !/\s/.test(trimmed[i]!)) return null;
        sawCodePayload = true;
        continue;
      }

      if (!STANDALONE_SAFE_FLAG_RE.test(flagTok)) return null;
      args.push(flagTok);
      continue;
    }

    const ch = trimmed[i]!;
    if (ch === "'" || ch === '"') {
      const close = trimmed.indexOf(ch, i + 1);
      if (close === -1) return null;
      if (ch === "'" && trimmed.slice(i + 1, close + 1).includes("''")) return null;
      const argVal = trimmed.slice(i + 1, close);
      if (ch === '"' && /[\\$`%]/.test(argVal)) return null;
      args.push(argVal);
      i = close + 1;
      if (i < trimmed.length && !/\s/.test(trimmed[i]!)) return null;
      continue;
    }

    let tokEnd = i;
    while (tokEnd < trimmed.length && !/\s/.test(trimmed[tokEnd]!)) {
      tokEnd++;
    }
    const tok = trimmed.slice(i, tokEnd);
    if (!STANDALONE_SAFE_TRAILING_ARG_RE.test(tok)) return null;
    args.push(tok);
    i = tokEnd;
  }

  return sawCodePayload ? { bin, args } : null;
}

function buildPs51HexInlineLoader(
  baseBin: string,
  flagTok: string,
  rawScript: string,
): string {
  const hex = Buffer.from(rawScript, "utf8").toString("hex");
  if (INLINE_PYTHON_BINS.has(baseBin)) {
    return `'exec(compile(bytes.fromhex(''${hex}'').decode(),''<string>'',''exec''))'`;
  }
  if (flagTok === "-p" || flagTok === "--print") {
    return `'console.log(eval(Buffer.from(''${hex}'',''hex'').toString()))'`;
  }
  return `'eval(Buffer.from(''${hex}'',''hex'').toString())'`;
}

/**
 * Rewrites `python -c '...'` / `node -e '...'` single-quoted arguments and
 * PowerShell `@'...'@` (and literal `@"..."@`) here-strings containing `"`
 * into quote-free / space-free `bytes.fromhex` / `Buffer.from` loaders for
 * Windows PowerShell 5.1 (`powershell.exe`), whose legacy native argument
 * serializer otherwise strips unescaped `"` inside native arguments.
 */
export function rewriteWindowsPs51InlineScripts(command: string): string {
  if ((!command.includes("'") && !command.includes('@"')) || !command.includes('"')) {
    return command;
  }

  let out = "";
  let i = 0;
  let atCommandStart = true;

  while (i < command.length) {
    const ch = command[i]!;

    if (ch === "#") {
      const nl = command.indexOf("\n", i);
      const end = nl === -1 ? command.length : nl + 1;
      out += command.slice(i, end);
      i = end;
      atCommandStart = true;
      continue;
    }
    if (ch === "<" && command[i + 1] === "#") {
      const close = command.indexOf("#>", i + 2);
      const end = close === -1 ? command.length : close + 2;
      out += command.slice(i, end);
      i = end;
      continue;
    }

    if (atCommandStart) {
      if (ch === " " || ch === "\t") {
        out += ch;
        i++;
        continue;
      }
      if (
        ch === ";" ||
        ch === "|" ||
        ch === "&" ||
        ch === "(" ||
        ch === "{" ||
        ch === "\r" ||
        ch === "\n"
      ) {
        out += ch;
        i++;
        continue;
      }

      const cmdTokenStart = i;
      let binRaw = "";
      let tokEnd = i;
      if (ch === '"' || ch === "'") {
        const span = scanQuotedSpan(command, i, {
          doubleQuoteEscapeMode: "powershell",
          collectDecoded: true,
        });
        if (span.closed) {
          binRaw = span.decoded;
          tokEnd = span.endIndex + 1;
        }
      } else {
        while (tokEnd < command.length && !/[\s;|&(){}\r\n]/.test(command[tokEnd]!)) {
          tokEnd++;
        }
        binRaw = command.slice(i, tokEnd);
      }

      const baseBin = path.win32.basename(binRaw).toLowerCase();
      const codeFlags = binRaw ? getInlineCodeFlags(baseBin) : null;
      if (!codeFlags) {
        out += command.slice(cmdTokenStart, tokEnd);
        i = tokEnd;
        atCommandStart = false;
        continue;
      }

      out += command.slice(cmdTokenStart, tokEnd);
      i = tokEnd;
      atCommandStart = false;

      // Scan flags until the inline-code flag + single-quoted payload
      while (i < command.length) {
        const wsStart = i;
        while (i < command.length && (command[i] === " " || command[i] === "\t")) {
          i++;
        }
        if (i >= command.length) {
          out += command.slice(wsStart);
          break;
        }
        const cur = command[i]!;
        if (
          cur === ";" ||
          cur === "|" ||
          cur === "&" ||
          cur === ")" ||
          cur === "}" ||
          cur === "\r" ||
          cur === "\n"
        ) {
          out += command.slice(wsStart);
          break;
        }

        if (cur === "@" && (command[i + 1] === "'" || command[i + 1] === '"')) {
          const hs = scanPsHereString(command, i);
          if (hs) {
            out += command.slice(wsStart, hs.endIndex + 1);
            i = hs.endIndex + 1;
            continue;
          }
        }

        if (cur === "'" || cur === '"') {
          const span = scanQuotedSpan(command, i, { doubleQuoteEscapeMode: "powershell" });
          out += command.slice(wsStart, span.endIndex + 1);
          i = span.endIndex + 1;
          continue;
        }

        let flagEnd = i;
        while (flagEnd < command.length && !/[\s;|&(){}\r\n]/.test(command[flagEnd]!)) {
          flagEnd++;
        }
        const flagTok = command.slice(i, flagEnd);
        out += command.slice(wsStart, flagEnd);
        i = flagEnd;

        if (!codeFlags.has(flagTok)) {
          if (!STANDALONE_SAFE_FLAG_RE.test(flagTok)) {
            break;
          }
          continue;
        }

        const wsBeforePayloadStart = i;
        while (i < command.length && (command[i] === " " || command[i] === "\t")) {
          i++;
        }
        if (command[i] === "@" && (command[i + 1] === "'" || command[i + 1] === '"')) {
          const hs = scanPsHereString(command, i);
          if (!hs) {
            out += command.slice(wsBeforePayloadStart, i);
            break;
          }
          if (!hs.closed) {
            out += command.slice(wsBeforePayloadStart);
            i = command.length;
            break;
          }
          out += command.slice(wsBeforePayloadStart, i);
          const canRewriteHereString =
            hs.quote === "'" || (!hs.body.includes("$") && !hs.body.includes("`"));
          if (canRewriteHereString && hs.body.includes('"')) {
            out += buildPs51HexInlineLoader(baseBin, flagTok, hs.body);
          } else {
            out += command.slice(i, hs.endIndex + 1);
          }
          i = hs.endIndex + 1;
          break;
        }
        if (command[i] !== "'") {
          out += command.slice(wsBeforePayloadStart, i);
          break;
        }

        const payloadSpan = scanQuotedSpan(command, i, {
          doubleQuoteEscapeMode: "powershell",
          collectDecoded: true,
        });
        if (!payloadSpan.closed) {
          out += command.slice(wsBeforePayloadStart);
          i = command.length;
          break;
        }

        const rawScript = payloadSpan.decoded;
        out += command.slice(wsBeforePayloadStart, i);
        if (rawScript.includes('"')) {
          out += buildPs51HexInlineLoader(baseBin, flagTok, rawScript);
        } else {
          out += command.slice(i, payloadSpan.endIndex + 1);
        }
        i = payloadSpan.endIndex + 1;
        break;
      }
      continue;
    }

    if (ch === "@" && (command[i + 1] === "'" || command[i + 1] === '"')) {
      const hs = scanPsHereString(command, i);
      if (hs) {
        out += command.slice(i, hs.endIndex + 1);
        i = hs.endIndex + 1;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const span = scanQuotedSpan(command, i, { doubleQuoteEscapeMode: "powershell" });
      out += command.slice(i, span.endIndex + 1);
      i = span.endIndex + 1;
      continue;
    }

    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === "{" ||
      ch === "\r" ||
      ch === "\n"
    ) {
      atCommandStart = true;
    }
    out += ch;
    i++;
  }

  return out;
}

async function runPowerShellScriptAsync(
  bin: string,
  command: string,
  options: ExecOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<ExecResult> {
  const baseBin = path.win32.basename(bin).toLowerCase();
  const effectiveCommand =
    platform === "win32" && (baseBin === "powershell.exe" || baseBin === "powershell")
      ? rewriteWindowsPs51InlineScripts(command)
      : command;
  const utf8Command = buildPowerShellUtf8Command(effectiveCommand);
  const encoded = encodePowerShellCommand(utf8Command);
  if (encoded.length <= MAX_PS_ENCODED_COMMAND_ARG_LEN) {
    return spawnAndCollect(
      bin,
      buildPowerShellArgs(["-EncodedCommand", encoded], platform),
      false,
      options,
    );
  }

  // Fallback to a UTF-8 BOM temp .ps1 file when -EncodedCommand would approach
  // Windows' 32 KB CreateProcess command-line limit. Append an explicit $? /
  // $LASTEXITCODE check so -File propagates non-zero failures like -EncodedCommand.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ps-"));
  const tmpScriptPath = path.join(tmpDir, "script.ps1");
  try {
    const fileScript = `${utf8Command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }\n`;
    await fs.writeFile(tmpScriptPath, `\uFEFF${fileScript}`, "utf8");
    const args = buildPowerShellArgs(["-File", tmpScriptPath], platform);
    return await spawnAndCollect(bin, args, false, options);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

let cachedWindowsPowerShell: WindowsPowerShellBin | null | undefined;
let cachedWindowsPowerShellExecPath: string | null = null;
let cachedLegacyPowerShellExecPath: string | null | undefined;
let pendingWindowsPowerShellProbe: Promise<WindowsPowerShellBin | null> | null = null;
let pendingLegacyPowerShellProbe: Promise<string | null> | null = null;

async function probeShellExecPath(bin: WindowsPowerShellBin): Promise<string | null> {
  const { bin: whereBin, cwd } = getWindowsSystem32Binary("where.exe");
  const exeQuery = bin.toLowerCase().endsWith(".exe") ? bin : `${bin}.exe`;
  const whereRes = await execBinaryAsync(whereBin, [exeQuery], {
    cwd,
    timeoutMs: 2000,
    maxOutputBytes: 4096,
  });
  if (!whereRes.error && !whereRes.timedOut) {
    if (whereRes.exitCode !== 0) return null;
    const resolved = whereRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /\.exe$/i.test(line));
    return resolved ?? null;
  }
  const res = await execBinaryAsync(
    exeQuery,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    {
      cwd,
      timeoutMs: 3000,
      maxOutputBytes: 4096,
    },
  );
  if (!res.error && !res.timedOut && res.exitCode === 0) {
    return exeQuery;
  }
  return null;
}

async function defaultProbeWindowsShell(bin: WindowsPowerShellBin): Promise<boolean> {
  const resolved = await probeShellExecPath(bin);
  if (bin === "powershell.exe") {
    cachedLegacyPowerShellExecPath = resolved;
  }
  if (resolved) {
    cachedWindowsPowerShellExecPath = resolved;
    return true;
  }
  return false;
}

export async function resolveExplicitWindowsPowerShellExecPath(
  requestedBin: WindowsPowerShellBin | "powershell",
  probeExecPath: (bin: WindowsPowerShellBin) => Promise<string | null> = probeShellExecPath,
): Promise<string | null> {
  if (requestedBin === "pwsh") {
    const preferred = await resolveWindowsPowerShell();
    return preferred === "pwsh" ? (cachedWindowsPowerShellExecPath ?? "pwsh") : null;
  }
  if (cachedWindowsPowerShell === "powershell.exe" && cachedWindowsPowerShellExecPath) {
    return cachedWindowsPowerShellExecPath;
  }
  if (cachedLegacyPowerShellExecPath !== undefined) {
    return cachedLegacyPowerShellExecPath;
  }
  if (pendingLegacyPowerShellProbe) {
    return pendingLegacyPowerShellProbe;
  }
  pendingLegacyPowerShellProbe = (async () => {
    try {
      const resolved = await probeExecPath("powershell.exe");
      cachedLegacyPowerShellExecPath = resolved;
      return resolved;
    } finally {
      pendingLegacyPowerShellProbe = null;
    }
  })();
  return pendingLegacyPowerShellProbe;
}

/**
 * Resolves the preferred PowerShell executable on Windows (`pwsh` -> `powershell.exe`
 * -> `null`), caching the probe result across calls.
 */
export async function resolveWindowsPowerShell(
  probe: WindowsShellProbe = defaultProbeWindowsShell,
): Promise<WindowsPowerShellBin | null> {
  if (cachedWindowsPowerShell !== undefined) {
    return cachedWindowsPowerShell;
  }
  if (pendingWindowsPowerShellProbe) {
    return pendingWindowsPowerShellProbe;
  }

  pendingWindowsPowerShellProbe = (async () => {
    try {
      cachedWindowsPowerShellExecPath = null;
      if (await probe("pwsh")) {
        cachedWindowsPowerShell = "pwsh";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      if (await probe("powershell.exe")) {
        cachedWindowsPowerShell = "powershell.exe";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      cachedWindowsPowerShell = null;
      return null;
    } finally {
      pendingWindowsPowerShellProbe = null;
    }
  })();

  return pendingWindowsPowerShellProbe;
}

export function resetWindowsShellCache(): void {
  cachedWindowsPowerShell = undefined;
  cachedWindowsPowerShellExecPath = null;
  cachedLegacyPowerShellExecPath = undefined;
  pendingWindowsPowerShellProbe = null;
  pendingLegacyPowerShellProbe = null;
}

function hasDefinedEnvKey(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): boolean {
  if (env[key] !== undefined) return true;
  if (platform !== "win32") return false;
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper && env[existing] !== undefined) {
      return true;
    }
  }
  return false;
}

export function withNonInteractiveGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...baseEnv };
  if (!hasDefinedEnvKey(baseEnv, "GIT_TERMINAL_PROMPT", platform)) {
    result.GIT_TERMINAL_PROMPT = "0";
  }
  if (!hasDefinedEnvKey(baseEnv, "GCM_INTERACTIVE", platform)) {
    result.GCM_INTERACTIVE = "never";
  }
  return result;
}

export async function runShellCommandAsync(
  command: string,
  options: ExecOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<ExecResult> {
  const effectiveOptions: ExecOptions = {
    ...options,
    env: withNonInteractiveGitEnv(options.env, platform),
  };
  const shellPref = options.shell ?? "auto";
  if (platform === "win32") {
    if (shellPref === "cmd") {
      return spawnAndCollect(command, [], true, effectiveOptions);
    }
    if (shellPref === "powershell") {
      const explicitPs = extractExplicitWindowsPowerShellInvocation(command);
      const script = explicitPs ? explicitPs.script : command;
      const psBin = await resolveWindowsPowerShell();
      if (!psBin) {
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          error: "PowerShell (pwsh or powershell.exe) is not available on PATH",
        };
      }
      return runPowerShellScriptAsync(
        cachedWindowsPowerShellExecPath ?? psBin,
        script,
        effectiveOptions,
        platform,
      );
    }
    if (shellPref === "pwsh") {
      const explicitPs = extractExplicitWindowsPowerShellInvocation(command);
      const script =
        explicitPs && explicitPs.requestedBin === "pwsh" ? explicitPs.script : command;
      const pwshPath = await resolveExplicitWindowsPowerShellExecPath("pwsh");
      if (!pwshPath) {
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          error: "pwsh is not available on PATH",
        };
      }
      return runPowerShellScriptAsync(pwshPath, script, effectiveOptions, platform);
    }
    const effectiveCommand = unwrapTrivialWindowsPowerShellCommand(command);
    const standaloneInline = extractStandaloneInlineScriptCommand(effectiveCommand);
    if (standaloneInline) {
      const directRes = await execBinaryAsync(
        standaloneInline.bin,
        standaloneInline.args,
        effectiveOptions,
      );
      if (!directRes.error || !/\b(?:ENOENT|EINVAL)\b/i.test(directRes.error)) {
        return directRes;
      }
    }
    const explicitPs = extractExplicitWindowsPowerShellInvocation(effectiveCommand);
    if (explicitPs) {
      const explicitExecPath = await resolveExplicitWindowsPowerShellExecPath(
        explicitPs.requestedBin,
      );
      if (explicitExecPath) {
        return runPowerShellScriptAsync(
          explicitExecPath,
          explicitPs.script,
          effectiveOptions,
          platform,
        );
      }
    }
    if (needsPowerShellOnWindows(effectiveCommand)) {
      const psBin = await resolveWindowsPowerShell();
      if (psBin) {
        return runPowerShellScriptAsync(
          cachedWindowsPowerShellExecPath ?? psBin,
          effectiveCommand,
          effectiveOptions,
          platform,
        );
      }
    }
    return spawnAndCollect(effectiveCommand, [], true, effectiveOptions);
  }
  if (shellPref === "cmd") {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false,
      error: 'shell: "cmd" is only supported on Windows',
    };
  }
  if (shellPref === "pwsh" || shellPref === "powershell") {
    const res = await runPowerShellScriptAsync("pwsh", command, effectiveOptions, platform);
    if (res.error && /\bENOENT\b/i.test(res.error)) {
      return {
        ...res,
        error:
          shellPref === "powershell"
            ? 'pwsh is not available on PATH (required for shell: "powershell" on non-Windows)'
            : "pwsh is not available on PATH",
      };
    }
    return res;
  }
  return spawnAndCollect(command, [], true, effectiveOptions);
}

/**
 * Bounded stream buffer retaining 25% head + 75% tail once output exceeds
 * `maxBytes`, keeping total retained raw bytes within `maxBytes` and emitting a
 * clear middle-truncation notice when decoded.
 */
class HeadTailCollector {
  private readonly maxBytes: number;
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private readonly headChunks: Buffer[] = [];
  private tailChunks: Buffer[] = [];
  private tailHeadIdx = 0;
  private headBytes = 0;
  private tailBytes = 0;
  private totalBytes = 0;
  truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, Math.trunc(maxBytes));
    this.headBudget = Math.floor(this.maxBytes * 0.25);
    this.tailBudget = this.maxBytes - this.headBudget;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.maxBytes === 0) {
      this.truncated = true;
      return;
    }

    let offset = 0;
    if (this.headBytes < this.headBudget) {
      const take = Math.min(chunk.length, this.headBudget - this.headBytes);
      this.headChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
      this.headBytes += take;
      offset = take;
    }

    if (offset >= chunk.length) return;
    const rem = offset === 0 ? chunk : chunk.subarray(offset);

    if (this.tailBudget === 0) {
      this.truncated = true;
      return;
    }

    if (rem.length >= this.tailBudget) {
      if (this.tailBytes > 0 || rem.length > this.tailBudget) {
        this.truncated = true;
      }
      this.tailChunks = [
        rem.length === this.tailBudget ? rem : rem.subarray(rem.length - this.tailBudget),
      ];
      this.tailHeadIdx = 0;
      this.tailBytes = this.tailBudget;
      return;
    }

    this.tailChunks.push(rem);
    this.tailBytes += rem.length;

    if (this.tailBytes > this.tailBudget) {
      this.truncated = true;
      while (this.tailBytes > this.tailBudget && this.tailHeadIdx < this.tailChunks.length) {
        const excess = this.tailBytes - this.tailBudget;
        const first = this.tailChunks[this.tailHeadIdx]!;
        if (first.length <= excess) {
          this.tailBytes -= first.length;
          this.tailHeadIdx++;
        } else {
          this.tailChunks[this.tailHeadIdx] = first.subarray(excess);
          this.tailBytes -= excess;
        }
      }
      if (this.tailHeadIdx > 64 && this.tailHeadIdx * 2 >= this.tailChunks.length) {
        this.tailChunks = this.tailChunks.slice(this.tailHeadIdx);
        this.tailHeadIdx = 0;
      }
    }
  }

  decode(): string {
    if (this.totalBytes === 0 || this.maxBytes === 0) return "";
    const activeTail =
      this.tailHeadIdx === 0 ? this.tailChunks : this.tailChunks.slice(this.tailHeadIdx);
    if (!this.truncated) {
      return decodeProcessOutput(Buffer.concat([...this.headChunks, ...activeTail]), false);
    }

    const headBuf = Buffer.concat(this.headChunks);
    const rawTailBuf: Buffer = Buffer.concat(activeTail);
    const strippedTail = stripLeadingIncompleteUtf8(rawTailBuf);
    let tailBuf: Buffer = rawTailBuf;
    if (strippedTail !== rawTailBuf) {
      try {
        strictUtf8Decoder.decode(strippedTail);
        tailBuf = strippedTail;
      } catch {
        // Check whether only the final bytes were truncated UTF-8
        try {
          strictUtf8Decoder.decode(stripTrailingIncompleteUtf8(strippedTail));
          tailBuf = strippedTail;
        } catch {
          // Keep original bytes for legacy codepage fallback decoding
        }
      }
    }

    const headText = headBuf.length > 0 ? decodeProcessOutput(headBuf, true) : "";
    const tailText = tailBuf.length > 0 ? decodeProcessOutput(tailBuf, true) : "";
    const omittedBytes = Math.max(0, this.totalBytes - headBuf.length - rawTailBuf.length);
    const marker = `... [truncated: omitted ${omittedBytes} bytes from middle; total ${this.totalBytes} bytes] ...`;

    if (headText && tailText) {
      const leadSep = headText.endsWith("\n") ? "" : "\n";
      const trailSep = tailText.startsWith("\n") ? "" : "\n";
      return `${headText}${leadSep}${marker}${trailSep}${tailText}`;
    }
    if (headText) {
      return `${headText}${headText.endsWith("\n") ? "" : "\n"}${marker}\n`;
    }
    if (tailText) {
      return `${marker}${tailText.startsWith("\n") ? "" : "\n"}${tailText}`;
    }
    return "";
  }
}

function spawnAndCollect(
  commandOrBin: string,
  args: string[],
  shell: boolean,
  options: ExecOptions,
): Promise<ExecResult> {
  const startMs = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";

  return new Promise<ExecResult>((resolve) => {
    const stdoutCollector = new HeadTailCollector(maxOutputBytes);
    const stderrCollector = new HeadTailCollector(maxOutputBytes);
    let timedOut = false;
    let settled = false;

    let child;
    try {
      child = spawn(commandOrBin, args, {
        cwd: options.cwd,
        shell,
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: options.env ?? process.env,
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: "",
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let settleFallbackTimer: NodeJS.Timeout | null = null;
    let sigkillTimer: NodeJS.Timeout | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      sigkillTimer = killChildTree(child.pid, detached);
      settleFallbackTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, 1500);
      settleFallbackTimer.unref();
    }, Math.max(100, options.timeoutMs));
    timer.unref();

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      error?: string,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (settleFallbackTimer) clearTimeout(settleFallbackTimer);
      resolve({
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - startMs,
        stdout: stdoutCollector.decode(),
        stderr: stderrCollector.decode(),
        truncated: stdoutCollector.truncated || stderrCollector.truncated,
        error,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutCollector.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrCollector.push(chunk);
    });

    child.on("error", (err) => {
      finish(null, null, err.message);
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

export interface RipgrepProbeResult {
  ok: boolean;
  timedOut: boolean;
}

export interface ResolveRipgrepOptions {
  probe?: (bin: string) => Promise<RipgrepProbeResult>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

let cachedRgPath: string | null | undefined;
let pendingRgProbe: Promise<string | null> | null = null;

async function defaultProbeRipgrep(bin: string): Promise<RipgrepProbeResult> {
  const res = await execBinaryAsync(bin, ["--version"], {
    cwd: os.tmpdir(),
    timeoutMs: 2000,
    maxOutputBytes: 4096,
  });
  return {
    ok: !res.error && !res.timedOut && res.exitCode === 0,
    timedOut: res.timedOut,
  };
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function collectWinGetRipgrepCandidates(packagesDir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(packagesDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!entry.name.toLowerCase().startsWith("burntsushi.ripgrep")) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    results.push(path.join(pkgDir, "rg.exe"));
    let subEntries;
    try {
      subEntries = await fs.readdir(pkgDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (sub.isDirectory() || sub.isSymbolicLink()) {
        results.push(path.join(pkgDir, sub.name, "rg.exe"));
      }
    }
  }
  return results;
}

function appendBundledVscodeRgCandidates(
  candidates: string[],
  appResourcesDir: string,
  rgExe: string,
): void {
  candidates.push(
    path.join(appResourcesDir, "app", "node_modules", "@vscode", "ripgrep", "bin", rgExe),
    path.join(
      appResourcesDir,
      "app",
      "node_modules.asar.unpacked",
      "@vscode",
      "ripgrep",
      "bin",
      rgExe,
    ),
  );
}

async function getRipgrepCandidatePaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<string[]> {
  const candidates: string[] = [];
  const rgExe = platform === "win32" ? "rg.exe" : "rg";
  const cargoHome = env.CARGO_HOME || (homeDir ? path.join(homeDir, ".cargo") : "");

  if (platform === "win32") {
    const chocoRoot = env.ChocolateyInstall || "C:\\ProgramData\\chocolatey";
    candidates.push(path.join(chocoRoot, "bin", "rg.exe"));
    if (!env.ChocolateyInstall) {
      candidates.push("C:\\ProgramData\\chocolatey\\bin\\rg.exe");
    }

    const localAppData =
      env.LOCALAPPDATA || (homeDir ? path.join(homeDir, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(path.join(localAppData, "Microsoft", "WinGet", "Links", "rg.exe"));
      const wingetCandidates = await collectWinGetRipgrepCandidates(
        path.join(localAppData, "Microsoft", "WinGet", "Packages"),
      );
      candidates.push(...wingetCandidates);
    }

    const scoopRoot = env.SCOOP || (homeDir ? path.join(homeDir, "scoop") : "");
    if (scoopRoot) {
      candidates.push(path.join(scoopRoot, "shims", "rg.exe"));
    }
    if (homeDir) {
      candidates.push(path.join(homeDir, "scoop", "shims", "rg.exe"));
    }
    if (cargoHome) {
      candidates.push(path.join(cargoHome, "bin", "rg.exe"));
    }

    const ideRoots: string[] = [];
    if (localAppData) {
      ideRoots.push(
        path.join(localAppData, "Programs", "Antigravity"),
        path.join(localAppData, "Programs", "cursor"),
        path.join(localAppData, "Programs", "Microsoft VS Code"),
      );
    }
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
    ideRoots.push(
      path.join(programFiles, "Antigravity"),
      path.join(programFiles, "Cursor"),
      path.join(programFiles, "Microsoft VS Code"),
    );
    for (const root of ideRoots) {
      appendBundledVscodeRgCandidates(candidates, path.join(root, "resources"), rgExe);
    }
  } else {
    candidates.push("/opt/homebrew/bin/rg", "/usr/local/bin/rg");
    if (platform === "linux") {
      candidates.push("/home/linuxbrew/.linuxbrew/bin/rg");
    }
    if (cargoHome) {
      candidates.push(path.join(cargoHome, "bin", "rg"));
    }
    if (platform === "darwin") {
      const appBases = ["/Applications", ...(homeDir ? [path.join(homeDir, "Applications")] : [])];
      for (const appBase of appBases) {
        for (const appName of ["Antigravity.app", "Cursor.app", "Visual Studio Code.app"]) {
          appendBundledVscodeRgCandidates(
            candidates,
            path.join(appBase, appName, "Contents", "Resources"),
            rgExe,
          );
        }
      }
    } else {
      for (const base of [
        "/usr/share/antigravity",
        "/usr/share/cursor",
        "/usr/share/code",
        "/opt/antigravity",
        "/opt/cursor",
      ]) {
        appendBundledVscodeRgCandidates(candidates, path.join(base, "resources"), rgExe);
      }
    }
  }

  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    appendBundledVscodeRgCandidates(candidates, resourcesPath, rgExe);
  }
  candidates.push(path.join(process.cwd(), "node_modules", "@vscode", "ripgrep", "bin", rgExe));

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    const key = platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * Resolves the ripgrep executable path: checks `"rg"` on `PATH` first, then
 * probes standard install locations (Chocolatey, WinGet, Scoop, Cargo, Homebrew,
 * and bundled `@vscode/ripgrep` / Cursor / Antigravity paths). Caches non-timeout
 * results and deduplicates concurrent probes.
 */
export async function resolveRipgrepPath(
  options: ResolveRipgrepOptions = {},
): Promise<string | null> {
  if (cachedRgPath !== undefined) return cachedRgPath;
  if (pendingRgProbe) return pendingRgProbe;

  const probeFn = options.probe ?? defaultProbeRipgrep;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  let probe: Promise<string | null> | null = null;
  probe = (async () => {
    try {
      let anyTimedOut = false;
      const pathProbe = await probeFn("rg");
      if (pathProbe.ok) {
        if (pendingRgProbe === probe) {
          cachedRgPath = "rg";
        }
        return "rg";
      }
      if (pathProbe.timedOut) {
        anyTimedOut = true;
      }

      const candidates = await getRipgrepCandidatePaths(platform, env, homeDir);
      for (const candidate of candidates) {
        if (!(await isExistingFile(candidate))) continue;
        const candidateProbe = await probeFn(candidate);
        if (candidateProbe.ok) {
          if (pendingRgProbe === probe) {
            cachedRgPath = candidate;
          }
          return candidate;
        }
        if (candidateProbe.timedOut) {
          anyTimedOut = true;
        }
      }

      if (!anyTimedOut && pendingRgProbe === probe) {
        cachedRgPath = null;
      }
      return null;
    } finally {
      if (pendingRgProbe === probe) {
        pendingRgProbe = null;
      }
    }
  })();

  pendingRgProbe = probe;
  return probe;
}

export async function isRipgrepAvailable(): Promise<boolean> {
  return Boolean(await resolveRipgrepPath());
}

export function resetRipgrepCache(): void {
  cachedRgPath = undefined;
  pendingRgProbe = null;
}
