#!/usr/bin/env node
// agy-fast MCP Stdio Server (bundled zero-dependency ESM)

var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/utils/exec-utils.ts
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
function createOemDecoder(table) {
  return {
    decode(input) {
      let out = "";
      for (let i = 0; i < input.length; i++) {
        const b = input[i];
        out += b < 128 ? String.fromCharCode(b) : table[b - 128];
      }
      return out;
    }
  };
}
function parseWindowsCodePage(output) {
  const match = /\b(\d{3,5})\b/.exec(output);
  if (!match) return null;
  const cp = Number.parseInt(match[1], 10);
  const mapped = WINDOWS_CODEPAGE_LABELS[cp];
  return mapped && mapped !== "utf-8" ? mapped : null;
}
function stripLeadingIncompleteUtf8(buf) {
  if (buf.length === 0) return buf;
  let i = 0;
  const maxSkip = Math.min(3, buf.length);
  while (i < maxSkip && (buf[i] & 192) === 128) {
    i++;
  }
  return i > 0 ? buf.subarray(i) : buf;
}
function stripTrailingIncompleteUtf8(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i] & 192) === 128) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i];
  if ((lead & 128) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 224) === 192) expectedLen = 2;
  else if ((lead & 240) === 224) expectedLen = 3;
  else if ((lead & 248) === 240) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}
function getWindowsSystem32Binary(name) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "";
  if (systemRoot) {
    return {
      bin: path.join(systemRoot, "System32", name),
      cwd: systemRoot
    };
  }
  return { bin: name, cwd: process.cwd() };
}
function getWindowsFallbackEncoding() {
  if (cachedWindowsFallbackEncoding !== void 0) {
    return cachedWindowsFallbackEncoding;
  }
  try {
    const { bin: chcpBin, cwd } = getWindowsSystem32Binary("chcp.com");
    const res = spawnSync(chcpBin, [], {
      cwd,
      encoding: "latin1",
      timeout: 1500,
      windowsHide: true
    });
    if (!res.error && res.status === 0) {
      const mapped = parseWindowsCodePage(res.stdout || "");
      if (mapped) {
        cachedWindowsFallbackEncoding = mapped;
        return cachedWindowsFallbackEncoding;
      }
    }
  } catch {
  }
  cachedWindowsFallbackEncoding = null;
  return null;
}
function decodeProcessOutput(buf, truncated = false, fallbackEncoding) {
  if (buf.length === 0) return "";
  const candidate = truncated ? stripTrailingIncompleteUtf8(buf) : buf;
  try {
    return strictUtf8Decoder.decode(candidate);
  } catch {
    const label = fallbackEncoding ?? (process.platform === "win32" ? getWindowsFallbackEncoding() : null);
    if (!label || label === "utf-8") {
      return buf.toString("utf8");
    }
    let decoder;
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
    if (buf.indexOf(10) === -1) {
      return decoder.decode(buf);
    }
    const parts = [];
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(10, offset);
      const end = nl === -1 ? buf.length : nl + 1;
      const line = buf.subarray(offset, end);
      const lineCandidate = truncated && end === buf.length ? stripTrailingIncompleteUtf8(line) : line;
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
function killChildTree(pid, detached) {
  if (!pid) return null;
  if (process.platform === "win32") {
    const fallbackKill = () => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
      }
    };
    try {
      const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
      const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
        cwd,
        stdio: "ignore",
        windowsHide: true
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
  }
  const sigkillTimer = setTimeout(() => {
    try {
      if (detached) {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
    }
  }, 400);
  sigkillTimer.unref();
  return sigkillTimer;
}
function execBinaryAsync(bin, args, options) {
  return spawnAndCollect(bin, args, false, options);
}
function hasSafeBalancedDoubleQuotes(text) {
  if (/\\+"/.test(text)) return false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') count++;
  }
  return count % 2 === 0;
}
function parseWindowsPowerShellWrapper(command) {
  const trimmed = command.trim();
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return null;
  const rawBinToken = binMatch[0].replace(/^["']|["']$/g, "").toLowerCase();
  const requestedBin = rawBinToken.startsWith("pwsh") ? "pwsh" : "powershell.exe";
  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return null;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return null;
    const tok = tokMatch[1];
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
  let outerQuote = null;
  let inner;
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
function unwrapTrivialWindowsPowerShellCommand(command) {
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
function scanQuotedSpan(command, start, options = {}) {
  const quote = command[start];
  const doubleMode = options.doubleQuoteEscapeMode ?? "mixed";
  const collect = options.collectDecoded ?? false;
  let decoded = "";
  let i = start + 1;
  while (i < command.length) {
    const ch = command[i];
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
        if (collect) decoded += next;
        i += 2;
        continue;
      }
    } else if ((ch === "\\" || ch === "`") && (next === ch || next === '"')) {
      if (collect) decoded += next;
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
function scanPsHereString(command, start) {
  if (command[start] !== "@") return null;
  const quote = command[start + 1];
  if (quote !== "'" && quote !== '"') return null;
  let i = start + 2;
  while (i < command.length && (command[i] === " " || command[i] === "	")) {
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
    if ((i === bodyStart || command[i - 1] === "\n") && command[i] === quote && command[i + 1] === "@") {
      let bodyEnd = i;
      if (i > bodyStart && command[i - 1] === "\n") {
        bodyEnd = i - 2 >= bodyStart && command[i - 2] === "\r" ? i - 2 : i - 1;
      }
      return {
        quote,
        body: command.slice(bodyStart, bodyEnd),
        endIndex: i + 1,
        closed: true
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
    closed: false
  };
}
function hasPowerShellSemicolonChaining(command, withoutSingle, unquoted) {
  if (WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) || WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) || WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)) {
    return false;
  }
  let sawLeadingToken = false;
  let atStatementStart = true;
  let hasSemicolonChain = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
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
      const isEscaped = prev === "^" || prev === "`" || prev === "\\" && (i === 1 || /\s/.test(prevPrev));
      if (sawLeadingToken && !isEscaped && (next === " " || next === "	")) {
        let j = i + 1;
        while (j < command.length && (command[j] === " " || command[j] === "	")) {
          j++;
        }
        if (j < command.length && command[j] !== "\r" && command[j] !== "\n" && command[j] !== ";") {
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
    if (ch === " " || ch === "	") {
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
function extractExplicitWindowsPowerShellInvocation(command) {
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
function stripQuotedSpans(command, stripDoubleQuotes) {
  let out = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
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
function hasCommandPositionPs1Script(command) {
  let atCommandStart = true;
  for (let i = 0; i < command.length; ) {
    const ch = command[i];
    if (atCommandStart) {
      if (ch === " " || ch === "	" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
        i++;
        continue;
      }
      let token = "";
      while (i < command.length) {
        const c = command[i];
        if (c === "'" || c === '"') {
          const span = scanQuotedSpan(command, i, { collectDecoded: true });
          token += span.decoded;
          i = span.endIndex + 1;
          continue;
        }
        if (c === " " || c === "	" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "{" || c === "}") {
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
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
      atCommandStart = true;
    }
    i++;
  }
  return false;
}
function hasPowerShellCallOperator(command) {
  let atStatementStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" || ch === '"') {
      i = scanQuotedSpan(command, i).endIndex;
      atStatementStart = false;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
      atStatementStart = true;
      continue;
    }
    if (ch === " " || ch === "	") {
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
        while (j < command.length && (command[j] === " " || command[j] === "	")) {
          j++;
        }
        if (j < command.length && !/[;|&)}\r\n]/.test(command[j])) {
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
function hasSingleQuotedInlinePayload(command) {
  let i = 0;
  let atCommandStart = true;
  while (i < command.length) {
    const ch = command[i];
    if (atCommandStart) {
      if (ch === " " || ch === "	" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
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
        while (i < command.length && !/[\s;|&(){}\r\n]/.test(command[i])) {
          i++;
        }
        binRaw = command.slice(start, i);
      }
      const codeFlags = binRaw ? getInlineCodeFlags(path.win32.basename(binRaw).toLowerCase()) : null;
      if (!codeFlags) {
        atCommandStart = false;
        continue;
      }
      while (i < command.length) {
        while (i < command.length && (command[i] === " " || command[i] === "	")) {
          i++;
        }
        if (i >= command.length) break;
        const cur = command[i];
        if (/[\r\n;|&)}]/.test(cur)) break;
        if (cur === '"' || cur === "'") {
          i = scanQuotedSpan(command, i).endIndex + 1;
          continue;
        }
        const flagStart = i;
        while (i < command.length && !/[\s;|&(){}\r\n]/.test(command[i])) {
          i++;
        }
        const flagTok = command.slice(flagStart, i);
        if (codeFlags.has(flagTok)) {
          while (i < command.length && (command[i] === " " || command[i] === "	")) {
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
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
      atCommandStart = true;
    }
    i++;
  }
  return false;
}
function needsPowerShellOnWindows(command) {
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
  if (WINDOWS_PS_UNQUOTED_SYNTAX_RE.test(unquoted) || WINDOWS_PS_CMDLET_RE.test(unquoted) || hasPowerShellSemicolonChaining(command, withoutSingle, unquoted)) {
    return true;
  }
  if (hasSingleQuotedInlinePayload(command) && !WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) && !WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) && !WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)) {
    return true;
  }
  return false;
}
function formatPowerShellCommand(command) {
  const trimmed = command.trim();
  if (!trimmed || trimmed[0] !== '"' && trimmed[0] !== "'") {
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
function skipPsWhitespaceAndComments(script, start) {
  let i = start;
  while (i < script.length) {
    const ch = script[i];
    if (ch === " " || ch === "	" || ch === "\r" || ch === "\n") {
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
function skipPsBalanced(script, start, openChar, closeChar) {
  let depth = 0;
  for (let i = start; i < script.length; ) {
    const ch = script[i];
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
function findPowerShellPreambleEnd(script) {
  let pos = skipPsWhitespaceAndComments(script, 0);
  let preambleEnd = 0;
  while (pos < script.length) {
    if (!/^using[ \t]+(?:namespace|module|assembly)\b/i.test(script.slice(pos))) {
      break;
    }
    let i = pos;
    while (i < script.length) {
      const ch = script[i];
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
function buildPowerShellUtf8Command(command) {
  const formatted = formatPowerShellCommand(command);
  const preambleEnd = findPowerShellPreambleEnd(formatted);
  if (preambleEnd === 0) {
    return `${PS_UTF8_PREFIX} ${formatted}`;
  }
  const head = formatted.slice(0, preambleEnd);
  const tail = formatted.slice(preambleEnd);
  if (head.endsWith(";")) {
    return `${head} ${PS_UTF8_PREFIX}${tail ? /^[\s;]/.test(tail) ? tail : `; ${tail}` : ""}`;
  }
  const trimmedTail = tail.replace(/^[ \t]+/, "");
  if (trimmedTail.startsWith(";")) {
    return `${head}; ${PS_UTF8_PREFIX}${trimmedTail}`;
  }
  if (!trimmedTail) {
    return `${head}
${PS_UTF8_PREFIX}`;
  }
  if (trimmedTail.startsWith("\r") || trimmedTail.startsWith("\n")) {
    return `${head}
${PS_UTF8_PREFIX}${trimmedTail}`;
  }
  return `${head}
${PS_UTF8_PREFIX}
${trimmedTail}`;
}
function buildPowerShellArgs(modeArgs, platform = process.platform) {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    ...platform === "win32" ? ["-ExecutionPolicy", "Bypass"] : [],
    ...modeArgs
  ];
}
function encodePowerShellCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
function getInlineCodeFlags(baseBin) {
  const lower = baseBin.toLowerCase();
  if (INLINE_PYTHON_BINS.has(lower)) return /* @__PURE__ */ new Set(["-c"]);
  if (INLINE_NODE_BINS.has(lower)) return /* @__PURE__ */ new Set(["-e", "--eval", "-p", "--print"]);
  return null;
}
function extractStandaloneInlineScriptCommand(command) {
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
    while (i < trimmed.length && !/\s/.test(trimmed[i])) {
      i++;
    }
    bin = trimmed.slice(0, i);
    if (!bin || !/^[A-Za-z0-9_.:/\\-]+$/.test(bin)) return null;
  }
  const baseBin = path.win32.basename(bin).toLowerCase();
  const codeFlags = getInlineCodeFlags(baseBin);
  if (!codeFlags) return null;
  const args = [];
  let sawCodePayload = false;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "	")) {
      i++;
    }
    if (i >= trimmed.length) break;
    if (!sawCodePayload) {
      let tokEnd2 = i;
      while (tokEnd2 < trimmed.length && !/\s/.test(trimmed[tokEnd2])) {
        tokEnd2++;
      }
      const flagTok = trimmed.slice(i, tokEnd2);
      i = tokEnd2;
      if (codeFlags.has(flagTok)) {
        args.push(flagTok);
        while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "	")) {
          i++;
        }
        if (trimmed[i] === "@" && trimmed[i + 1] === "'") {
          const hs = scanPsHereString(trimmed, i);
          if (!hs || !hs.closed) return null;
          args.push(hs.body);
          i = hs.endIndex + 1;
          if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
          sawCodePayload = true;
          continue;
        }
        if (trimmed[i] !== "'") return null;
        const closeQuote = trimmed.indexOf("'", i + 1);
        if (closeQuote === -1) return null;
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
        if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
        sawCodePayload = true;
        continue;
      }
      if (!STANDALONE_SAFE_FLAG_RE.test(flagTok)) return null;
      args.push(flagTok);
      continue;
    }
    const ch = trimmed[i];
    if (ch === "'" || ch === '"') {
      const close = trimmed.indexOf(ch, i + 1);
      if (close === -1) return null;
      if (ch === "'" && trimmed.slice(i + 1, close + 1).includes("''")) return null;
      const argVal = trimmed.slice(i + 1, close);
      if (ch === '"' && /[\\$`%]/.test(argVal)) return null;
      args.push(argVal);
      i = close + 1;
      if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
      continue;
    }
    let tokEnd = i;
    while (tokEnd < trimmed.length && !/\s/.test(trimmed[tokEnd])) {
      tokEnd++;
    }
    const tok = trimmed.slice(i, tokEnd);
    if (!STANDALONE_SAFE_TRAILING_ARG_RE.test(tok)) return null;
    args.push(tok);
    i = tokEnd;
  }
  return sawCodePayload ? { bin, args } : null;
}
function buildPs51HexInlineLoader(baseBin, flagTok, rawScript) {
  const hex = Buffer.from(rawScript, "utf8").toString("hex");
  if (INLINE_PYTHON_BINS.has(baseBin)) {
    return `'exec(compile(bytes.fromhex(''${hex}'').decode(),''<string>'',''exec''))'`;
  }
  if (flagTok === "-p" || flagTok === "--print") {
    return `'console.log(eval(Buffer.from(''${hex}'',''hex'').toString()))'`;
  }
  return `'eval(Buffer.from(''${hex}'',''hex'').toString())'`;
}
function rewriteWindowsPs51InlineScripts(command) {
  if (!command.includes("'") && !command.includes('@"') || !command.includes('"')) {
    return command;
  }
  let out = "";
  let i = 0;
  let atCommandStart = true;
  while (i < command.length) {
    const ch = command[i];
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
      if (ch === " " || ch === "	") {
        out += ch;
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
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
          collectDecoded: true
        });
        if (span.closed) {
          binRaw = span.decoded;
          tokEnd = span.endIndex + 1;
        }
      } else {
        while (tokEnd < command.length && !/[\s;|&(){}\r\n]/.test(command[tokEnd])) {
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
      while (i < command.length) {
        const wsStart = i;
        while (i < command.length && (command[i] === " " || command[i] === "	")) {
          i++;
        }
        if (i >= command.length) {
          out += command.slice(wsStart);
          break;
        }
        const cur = command[i];
        if (cur === ";" || cur === "|" || cur === "&" || cur === ")" || cur === "}" || cur === "\r" || cur === "\n") {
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
        while (flagEnd < command.length && !/[\s;|&(){}\r\n]/.test(command[flagEnd])) {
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
        while (i < command.length && (command[i] === " " || command[i] === "	")) {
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
          const canRewriteHereString = hs.quote === "'" || !hs.body.includes("$") && !hs.body.includes("`");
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
          collectDecoded: true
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
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{" || ch === "\r" || ch === "\n") {
      atCommandStart = true;
    }
    out += ch;
    i++;
  }
  return out;
}
async function runPowerShellScriptAsync(bin, command, options, platform = process.platform) {
  const baseBin = path.win32.basename(bin).toLowerCase();
  const effectiveCommand = platform === "win32" && (baseBin === "powershell.exe" || baseBin === "powershell") ? rewriteWindowsPs51InlineScripts(command) : command;
  const utf8Command = buildPowerShellUtf8Command(effectiveCommand);
  const encoded = encodePowerShellCommand(utf8Command);
  if (encoded.length <= MAX_PS_ENCODED_COMMAND_ARG_LEN) {
    return spawnAndCollect(
      bin,
      buildPowerShellArgs(["-EncodedCommand", encoded], platform),
      false,
      options
    );
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ps-"));
  const tmpScriptPath = path.join(tmpDir, "script.ps1");
  try {
    const fileScript = `${utf8Command}
if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }
`;
    await fs.writeFile(tmpScriptPath, `\uFEFF${fileScript}`, "utf8");
    const args = buildPowerShellArgs(["-File", tmpScriptPath], platform);
    return await spawnAndCollect(bin, args, false, options);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
  }
}
async function probeShellExecPath(bin) {
  const { bin: whereBin, cwd } = getWindowsSystem32Binary("where.exe");
  const exeQuery = bin.toLowerCase().endsWith(".exe") ? bin : `${bin}.exe`;
  const whereRes = await execBinaryAsync(whereBin, [exeQuery], {
    cwd,
    timeoutMs: 2e3,
    maxOutputBytes: 4096
  });
  if (!whereRes.error && !whereRes.timedOut) {
    if (whereRes.exitCode !== 0) return null;
    const resolved = whereRes.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /\.exe$/i.test(line));
    return resolved ?? null;
  }
  const res = await execBinaryAsync(
    exeQuery,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    {
      cwd,
      timeoutMs: 3e3,
      maxOutputBytes: 4096
    }
  );
  if (!res.error && !res.timedOut && res.exitCode === 0) {
    return exeQuery;
  }
  return null;
}
async function defaultProbeWindowsShell(bin) {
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
async function resolveExplicitWindowsPowerShellExecPath(requestedBin, probeExecPath = probeShellExecPath) {
  if (requestedBin === "pwsh") {
    const preferred = await resolveWindowsPowerShell();
    return preferred === "pwsh" ? cachedWindowsPowerShellExecPath ?? "pwsh" : null;
  }
  if (cachedWindowsPowerShell === "powershell.exe" && cachedWindowsPowerShellExecPath) {
    return cachedWindowsPowerShellExecPath;
  }
  if (cachedLegacyPowerShellExecPath !== void 0) {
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
async function resolveWindowsPowerShell(probe = defaultProbeWindowsShell) {
  if (cachedWindowsPowerShell !== void 0) {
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
function hasDefinedEnvKey(env, key, platform) {
  if (env[key] !== void 0) return true;
  if (platform !== "win32") return false;
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper && env[existing] !== void 0) {
      return true;
    }
  }
  return false;
}
function withNonInteractiveGitEnv(baseEnv = process.env, platform = process.platform) {
  const result = { ...baseEnv };
  if (!hasDefinedEnvKey(baseEnv, "GIT_TERMINAL_PROMPT", platform)) {
    result.GIT_TERMINAL_PROMPT = "0";
  }
  if (!hasDefinedEnvKey(baseEnv, "GCM_INTERACTIVE", platform)) {
    result.GCM_INTERACTIVE = "never";
  }
  return result;
}
async function runShellCommandAsync(command, options, platform = process.platform) {
  const effectiveOptions = {
    ...options,
    env: withNonInteractiveGitEnv(options.env, platform)
  };
  const shellPref = options.shell ?? "auto";
  if (platform === "win32") {
    if (shellPref === "cmd") {
      return spawnAndCollect(command, [], true, effectiveOptions);
    }
    if (shellPref === "powershell") {
      const explicitPs2 = extractExplicitWindowsPowerShellInvocation(command);
      const script = explicitPs2 ? explicitPs2.script : command;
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
          error: "PowerShell (pwsh or powershell.exe) is not available on PATH"
        };
      }
      return runPowerShellScriptAsync(
        cachedWindowsPowerShellExecPath ?? psBin,
        script,
        effectiveOptions,
        platform
      );
    }
    if (shellPref === "pwsh") {
      const explicitPs2 = extractExplicitWindowsPowerShellInvocation(command);
      const script = explicitPs2 && explicitPs2.requestedBin === "pwsh" ? explicitPs2.script : command;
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
          error: "pwsh is not available on PATH"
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
        effectiveOptions
      );
      if (!directRes.error || !/\b(?:ENOENT|EINVAL)\b/i.test(directRes.error)) {
        return directRes;
      }
    }
    const explicitPs = extractExplicitWindowsPowerShellInvocation(effectiveCommand);
    if (explicitPs) {
      const explicitExecPath = await resolveExplicitWindowsPowerShellExecPath(
        explicitPs.requestedBin
      );
      if (explicitExecPath) {
        return runPowerShellScriptAsync(
          explicitExecPath,
          explicitPs.script,
          effectiveOptions,
          platform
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
          platform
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
      error: 'shell: "cmd" is only supported on Windows'
    };
  }
  if (shellPref === "pwsh" || shellPref === "powershell") {
    const res = await runPowerShellScriptAsync("pwsh", command, effectiveOptions, platform);
    if (res.error && /\bENOENT\b/i.test(res.error)) {
      return {
        ...res,
        error: shellPref === "powershell" ? 'pwsh is not available on PATH (required for shell: "powershell" on non-Windows)' : "pwsh is not available on PATH"
      };
    }
    return res;
  }
  return spawnAndCollect(command, [], true, effectiveOptions);
}
function spawnAndCollect(commandOrBin, args, shell, options) {
  const startMs = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";
  return new Promise((resolve) => {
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
        env: options.env ?? process.env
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
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }
    let settleFallbackTimer = null;
    let sigkillTimer = null;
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
    const finish = (exitCode, signal, error) => {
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
        error
      });
    };
    child.stdout?.on("data", (chunk) => {
      stdoutCollector.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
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
async function defaultProbeRipgrep(bin) {
  const res = await execBinaryAsync(bin, ["--version"], {
    cwd: os.tmpdir(),
    timeoutMs: 2e3,
    maxOutputBytes: 4096
  });
  return {
    ok: !res.error && !res.timedOut && res.exitCode === 0,
    timedOut: res.timedOut
  };
}
async function isExistingFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}
async function collectWinGetRipgrepCandidates(packagesDir) {
  const results = [];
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
function appendBundledVscodeRgCandidates(candidates, appResourcesDir, rgExe) {
  candidates.push(
    path.join(appResourcesDir, "app", "node_modules", "@vscode", "ripgrep", "bin", rgExe),
    path.join(
      appResourcesDir,
      "app",
      "node_modules.asar.unpacked",
      "@vscode",
      "ripgrep",
      "bin",
      rgExe
    )
  );
}
async function getRipgrepCandidatePaths(platform, env, homeDir) {
  const candidates = [];
  const rgExe = platform === "win32" ? "rg.exe" : "rg";
  const cargoHome = env.CARGO_HOME || (homeDir ? path.join(homeDir, ".cargo") : "");
  if (platform === "win32") {
    const chocoRoot = env.ChocolateyInstall || "C:\\ProgramData\\chocolatey";
    candidates.push(path.join(chocoRoot, "bin", "rg.exe"));
    if (!env.ChocolateyInstall) {
      candidates.push("C:\\ProgramData\\chocolatey\\bin\\rg.exe");
    }
    const localAppData = env.LOCALAPPDATA || (homeDir ? path.join(homeDir, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(path.join(localAppData, "Microsoft", "WinGet", "Links", "rg.exe"));
      const wingetCandidates = await collectWinGetRipgrepCandidates(
        path.join(localAppData, "Microsoft", "WinGet", "Packages")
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
    const ideRoots = [];
    if (localAppData) {
      ideRoots.push(
        path.join(localAppData, "Programs", "Antigravity"),
        path.join(localAppData, "Programs", "cursor"),
        path.join(localAppData, "Programs", "Microsoft VS Code")
      );
    }
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
    ideRoots.push(
      path.join(programFiles, "Antigravity"),
      path.join(programFiles, "Cursor"),
      path.join(programFiles, "Microsoft VS Code")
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
      const appBases = ["/Applications", ...homeDir ? [path.join(homeDir, "Applications")] : []];
      for (const appBase of appBases) {
        for (const appName of ["Antigravity.app", "Cursor.app", "Visual Studio Code.app"]) {
          appendBundledVscodeRgCandidates(
            candidates,
            path.join(appBase, appName, "Contents", "Resources"),
            rgExe
          );
        }
      }
    } else {
      for (const base of [
        "/usr/share/antigravity",
        "/usr/share/cursor",
        "/usr/share/code",
        "/opt/antigravity",
        "/opt/cursor"
      ]) {
        appendBundledVscodeRgCandidates(candidates, path.join(base, "resources"), rgExe);
      }
    }
  }
  const resourcesPath = process.resourcesPath;
  if (resourcesPath) {
    appendBundledVscodeRgCandidates(candidates, resourcesPath, rgExe);
  }
  candidates.push(path.join(process.cwd(), "node_modules", "@vscode", "ripgrep", "bin", rgExe));
  const seen = /* @__PURE__ */ new Set();
  const unique = [];
  for (const candidate of candidates) {
    const key = platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}
async function resolveRipgrepPath(options = {}) {
  if (cachedRgPath !== void 0) return cachedRgPath;
  if (pendingRgProbe) return pendingRgProbe;
  const probeFn = options.probe ?? defaultProbeRipgrep;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  let probe = null;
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
        if (!await isExistingFile(candidate)) continue;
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
async function isRipgrepAvailable() {
  return Boolean(await resolveRipgrepPath());
}
var DEFAULT_MAX_OUTPUT_BYTES, WINDOWS_CODEPAGE_LABELS, OEM_HIGH_BYTE_TABLES, strictUtf8Decoder, cachedWindowsFallbackEncoding, fallbackDecoderCache, MCP_CALL_BUDGET_SEC, WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE, WINDOWS_PS_UNQUOTED_SYNTAX_RE, WINDOWS_PS_CMDLET_RE, WINDOWS_CMD_ENV_VAR_RE, WINDOWS_CMD_UNQUOTED_SYNTAX_RE, WINDOWS_CMD_QUOTED_SET_AT_POS_RE, WINDOWS_PS51_CHAIN_OPERATOR_RE, EXPLICIT_POWERSHELL_INVOCATION_RE, PS_NON_INVOCATION_TAIL_RE, PS_UTF8_PREFIX, WINDOWS_PS_WRAPPER_BIN_RE, WINDOWS_PS_BENIGN_FLAGS, WINDOWS_UNWRAP_SAFE_BINS, WINDOWS_UNWRAP_FORBIDDEN_META_RE, MAX_PS_ENCODED_COMMAND_ARG_LEN, INLINE_PYTHON_BINS, INLINE_NODE_BINS, STANDALONE_SAFE_FLAG_RE, STANDALONE_SAFE_TRAILING_ARG_RE, cachedWindowsPowerShell, cachedWindowsPowerShellExecPath, cachedLegacyPowerShellExecPath, pendingWindowsPowerShellProbe, pendingLegacyPowerShellProbe, HeadTailCollector, cachedRgPath, pendingRgProbe;
var init_exec_utils = __esm({
  "src/utils/exec-utils.ts"() {
    "use strict";
    DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
    WINDOWS_CODEPAGE_LABELS = {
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
      65001: "utf-8"
    };
    OEM_HIGH_BYTE_TABLES = {
      ibm437: "\xC7\xFC\xE9\xE2\xE4\xE0\xE5\xE7\xEA\xEB\xE8\xEF\xEE\xEC\xC4\xC5\xC9\xE6\xC6\xF4\xF6\xF2\xFB\xF9\xFF\xD6\xDC\xA2\xA3\xA5\u20A7\u0192\xE1\xED\xF3\xFA\xF1\xD1\xAA\xBA\xBF\u2310\xAC\xBD\xBC\xA1\xAB\xBB\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255D\u255C\u255B\u2510\u2514\u2534\u252C\u251C\u2500\u253C\u255E\u255F\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256B\u256A\u2518\u250C\u2588\u2584\u258C\u2590\u2580\u03B1\xDF\u0393\u03C0\u03A3\u03C3\xB5\u03C4\u03A6\u0398\u03A9\u03B4\u221E\u03C6\u03B5\u2229\u2261\xB1\u2265\u2264\u2320\u2321\xF7\u2248\xB0\u2219\xB7\u221A\u207F\xB2\u25A0\xA0",
      ibm850: "\xC7\xFC\xE9\xE2\xE4\xE0\xE5\xE7\xEA\xEB\xE8\xEF\xEE\xEC\xC4\xC5\xC9\xE6\xC6\xF4\xF6\xF2\xFB\xF9\xFF\xD6\xDC\xF8\xA3\xD8\xD7\u0192\xE1\xED\xF3\xFA\xF1\xD1\xAA\xBA\xBF\xAE\xAC\xBD\xBC\xA1\xAB\xBB\u2591\u2592\u2593\u2502\u2524\xC1\xC2\xC0\xA9\u2563\u2551\u2557\u255D\xA2\xA5\u2510\u2514\u2534\u252C\u251C\u2500\u253C\xE3\xC3\u255A\u2554\u2569\u2566\u2560\u2550\u256C\xA4\xF0\xD0\xCA\xCB\xC8\u0131\xCD\xCE\xCF\u2518\u250C\u2588\u2584\xA6\xCC\u2580\xD3\xDF\xD4\xD2\xF5\xD5\xB5\xFE\xDE\xDA\xDB\xD9\xFD\xDD\xAF\xB4\xAD\xB1\u2017\xBE\xB6\xA7\xF7\xB8\xB0\xA8\xB7\xB9\xB3\xB2\u25A0\xA0",
      ibm852: "\xC7\xFC\xE9\xE2\xE4\u016F\u0107\xE7\u0142\xEB\u0150\u0151\xEE\u0179\xC4\u0106\xC9\u0139\u013A\xF4\xF6\u013D\u013E\u015A\u015B\xD6\xDC\u0164\u0165\u0141\xD7\u010D\xE1\xED\xF3\xFA\u0104\u0105\u017D\u017E\u0118\u0119\xAC\u017A\u010C\u015F\xAB\xBB\u2591\u2592\u2593\u2502\u2524\xC1\xC2\u011A\u015E\u2563\u2551\u2557\u255D\u017B\u017C\u2510\u2514\u2534\u252C\u251C\u2500\u253C\u0102\u0103\u255A\u2554\u2569\u2566\u2560\u2550\u256C\xA4\u0111\u0110\u010E\xCB\u010F\u0147\xCD\xCE\u011B\u2518\u250C\u2588\u2584\u0162\u016E\u2580\xD3\xDF\xD4\u0143\u0144\u0148\u0160\u0161\u0154\xDA\u0155\u0170\xFD\xDD\u0163\xB4\xAD\u02DD\u02DB\u02C7\u02D8\xA7\xF7\xB8\xB0\xA8\u02D9\u0171\u0158\u0159\u25A0\xA0"
    };
    strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
    fallbackDecoderCache = /* @__PURE__ */ new Map();
    MCP_CALL_BUDGET_SEC = 150;
    WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE = /(?<![\\`])(?:\$env:[A-Za-z_][A-Za-z0-9_]*|\$(?:LASTEXITCODE|PSVersionTable|PSScriptRoot|PROFILE)\b)/i;
    WINDOWS_PS_UNQUOTED_SYNTAX_RE = /(?<![\\`])\$(?:HOME|PWD|null|true|false|_)\b|\$\([^)]|@\(|(?:^|[;\r\n])\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=/im;
    WINDOWS_PS_CMDLET_RE = /(?:^|[;|&({\r\n]\s*)(?:Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Group|Measure|Compare|ConvertTo|ConvertFrom|Export|Import|Invoke|Start|Stop|Restart|Wait|Read|Write|Out|Format|Resolve|Join|Split|Copy|Move|Rename|Clear|Add|Push|Pop|Enable|Disable)-[A-Z][A-Za-z0-9]*\b(?!-)/;
    WINDOWS_CMD_ENV_VAR_RE = /%[A-Za-z_][A-Za-z0-9_()]*%/;
    WINDOWS_CMD_UNQUOTED_SYNTAX_RE = /(?:^|[;&|(\r\n])\s*@?(?:set\s+(?:\/[ap]\s+|[A-Za-z_][A-Za-z0-9_]*=)|(?:setlocal|endlocal|rem|call|goto)\b(?!-)|::|(?:cd|chdir)\s+\/d\b|if\s+(?:\/i\s+(?:not\s+)?|(?:not\s+)?(?:errorlevel\s+\d|exist\s|defined\s|cmdextversion\s+\d|[^(\r\n;&|]*==))|for\s+(?:\/[dflr]\b|%%?[A-Za-z]\s+in\b))|(?<![\\`])(?:>>?|<)\s*nul(?=$|[\s;&|)])/i;
    WINDOWS_CMD_QUOTED_SET_AT_POS_RE = /^@?set[ \t]+(?:\/[ap][ \t]+)?"[A-Za-z_][A-Za-z0-9_]*=/i;
    WINDOWS_PS51_CHAIN_OPERATOR_RE = /&&|\|\|/;
    EXPLICIT_POWERSHELL_INVOCATION_RE = /^\s*(?:["']?)(?:pwsh|powershell)(?:\.exe)?(?:["']?)(?:\s|$)/i;
    PS_NON_INVOCATION_TAIL_RE = /^(?:[|;&+}=),*?]|(?:[1-6*])?>|-(?:c|i)?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|in|notin|contains|notcontains|is|isnot|as|and|or|xor|shl|shr|band|bor|bxor)\b|-f\b|$)/i;
    PS_UTF8_PREFIX = "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue';";
    WINDOWS_PS_WRAPPER_BIN_RE = /^(?:"(?:pwsh|powershell)(?:\.exe)?"|'(?:pwsh|powershell)(?:\.exe)?'|(?:pwsh|powershell)(?:\.exe)?)(?=\s)/i;
    WINDOWS_PS_BENIGN_FLAGS = /* @__PURE__ */ new Set([
      "-noprofile",
      "-nop",
      "-noninteractive",
      "-noni",
      "-nologo",
      "-nol"
    ]);
    WINDOWS_UNWRAP_SAFE_BINS = /* @__PURE__ */ new Set([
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
      "agy"
    ]);
    WINDOWS_UNWRAP_FORBIDDEN_META_RE = /[|;&><`$(){}@%!^*\r\n'#,?\[\]~\x00-\x08\x0b\x0c\x0e-\x1f\u0085\u00a0\u2013-\u2015\u2018-\u201f\u2028\u2029\u3000]/;
    MAX_PS_ENCODED_COMMAND_ARG_LEN = 24e3;
    INLINE_PYTHON_BINS = /* @__PURE__ */ new Set([
      "python",
      "python.exe",
      "python3",
      "python3.exe",
      "py",
      "py.exe"
    ]);
    INLINE_NODE_BINS = /* @__PURE__ */ new Set(["node", "node.exe"]);
    STANDALONE_SAFE_FLAG_RE = /^-[A-Za-z0-9._-]+$|^--[A-Za-z0-9._-]+(?:=[A-Za-z0-9._-]+)?$/;
    STANDALONE_SAFE_TRAILING_ARG_RE = /^[A-Za-z0-9_./:=+-]+$/;
    cachedWindowsPowerShellExecPath = null;
    pendingWindowsPowerShellProbe = null;
    pendingLegacyPowerShellProbe = null;
    HeadTailCollector = class {
      maxBytes;
      headBudget;
      tailBudget;
      headChunks = [];
      tailChunks = [];
      tailHeadIdx = 0;
      headBytes = 0;
      tailBytes = 0;
      totalBytes = 0;
      truncated = false;
      constructor(maxBytes) {
        this.maxBytes = Math.max(0, Math.trunc(maxBytes));
        this.headBudget = Math.floor(this.maxBytes * 0.25);
        this.tailBudget = this.maxBytes - this.headBudget;
      }
      push(chunk) {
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
            rem.length === this.tailBudget ? rem : rem.subarray(rem.length - this.tailBudget)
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
            const first = this.tailChunks[this.tailHeadIdx];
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
      decode() {
        if (this.totalBytes === 0 || this.maxBytes === 0) return "";
        const activeTail = this.tailHeadIdx === 0 ? this.tailChunks : this.tailChunks.slice(this.tailHeadIdx);
        if (!this.truncated) {
          return decodeProcessOutput(Buffer.concat([...this.headChunks, ...activeTail]), false);
        }
        const headBuf = Buffer.concat(this.headChunks);
        const rawTailBuf = Buffer.concat(activeTail);
        const strippedTail = stripLeadingIncompleteUtf8(rawTailBuf);
        let tailBuf = rawTailBuf;
        if (strippedTail !== rawTailBuf) {
          try {
            strictUtf8Decoder.decode(strippedTail);
            tailBuf = strippedTail;
          } catch {
            try {
              strictUtf8Decoder.decode(stripTrailingIncompleteUtf8(strippedTail));
              tailBuf = strippedTail;
            } catch {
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
          return `${headText}${headText.endsWith("\n") ? "" : "\n"}${marker}
`;
        }
        if (tailText) {
          return `${marker}${tailText.startsWith("\n") ? "" : "\n"}${tailText}`;
        }
        return "";
      }
    };
    pendingRgProbe = null;
  }
});

// src/utils/output-filter.ts
function stripAnsi(text) {
  return text.replace(ANSI_REGEX, "");
}
function stripPowerShellClixmlProgress(raw) {
  if (!raw.includes("<Objs") && !raw.includes("#< CLIXML")) {
    return raw;
  }
  let out = "";
  let cursor = 0;
  PS_CLIXML_OPEN_RE.lastIndex = 0;
  while (cursor < raw.length) {
    PS_CLIXML_OPEN_RE.lastIndex = cursor;
    const match = PS_CLIXML_OPEN_RE.exec(raw);
    if (!match) {
      out += raw.slice(cursor);
      break;
    }
    const matchStart = match.index;
    const openEnd = matchStart + match[0].length;
    const closeIdx = raw.indexOf("</Objs>", openEnd);
    if (closeIdx === -1) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, matchStart);
    const inner = raw.slice(openEnd, closeIdx);
    const cleanedInner = stripClixmlProgressObjects(inner);
    if (cleanedInner.trim().length > 0) {
      const openTagOnly = match[0].replace(/^#<\s*CLIXML[ \t]*\r?\n/, "");
      const hasMarker = match[0].length !== openTagOnly.length;
      out += `${hasMarker ? "#< CLIXML\n" : ""}${openTagOnly}${cleanedInner}</Objs>`;
      cursor = closeIdx + "</Objs>".length;
    } else {
      let nextPos = closeIdx + "</Objs>".length;
      if (raw[nextPos] === "\r") nextPos++;
      if (raw[nextPos] === "\n") nextPos++;
      cursor = nextPos;
    }
  }
  return out;
}
function stripClixmlProgressObjects(inner) {
  if (!inner.includes("<Obj")) return inner;
  let out = "";
  let i = 0;
  while (i < inner.length) {
    const objStart = inner.indexOf("<Obj", i);
    if (objStart === -1) {
      out += inner.slice(i);
      break;
    }
    const nextChar = inner[objStart + 4];
    if (nextChar !== " " && nextChar !== "	" && nextChar !== ">") {
      out += inner.slice(i, objStart + 4);
      i = objStart + 4;
      continue;
    }
    const tagClose = inner.indexOf(">", objStart);
    if (tagClose === -1) {
      out += inner.slice(i);
      break;
    }
    const openTag = inner.slice(objStart, tagClose + 1);
    const isProgress = /\bS="progress"/i.test(openTag);
    if (!isProgress) {
      out += inner.slice(i, tagClose + 1);
      i = tagClose + 1;
      continue;
    }
    out += inner.slice(i, objStart);
    if (openTag.endsWith("/>")) {
      i = tagClose + 1;
      continue;
    }
    let depth = 1;
    let scan = tagClose + 1;
    while (scan < inner.length && depth > 0) {
      const nextOpen = inner.indexOf("<Obj", scan);
      const nextEnd = inner.indexOf("</Obj>", scan);
      if (nextEnd === -1) {
        scan = inner.length;
        break;
      }
      if (nextOpen !== -1 && nextOpen < nextEnd) {
        const chAfter = inner[nextOpen + 4];
        if (chAfter === " " || chAfter === "	" || chAfter === ">") {
          const innerTagEnd = inner.indexOf(">", nextOpen);
          if (innerTagEnd !== -1 && !inner.slice(nextOpen, innerTagEnd + 1).endsWith("/>")) {
            depth++;
          }
          scan = innerTagEnd !== -1 ? innerTagEnd + 1 : nextOpen + 4;
          continue;
        }
        scan = nextOpen + 4;
        continue;
      }
      depth--;
      scan = nextEnd + "</Obj>".length;
    }
    i = scan;
  }
  return out;
}
function normalizeTerminalOutput(raw) {
  const cleanedRaw = stripPowerShellClixmlProgress(raw);
  const rawLines = cleanedRaw.replace(/\r\n/g, "\n").split("\n");
  const normalizedLines = [];
  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      normalizedLines.push("");
      continue;
    }
    const hadLineErase = LINE_ERASE_CSI_RE.test(rawLine);
    let working = rawLine;
    const lastFullErase = working.lastIndexOf("\x1B[2K");
    if (lastFullErase !== -1) {
      working = working.slice(lastFullErase + 4);
    }
    if (!working.includes("\r") && !hadLineErase) {
      normalizedLines.push(stripAnsi(working));
      continue;
    }
    let currentFrame = "";
    const crFrames = working.split("\r");
    for (let idx = 0; idx < crFrames.length; idx++) {
      let seg = crFrames[idx];
      if (idx > 0 && LEADING_CLEAR_TO_EOL_RE.test(seg)) {
        seg = seg.replace(LEADING_CLEAR_TO_EOL_RE, "");
        currentFrame = stripAnsi(seg);
        continue;
      }
      const cleanSeg = stripAnsi(seg);
      if (cleanSeg.length > 0) {
        currentFrame = cleanSeg;
      }
    }
    if (hadLineErase && currentFrame.length === 0) {
      continue;
    }
    normalizedLines.push(currentFrame);
  }
  return normalizedLines.join("\n").trimEnd();
}
function sliceUtf8Bytes(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const unitLen = cp > 65535 ? 2 : 1;
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i += unitLen;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}
function sliceUtf8BytesTail(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let startIndex = text.length;
  for (let i = text.length; i > 0; ) {
    let unitLen = 1;
    let cp;
    const code = text.charCodeAt(i - 1);
    if (i >= 2 && code >= 56320 && code <= 57343 && text.charCodeAt(i - 2) >= 55296 && text.charCodeAt(i - 2) <= 56319) {
      unitLen = 2;
      cp = text.codePointAt(i - 2);
    } else {
      cp = code;
    }
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i -= unitLen;
    startIndex = i;
  }
  return text.slice(startIndex);
}
function truncateHeadTailWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 120) {
    return truncateWithByteNotice(text, limit);
  }
  const maxMarkerBytes = Buffer.byteLength(
    `
... [truncated: folded ${totalBytes} middle bytes; total ${totalBytes} bytes] ...
`,
    "utf8"
  );
  const contentBytes = limit - maxMarkerBytes;
  if (contentBytes < 40) {
    return truncateWithByteNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBytes * 0.38));
  const tailBudget = Math.max(24, contentBytes - headBudget);
  let head = sliceUtf8Bytes(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(head.slice(0, lastNewline), "utf8") > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceUtf8BytesTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && Buffer.byteLength(tail.slice(firstNewline + 1), "utf8") > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const headBytes = Buffer.byteLength(head, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");
  const omittedBytes = Math.max(1, totalBytes - headBytes - tailBytes);
  const marker = `
... [truncated: folded ${omittedBytes} middle bytes; total ${totalBytes} bytes] ...
`;
  const result = `${head}${marker}${tail}`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : truncateWithByteNotice(result, limit);
}
function truncateWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 56) {
    if (limit <= 3) return sliceUtf8Bytes(text, limit);
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  const maxNoticeBytes = Buffer.byteLength(
    `
... [truncated: showed ${totalBytes} of ${totalBytes} bytes]`,
    "utf8"
  );
  const cutoffBytes = Math.max(0, limit - maxNoticeBytes);
  if (cutoffBytes < 8) {
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  let slice = sliceUtf8Bytes(text, cutoffBytes);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(slice.slice(0, lastNewline), "utf8") > cutoffBytes * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const shownBytes = Buffer.byteLength(slice, "utf8");
  const result = `${slice}
... [truncated: showed ${shownBytes} of ${totalBytes} bytes]`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : sliceUtf8Bytes(result, limit);
}
function sliceSafeChars(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 55296 && lastCode <= 56319) {
    end -= 1;
  }
  return text.slice(0, end);
}
function sliceSafeCharsTail(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let start = text.length - limit;
  if (start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 56320 && firstCode <= 57343) {
      start += 1;
    }
  }
  return text.slice(start);
}
function truncateHeadTailWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 120) {
    return truncateWithNotice(text, limit);
  }
  const maxMarkerLen = `
... [truncated: folded ${text.length} middle chars; total ${text.length} chars] ...
`.length;
  const contentBudget = limit - maxMarkerLen;
  if (contentBudget < 40) {
    return truncateWithNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBudget * 0.38));
  const tailBudget = Math.max(24, contentBudget - headBudget);
  let head = sliceSafeChars(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceSafeCharsTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && tail.length - (firstNewline + 1) > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const omittedChars = Math.max(1, text.length - head.length - tail.length);
  const marker = `
... [truncated: folded ${omittedChars} middle chars; total ${text.length} chars] ...
`;
  const result = `${head}${marker}${tail}`;
  return result.length <= limit ? result : truncateWithNotice(result, limit);
}
function truncateWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 48) {
    if (limit <= 3) return sliceSafeChars(text, limit);
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  const maxNoticeLen = `
... [truncated: showed ${text.length} of ${text.length} chars]`.length;
  const cutoff = Math.max(0, limit - maxNoticeLen);
  if (cutoff < 8) {
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  let slice = sliceSafeChars(text, cutoff);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > cutoff * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const result = `${slice}
... [truncated: showed ${slice.length} of ${text.length} chars]`;
  return result.length <= limit ? result : sliceSafeChars(result, limit);
}
function computeWaterFillBudgets(sizes, totalBudget) {
  if (sizes.length === 0) return [];
  const budgets = new Array(sizes.length).fill(0);
  if (!Number.isFinite(totalBudget) || totalBudget <= 0) return budgets;
  let remainingBudget = Math.trunc(totalBudget);
  if (remainingBudget <= 0) return budgets;
  const order = sizes.map((raw, idx) => ({
    idx,
    size: Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
  })).sort((a, b) => a.size - b.size || a.idx - b.idx);
  for (let i = 0; i < order.length; i++) {
    const remainingCount = order.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const item = order[i];
    if (item.size <= share) {
      budgets[item.idx] = item.size;
      remainingBudget -= item.size;
    } else {
      for (let j = i; j < order.length; j++) {
        const rem = order.length - j;
        const alloc = Math.floor(remainingBudget / rem);
        budgets[order[j].idx] = alloc;
        remainingBudget -= alloc;
      }
      break;
    }
  }
  return budgets;
}
function fitSectionsToBudget(sections, maxChars, separator = "\n\n", truncateMode = "head") {
  if (sections.length === 0 || !Number.isFinite(maxChars) || maxChars <= 0) return "";
  const truncateChar = truncateMode === "head-tail" ? truncateHeadTailWithNotice : truncateWithNotice;
  const joined = sections.join(separator);
  if (joined.length <= maxChars) return joined;
  const sepTotal = separator.length * (sections.length - 1);
  if (sepTotal >= maxChars) {
    return truncateChar(joined, maxChars);
  }
  const budgets = computeWaterFillBudgets(
    sections.map((s) => s.length),
    maxChars - sepTotal
  );
  const fitted = sections.map((sec, idx) => truncateChar(sec, budgets[idx] ?? 0)).join(separator);
  return fitted.length <= maxChars ? fitted : truncateChar(fitted, maxChars);
}
function fitSectionsToByteBudget(sections, maxChars, maxBytes, separator = "\n\n", truncateMode = "head") {
  const truncateBytes = truncateMode === "head-tail" ? truncateHeadTailWithByteNotice : truncateWithByteNotice;
  const charFitted = fitSectionsToBudget(sections, maxChars, separator, truncateMode);
  if (maxBytes === void 0) {
    return charFitted;
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  if (Buffer.byteLength(charFitted, "utf8") <= maxBytes) {
    return charFitted;
  }
  const sepBytes = Buffer.byteLength(separator, "utf8") * (sections.length - 1);
  if (sepBytes >= maxBytes) {
    return truncateBytes(charFitted, maxBytes);
  }
  const byteBudgets = computeWaterFillBudgets(
    sections.map((s) => Buffer.byteLength(s, "utf8")),
    maxBytes - sepBytes
  );
  const byteFittedSections = sections.map(
    (sec, idx) => truncateBytes(sec, byteBudgets[idx] ?? 0)
  );
  let fitted = byteFittedSections.join(separator);
  if (fitted.length > maxChars) {
    fitted = fitSectionsToBudget(
      byteFittedSections,
      maxChars,
      separator,
      truncateMode
    );
  }
  return Buffer.byteLength(fitted, "utf8") <= maxBytes ? fitted : truncateBytes(fitted, maxBytes);
}
function stripBenignZeroCounts(line) {
  const afterLeading = line.replace(
    BENIGN_ZERO_COUNT_LEADING_RE,
    (match, offset, full) => {
      const prefix = full.slice(Math.max(0, offset - 24), offset);
      return ZERO_INDEXED_ENTITY_RE.test(prefix) ? match : " ";
    }
  );
  return afterLeading.replace(BENIGN_ZERO_COUNT_TRAILING_RE, " ");
}
function isRootCauseHeaderLine(line) {
  return ROOT_CAUSE_HEADER_PATTERN.test(line) || PYTEST_ROOT_CAUSE_LINE_PATTERN.test(line);
}
function isErrorLine(line) {
  return ERROR_LINE_PATTERN.test(stripBenignZeroCounts(line));
}
function hasFoldDangerToken(line) {
  const cleaned = stripBenignZeroCounts(line);
  return ERROR_LINE_PATTERN.test(cleaned) || FOLD_DANGER_TOKEN_PATTERN.test(cleaned);
}
function isJsonInfoLogLine(line) {
  if (!JSON_INFO_LOG_PATTERNS.some((re) => re.test(line))) return false;
  const trimmed = line.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "level" in parsed) {
        const lvl = parsed.level;
        if (typeof lvl === "number") return lvl === 10 || lvl === 20 || lvl === 30;
        if (typeof lvl === "string") return /^(?:trace|debug|info)$/i.test(lvl);
        return false;
      }
    } catch {
    }
  }
  return true;
}
function isFailureNoiseLine(line) {
  if (ALWAYS_NOISE_LINE_PATTERNS.some((re) => re.test(line))) return true;
  if (isJsonInfoLogLine(line)) {
    return !/"statusCode"\s*:\s*5\d\d|\b(?:error|exception|failed|fatal)\b/i.test(
      stripBenignZeroCounts(line)
    );
  }
  return false;
}
function stripMonorepoPrefix(line) {
  const match = MONOREPO_PREFIX_PATTERN.exec(line);
  if (!match) return { prefix: "", inner: line };
  const inner = line.slice(match[0].length).trim();
  if (!inner) return { prefix: "", inner: line };
  return { prefix: `${match[0].trimEnd()} `, inner };
}
function isUnambiguousTestPassLine(trimmed) {
  if (!trimmed || /[✖✕✘✗×]/.test(trimmed)) return false;
  return UNAMBIGUOUS_TEST_PASS_PATTERNS.some((re) => re.test(trimmed));
}
function isGreenBuildOrPassLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (isUnambiguousTestPassLine(trimmed)) return true;
  const { prefix, inner } = stripMonorepoPrefix(trimmed);
  if (prefix && isUnambiguousTestPassLine(inner)) return true;
  if (hasFoldDangerToken(trimmed)) return false;
  if (GREEN_BUILD_OR_PASS_PATTERNS.some((re) => re.test(trimmed))) {
    return true;
  }
  if (prefix) {
    if (inner === "Done") return true;
    return GREEN_BUILD_OR_PASS_PATTERNS.some((re) => re.test(inner));
  }
  return false;
}
function formatLastCollapsedPreview(line) {
  const trimmed = line.trim();
  if (trimmed.length <= 120) return trimmed;
  return `${sliceSafeChars(trimmed, 117)}...`;
}
function foldGreenBuildPhaseLines(lines) {
  const foldableEnd = Math.max(0, lines.length - PROTECTED_TAIL_LINES);
  if (foldableEnd < MIN_FOLD_RUN_LINES) {
    return { lines, collapsedLines: 0 };
  }
  const out = [];
  let collapsedLines = 0;
  let i = 0;
  while (i < foldableEnd) {
    if (!isGreenBuildOrPassLine(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }
    const start = i;
    let lastGreen = i;
    let greenCount = 1;
    i++;
    while (i < foldableEnd) {
      const cur = lines[i];
      if (isGreenBuildOrPassLine(cur)) {
        lastGreen = i;
        greenCount++;
        i++;
      } else if (cur.trim() === "") {
        i++;
      } else {
        break;
      }
    }
    if (greenCount >= MIN_FOLD_RUN_LINES) {
      const runLen = lastGreen - start + 1;
      const placeholder = `... (collapsed ${runLen} build/pass lines; last: ${formatLastCollapsedPreview(lines[lastGreen])})`;
      let originalRunChars = runLen - 1;
      for (let j = start; j <= lastGreen; j++) {
        originalRunChars += lines[j].length;
      }
      if (placeholder.length < originalRunChars) {
        out.push(placeholder);
        collapsedLines += runLen;
      } else {
        for (let j = start; j <= lastGreen; j++) {
          out.push(lines[j]);
        }
      }
      i = lastGreen + 1;
    } else {
      for (let j = start; j <= lastGreen; j++) {
        out.push(lines[j]);
      }
      i = lastGreen + 1;
    }
  }
  for (let j = foldableEnd; j < lines.length; j++) {
    out.push(lines[j]);
  }
  return { lines: out, collapsedLines };
}
function formatOmittedLinesMarker(omitted, markTruncated) {
  return markTruncated ? `... [truncated: ${omitted} lines omitted] ...` : `... (${omitted} lines omitted) ...`;
}
function renderSelectedIndices(lines, indices, leadingOmission, markTruncated = false) {
  if (indices.length === 0) return "";
  const out = [];
  if (leadingOmission && indices[0] > 0) {
    out.push(formatOmittedLinesMarker(indices[0], markTruncated));
  }
  let prev = -1;
  for (const idx of indices) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(formatOmittedLinesMarker(idx - prev - 1, markTruncated));
    }
    out.push(lines[idx]);
    prev = idx;
  }
  return out.join("\n");
}
function packTailIndices(lines, candidates, budget, leadingOmission, markTruncated = false) {
  if (candidates.length === 0 || budget <= 0) {
    return { indices: [], text: "" };
  }
  const chosenRev = [];
  let usedChars = 0;
  for (let k = candidates.length - 1; k >= 0; k--) {
    const idx = candidates[k];
    const lineLen = lines[idx].length;
    let add = lineLen;
    if (chosenRev.length > 0) {
      const nextIdx = chosenRev[chosenRev.length - 1];
      if (nextIdx > idx + 1) {
        const gapMarkerLen = formatOmittedLinesMarker(
          nextIdx - idx - 1,
          markTruncated
        ).length;
        add = lineLen + 1 + gapMarkerLen + 1;
      } else {
        add = lineLen + 1;
      }
    }
    const headerLen = leadingOmission && idx > 0 ? formatOmittedLinesMarker(idx, markTruncated).length + 1 : 0;
    if (usedChars + add + headerLen <= budget) {
      chosenRev.push(idx);
      usedChars += add;
    } else {
      break;
    }
  }
  const indices = chosenRev.reverse();
  return {
    indices,
    text: renderSelectedIndices(lines, indices, leadingOmission, markTruncated)
  };
}
function compactSingleOversizedErrorLine(line, lineIdx, limit) {
  const rawPrefix = lineIdx > 0 ? `${formatOmittedLinesMarker(lineIdx, true)}
` : "";
  const prefix = limit - rawPrefix.length >= 40 ? rawPrefix : "";
  const avail = limit - prefix.length;
  if (line.length <= avail) {
    return `${prefix}${line}`;
  }
  const maxFoldedMarker = ` ... [truncated: folded ${line.length} chars] ... `;
  if (avail >= maxFoldedMarker.length + 24) {
    const contentAvail2 = avail - maxFoldedMarker.length;
    const headChars2 = Math.max(8, Math.floor(contentAvail2 * 0.28));
    const tailChars2 = Math.max(16, contentAvail2 - headChars2);
    const head = sliceSafeChars(line, headChars2);
    const tail = sliceSafeCharsTail(line, tailChars2);
    const omitted = Math.max(1, line.length - head.length - tail.length);
    const marker = ` ... [truncated: folded ${omitted} chars] ... `;
    return `${prefix}${head}${marker}${tail}`;
  }
  const joiner = " ... ";
  if (avail <= joiner.length + 2) {
    return `${prefix}${sliceSafeCharsTail(line, avail)}`;
  }
  const contentAvail = avail - joiner.length;
  const headChars = Math.max(1, Math.floor(contentAvail * 0.28));
  const tailChars = Math.max(1, contentAvail - headChars);
  return `${prefix}${sliceSafeChars(line, headChars)}${joiner}${sliceSafeCharsTail(line, tailChars)}`;
}
function compactLongFailureLines(lines, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  const fullText = lines.join("\n");
  if (fullText.length <= limit) return fullText;
  if (limit < 80) {
    if (limit <= 3) return sliceSafeCharsTail(fullText, limit);
    return `...${sliceSafeCharsTail(fullText, limit - 3)}`;
  }
  let firstErrorLineIdx = -1;
  const keepIndices = /* @__PURE__ */ new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const monoMatch = MONOREPO_PREFIX_PATTERN.exec(trimmed);
    const monoInner = monoMatch ? trimmed.slice(monoMatch[0].length).trim() : "";
    if (isUnambiguousTestPassLine(trimmed) || monoInner.length > 0 && isUnambiguousTestPassLine(monoInner)) {
      continue;
    }
    if (isRootCauseHeaderLine(line)) {
      if (firstErrorLineIdx === -1) firstErrorLineIdx = i;
      const from = Math.max(0, i - 1);
      const to = Math.min(lines.length - 1, i + 8);
      for (let j = from; j <= to; j++) keepIndices.add(j);
    } else if (isErrorLine(line) || monoInner.length > 0 && !/\s/.test(monoMatch[0].trimEnd()) && isErrorLine(monoInner)) {
      if (firstErrorLineIdx === -1) firstErrorLineIdx = i;
      const from = Math.max(0, i - 1);
      const to = Math.min(lines.length - 1, i + 5);
      for (let j = from; j <= to; j++) keepIndices.add(j);
    }
  }
  const tailStart = Math.max(0, lines.length - PROTECTED_TAIL_LINES);
  for (let i = tailStart; i < lines.length; i++) {
    keepIndices.add(i);
  }
  if (firstErrorLineIdx === -1) {
    const allIndices = Array.from({ length: lines.length }, (_, idx) => idx);
    const tailPacked2 = packTailIndices(lines, allIndices, limit, true, true);
    if (tailPacked2.text) return tailPacked2.text;
    return compactSingleOversizedErrorLine(
      lines[lines.length - 1],
      lines.length - 1,
      limit
    );
  }
  const candidateIndices = [...keepIndices].sort((a, b) => a - b);
  const fullCandidatesText = renderSelectedIndices(
    lines,
    candidateIndices,
    true,
    true
  );
  if (fullCandidatesText.length <= limit) {
    return fullCandidatesText;
  }
  const tailOnly = packTailIndices(lines, candidateIndices, limit, true, true);
  if (tailOnly.indices.length > 0 && tailOnly.indices[0] <= firstErrorLineIdx) {
    return tailOnly.text;
  }
  if (firstErrorLineIdx === candidateIndices[candidateIndices.length - 1]) {
    return compactSingleOversizedErrorLine(
      lines[firstErrorLineIdx],
      firstErrorLineIdx,
      limit
    );
  }
  const maxSepLen = `
${formatOmittedLinesMarker(lines.length, true)}
`.length;
  const usableForSplit = Math.max(0, limit - maxSepLen);
  const headBudget = Math.floor(usableForSplit * 0.28);
  const firstPosInCandidates = candidateIndices.indexOf(firstErrorLineIdx);
  const headIndices = [];
  if (headBudget >= 24 && firstPosInCandidates !== -1) {
    const prevIdx = firstErrorLineIdx - 1;
    const leadIfPrev = prevIdx > 0 ? formatOmittedLinesMarker(prevIdx, true).length + 1 : 0;
    const prevLine = prevIdx >= 0 ? lines[prevIdx] : "";
    const firstLine = lines[firstErrorLineIdx];
    if (prevIdx >= 0 && prevLine.length <= Math.floor(headBudget * 0.35) && leadIfPrev + prevLine.length + 1 + firstLine.length <= headBudget) {
      headIndices.push(prevIdx);
    }
    for (let pos = firstPosInCandidates; pos < candidateIndices.length; pos++) {
      const idx = candidateIndices[pos];
      if (headIndices.length > 0 && idx > headIndices[headIndices.length - 1] + 1) {
        break;
      }
      const trial = [...headIndices, idx];
      const rendered = renderSelectedIndices(lines, trial, true, true);
      if (rendered.length <= headBudget) {
        headIndices.push(idx);
      } else {
        break;
      }
    }
  }
  if (headIndices.length === 0) {
    const remainingCandidates2 = candidateIndices.filter((idx) => idx > firstErrorLineIdx);
    const minHeadReserve = Math.max(40, headBudget);
    const maxTailBudget = Math.max(0, limit - minHeadReserve - maxSepLen);
    const tailPacked2 = packTailIndices(
      lines,
      remainingCandidates2,
      maxTailBudget,
      false,
      true
    );
    if (tailPacked2.indices.length > 0) {
      const omitted = tailPacked2.indices[0] - firstErrorLineIdx - 1;
      const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
      const availForFirst = limit - tailPacked2.text.length - sep.length;
      if (availForFirst >= 24) {
        const firstRendered = compactSingleOversizedErrorLine(
          lines[firstErrorLineIdx],
          firstErrorLineIdx,
          availForFirst
        );
        const combinedResult = `${firstRendered}${sep}${tailPacked2.text}`;
        return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
      }
    }
    if (remainingCandidates2.length > 0) {
      const lastIdx = remainingCandidates2[remainingCandidates2.length - 1];
      const omitted = lastIdx - firstErrorLineIdx - 1;
      const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n... [truncated: folded middle] ...\n";
      const avail = limit - sep.length;
      if (avail >= 24) {
        const headShare = Math.max(10, Math.floor(avail * 0.28));
        const tailShare = Math.max(14, avail - headShare);
        const headPart = `${sliceSafeChars(lines[firstErrorLineIdx], Math.max(1, headShare - 3))}...`;
        const tailPart = `...${sliceSafeCharsTail(lines[lastIdx], Math.max(1, tailShare - 3))}`;
        const combinedResult = `${headPart}${sep}${tailPart}`;
        return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
      }
    }
    if (tailOnly.text) return tailOnly.text;
    return compactSingleOversizedErrorLine(
      lines[firstErrorLineIdx],
      firstErrorLineIdx,
      limit
    );
  }
  const headText = renderSelectedIndices(lines, headIndices, true, true);
  const headLastIdx = headIndices[headIndices.length - 1];
  const remainingCandidates = candidateIndices.filter((idx) => idx > headLastIdx);
  const tailBudget = Math.max(0, limit - headText.length - maxSepLen);
  const tailPacked = packTailIndices(
    lines,
    remainingCandidates,
    tailBudget,
    false,
    true
  );
  if (tailPacked.indices.length > 0) {
    const omitted = tailPacked.indices[0] - headLastIdx - 1;
    const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
    const combinedResult = `${headText}${sep}${tailPacked.text}`;
    return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
  }
  if (remainingCandidates.length > 0 && tailBudget > 6) {
    const lastIdx = remainingCandidates[remainingCandidates.length - 1];
    const omitted = lastIdx - headLastIdx - 1;
    const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
    const availTail = limit - headText.length - sep.length;
    if (availTail > 3) {
      const tailSlice = `...${sliceSafeCharsTail(lines[lastIdx], availTail - 3)}`;
      const combinedResult = `${headText}${sep}${tailSlice}`;
      return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
    }
  }
  return headText.length <= limit ? headText : sliceSafeChars(headText, limit);
}
function describeFatalExitCode(exitCode) {
  switch (exitCode) {
    case 137:
      return "exit 137 / SIGKILL - possible OOM";
    case 139:
      return "exit 139 / SIGSEGV - segmentation fault";
    case 134:
      return "exit 134 / SIGABRT - process aborted";
    case 3221225477:
    case -1073741819:
      return "exit 0xC0000005 / STATUS_ACCESS_VIOLATION";
    case 3221225725:
    case -1073741571:
      return "exit 0xC00000FD / STATUS_STACK_OVERFLOW";
    case 3221226505:
    case -1073740791:
      return "exit 0xC0000409 / STATUS_STACK_BUFFER_OVERRUN";
    default:
      return null;
  }
}
function formatExitFailureLabel(exitCode, signal) {
  if (signal) {
    switch (signal) {
      case "SIGKILL":
        return "SIGKILL - possible OOM";
      case "SIGSEGV":
        return "SIGSEGV - segmentation fault";
      case "SIGABRT":
        return "SIGABRT - process aborted";
      case "SIGTERM":
        return "SIGTERM";
      default:
        return String(signal);
    }
  }
  const fatalExit = describeFatalExitCode(exitCode);
  if (fatalExit) return fatalExit;
  return `exit ${exitCode ?? "err"}`;
}
function isInvocationBannerLine(inner) {
  return INVOCATION_BANNER_LINE_PATTERN.test(inner);
}
function isIndividualTestCaseLine(inner) {
  if (INDIVIDUAL_TEST_LINE_PATTERN.test(inner)) return true;
  if (SOURCE_FILE_PROGRESS_PATTERN.test(inner)) return true;
  if (PYTEST_VERBOSE_PASS_PATTERN.test(inner)) return true;
  if (CHECKMARK_TEST_FILE_LINE_PATTERN.test(inner)) return true;
  if (/^[✓✔]\s+/.test(inner)) {
    return !CHECKMARK_SUMMARY_ALLOW_PATTERN.test(inner);
  }
  return false;
}
function formatNodeTestSummaryFields(fields) {
  const parts = [];
  for (const key of ["tests", "pass", "fail"]) {
    const val = fields.get(key);
    if (val !== void 0) parts.push(`${key} ${val}`);
  }
  for (const key of ["skipped", "cancelled", "todo"]) {
    const val = fields.get(key);
    if (val !== void 0 && val !== "0") {
      parts.push(`${key} ${val}`);
    }
  }
  return parts.join(" | ");
}
function collapseNodeTestSummaryBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const { prefix, inner } = stripMonorepoPrefix(line);
    const firstMatch = NODE_TEST_SUMMARY_LINE_PATTERN.exec(inner);
    if (!firstMatch) {
      out.push({ text: line, isNodeTestSummary: false });
      i++;
      continue;
    }
    const blockStart = i;
    const fields = /* @__PURE__ */ new Map();
    while (i < lines.length) {
      const cur = lines[i];
      const curSplit = stripMonorepoPrefix(cur);
      if (curSplit.prefix !== prefix) break;
      const m = NODE_TEST_SUMMARY_LINE_PATTERN.exec(curSplit.inner);
      if (!m) break;
      const key = m[1];
      if (fields.has(key)) break;
      fields.set(key, m[2].trim());
      i++;
    }
    if (fields.has("tests") && (fields.has("pass") || fields.has("fail"))) {
      const formatted = formatNodeTestSummaryFields(fields);
      out.push({
        text: prefix ? `${prefix}${formatted}` : formatted,
        isNodeTestSummary: true
      });
    } else {
      for (let j = blockStart; j < i; j++) {
        out.push({ text: lines[j], isNodeTestSummary: false });
      }
    }
  }
  return out;
}
function cleanPassSummaryLine(inner) {
  let start = 0;
  while (start < inner.length && inner.charCodeAt(start) === 61) start++;
  let end = inner.length;
  while (end > start && inner.charCodeAt(end - 1) === 61) end--;
  if (start < 3) start = 0;
  if (inner.length - end < 3) end = inner.length;
  const trimmed = inner.slice(start, end).trim();
  return trimmed || inner;
}
function summarizePassingOutput(combined) {
  const lines = combined.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { kind: "pass-empty", bodyText: "OK" };
  }
  const nonBannerLines = lines.filter(
    (l) => !isInvocationBannerLine(stripMonorepoPrefix(l).inner)
  );
  if (nonBannerLines.length === 0) {
    const picked2 = lines.length <= 2 ? lines : [lines[lines.length - 1]];
    return { kind: "pass-summary", bodyText: picked2.join(" | ") };
  }
  const candidates = collapseNodeTestSummaryBlocks(nonBannerLines);
  const summaryEntries = candidates.filter((c) => {
    if (c.isNodeTestSummary) return true;
    const { inner } = stripMonorepoPrefix(c.text);
    return !TIMING_BREAKDOWN_LINE_PATTERN.test(inner) && !isIndividualTestCaseLine(inner) && SUMMARY_LINE_PATTERN.test(inner);
  });
  if (summaryEntries.length > 0) {
    const last = summaryEntries[summaryEntries.length - 1];
    if (last.isNodeTestSummary) {
      const prev = summaryEntries.length >= 2 ? summaryEntries[summaryEntries.length - 2] : null;
      const picked3 = prev && prev.isNodeTestSummary ? [prev.text, last.text] : [last.text];
      return { kind: "pass-summary", bodyText: picked3.join(" | ") };
    }
    const picked2 = summaryEntries.slice(-2).map((entry) => {
      const { prefix, inner } = stripMonorepoPrefix(entry.text);
      const cleaned = cleanPassSummaryLine(inner);
      return prefix ? `${prefix}${cleaned}` : cleaned;
    });
    return { kind: "pass-summary", bodyText: picked2.join(" | ") };
  }
  const fallbackLines = candidates.map((c) => c.text);
  const picked = fallbackLines.length <= 2 ? fallbackLines : [fallbackLines[fallbackLines.length - 1]];
  return { kind: "pass-summary", bodyText: picked.join(" | ") };
}
function prepareCompactCommandOutput(params) {
  const out = normalizeTerminalOutput(params.stdout);
  const err = normalizeTerminalOutput(params.stderr);
  const combined = [out, err].filter(Boolean).join("\n");
  const rawChars = combined.length;
  const rawLines = combined ? combined.split("\n").length : 0;
  if (params.error) {
    return {
      kind: "error",
      bodyText: `spawn error: ${params.error}`,
      normalizedCombined: combined,
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (params.timedOut) {
    const tail = getTailLines(combined, 20);
    return {
      kind: "timeout",
      bodyText: tail ? `TIMED OUT
${tail}` : "TIMED OUT (no output)",
      normalizedCombined: combined,
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (params.exitCode === 0) {
    if (!combined) {
      return {
        kind: "pass-empty",
        bodyText: "OK",
        normalizedCombined: "",
        collapsedLines: 0,
        rawLines: 0,
        rawChars: 0
      };
    }
    const summarized = summarizePassingOutput(combined);
    return {
      kind: summarized.kind,
      bodyText: summarized.bodyText,
      normalizedCombined: combined,
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (!combined) {
    const fatalExitLabel = params.signal ? null : describeFatalExitCode(params.exitCode);
    const bodyText = params.signal ? `Terminated by ${formatExitFailureLabel(params.exitCode, params.signal)}` : fatalExitLabel ? `Terminated (${fatalExitLabel})` : `Exited with code ${params.exitCode ?? "unknown"}`;
    return {
      kind: "fail-empty",
      bodyText,
      normalizedCombined: "",
      collapsedLines: 0,
      rawLines: 0,
      rawChars: 0
    };
  }
  const splitLines = combined.split("\n");
  const filteredLines = splitLines.filter((line) => !isFailureNoiseLine(line));
  const cleanedLines = filteredLines.length > 0 ? filteredLines : splitLines;
  const { lines: foldedLines, collapsedLines } = foldGreenBuildPhaseLines(cleanedLines);
  return {
    kind: "fail-lines",
    bodyText: foldedLines.join("\n"),
    normalizedCombined: combined,
    foldedLines,
    collapsedLines,
    rawLines,
    rawChars
  };
}
function renderPreparedCompactCommandOutput(prepared, maxChars) {
  if (prepared.kind === "error" || prepared.kind === "fail-empty") {
    const text2 = truncateWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.kind === "timeout") {
    const text2 = truncateHeadTailWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText || prepared.rawLines > 20,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.kind === "pass-empty") {
    const text2 = truncateWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText,
      rawLines: 0,
      rawChars: 0
    };
  }
  if (prepared.kind === "pass-summary") {
    const cap = Math.min(maxChars, 320);
    if (prepared.bodyText.length <= cap) {
      return {
        text: prepared.bodyText,
        collapsedLines: 0,
        truncated: false,
        rawLines: prepared.rawLines,
        rawChars: prepared.rawChars
      };
    }
    const text2 = cap <= 3 ? sliceSafeChars(prepared.bodyText, cap) : `${sliceSafeChars(prepared.bodyText, cap - 3)}...`;
    return {
      text: text2,
      collapsedLines: 0,
      truncated: true,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.bodyText.length <= maxChars) {
    return {
      text: prepared.bodyText,
      collapsedLines: prepared.collapsedLines,
      truncated: false,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  const text = compactLongFailureLines(prepared.foldedLines ?? [], maxChars);
  return {
    text,
    collapsedLines: prepared.collapsedLines,
    truncated: true,
    rawLines: prepared.rawLines,
    rawChars: prepared.rawChars
  };
}
function getTailLines(text, count) {
  if (!text) return "";
  const lines = text.split("\n");
  return lines.slice(-count).join("\n");
}
var ANSI_REGEX, LINE_ERASE_CSI_RE, LEADING_CLEAR_TO_EOL_RE, PS_CLIXML_OPEN_RE, DEFAULT_INLINE_MAX_BYTES, ZERO_INDEXED_ENTITY_RE, BENIGN_ZERO_COUNT_LEADING_RE, BENIGN_ZERO_COUNT_TRAILING_RE, ERROR_LINE_PATTERN, ROOT_CAUSE_HEADER_PATTERN, PYTEST_ROOT_CAUSE_LINE_PATTERN, FOLD_DANGER_TOKEN_PATTERN, JSON_INFO_LOG_PATTERNS, ALWAYS_NOISE_LINE_PATTERNS, INVOCATION_BANNER_LINE_PATTERN, INDIVIDUAL_TEST_LINE_PATTERN, CHECKMARK_TEST_FILE_LINE_PATTERN, CHECKMARK_SUMMARY_ALLOW_PATTERN, TIMING_BREAKDOWN_LINE_PATTERN, SOURCE_FILE_PROGRESS_PATTERN, NODE_TEST_SUMMARY_LINE_PATTERN, SUMMARY_LINE_PATTERN, MONOREPO_PREFIX_PATTERN, PYTEST_VERBOSE_PASS_PATTERN, PYTEST_DOT_PASS_PATTERN, GREEN_BUILD_OR_PASS_PATTERNS, UNAMBIGUOUS_TEST_PASS_PATTERNS, MIN_FOLD_RUN_LINES, PROTECTED_TAIL_LINES;
var init_output_filter = __esm({
  "src/utils/output-filter.ts"() {
    "use strict";
    ANSI_REGEX = // eslint-disable-next-line no-control-regex
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[ -/]+[0-~]|[@-Z\\-_])/g;
    LINE_ERASE_CSI_RE = /\x1B\[(?:2K|0?K)/;
    LEADING_CLEAR_TO_EOL_RE = /^(?:\x1B(?:\[(?:[0-9;]*m|[01]?G|\?[0-9;]*[hl])|[ -/]+[0-~]))*(?:\x1B\[0?K)+/;
    PS_CLIXML_OPEN_RE = /(?:#<\s*CLIXML[ \t]*\r?\n)?<Objs\b[^>]*>/gi;
    DEFAULT_INLINE_MAX_BYTES = 8800;
    ZERO_INDEXED_ENTITY_RE = /\b(?:worker|task|step|job|shard|rank|stage|attempt|node|process|test|check|thread|agent|container|pod|case|suite|phase|index|slot|cpu|gpu|core|port|channel|client|server|host|peer)(?:\s+#?|-)\s*$/i;
    BENIGN_ZERO_COUNT_LEADING_RE = /\b(?:0|no)\s+(?:errors?|warnings?|fail(?:ed|ures?|ing)?)(?:\(s\))?(?=$|[\s,;.)\]|])/gi;
    BENIGN_ZERO_COUNT_TRAILING_RE = /\b(?:errors|error\(s\)|warnings|warning\(s\)|failures|failure\(s\)|failed|failing)\s*(?:(?::|=)\s*0(?=$|\s*(?:$|[,;)\]|]|\.(?!\d)|(?:\b(?:skipped|warnings?|errors?|failures?|total|ignored|pending)\b)))|\(\s*0\s*\))/gi;
    ERROR_LINE_PATTERN = /(?:(?:^|(?<![\w./\\-]))(?:err!|(?:errors?|fail(?:ed|ing|ure|ures)?|exception|traceback|panic|fatal|assertion|syntaxerror|typeerror|referenceerror|zoderror|validationerror|ts\d{4}|e\d{4}|cannot find|(?:command|module)\s+not found|not found:|404\s+not found|unexpected|cannot\s+(?:read|set|destructure)\b[^\n]{0,50}\bof\s+undefined|undefined\s+(?:is\s+not\s+(?:a|an|iterable\b)|reference|symbol)))(?![\w/\\-]|\.\w)|:\s+not found\s*$|^\s*(?:not ok\b|[✖✕✘✗×]\s+\S|●\s+(?!Console\s*$|\((?:SSG|Static|Dynamic|ISR)\)(?:\s|$))\S)|caused by:|application failed to start|compilation error|<<<\s*(?:failure|error)|找不到符号|符号:|位置:)/i;
    ROOT_CAUSE_HEADER_PATTERN = /(?:^\s*(?:description|action):|caused by:|application failed to start|⎯\s*failed tests|compilation error|^={3,}\s*(?:FAILURES|ERRORS)\s*={3,}\s*$)/i;
    PYTEST_ROOT_CAUSE_LINE_PATTERN = /^E\s{2,}(?:assert\b|(?:[A-Za-z_][\w.]*)?(?:Error|Exception)(?:Group)?\b)/;
    FOLD_DANGER_TOKEN_PATTERN = /(?:\berr!|\b(?:errors?|fail(?:ed|ing|ure|ures)?|warns?|warnings?|exceptions?|tracebacks?|panics?|fatals?|assertions?|syntaxerror|typeerror|referenceerror|zoderror|validationerror|ts\d{4}|e\d{4}|cannot find|not found|unexpected|undefined|compilation error|killed|sigkill|sigsegv|sigabrt|oom|out of memory|timed out|timeout|refused|denied|permission|unhandled|mismatched|mismatch)\b|\bexit\s+(?:status|code)\s+[1-9]\d*\b|caused by:|application failed to start|<<<\s*(?:failure|error)|[✖✕✘✗×]\s+|找不到符号|符号:|位置:|错误|失败|异常|警告)/i;
    JSON_INFO_LOG_PATTERNS = [
      /^\s*\{.*"level"\s*:\s*(?:10|20|30)\b/,
      /^\s*\{.*"level"\s*:\s*"(?:trace|debug|info)"/i
    ];
    ALWAYS_NOISE_LINE_PATTERNS = [
      /^\[ERROR\]\s*(?:To see the full stack trace|Re-run Maven using the -X|For more information about the errors|\[Help \d+\]|->\s*\[Help \d+\])/i,
      /^\(node:\d+\)\s*ExperimentalWarning:/,
      /^\(Use `node --trace-warnings/
    ];
    INVOCATION_BANNER_LINE_PATTERN = /^(?:>\s+\S|\$\s+\S|yarn run v\d|(?:@[\w.-]+\/)?[\w./-]+\s+[A-Za-z][\w.-]*\$\s+\S|•\s+(?:Packages in scope:|Running\s+\S))/i;
    INDIVIDUAL_TEST_LINE_PATTERN = /^(?:test\s+\S+\s+\.\.\.\s+ok\b|---\s+PASS:\s+\S|ok\s+\d+\s+-\s+\S|PASS\s+\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|vue|svelte)\b|running\s+\d+\s+tests?$|Ran all test suites\.?$)/i;
    CHECKMARK_TEST_FILE_LINE_PATTERN = /^[✓✔]\s+(?:\|[^|\r\n]+\|\s+)?\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt)(?:\s|$)/i;
    CHECKMARK_SUMMARY_ALLOW_PATTERN = /^[✓✔]\s+(?:built(?:\s|$)|build\s+(?:success(?:ful)?|succeeded|completed|finished|passed)\b|compiled\b|bundle\s+created\b|done\s+in\b|finished\b|(?:passed|succeeded|successful)(?:\s+in\s+\d|$|[.!])|all\s+(?:passed|succeeded|successful|ok|done|\d+\s+(?:tests?|specs?|suites?|checks?|files?|builds?|packages?|tasks?)|(?:tests?|specs?|suites?|checks?|files?|builds?|packages?|tasks?))\b|(?:0|no)\s+(?:warnings?|errors?|failures?|failed|issues?)\b|\d+\s+(?:tests?|specs?|suites?|files?|modules?|checks?|tasks?|packages?|passing|passed|warnings?|errors?)\b|(?:tests?|test\s+(?:files?|suites?)|specs?|suites?|checks?|tasks?|lint(?:ing)?|typecheck(?:ing)?|types?|format(?:ting)?|validation|verify|verification)(?:\s+(?:passed|succeeded|successful|completed|ok)\b|:))/i;
    TIMING_BREAKDOWN_LINE_PATTERN = /^Duration[\s:]+\d/i;
    SOURCE_FILE_PROGRESS_PATTERN = /^\S+\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|kt)\s/;
    NODE_TEST_SUMMARY_LINE_PATTERN = /^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo|files|duration_ms)\s+(\S.*)$/;
    SUMMARY_LINE_PATTERN = /(?:^(?:\[INFO\]\s*)?(?:ok(?:\s+\S|$)|(?:[✓✔]\s*)?(?:built\b|build success(?:ful)?\b))|\b(?:passed|passing|succeeded|successful|compiled|done in|finished|built in)\b|\b(?:0|no)\s+(?:warnings?|errors?|failures?|failed)\b|\b\d+\s+(?:warnings?|errors?|tests?|specs?|suites?|pass|fail|skipped)\b|\b(?:warnings?|errors?|tests?|specs?|suites?|pass|fail|skipped)[\s:=]+\d+(?![\d.]|\s{0,2}(?:ms|s)\b))/i;
    MONOREPO_PREFIX_PATTERN = /^(?:(?:@[\w.-]+\/)?[A-Za-z0-9.][\w./-]*(?::[A-Za-z][\w.-]*){1,3}|(?:@[\w.-]+\/[\w./-]+|[A-Za-z0-9.][\w.-]*\/[\w./-]+|\.)\s+[A-Za-z][\w.-]*):\s+/;
    PYTEST_VERBOSE_PASS_PATTERN = /^(?:[A-Za-z]:)?[^\s:]+\.py::[^\s\[]+(?:\[(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\])+\])?\s+PASSED(?:\s+\[\s*\d+%\])?$/;
    PYTEST_DOT_PASS_PATTERN = /^\S+\.py\s+\.+(?:\s+\[\s*\d+%\])?$/;
    GREEN_BUILD_OR_PASS_PATTERNS = [
      // Vite / Rollup / esbuild / Webpack / bundler banners & asset size lines
      /^(?:vite|rollup|esbuild|webpack|rspack|parcel|tsup|rolldown)\s+v?\d[\w.-]*\b/i,
      /^transforming(?:\.\.\.|\s*\(\d+\).*|\s+\d+\s+modules?)?$/i,
      /^(?:[✓✔]\s*)?\d+\s+modules?\s+transformed\.?$/i,
      /^(?:rendering chunks|computing (?:gzip|brotli) size|building (?:for |SSR )?production|bundling|minifying|emitting assets)(?:\.{0,3})$/i,
      /^(?:\.\.?\/)?(?:dist|build|out|\.next|\.output|public|assets|lib)\/\S+\s+\d+(?:\.\d+)?\s*(?:B|kB|KB|MB|GB|KiB|MiB|bytes)\b/i,
      /^\S+\.(?:m?js|cjs|css|html|svg|png|woff2?|json|map|wasm)\s+\d+(?:\.\d+)?\s*(?:B|kB|KB|MB|GB|KiB|MiB)(?:\s+[│|]\s*(?:gzip|brotli|map):|\s*$)/i,
      /^(?:[✓✔⚡]\s*)?built\b.*(?:\bin\s{1,4}\d+(?:\.\d+)?\s{0,4}(?:ms|s|m)\b|\(\s{0,4}\d+(?:\.\d+)?\s{0,4}(?:B|KB|kB|MB|GB|KiB|MiB)\s{0,4}\))/i,
      /^(?:[✓✔⚡]\s*)?(?:done in\s+\d+(?:\.\d+)?\s*(?:ms|s|m)\.?|build (?:succeeded|completed|finished)\b|compiled successfully\b|bundle created\b)/i,
      /^(?:asset|chunk|orphan modules|runtime modules|cacheable modules)\s+\S.*\b(?:bytes|KiB|MiB|kB|KB|MB|modules?)\b/i,
      // npm / pnpm / yarn / turbo script & workspace banners
      /^>\s+(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+(?:\s|$)/,
      /^>\s+(?:vite|tsc|esbuild|rollup|webpack|rspack|tsup|unbuild|next|nuxt|astro|svelte-kit|vitest|jest|mocha|pnpm|npm|yarn|turbo|nx|node|tsx)\b/,
      /^(?:@[\w.-]+\/)?[\w./-]+\s+[A-Za-z][\w.-]*\$\s+\S/,
      /^Scope:\s+\d+\s+of\s+\d+\s+workspace projects\b/i,
      /^Tasks:\s+\d+\s+successful\b/i,
      /^Cached:\s+\d+\s+cached\b/i,
      /^cache hit,\s+replaying logs\b/i,
      /^Time:\s+\d+(?:\.\d+)?\s*(?:ms|s|m)\b/i,
      /^(?:yarn run v\d|•\s+Packages in scope:|•\s+Running\s+\S+\s+in\s+\d+\s+packages)/i,
      // Test pass lines (Vitest / Jest / Mocha / Node / Go / Cargo / TAP / pytest)
      /^[✓✔]\s+\S/,
      /^PASS\s+\S/,
      /^(?:---\s+PASS:\s*|===\s+(?:RUN|PAUSE|CONT)\s+)\S/,
      /^ok\t\S/,
      /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/i,
      /^ok\s+\d+\s+-\s+\S/,
      /^test\s+\S+\s+\.\.\.\s+ok\b/,
      /^running\s+\d+\s+tests?$/i,
      PYTEST_VERBOSE_PASS_PATTERN,
      PYTEST_DOT_PASS_PATTERN,
      /^(?:Test Files|Tests|Suites|Snapshots|Start at|Duration|test result:\s{0,4}ok\.)\s.*(?:\bpassed\b|\btotal\b|\b\d+(?:\.\d+)?(?:ms|s)\b|\bok\.)/i,
      // Rust / Go / Gradle / Maven progress (strictly scoped [INFO] whitelist)
      /^(?:Compiling|Checking|Downloading|Downloaded|Updating|Fresh|Locking|Packaging|Documenting|Finished)\s+\S/,
      /^go:\s+downloading\s+\S/,
      /^>\s+Task\s+:[\w:.-]+\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)\s*$/,
      /^\[INFO\]\s*(?:---\s+\S|Building\s+\S|Compiling\s+\S|Changes detected|Nothing to compile|Copying\s+\d+|Using\s+'[^']+'\s+encoding|Downloading\b|Downloaded\b|Installing\s+\S|Packaging\s+\S|Tests run:\s*\d+,\s*Failures:\s*0,\s*Errors:\s*0\b|Results:|Running\s+\S|Reactor Summary|BUILD SUCCESS|Total time:|Finished at:|-+\s*$|$)/i
    ];
    UNAMBIGUOUS_TEST_PASS_PATTERNS = [
      /^[✓✔]\s+(?!built\b|done\b|\d+\s+modules?\s+transformed\b)\S/,
      /^---\s+PASS:\s+\S/,
      /^ok\s+\d+\s+-\s+\S/,
      /^ok\t\S/,
      /^test\s+\S+\s+\.\.\.\s+ok\s*$/,
      /^PASS\s+\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|vue|svelte)\b/,
      PYTEST_VERBOSE_PASS_PATTERN,
      PYTEST_DOT_PASS_PATTERN
    ];
    MIN_FOLD_RUN_LINES = 4;
    PROTECTED_TAIL_LINES = 15;
  }
});

// src/utils/arg-validation.ts
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function describeValueType(value) {
  if (value === null) return "null";
  if (value === void 0) return "undefined";
  if (Array.isArray(value)) return `array (len=${value.length})`;
  if (typeof value === "boolean") return `boolean (${String(value)})`;
  if (typeof value === "number") return `number (${String(value)})`;
  if (typeof value === "string") return `string (len=${value.length})`;
  return typeof value;
}
function parseMaybeJsonArray(value) {
  if (value === void 0) {
    return { ok: false, kind: "missing", detail: "undefined" };
  }
  if (Array.isArray(value)) {
    return { ok: true, value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return { ok: false, kind: "wrong_type", detail: "empty string" };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      if (parsed === null || typeof parsed === "boolean") {
        return {
          ok: false,
          kind: "corrupted_literal",
          detail: describeValueType(parsed),
          value: parsed
        };
      }
      return {
        ok: false,
        kind: "invalid_json",
        detail: `decoded to ${describeValueType(parsed)} instead of a JSON array`
      };
    } catch (err) {
      return {
        ok: false,
        kind: "invalid_json",
        detail: err instanceof Error ? err.message : String(err)
      };
    }
  }
  return {
    ok: false,
    kind: "wrong_type",
    detail: describeValueType(value)
  };
}
function parseMaybeStringOrJsonArray(value) {
  const parsed = parseMaybeJsonArray(value);
  if (parsed.ok || parsed.kind === "corrupted_literal" || parsed.kind === "missing") {
    return parsed;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return parsed;
    }
    if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith("```") || /[\r\n]/.test(trimmed)) {
      return parsed;
    }
    if (parsed.kind === "invalid_json" && parsed.detail.startsWith("decoded to ")) {
      return parsed;
    }
    return { ok: true, value: [trimmed] };
  }
  return parsed;
}
function withValidationExample(message, exampleJson) {
  return `${message}
Example: ${exampleJson}`;
}
function formatCorruptedArrayError(options) {
  const details = options.items.slice(0, 8).map(
    (item) => `- ${item.label}: received ${describeValueType(item.value)} instead of ${item.expected ?? "an object"}`
  );
  if (options.items.length > 8) {
    details.push(`- ... (+${options.items.length - 8} more corrupted entries)`);
  }
  return [
    `${options.header}: nested argument serialization corruption detected in call_mcp_tool.`,
    ...details,
    "",
    `Hint: untyped call_mcp_tool Arguments can occasionally collapse nested objects/arrays into booleans, null, or an empty array. Do NOT retry the same ${options.toolName} payload \u2014 ${options.fallbackAdvice}`
  ].join("\n");
}
var TOOL_VALIDATION_EXAMPLES;
var init_arg_validation = __esm({
  "src/utils/arg-validation.ts"() {
    "use strict";
    TOOL_VALIDATION_EXAMPLES = {
      batch_search: '{"queries":[{"type":"text","pattern":"foo","path":"src"}]}',
      apply_edits: '{"edits":[{"path":"src/app.ts","hunks":[{"target":"old","replacement":"new"}]}]}',
      read_slices: '{"outlines":["src/app.ts"],"lineRanges":["src/app.ts:1-60"]}',
      read_slices_line_range: '{"lineRanges":["src/app.ts:1-60"]}',
      quick_outline: '{"paths":["src/app.ts"]}',
      run_checks: '{"commands":[{"name":"test","command":"npm test"}]}'
    };
  }
});

// src/utils/fs-utils.ts
import { promises as fs3 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
function expandHome(inputPath) {
  if (inputPath === "~") return os3.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path3.join(os3.homedir(), inputPath.slice(2));
  }
  return inputPath;
}
function resolvePath(inputPath, baseDir) {
  const expanded = expandHome(inputPath.trim());
  const root = baseDir ? path3.resolve(expandHome(baseDir)) : process.cwd();
  return path3.resolve(root, expanded);
}
function toPosixPath(p) {
  return p.split(path3.sep).join("/");
}
function isLikelyBinary(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}
function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 239 && buf[1] === 187 && buf[2] === 191;
}
function detectUtf16Bom(buf) {
  if (buf.length < 2) return null;
  if (buf[0] === 255 && buf[1] === 254) {
    if (buf.length >= 4 && buf[2] === 0 && buf[3] === 0) {
      return null;
    }
    return "UTF-16 LE";
  }
  if (buf[0] === 254 && buf[1] === 255) {
    return "UTF-16 BE";
  }
  return null;
}
function decodeUtf16Payload(payload, bom, filePath) {
  if (payload.length % 2 !== 0) {
    throw new Error(`Malformed UTF-16 file cannot be read as text: ${filePath} [${bom}]`);
  }
  const le = bom === "UTF-16 LE" ? payload : Buffer.from(payload).swap16();
  const text = le.toString("utf16le");
  if (text.includes("\0")) {
    throw new Error(`Binary file cannot be read as text: ${filePath}`);
  }
  if (LONE_SURROGATE_RE.test(text)) {
    throw new Error(`Malformed UTF-16 file cannot be read as text: ${filePath} [${bom}]`);
  }
  return text;
}
async function readTextFile(filePath, maxBytes = 10 * 1024 * 1024, options = {}) {
  const stat = await fs3.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `File exceeds maximum size (${stat.size} bytes > ${maxBytes} bytes): ${filePath}`
    );
  }
  const buf = await fs3.readFile(filePath);
  const utf16Bom = detectUtf16Bom(buf);
  if (utf16Bom && !options.decodeUtf16) {
    throw new Error(
      `UTF-16 encoded file is not supported (convert to UTF-8 first): ${filePath} [${utf16Bom}]`
    );
  }
  if (!utf16Bom && isLikelyBinary(buf)) {
    throw new Error(`Binary file cannot be read as text: ${filePath}`);
  }
  const hasBom = !utf16Bom && hasUtf8Bom(buf);
  const rawContent = utf16Bom ? decodeUtf16Payload(buf.subarray(2), utf16Bom, filePath) : (hasBom ? buf.subarray(3) : buf).toString("utf8");
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < rawContent.length; i++) {
    if (rawContent[i] === "\n") {
      if (i > 0 && rawContent[i - 1] === "\r") crlfCount++;
      else lfOnlyCount++;
    }
  }
  const eol = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const mixedEol = crlfCount > 0 && lfOnlyCount > 0;
  return {
    content: rawContent,
    rawContent,
    eol,
    mixedEol,
    hasBom,
    size: stat.size,
    mode: stat.mode & 4095,
    rawBuffer: buf
  };
}
function globToRegExp(pattern) {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/");
  const re = `^${compileGlobBody(normalized)}$`;
  try {
    return new RegExp(re);
  } catch (err) {
    throw new Error(
      `Invalid glob pattern '${pattern}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
function compileGlobBody(normalized) {
  let re = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "[") {
      const close = findClosingBracket(normalized, i);
      if (close === -1) {
        re += "\\[";
        i += 1;
      } else {
        let inner = normalized.slice(i + 1, close);
        const negated = inner.startsWith("!") || inner.startsWith("^");
        if (negated) inner = inner.slice(1);
        inner = inner.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
        re += negated ? `(?!/)[${"^"}${inner}]` : `[${inner}]`;
        i = close + 1;
      }
    } else if (ch === "{") {
      const close = findMatchingBrace(normalized, i);
      if (close === -1) {
        re += "\\{";
        i += 1;
      } else {
        const parts = splitBraceAlternatives(normalized.slice(i + 1, close));
        const sub = parts.map((part) => compileGlobBody(part.replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/"))).join("|");
        re += `(?:${sub})`;
        i = close + 1;
      }
    } else if (".+^$()|\\".includes(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  return re;
}
function findClosingBracket(str, openIdx) {
  let i = openIdx + 1;
  if (i < str.length && (str[i] === "!" || str[i] === "^")) i++;
  if (i < str.length && str[i] === "]") i++;
  for (; i < str.length; i++) {
    if (str[i] === "]") return i;
  }
  return -1;
}
function findMatchingBrace(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "[") {
      const close = findClosingBracket(str, i);
      if (close !== -1) {
        i = close;
        continue;
      }
    }
    if (str[i] === "{") depth++;
    else if (str[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
function splitBraceAlternatives(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "[") {
      const close = findClosingBracket(inner, i);
      if (close !== -1) {
        i = close;
        continue;
      }
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}
async function walkFiles(rootDir, options = {}) {
  const maxFiles = Math.max(0, Math.trunc(options.maxFiles ?? 5e3));
  const maxDepth = options.maxDepth ?? 32;
  const includeHidden = options.includeHidden ?? false;
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const onlyDirs = options.onlyDirs ?? false;
  const includeDirs = onlyDirs || (options.includeDirs ?? false);
  const fileFilter = options.fileFilter;
  const dirFilter = options.dirFilter;
  const dirEntryFilter = options.dirEntryFilter;
  const dirDescendFilter = options.dirDescendFilter;
  const shouldStop = options.shouldStop;
  const timeoutMs = options.timeoutMs !== void 0 && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.max(1, Math.trunc(options.timeoutMs)) : null;
  const deadline = timeoutMs !== null ? Date.now() + timeoutMs : null;
  const maxDirs = options.maxDirs !== void 0 && Number.isFinite(options.maxDirs) && options.maxDirs > 0 ? Math.max(1, Math.trunc(options.maxDirs)) : null;
  const files = [];
  let truncated = false;
  let filesTruncated = false;
  let timedOut = false;
  let dirsTruncated = false;
  let visitedDirs = 0;
  const MAX_CONCURRENT_READDIRS = 16;
  const DEFAULT_BATCH_SIZE = 8;
  let activeReaddirs = 0;
  const waitQueue = [];
  const drainWaiters = () => {
    while (waitQueue.length > 0) {
      waitQueue.shift()();
    }
  };
  const markTruncated = () => {
    if (truncated) return;
    truncated = true;
    drainWaiters();
  };
  const canStartRead = () => {
    if (truncated) return false;
    if (shouldStop?.()) {
      markTruncated();
      return false;
    }
    if (deadline !== null && Date.now() >= deadline) {
      timedOut = true;
      markTruncated();
      return false;
    }
    return true;
  };
  const stoppedStatus = () => {
    if (filesTruncated) return "stopped";
    if (timedOut) return "timed_out";
    if (dirsTruncated) return "dirs_limit";
    return "stopped";
  };
  const computeBatchSize = () => {
    if (maxDirs === null) return DEFAULT_BATCH_SIZE;
    const remaining = maxDirs - visitedDirs - waitQueue.length;
    return Math.min(
      DEFAULT_BATCH_SIZE,
      Math.max(1, Math.floor(remaining / DEFAULT_BATCH_SIZE))
    );
  };
  const timeoutTimer = timeoutMs !== null ? setTimeout(() => {
    if (!truncated) {
      timedOut = true;
      markTruncated();
    }
  }, timeoutMs) : null;
  timeoutTimer?.unref();
  const readDirBounded = async (dir) => {
    if (!canStartRead()) return { status: stoppedStatus() };
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      return { status: "dirs_limit" };
    }
    while (activeReaddirs >= MAX_CONCURRENT_READDIRS) {
      await new Promise((resolve) => waitQueue.push(resolve));
      if (!canStartRead()) return { status: stoppedStatus() };
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        return { status: "dirs_limit" };
      }
    }
    if (!canStartRead()) return { status: stoppedStatus() };
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      return { status: "dirs_limit" };
    }
    visitedDirs++;
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      drainWaiters();
    }
    activeReaddirs++;
    try {
      const entries = await fs3.readdir(dir, { withFileTypes: true });
      return { status: "scanned", entries };
    } catch {
      return { status: "error" };
    } finally {
      activeReaddirs--;
      if (truncated || maxDirs !== null && visitedDirs >= maxDirs) {
        drainWaiters();
      } else {
        const next = waitQueue.shift();
        if (next) next();
      }
    }
  };
  const scanDir = async (dir, relDir) => {
    const readRes = await readDirBounded(dir);
    if (readRes.status !== "scanned") {
      return { status: readRes.status, localFiles: [], subdirs: [] };
    }
    if (filesTruncated || shouldStop?.()) {
      if (shouldStop?.()) markTruncated();
      return { status: "stopped", localFiles: [], subdirs: [] };
    }
    const localFiles = [];
    const subdirs = [];
    let stoppedEarly = false;
    for (const entry of readRes.entries) {
      if (filesTruncated || shouldStop?.()) {
        markTruncated();
        stoppedEarly = true;
        break;
      }
      const name = entry.name;
      if (!includeHidden && name.startsWith(".")) {
        if (!(entry.isDirectory() && name === ".agents")) {
          continue;
        }
      }
      const relPosix = relDir ? `${relDir}/${name}` : name;
      if (entry.isDirectory()) {
        if (ignoreDirs.has(name)) continue;
        if (dirFilter && !dirFilter(relPosix, name)) continue;
        if (includeDirs && (!dirEntryFilter || dirEntryFilter(relPosix, name))) {
          localFiles.push(`${relPosix}/`);
        }
        if (!dirDescendFilter || dirDescendFilter(relPosix, name)) {
          subdirs.push({ abs: path3.join(dir, name), rel: relPosix });
        }
      } else if (entry.isFile() && !onlyDirs) {
        if (fileFilter && !fileFilter(relPosix)) continue;
        localFiles.push(relPosix);
      }
    }
    if (localFiles.length > 1) {
      localFiles.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    }
    if (subdirs.length > 1 && !stoppedEarly) {
      subdirs.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
    }
    return { status: "scanned", localFiles, subdirs: stoppedEarly ? [] : subdirs };
  };
  async function visit(dir, relDir, depth, prefetched) {
    if (depth > maxDepth) return true;
    if (!prefetched) {
      if (!canStartRead()) return false;
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        dirsTruncated = true;
        markTruncated();
        return false;
      }
    }
    const res = await (prefetched ?? scanDir(dir, relDir));
    if (res.status === "dirs_limit") {
      dirsTruncated = true;
      markTruncated();
      return false;
    }
    if (res.status === "timed_out") {
      timedOut = true;
      markTruncated();
      return false;
    }
    if (res.status === "stopped") {
      return false;
    }
    if (res.status === "error") {
      return true;
    }
    for (const relPosix of res.localFiles) {
      if (files.length >= maxFiles) {
        filesTruncated = true;
        markTruncated();
        return false;
      }
      files.push(relPosix);
    }
    if (shouldStop?.()) {
      markTruncated();
      return false;
    }
    if (depth >= maxDepth || res.subdirs.length === 0) return true;
    for (let i = 0; i < res.subdirs.length; ) {
      if (!canStartRead()) return false;
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        dirsTruncated = true;
        markTruncated();
        return false;
      }
      const batchSize = computeBatchSize();
      const slice = res.subdirs.slice(i, i + batchSize);
      i += slice.length;
      const prefetches = slice.map((sub) => scanDir(sub.abs, sub.rel));
      let completedInSlice = 0;
      try {
        for (let j = 0; j < slice.length; j++) {
          if (filesTruncated) return false;
          const completed = await visit(
            slice[j].abs,
            slice[j].rel,
            depth + 1,
            prefetches[j]
          );
          if (!completed) return false;
          completedInSlice = j + 1;
        }
      } catch (err) {
        markTruncated();
        throw err;
      } finally {
        if (completedInSlice < prefetches.length) {
          await Promise.allSettled(prefetches);
        }
      }
    }
    return true;
  }
  try {
    await visit(rootDir, "", 0);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
  return {
    files,
    truncated,
    ...timedOut ? { timedOut: true } : {},
    ...dirsTruncated ? { dirsTruncated: true } : {}
  };
}
var DEFAULT_IGNORE_DIRS, LONE_SURROGATE_RE;
var init_fs_utils = __esm({
  "src/utils/fs-utils.ts"() {
    "use strict";
    DEFAULT_IGNORE_DIRS = /* @__PURE__ */ new Set([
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
    LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  }
});

// src/utils/spill.ts
import crypto from "node:crypto";
import fs4 from "node:fs";
import os4 from "node:os";
import path4 from "node:path";
function getEnvValue(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== void 0) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return void 0;
}
function isSpillEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, "AGY_FAST_SPILL", platform)?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}
function getPrivateHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os4.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function resolveSpillPaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir2 = path4.resolve(customCache);
    const spillDir2 = path4.join(cacheDir2, "spills");
    return { cacheDir: cacheDir2, spillDir: spillDir2, strictDirs: [cacheDir2, spillDir2] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base2 = path4.resolve(geminiHome);
    const cacheParent2 = path4.join(base2, "cache");
    const cacheDir2 = path4.join(cacheParent2, "agy-fast");
    const spillDir2 = path4.join(cacheDir2, "spills");
    return { cacheDir: cacheDir2, spillDir: spillDir2, strictDirs: [base2, cacheParent2, cacheDir2, spillDir2] };
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path4.join(path4.resolve(home), ".gemini");
  const cacheParent = path4.join(base, "cache");
  const cacheDir = path4.join(cacheParent, "agy-fast");
  const spillDir = path4.join(cacheDir, "spills");
  return { cacheDir, spillDir, strictDirs: [cacheParent, cacheDir, spillDir] };
}
function formatSpillByteSize(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}
function formatSpillFooter(filePath, byteLength) {
  return `
... [Full output saved: ${filePath} (${formatSpillByteSize(byteLength)}); inspect with read_file(StartLine, EndLine) or batch_search]`;
}
function capSpillContent(rawContent, maxBytes = SPILL_MAX_FILE_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : SPILL_MAX_FILE_BYTES;
  const originalBytes = Buffer.byteLength(rawContent, "utf8");
  if (originalBytes <= limit) {
    return { payload: rawContent, bytes: originalBytes, originalBytes, capped: false };
  }
  const capNote = `
... [spill capped at 2 MiB; original ${originalBytes} bytes]
`;
  const noteBytes = Buffer.byteLength(capNote, "utf8");
  if (limit <= noteBytes) {
    const sliced2 = sliceUtf8Bytes(rawContent, limit);
    return {
      payload: sliced2,
      bytes: Buffer.byteLength(sliced2, "utf8"),
      originalBytes,
      capped: true
    };
  }
  const sliced = sliceUtf8Bytes(rawContent, limit - noteBytes);
  const payload = `${sliced}${capNote}`;
  return {
    payload,
    bytes: Buffer.byteLength(payload, "utf8"),
    originalBytes,
    capped: true
  };
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform, checkOwner) {
  try {
    const st = fs4.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function ensureSafeSpillDir(paths, platform) {
  const { cacheDir, spillDir, strictDirs } = paths;
  const strictSet = new Set(strictDirs);
  for (const dir of strictDirs) {
    try {
      const st = fs4.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (!isOwnedByCurrentUser(st, platform)) return null;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
    }
  }
  const missing = [];
  let cur = spillDir;
  while (true) {
    try {
      const st = fs4.lstatSync(cur);
      if (strictSet.has(cur)) {
        if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
          return null;
        }
      } else {
        const resolvedStat = fs4.statSync(cur);
        if (!resolvedStat.isDirectory()) return null;
      }
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
      missing.push(cur);
      const parent = path4.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i];
    try {
      fs4.mkdirSync(dir, { mode: 448 });
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") return null;
    }
    if (!verifyRealDir(dir, platform, true)) return null;
    if (platform !== "win32") {
      try {
        fs4.chmodSync(dir, 448);
      } catch {
        return null;
      }
    }
  }
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  if (platform !== "win32") {
    try {
      fs4.chmodSync(spillDir, 448);
    } catch {
      return null;
    }
  }
  try {
    const realCache = fs4.realpathSync(cacheDir);
    const realSpill = fs4.realpathSync(spillDir);
    if (path4.dirname(realSpill) !== realCache || path4.basename(realSpill) !== "spills") {
      return null;
    }
    if (!verifyRealDir(realSpill, platform, true)) return null;
    return realSpill;
  } catch {
    return null;
  }
}
function rotateSpillFiles(spillDir, keepFileName, nowMs = Date.now(), maxFiles = SPILL_MAX_FILES, ttlMs = SPILL_TTL_MS) {
  try {
    const names = fs4.readdirSync(spillDir);
    const cutoffMs = nowMs - ttlMs;
    const survivors = [];
    for (const name of names) {
      if (!SPILL_FILENAME_RE.test(name)) continue;
      const fullPath = path4.join(spillDir, name);
      let st;
      try {
        st = fs4.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (name !== keepFileName && st.mtimeMs < cutoffMs) {
        try {
          fs4.unlinkSync(fullPath);
        } catch {
        }
        continue;
      }
      survivors.push({ name, fullPath, mtimeMs: st.mtimeMs });
    }
    const limit = Math.max(1, Math.trunc(maxFiles));
    if (survivors.length <= limit) return;
    survivors.sort((a, b) => {
      if (a.name === keepFileName && b.name !== keepFileName) return -1;
      if (b.name === keepFileName && a.name !== keepFileName) return 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name > a.name ? 1 : b.name < a.name ? -1 : 0;
    });
    for (let i = limit; i < survivors.length; i++) {
      const target = survivors[i];
      if (target.name === keepFileName) continue;
      try {
        fs4.unlinkSync(target.fullPath);
      } catch {
      }
    }
  } catch {
  }
}
function buildSpillFileName(tool, timestampMs, randomHex) {
  const safeTs = Math.max(0, Math.trunc(timestampMs));
  return `spill-${safeTs}-${tool}-${randomHex}.txt`;
}
function writeExclusiveSpillFile(realSpillDir, tool, timestampMs, initialRandomHex, payload, platform) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const randHex = attempt === 0 ? initialRandomHex : crypto.randomBytes(6).toString("hex");
    const fileName = buildSpillFileName(tool, timestampMs, randHex);
    const realTarget = path4.join(realSpillDir, fileName);
    let fd;
    try {
      fd = fs4.openSync(realTarget, "wx", 384);
      fs4.writeFileSync(fd, payload, "utf8");
      if (platform !== "win32") {
        fs4.fchmodSync(fd, 384);
      }
      fs4.closeSync(fd);
      fd = void 0;
      return fileName;
    } catch (err) {
      const code = err?.code;
      if (fd !== void 0) {
        try {
          fs4.closeSync(fd);
        } catch {
        }
        fd = void 0;
        try {
          fs4.unlinkSync(realTarget);
        } catch {
        }
      }
      if (code === "EEXIST") continue;
      return null;
    } finally {
      if (fd !== void 0) {
        try {
          fs4.closeSync(fd);
        } catch {
        }
      }
    }
  }
  return null;
}
function reserveSpill(options) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!isSpillEnabled(env, platform)) return null;
  const paths = resolveSpillPaths(env, platform);
  if (!paths) return null;
  const capped = capSpillContent(options.rawContent, SPILL_MAX_FILE_BYTES);
  const nowMs = options.nowMs !== void 0 && Number.isFinite(options.nowMs) ? Math.max(0, Math.trunc(options.nowMs)) : Date.now();
  const initialRandomHex = crypto.randomBytes(6).toString("hex");
  const candidateName = buildSpillFileName(options.tool, nowMs, initialRandomHex);
  const candidatePath = path4.join(paths.spillDir, candidateName);
  const candidateFooter = formatSpillFooter(candidatePath, capped.bytes);
  const footerChars = candidateFooter.length;
  const footerBytes = Buffer.byteLength(candidateFooter, "utf8");
  const minBodyChars = Math.max(
    SPILL_HARD_MIN_CONTENT_BYTES,
    options.minBodyChars ?? SPILL_DEFAULT_MIN_BODY_CHARS
  );
  const minBodyBytes = Math.max(
    SPILL_HARD_MIN_CONTENT_BYTES,
    options.minBodyBytes ?? SPILL_DEFAULT_MIN_BODY_BYTES
  );
  const maxFooterShare = options.maxFooterShare ?? SPILL_MAX_FOOTER_SHARE;
  if (options.availableBodyChars - footerChars < minBodyChars || options.availableBodyBytes - footerBytes < minBodyBytes || footerChars > Math.floor(options.totalMaxChars * maxFooterShare) || footerBytes > Math.floor(options.totalMaxBytes * maxFooterShare)) {
    return null;
  }
  let committed = false;
  return {
    footerChars,
    footerBytes,
    commit() {
      if (committed) return null;
      committed = true;
      try {
        const realSpillDir = ensureSafeSpillDir(paths, platform);
        if (!realSpillDir) return null;
        const writtenName = writeExclusiveSpillFile(
          realSpillDir,
          options.tool,
          nowMs,
          initialRandomHex,
          capped.payload,
          platform
        );
        if (!writtenName) return null;
        rotateSpillFiles(realSpillDir, writtenName, nowMs);
        return formatSpillFooter(path4.join(paths.spillDir, writtenName), capped.bytes);
      } catch {
        return null;
      }
    }
  };
}
var SPILL_MAX_FILE_BYTES, SPILL_MAX_FILES, SPILL_TTL_MS, SPILL_DEFAULT_MIN_BODY_CHARS, SPILL_DEFAULT_MIN_BODY_BYTES, SPILL_HARD_MIN_CONTENT_BYTES, SPILL_MAX_FOOTER_SHARE, SPILL_FILENAME_RE, DISABLED_VALUES;
var init_spill = __esm({
  "src/utils/spill.ts"() {
    "use strict";
    init_output_filter();
    SPILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
    SPILL_MAX_FILES = 20;
    SPILL_TTL_MS = 24 * 60 * 60 * 1e3;
    SPILL_DEFAULT_MIN_BODY_CHARS = 400;
    SPILL_DEFAULT_MIN_BODY_BYTES = 400;
    SPILL_HARD_MIN_CONTENT_BYTES = 120;
    SPILL_MAX_FOOTER_SHARE = 0.35;
    SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
    DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
  }
});

// src/tools/apply-edits.ts
import { isUtf8 } from "node:buffer";
import { promises as fs5 } from "node:fs";
import path5 from "node:path";
function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}
function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}
function formatMatchLineRange(lineStarts, offset, length, prefix = "L") {
  const startLine = offsetToLine(lineStarts, offset);
  const endOffset = length > 0 ? offset + length - 1 : offset;
  const endLine = offsetToLine(lineStarts, endOffset);
  return startLine === endLine ? `${prefix}${startLine}` : `${prefix}${startLine}-${prefix}${endLine}`;
}
function getLineWindowOffsets(text, lineStarts, startLine, endLine) {
  if (startLine !== void 0 && (typeof startLine !== "number" || !Number.isFinite(startLine) || startLine < 1)) {
    throw new Error(`Invalid startLine: ${String(startLine)} (must be integer >= 1)`);
  }
  if (endLine !== void 0 && (typeof endLine !== "number" || !Number.isFinite(endLine) || endLine < 1)) {
    throw new Error(`Invalid endLine: ${String(endLine)} (must be integer >= 1)`);
  }
  const totalLines = lineStarts.length;
  const sLine = startLine !== void 0 ? Math.trunc(startLine) : 1;
  const requestedEnd = endLine !== void 0 ? Math.trunc(endLine) : void 0;
  if (requestedEnd !== void 0 && requestedEnd < sLine) {
    throw new Error(`Invalid line range: startLine (${sLine}) > endLine (${requestedEnd}). Correct the line bounds for this path.`);
  }
  if (startLine !== void 0 && sLine > totalLines) {
    return { windowStart: text.length, windowEnd: text.length };
  }
  const eLine = Math.min(totalLines, requestedEnd ?? totalLines);
  const windowStart = lineStarts[sLine - 1] ?? text.length;
  const windowEnd = eLine < totalLines ? lineStarts[eLine] : text.length;
  return { windowStart, windowEnd };
}
function regionHasLeadingTab(fileLines, from, to) {
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    if (/^ *\t/.test(lineText)) return true;
  }
  return false;
}
function fileHasLeadingTabSample(fileLines, startIdx = 0, endIdx = fileLines.length - 1) {
  const from = Math.max(0, startIdx);
  const to = Math.min(fileLines.length - 1, endIdx, from + 5e3 - 1);
  for (let idx = from; idx <= to; idx++) {
    if (/^ *\t/.test(fileLines[idx] ?? "")) return true;
  }
  return false;
}
function hasLeadingTabDisplayMarker(text) {
  return /(?:^|\n)[\t ]*→/.test(text);
}
function stripLeadingTabDisplayMarkers(line) {
  return line.replace(/^[\t →]+/, (ws) => ws.replace(/→/g, "	"));
}
function renderSnippetLine(lineText, showLeadingTabs) {
  const rendered = showLeadingTabs ? lineText.replace(/^[\t ]+/, (ws) => ws.replace(/\t/g, "\u2192")) : lineText;
  return rendered.length > 160 ? `${sliceSafeChars(rendered, 157)}...` : rendered;
}
function formatNearbyLines(fileLines, startLine, endLine) {
  if (startLine === void 0 && endLine === void 0) return "";
  const from = Math.max(1, (startLine ?? endLine ?? 1) - 2);
  const rawTo = Math.min(fileLines.length, (endLine ?? startLine ?? 1) + 2);
  if (from > rawTo) return "";
  const truncated = rawTo - from + 1 > MAX_NEARBY_LINES;
  const to = truncated ? from + MAX_NEARBY_LINES - 1 : rawTo;
  const showLeadingTabs = regionHasLeadingTab(fileLines, from, to);
  const tabLegend = showLeadingTabs ? TAB_MARKER_LEGEND : "";
  const snippet = [];
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    snippet.push(`    ${ln}: ${renderSnippetLine(lineText, showLeadingTabs)}`);
  }
  const extra = truncated ? `
    ... (${rawTo - to} more lines in range omitted)` : "";
  return `
  Nearby lines (${from}-${to})${tabLegend}:
${snippet.join("\n")}${extra}`;
}
function describeHorizontalWs(ws) {
  if (ws.length === 0) return "none";
  if (/^ +$/.test(ws)) return `${ws.length} space${ws.length === 1 ? "" : "s"}`;
  if (/^\t+$/.test(ws)) return `${ws.length} tab${ws.length === 1 ? "" : "s"}`;
  let spaces = 0;
  let tabs = 0;
  for (let i = 0; i < ws.length; i++) {
    if (ws[i] === " ") spaces++;
    else if (ws[i] === "	") tabs++;
  }
  return `${spaces} space(s) + ${tabs} tab(s)`;
}
function formatMismatchPreview(lineText) {
  const trimmed = lineText.trim();
  return trimmed.length > 80 ? `${sliceSafeChars(trimmed, 77)}...` : trimmed;
}
function detectWhitespaceMismatchHintDetailed(fileLines, normTarget, rangeStartLine, rangeEndLine, outsideRangeLabel = false, preTrimmedFileLines) {
  if (fileLines.length === 0 || !normTarget) return null;
  const rawTargetLines = normTarget.split("\n");
  if (normTarget.endsWith("\n") && rawTargetLines.length > 1) {
    rawTargetLines.pop();
  }
  const m = rawTargetLines.length;
  if (m === 0) return null;
  const scanStart = Math.max(0, (rangeStartLine ?? 1) - 1);
  const scanEnd = Math.min(
    fileLines.length - 1,
    (rangeEndLine ?? fileLines.length) - 1
  );
  if (scanStart > scanEnd) return null;
  const scanLen = scanEnd - scanStart + 1;
  if (scanLen < m) return null;
  const hasLeadingArrow = hasLeadingTabDisplayMarker(normTarget);
  const allowLocationlessArrowFallback = outsideRangeLabel || rangeStartLine === void 0 && rangeEndLine === void 0;
  if (scanLen > MAX_WS_SCAN_LINES) {
    if (hasLeadingArrow && allowLocationlessArrowFallback && fileHasLeadingTabSample(fileLines, scanStart, scanEnd)) {
      return {
        hint: " Target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters."
      };
    }
    return null;
  }
  const hasValidPreTrimmed = preTrimmedFileLines !== void 0 && preTrimmedFileLines.length === fileLines.length;
  let localTrimmed = null;
  const getTrimmed = (idx) => {
    if (hasValidPreTrimmed) return preTrimmedFileLines[idx];
    if (localTrimmed === null) {
      localTrimmed = new Array(scanLen);
    }
    const rel = idx - scanStart;
    let val = localTrimmed[rel];
    if (val === void 0) {
      val = fileLines[idx].trim();
      localTrimmed[rel] = val;
    }
    return val;
  };
  let comparisons = 0;
  const pickAnchor = (trimmedTarget) => {
    let anchorIdx = 0;
    let bestScore = -1;
    for (let k = 0; k < m; k++) {
      const line = trimmedTarget[k];
      if (line.length === 0) continue;
      const hasIdentifier = /[A-Za-z0-9_$\u4e00-\u9fff]/.test(line);
      const score = line.length + (hasIdentifier ? 1e3 : 0);
      if (score > bestScore) {
        bestScore = score;
        anchorIdx = k;
      }
    }
    return { idx: anchorIdx, text: trimmedTarget[anchorIdx] };
  };
  const classifyMismatch = (startIdx, effectiveTargetLines, trimmedTarget, isArrowPass) => {
    let literalTabMarkerInTabFile = false;
    let literalTabMarkerInSpaceFile = false;
    let literalTabMarkerOther = false;
    let fileTabsTargetSpaces = false;
    let fileSpacesTargetTabs = false;
    let mixedTabSpace = false;
    let indentWidthDiff = false;
    let trailingWhitespaceDiff = false;
    const trailingDiffDetails = [];
    let extraTrailingDiffs = 0;
    const recordTrailingDiff = (lineNum, fTrail, tTrail) => {
      trailingWhitespaceDiff = true;
      if (trailingDiffDetails.length < 3) {
        trailingDiffDetails.push(
          `L${lineNum} (file: ${describeHorizontalWs(fTrail)}, target: ${describeHorizontalWs(tTrail)})`
        );
      } else {
        extraTrailingDiffs++;
      }
    };
    for (let k = 0; k < m; k++) {
      const fLine = fileLines[startIdx + k];
      const rawLine = rawTargetLines[k];
      if (fLine === rawLine) continue;
      const effLine = effectiveTargetLines[k];
      const lineHasArrow = isArrowPass && /^[\t ]*→/.test(rawLine);
      if (trimmedTarget[k].length === 0) {
        if (lineHasArrow) {
          if (fLine.includes("	")) {
            literalTabMarkerInTabFile = true;
          } else if (fLine.includes(" ")) {
            literalTabMarkerInSpaceFile = true;
          } else {
            literalTabMarkerOther = true;
          }
        }
        if (fLine !== effLine) {
          recordTrailingDiff(startIdx + k + 1, fLine, effLine);
        }
        continue;
      }
      const fLead = /^[\t ]*/.exec(fLine)[0];
      const tLead = /^[\t ]*/.exec(effLine)[0];
      const fTrail = /[\t ]*$/.exec(fLine)[0];
      const tTrail = /[\t ]*$/.exec(effLine)[0];
      if (lineHasArrow) {
        if (fLead.includes("	")) {
          literalTabMarkerInTabFile = true;
        } else if (fLead.includes(" ")) {
          literalTabMarkerInSpaceFile = true;
        } else {
          literalTabMarkerOther = true;
        }
      }
      if (fLead !== tLead) {
        const fHasTab = fLead.includes("	");
        const tHasTab = tLead.includes("	");
        const fHasSpace = fLead.includes(" ");
        const tHasSpace = tLead.includes(" ");
        const rawLead = lineHasArrow ? /^[\t →]*/.exec(rawLine)[0] : "";
        const arrowOnlyNonTabConflict = lineHasArrow && !fHasTab && !rawLead.includes("	");
        if (!arrowOnlyNonTabConflict) {
          if (fHasTab && fHasSpace || tHasTab && tHasSpace) {
            mixedTabSpace = true;
          } else if (fHasTab && !fHasSpace && !tHasTab && tHasSpace) {
            fileTabsTargetSpaces = true;
          } else if (!fHasTab && fHasSpace && tHasTab && !tHasSpace) {
            fileSpacesTargetTabs = true;
          } else {
            indentWidthDiff = true;
          }
        }
      }
      if (fTrail !== tTrail) {
        recordTrailingDiff(startIdx + k + 1, fTrail, tTrail);
      }
    }
    const reasons = [];
    if (literalTabMarkerInTabFile) {
      reasons.push(
        "target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters"
      );
    } else if (literalTabMarkerInSpaceFile) {
      reasons.push(
        "target contains literal '\u2192' tab display markers (file uses spaces, not tabs)"
      );
    } else if (literalTabMarkerOther) {
      reasons.push("target contains literal '\u2192' tab display markers");
    }
    if (mixedTabSpace || fileTabsTargetSpaces && fileSpacesTargetTabs) {
      reasons.push("mixed tab/space indentation");
    } else if (fileTabsTargetSpaces) {
      reasons.push("file uses tabs (\\t), target used spaces");
    } else if (fileSpacesTargetTabs) {
      reasons.push("file uses spaces, target used tabs (\\t)");
    } else if (indentWidthDiff) {
      reasons.push("indentation width mismatch");
    }
    if (trailingWhitespaceDiff) {
      reasons.push("trailing horizontal whitespace mismatch");
    }
    return { reasons, trailingDiffDetails, extraTrailingDiffs };
  };
  const scanPass = (effectiveTargetLines, trimmedTarget, isArrowPass) => {
    if (!trimmedTarget.some((l) => l.length > 0)) return null;
    const anchor = pickAnchor(trimmedTarget);
    const lastStart = scanEnd - m + 1;
    let firstMatch = null;
    let extraMatches = 0;
    let cappedExtra = false;
    for (let i = scanStart; i <= lastStart; i++) {
      if (comparisons >= MAX_WS_COMPARISONS) {
        if (firstMatch && extraMatches > 0) cappedExtra = true;
        break;
      }
      comparisons++;
      if (getTrimmed(i + anchor.idx) !== anchor.text) continue;
      let matched = true;
      let hitCap = false;
      for (let k = 0; k < m; k++) {
        if (k === anchor.idx) continue;
        if (comparisons >= MAX_WS_COMPARISONS) {
          matched = false;
          hitCap = true;
          break;
        }
        comparisons++;
        if (getTrimmed(i + k) !== trimmedTarget[k]) {
          matched = false;
          break;
        }
      }
      if (hitCap) {
        if (firstMatch && extraMatches > 0) cappedExtra = true;
        break;
      }
      if (!matched) continue;
      if (!firstMatch) {
        const classified = classifyMismatch(i, effectiveTargetLines, trimmedTarget, isArrowPass);
        if (classified.reasons.length === 0) continue;
        firstMatch = {
          startIdx: i,
          reasons: classified.reasons,
          trailingDiffDetails: classified.trailingDiffDetails,
          extraTrailingDiffs: classified.extraTrailingDiffs
        };
      } else {
        let differs = false;
        for (let k = 0; k < m; k++) {
          if (fileLines[i + k] !== rawTargetLines[k]) {
            differs = true;
            break;
          }
        }
        if (!differs) continue;
        if (extraMatches >= MAX_EXTRA_WS_MATCHES) {
          cappedExtra = true;
          break;
        }
        extraMatches++;
      }
    }
    if (!firstMatch) return null;
    const startLn = firstMatch.startIdx + 1;
    const endLn = firstMatch.startIdx + m;
    const loc = startLn === endLn ? `L${startLn}` : `L${startLn}-L${endLn}`;
    const moreSuffix = extraMatches > 0 ? ` (+${extraMatches}${cappedExtra ? "+" : ""} more)` : "";
    const scopePrefix = outsideRangeLabel ? " outside range" : "";
    const trailingSuffix = firstMatch.trailingDiffDetails.length > 0 ? ` Trailing whitespace differs on ${firstMatch.trailingDiffDetails.join(", ")}${firstMatch.extraTrailingDiffs > 0 ? ` (+${firstMatch.extraTrailingDiffs} more)` : ""}.` : "";
    return {
      hint: ` Whitespace mismatch${scopePrefix} at ${loc}${moreSuffix}: ${firstMatch.reasons.join("; ")}.${trailingSuffix}`,
      startLine: startLn,
      endLine: endLn
    };
  };
  const rawTrimmedTarget = rawTargetLines.map((l) => l.trim());
  const rawMatch = scanPass(rawTargetLines, rawTrimmedTarget, false);
  if (rawMatch) return rawMatch;
  if (hasLeadingArrow) {
    const unmarkedTargetLines = rawTargetLines.map(stripLeadingTabDisplayMarkers);
    const unmarkedTrimmedTarget = unmarkedTargetLines.map((l) => l.trim());
    const arrowMatch = scanPass(unmarkedTargetLines, unmarkedTrimmedTarget, true);
    if (arrowMatch) return arrowMatch;
    if (allowLocationlessArrowFallback && fileHasLeadingTabSample(fileLines, scanStart, scanEnd)) {
      return {
        hint: " Target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters."
      };
    }
  }
  return null;
}
function extractLineTokens(trimmedLine) {
  const bounded = trimmedLine.length > 2e3 ? trimmedLine.slice(0, 2e3) : trimmedLine;
  const tokens = bounded.match(/[A-Za-z0-9_$]{3,}|[\u4e00-\u9fff]{2,}/g);
  if (tokens && tokens.length > 0) return tokens;
  return bounded.split(/\s+/).map((s) => s.trim()).filter((s) => s.length >= 2);
}
function findClosestRegionMatch(fileLines, normTarget, rangeStartLine, rangeEndLine, preTrimmedFileLines, outsideRangeLabel = false) {
  if (fileLines.length === 0) return null;
  const scanStart = Math.max(0, (rangeStartLine ?? 1) - 1);
  const scanEnd = Math.min(
    fileLines.length - 1,
    (rangeEndLine ?? fileLines.length) - 1
  );
  if (scanStart > scanEnd) return null;
  const scanLen = scanEnd - scanStart + 1;
  if (scanLen > MAX_WS_SCAN_LINES) return null;
  const normalizeArrows = hasLeadingTabDisplayMarker(normTarget) && fileHasLeadingTabSample(fileLines, scanStart, scanEnd);
  const rawTargetLines = normTarget.split("\n");
  if (normTarget.endsWith("\n") && rawTargetLines.length > 1) {
    rawTargetLines.pop();
  }
  const effectiveRawTargetLines = normalizeArrows ? rawTargetLines.map(stripLeadingTabDisplayMarkers) : rawTargetLines;
  const trimmedRawTargetLines = effectiveRawTargetLines.map((l) => l.trim());
  const nonEmptyIndices = [];
  for (let k = 0; k < trimmedRawTargetLines.length; k++) {
    if (trimmedRawTargetLines[k].length > 0) {
      nonEmptyIndices.push(k);
    }
  }
  if (nonEmptyIndices.length === 0) return null;
  let firstAnchorIdx = nonEmptyIndices[0];
  for (const idx of nonEmptyIndices) {
    if (trimmedRawTargetLines[idx].length >= 6) {
      firstAnchorIdx = idx;
      break;
    }
  }
  let longestAnchorIdx = nonEmptyIndices[0];
  for (let i = 1; i < nonEmptyIndices.length; i++) {
    const idx = nonEmptyIndices[i];
    if (trimmedRawTargetLines[idx].length > trimmedRawTargetLines[longestAnchorIdx].length) {
      longestAnchorIdx = idx;
    }
  }
  const lastAnchorIdx = nonEmptyIndices[nonEmptyIndices.length - 1];
  const anchorIndices = /* @__PURE__ */ new Set([firstAnchorIdx, longestAnchorIdx]);
  if (trimmedRawTargetLines[lastAnchorIdx].length >= 8) {
    anchorIndices.add(lastAnchorIdx);
  }
  const anchors = [...anchorIndices].map((idx) => ({
    text: trimmedRawTargetLines[idx],
    idx,
    tokens: new Set(extractLineTokens(trimmedRawTargetLines[idx]))
  }));
  const targetTokenSets = trimmedRawTargetLines.map(
    (tl) => tl.length > 0 ? new Set(extractLineTokens(tl)) : /* @__PURE__ */ new Set()
  );
  const hasValidPreTrimmed = preTrimmedFileLines !== void 0 && preTrimmedFileLines.length === fileLines.length;
  let localTrimmed = null;
  const getTrimmed = (idx) => {
    if (hasValidPreTrimmed) return preTrimmedFileLines[idx];
    if (localTrimmed === null) {
      localTrimmed = new Array(scanLen);
    }
    const rel = idx - scanStart;
    let val = localTrimmed[rel];
    if (val === void 0) {
      val = fileLines[idx].trim();
      localTrimmed[rel] = val;
    }
    return val;
  };
  const evaluatedStarts = /* @__PURE__ */ new Set();
  const cachedLineTokens = /* @__PURE__ */ new Map();
  const getLineTokens = (idx, trimmedText) => {
    let cached = cachedLineTokens.get(idx);
    if (cached === void 0) {
      cached = extractLineTokens(trimmedText);
      cachedLineTokens.set(idx, cached);
    }
    return cached;
  };
  let bestStart = -1;
  let bestScore = 0;
  const scoreIndicesSet = /* @__PURE__ */ new Set();
  const windowCount = Math.min(nonEmptyIndices.length, 10);
  for (let k = 0; k < windowCount; k++) {
    scoreIndicesSet.add(nonEmptyIndices[k]);
  }
  for (const idx of anchorIndices) {
    scoreIndicesSet.add(idx);
  }
  const scoreIndices = [...scoreIndicesSet];
  const scoreCandidateStart = (candStart) => {
    let total = 0;
    for (const k of scoreIndices) {
      const fIdx = candStart + k;
      if (fIdx > scanEnd || fIdx >= fileLines.length) continue;
      const fLine = getTrimmed(fIdx);
      const tLine = trimmedRawTargetLines[k];
      if (!fLine || !tLine) continue;
      const tTokens = targetTokenSets[k];
      const isHighEntropy = tLine.length >= 12 && tTokens.size >= 2;
      if (fLine === tLine) {
        total += isHighEntropy ? 8 + Math.min(6, tLine.length / 14) : 4;
      } else if (tLine.length >= 8 && (fLine.includes(tLine) || tLine.includes(fLine))) {
        total += isHighEntropy ? 6 : 3.5;
      } else if (tTokens.size > 0) {
        const lineTokens = getLineTokens(fIdx, fLine);
        let hits = 0;
        for (const tok of lineTokens) {
          if (tTokens.has(tok)) hits += 1;
        }
        if (hits >= 2 || hits >= 1 && tTokens.size <= 2 && hits === tTokens.size) {
          total += (isHighEntropy ? 4.5 : 3) * (hits / tTokens.size);
        }
      }
    }
    return total;
  };
  for (let i = scanStart; i <= scanEnd && evaluatedStarts.size < MAX_CLOSEST_EVALUATIONS; i++) {
    const line = getTrimmed(i);
    if (!line) continue;
    for (const anchor of anchors) {
      let matchedAnchor = false;
      if (line === anchor.text || anchor.text.length >= 8 && (line.includes(anchor.text) || anchor.text.includes(line))) {
        matchedAnchor = true;
      } else if (anchor.tokens.size > 0) {
        const lineTokens = getLineTokens(i, line);
        let hits = 0;
        for (const tok of lineTokens) {
          if (anchor.tokens.has(tok)) hits += 1;
        }
        if (hits >= 2 || hits >= 1 && anchor.tokens.size <= 2 && hits === anchor.tokens.size) {
          matchedAnchor = true;
        }
      }
      if (!matchedAnchor) continue;
      const candStart = Math.max(scanStart, Math.min(scanEnd, i - anchor.idx));
      if (evaluatedStarts.has(candStart)) continue;
      evaluatedStarts.add(candStart);
      const score = scoreCandidateStart(candStart);
      if (score > bestScore) {
        bestScore = score;
        bestStart = candStart;
      }
      if (evaluatedStarts.size >= MAX_CLOSEST_EVALUATIONS) break;
    }
  }
  if (bestStart < 0 || bestScore < 2.5) return null;
  let firstMismatchNote = "";
  let firstDiffFileLine;
  if (rawTargetLines.length >= 2) {
    let matchedLineCount = 0;
    let firstDiffK = -1;
    for (let k = 0; k < rawTargetLines.length; k++) {
      const fIdx = bestStart + k;
      if (fIdx >= fileLines.length) {
        if (firstDiffK === -1) firstDiffK = k;
        break;
      }
      if (fileLines[fIdx] === effectiveRawTargetLines[k]) {
        matchedLineCount++;
      } else if (firstDiffK === -1) {
        firstDiffK = k;
      }
    }
    if (firstDiffK !== -1 && (matchedLineCount >= 1 || bestScore >= 6)) {
      const fileLn = bestStart + firstDiffK + 1;
      firstDiffFileLine = Math.min(fileLines.length, fileLn);
      if (bestStart + firstDiffK >= fileLines.length) {
        firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (past EOF after L${fileLines.length}).`;
      } else {
        const fLine = fileLines[bestStart + firstDiffK];
        const tLine = effectiveRawTargetLines[firstDiffK];
        const fTrim = fLine.trim();
        const tTrim = tLine.trim();
        if (fTrim === tTrim) {
          const fLead = /^[\t ]*/.exec(fLine)[0];
          const tLead = /^[\t ]*/.exec(tLine)[0];
          const fTrail = /[\t ]*$/.exec(fLine)[0];
          const tTrail = /[\t ]*$/.exec(tLine)[0];
          if (fLead === tLead && fTrail !== tTrail) {
            firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (file L${fileLn}): trailing horizontal whitespace differs (file: ${describeHorizontalWs(fTrail)}, target: ${describeHorizontalWs(tTrail)}).`;
          } else {
            firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (file L${fileLn}): whitespace/indentation differs (file indent: ${describeHorizontalWs(fLead)}, target indent: ${describeHorizontalWs(tLead)}).`;
          }
        } else if (tTrim.length === 0) {
          firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (file L${fileLn}): target has blank line, file has "${formatMismatchPreview(fLine)}".`;
        } else if (fTrim.length === 0) {
          firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (file L${fileLn}): file has blank line, target has "${formatMismatchPreview(tLine)}".`;
        } else {
          firstMismatchNote = `
  First differing line at target line ${firstDiffK + 1} (file L${fileLn}): target has "${formatMismatchPreview(tLine)}", file has "${formatMismatchPreview(fLine)}".`;
        }
      }
    }
  }
  const span = Math.min(Math.max(rawTargetLines.length, 4), 8);
  let from = Math.max(1, bestStart + 1 - 2);
  let to = Math.min(fileLines.length, Math.min(from + 13, bestStart + 1 + span + 2));
  let mismatchWindowNote = "";
  if (firstDiffFileLine !== void 0 && firstDiffFileLine > to) {
    if (firstDiffFileLine <= from + 15) {
      to = Math.min(fileLines.length, firstDiffFileLine + 2);
    } else {
      from = Math.max(1, firstDiffFileLine - 5);
      to = Math.min(fileLines.length, firstDiffFileLine + 6);
      mismatchWindowNote = ` around mismatch at L${firstDiffFileLine}`;
    }
  }
  const showLeadingTabs = regionHasLeadingTab(fileLines, from, to);
  const tabLegend = showLeadingTabs ? TAB_MARKER_LEGEND : "";
  const scopeLabel = outsideRangeLabel ? " outside range" : "";
  const snippet = [];
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    snippet.push(`    ${ln}: ${renderSnippetLine(lineText, showLeadingTabs)}`);
  }
  return {
    bestStart,
    score: bestScore,
    firstMismatchNote,
    snippet: `
  Closest match${scopeLabel} near line ${bestStart + 1}${mismatchWindowNote} (lines ${from}-${to})${tabLegend}:
${snippet.join("\n")}`
  };
}
function hasOverlappingMatch(content, target, offset, limitEnd) {
  if (target.length <= 1) return false;
  const next = content.indexOf(target, offset + 1);
  return next !== -1 && next + target.length <= limitEnd;
}
function getNormalizedLineAt(normalizedContent, lineStarts, lineNum) {
  if (lineNum < 1 || lineNum > lineStarts.length) return "";
  const start = lineStarts[lineNum - 1];
  const rawEnd = lineNum < lineStarts.length ? lineStarts[lineNum] : normalizedContent.length;
  const end = rawEnd > start && normalizedContent[rawEnd - 1] === "\n" ? rawEnd - 1 : rawEnd;
  return normalizedContent.slice(start, end);
}
function formatAmbiguousSideSnippet(text) {
  const trimmed = text.trim();
  return trimmed.length > MAX_AMBIGUOUS_CONTEXT_CHARS ? `${sliceSafeChars(trimmed, MAX_AMBIGUOUS_CONTEXT_CHARS - 3)}...` : trimmed;
}
function findNearestNonEmptyLine(normalizedContent, lineStarts, fromLine, step) {
  for (let i = 1; i <= MAX_AMBIGUOUS_CONTEXT_LOOKAROUND; i++) {
    const candidate = fromLine + step * i;
    if (candidate < 1 || candidate > lineStarts.length) break;
    const raw = getNormalizedLineAt(normalizedContent, lineStarts, candidate);
    if (raw.trim().length > 0) {
      return { lineNum: candidate, text: formatAmbiguousSideSnippet(raw) };
    }
  }
  return null;
}
function findEnclosingDistinctLine(normalizedContent, lineStarts, aboveLine, excludeLines) {
  const minLine = Math.max(1, aboveLine - MAX_AMBIGUOUS_TIE_BREAK_LOOKBACK);
  for (let lineNum = aboveLine - 1; lineNum >= minLine; lineNum--) {
    const raw = getNormalizedLineAt(normalizedContent, lineStarts, lineNum);
    const trimmed = raw.trim();
    if (!trimmed || /^[{}[\]();,\s]+$/.test(trimmed)) continue;
    const snippet = formatAmbiguousSideSnippet(raw);
    if (!excludeLines.has(snippet)) {
      return { lineNum, text: snippet };
    }
  }
  return null;
}
function formatAmbiguousMatchContexts(normalizedContent, lineStarts, foundOffsets, targetLength) {
  const capped = foundOffsets.slice(0, MAX_AMBIGUOUS_CONTEXT_OCCURRENCES);
  const parsedEntries = [];
  const sidesKeyCounts = /* @__PURE__ */ new Map();
  for (const offset of capped) {
    const startLine = offsetToLine(lineStarts, offset);
    const endOffset = targetLength > 0 ? offset + targetLength - 1 : offset;
    const endLine = offsetToLine(lineStarts, endOffset);
    const before = findNearestNonEmptyLine(
      normalizedContent,
      lineStarts,
      startLine,
      -1
    );
    const after = findNearestNonEmptyLine(
      normalizedContent,
      lineStarts,
      endLine,
      1
    );
    const label = formatMatchLineRange(lineStarts, offset, targetLength);
    const sidesKey = `${before?.text ?? ""}
${after?.text ?? ""}`;
    sidesKeyCounts.set(sidesKey, (sidesKeyCounts.get(sidesKey) ?? 0) + 1);
    parsedEntries.push({ startLine, endLine, label, before, after, sidesKey });
  }
  const entries = [];
  for (const entry of parsedEntries) {
    const sides = [];
    if (entry.before) sides.push(`before L${entry.before.lineNum}: ${entry.before.text}`);
    if (entry.after) sides.push(`after L${entry.after.lineNum}: ${entry.after.text}`);
    if ((sidesKeyCounts.get(entry.sidesKey) ?? 0) > 1) {
      const exclude = /* @__PURE__ */ new Set();
      if (entry.before) exclude.add(entry.before.text);
      if (entry.after) exclude.add(entry.after.text);
      const anchorFrom = entry.before ? entry.before.lineNum : entry.startLine;
      const distinct = findEnclosingDistinctLine(
        normalizedContent,
        lineStarts,
        anchorFrom,
        exclude
      );
      if (distinct) {
        sides.push(`near L${distinct.lineNum}: ${distinct.text}`);
      }
    }
    if (sides.length === 0) {
      sides.push("no non-empty adjacent lines");
    }
    entries.push(
      `    - ${entry.label}: ${sides.join(" | ")} [startLine=${entry.startLine}, endLine=${entry.endLine}]`
    );
  }
  if (entries.length === 0) return "";
  const headerSuffix = foundOffsets.length > MAX_AMBIGUOUS_CONTEXT_OCCURRENCES ? ` (first ${MAX_AMBIGUOUS_CONTEXT_OCCURRENCES} of ${foundOffsets.length})` : "";
  return `
  Match context${headerSuffix}:
${entries.join("\n")}`;
}
function detectEofNewlineHint(normalizedContent, normTarget, windowStart, windowEnd, lineStarts, hasRange) {
  let mode = null;
  if (normTarget.endsWith("\n") && !normalizedContent.endsWith("\n")) {
    mode = "no_file_nl";
  } else if (normTarget.endsWith("\n\n") && normalizedContent.endsWith("\n")) {
    mode = "extra_target_nl";
  }
  if (!mode) return null;
  const stripped = normTarget.slice(0, -1);
  if (stripped.length === 0 || !normalizedContent.endsWith(stripped)) return null;
  const offset = normalizedContent.length - stripped.length;
  const startLine = offsetToLine(lineStarts, offset);
  const endLine = offsetToLine(lineStarts, offset + stripped.length - 1);
  const loc = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  const outsideRange = hasRange && !(offset >= windowStart && offset + stripped.length <= windowEnd);
  const hint = mode === "no_file_nl" ? outsideRange ? ` Exact match without trailing '\\n' found outside range at ${loc} (file has no trailing newline at EOF).` : ` File has no trailing newline at EOF (${loc} matches without trailing '\\n'); omit the trailing '\\n' from target.` : outsideRange ? ` Match without extra trailing '\\n' found outside range at ${loc}.` : ` Target has an extra trailing newline ('\\n') at EOF (${loc}); omit the extra trailing '\\n'.`;
  return { hint, startLine, endLine, outsideRange };
}
function formatMissingTargetHint(wsHint, snippetHint, fallbackHint) {
  if (wsHint) return `${wsHint}${snippetHint}`;
  if (snippetHint) {
    return ` Copy exact current target from the closest match below (or check 'path'):${snippetHint}`;
  }
  return fallbackHint;
}
function planHunksForContent(normalizedContent, hunks, displayPath) {
  const lineStarts = computeLineStarts(normalizedContent);
  if (normalizedContent.length > 0 && lineStarts.at(-1) === normalizedContent.length) {
    lineStarts.pop();
  }
  const spans = [];
  const shiftedHunks = [];
  const errors = [];
  let cachedFileLines = null;
  let cachedTrimmedFileLines = null;
  const getFileLines = () => {
    if (cachedFileLines === null) {
      if (normalizedContent.length === 0) {
        cachedFileLines = [];
      } else {
        cachedFileLines = normalizedContent.split("\n");
        if (normalizedContent.endsWith("\n") && cachedFileLines.length > 1) {
          cachedFileLines.pop();
        }
      }
    }
    return cachedFileLines;
  };
  const getTrimmedFileLines = () => {
    const lines = getFileLines();
    if (lines.length > MAX_WS_SCAN_LINES) return void 0;
    if (cachedTrimmedFileLines === null) {
      cachedTrimmedFileLines = lines.map((l) => l.trim());
    }
    return cachedTrimmedFileLines;
  };
  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx];
    if (!isPlainObject(hunk)) {
      errors.push(`${displayPath} hunk #${idx + 1}: must be an object with 'target' and 'replacement'`);
      continue;
    }
    if (typeof hunk.target !== "string" || hunk.target.length === 0) {
      errors.push(`${displayPath} hunk #${idx + 1}: 'target' must be a non-empty string`);
      continue;
    }
    if (typeof hunk.replacement !== "string") {
      errors.push(`${displayPath} hunk #${idx + 1}: 'replacement' must be a string`);
      continue;
    }
    const normTarget = hunk.target.replace(/\r\n/g, "\n");
    const normReplacement = hunk.replacement.replace(/\r\n/g, "\n");
    let windowStart = 0;
    let windowEnd = normalizedContent.length;
    try {
      const win = getLineWindowOffsets(
        normalizedContent,
        lineStarts,
        hunk.startLine,
        hunk.endLine
      );
      windowStart = win.windowStart;
      windowEnd = win.windowEnd;
    } catch (err) {
      errors.push(
        `${displayPath} hunk #${idx + 1}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    const foundOffsets = [];
    let pos = windowStart;
    while (pos <= windowEnd - normTarget.length) {
      const found = normalizedContent.indexOf(normTarget, pos);
      if (found === -1 || found + normTarget.length > windowEnd) break;
      foundOffsets.push(found);
      pos = found + Math.max(1, normTarget.length);
    }
    if (foundOffsets.length === 0) {
      const hasRange = hunk.startLine !== void 0 || hunk.endLine !== void 0;
      const rangeNote = hasRange ? ` within lines ${hunk.startLine ?? 1}-${hunk.endLine ?? lineStarts.length}` : "";
      let hint = " Re-read the file and copy the exact current target, including whitespace, or correct 'path'.";
      if (hasRange) {
        const globalOffsets = [];
        let gPos = 0;
        while (gPos <= normalizedContent.length - normTarget.length && globalOffsets.length < 5) {
          const found = normalizedContent.indexOf(normTarget, gPos);
          if (found === -1) break;
          globalOffsets.push(found);
          gPos = found + Math.max(1, normTarget.length);
        }
        if (globalOffsets.length > 0) {
          const hasSingleUnambiguousGlobalMatch = globalOffsets.length === 1 && !hasOverlappingMatch(
            normalizedContent,
            normTarget,
            globalOffsets[0],
            normalizedContent.length
          );
          if (!hunk.replaceAll && hasSingleUnambiguousGlobalMatch) {
            const uniqueOffset = globalOffsets[0];
            const matchStartLine = offsetToLine(lineStarts, uniqueOffset);
            const matchEndOffset = normTarget.length > 0 ? uniqueOffset + normTarget.length - 1 : uniqueOffset;
            const matchEndLine = offsetToLine(lineStarts, matchEndOffset);
            const reqStart = hunk.startLine !== void 0 ? Math.trunc(hunk.startLine) : 1;
            const reqEnd = hunk.endLine !== void 0 ? Math.trunc(hunk.endLine) : Math.max(reqStart, lineStarts.length);
            const driftLines = matchEndLine < reqStart ? reqStart - matchEndLine : matchStartLine > reqEnd ? matchStartLine - reqEnd : 0;
            if (driftLines <= MAX_DRIFT_RECOVERY_LINES) {
              const fromLabel = hunk.endLine === void 0 && reqStart > lineStarts.length ? `${reqStart}+` : reqStart === reqEnd ? `${reqStart}` : `${reqStart}-${reqEnd}`;
              const toLabel = formatMatchLineRange(
                lineStarts,
                uniqueOffset,
                normTarget.length
              );
              shiftedHunks.push(`L${fromLabel}->${toLabel}`);
              spans.push({
                start: uniqueOffset,
                end: uniqueOffset + normTarget.length,
                replacement: normReplacement,
                hunkIndex: idx
              });
              continue;
            }
          }
          const hitLines = globalOffsets.map((o) => formatMatchLineRange(lineStarts, o, normTarget.length)).join(", ");
          let action = "choose bounds covering the intended matches.";
          if (hasSingleUnambiguousGlobalMatch && !hunk.replaceAll) {
            const start = globalOffsets[0];
            const firstLine = offsetToLine(lineStarts, start);
            const lastLine = offsetToLine(lineStarts, start + normTarget.length - 1);
            action = `use startLine: ${firstLine}, endLine: ${lastLine} or omit both bounds.`;
          } else if (!hunk.replaceAll) {
            action = globalOffsets.length === 1 ? "include more surrounding text to disambiguate overlapping matches." : "narrow the bounds to one match or include more surrounding text.";
          }
          hint = ` Exact match found outside range at ${hitLines} \u2014 check 'path', then ${action}`;
        } else {
          const outOfBoundsStart = hunk.startLine !== void 0 && Math.trunc(hunk.startLine) > lineStarts.length;
          if (outOfBoundsStart) {
            const totalLines = lineStarts.length;
            const unit = totalLines === 1 ? "line" : "lines";
            errors.push(
              `${displayPath} hunk #${idx + 1}: startLine ${Math.trunc(hunk.startLine)} exceeds file length (${totalLines} ${unit}). Check 'path' and refresh the line bounds.`
            );
            continue;
          }
          const effStart = Math.max(1, Math.trunc(hunk.startLine ?? 1));
          const effEnd = Math.min(
            lineStarts.length,
            Math.trunc(hunk.endLine ?? lineStarts.length)
          );
          const fileLines = getFileLines();
          const trimmedFileLines = getTrimmedFileLines();
          const coversFullFile = effStart <= 1 && effEnd >= fileLines.length;
          const outStart = fileLines.length > MAX_WS_SCAN_LINES ? Math.max(1, effStart - HUGE_FILE_FALLBACK_WINDOW_RADIUS) : void 0;
          const outEnd = fileLines.length > MAX_WS_SCAN_LINES ? Math.min(fileLines.length, effEnd + HUGE_FILE_FALLBACK_WINDOW_RADIUS) : void 0;
          const inRangeWsResult = detectWhitespaceMismatchHintDetailed(
            fileLines,
            normTarget,
            effStart,
            effEnd,
            false,
            trimmedFileLines
          );
          const outRangeWsResult = !inRangeWsResult && !coversFullFile ? detectWhitespaceMismatchHintDetailed(
            fileLines,
            normTarget,
            outStart,
            outEnd,
            true,
            trimmedFileLines
          ) : null;
          const eofResult = !inRangeWsResult && !outRangeWsResult ? detectEofNewlineHint(
            normalizedContent,
            normTarget,
            windowStart,
            windowEnd,
            lineStarts,
            true
          ) : null;
          const wsHint = inRangeWsResult?.hint || outRangeWsResult?.hint || eofResult?.hint || "";
          const isSmallRange = effEnd - effStart + 1 <= MAX_NEARBY_LINES - 4;
          let snippetHint;
          if (inRangeWsResult) {
            snippetHint = isSmallRange ? formatNearbyLines(fileLines, hunk.startLine, hunk.endLine) : findClosestRegionMatch(
              fileLines,
              normTarget,
              inRangeWsResult.startLine ?? effStart,
              inRangeWsResult.endLine ?? effEnd,
              trimmedFileLines
            )?.snippet || formatNearbyLines(fileLines, effStart, effEnd);
          } else if (outRangeWsResult) {
            snippetHint = findClosestRegionMatch(
              fileLines,
              normTarget,
              outRangeWsResult.startLine ?? outStart,
              outRangeWsResult.endLine ?? outEnd,
              trimmedFileLines,
              true
            )?.snippet || formatNearbyLines(fileLines, hunk.startLine, hunk.endLine);
          } else if (eofResult) {
            snippetHint = findClosestRegionMatch(
              fileLines,
              normTarget,
              eofResult.startLine,
              eofResult.endLine,
              trimmedFileLines,
              eofResult.outsideRange
            )?.snippet || formatNearbyLines(fileLines, hunk.startLine, hunk.endLine);
          } else {
            const inMatch = findClosestRegionMatch(
              fileLines,
              normTarget,
              effStart,
              effEnd,
              trimmedFileLines
            );
            const outMatch = !coversFullFile && (!inMatch || inMatch.score < 8) ? findClosestRegionMatch(
              fileLines,
              normTarget,
              outStart,
              outEnd,
              trimmedFileLines,
              true
            ) : null;
            const useOutMatch = outMatch !== null && (inMatch === null || outMatch.score > Math.max(inMatch.score * 1.5, inMatch.score + 4));
            if (useOutMatch) {
              snippetHint = `${outMatch.firstMismatchNote}${outMatch.snippet}`;
            } else if (isSmallRange) {
              const nearby = formatNearbyLines(fileLines, hunk.startLine, hunk.endLine);
              snippetHint = inMatch ? `${inMatch.firstMismatchNote}${nearby}` : nearby;
            } else {
              snippetHint = inMatch ? `${inMatch.firstMismatchNote}${inMatch.snippet}` : formatNearbyLines(fileLines, effStart, effEnd);
            }
          }
          hint = formatMissingTargetHint(wsHint, snippetHint, hint);
        }
      } else {
        const fileLines = getFileLines();
        const trimmedFileLines = getTrimmedFileLines();
        const wsResult = detectWhitespaceMismatchHintDetailed(
          fileLines,
          normTarget,
          void 0,
          void 0,
          false,
          trimmedFileLines
        );
        const eofResult = !wsResult ? detectEofNewlineHint(
          normalizedContent,
          normTarget,
          windowStart,
          windowEnd,
          lineStarts,
          false
        ) : null;
        const located = wsResult ?? eofResult;
        const wsHint = located?.hint ?? "";
        const closest = findClosestRegionMatch(
          fileLines,
          normTarget,
          located?.startLine,
          located?.endLine,
          trimmedFileLines
        );
        const snippetHint = closest ? `${wsHint ? "" : closest.firstMismatchNote}${closest.snippet}` : "";
        hint = formatMissingTargetHint(wsHint, snippetHint, hint);
      }
      errors.push(
        `${displayPath} hunk #${idx + 1}: target text not found${rangeNote}.${hint}`
      );
      continue;
    }
    if (!hunk.replaceAll && (foundOffsets.length > 1 || foundOffsets.length === 1 && hasOverlappingMatch(
      normalizedContent,
      normTarget,
      foundOffsets[0],
      windowEnd
    ))) {
      const lines = foundOffsets.slice(0, 10).map((o) => formatMatchLineRange(lineStarts, o, normTarget.length, "")).join(", ");
      const hasRange = hunk.startLine !== void 0 || hunk.endLine !== void 0;
      const totalLines = lineStarts.length;
      const windowStartLine = hunk.startLine !== void 0 ? Math.trunc(hunk.startLine) : 1;
      const windowEndLine = Math.min(
        totalLines,
        hunk.endLine !== void 0 ? Math.trunc(hunk.endLine) : totalLines
      );
      const contextHint = formatAmbiguousMatchContexts(
        normalizedContent,
        lineStarts,
        foundOffsets,
        normTarget.length
      );
      if (foundOffsets.length === 1) {
        const rangeGuidance = hasRange ? `Searched within lines ${windowStartLine}-${windowEndLine}; include more surrounding text to make the match unambiguous.` : "Include more surrounding text to make the match unambiguous.";
        errors.push(
          `${displayPath} hunk #${idx + 1}: target has overlapping matches (line: ${lines}). ${rangeGuidance} Set replaceAll: true only if non-overlapping matches in scope should all change.${contextHint}`
        );
      } else {
        const rangeGuidance = hasRange ? `Searched within lines ${windowStartLine}-${windowEndLine}; narrow startLine/endLine or include more surrounding text.` : "Narrow the line bounds or include more surrounding text.";
        errors.push(
          `${displayPath} hunk #${idx + 1}: target matched ${foundOffsets.length} times (lines: ${lines}). ${rangeGuidance} Set replaceAll: true only if every match in scope should change.${contextHint}`
        );
      }
      continue;
    }
    for (const start of foundOffsets) {
      spans.push({
        start,
        end: start + normTarget.length,
        replacement: normReplacement,
        hunkIndex: idx
      });
    }
  }
  if (errors.length > 0) {
    return {
      newNormalized: normalizedContent,
      appliedMatches: 0,
      spans: [],
      shiftedHunks: [],
      errors
    };
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1];
    const curr = spans[i];
    if (curr.start < prev.end) {
      const line = offsetToLine(lineStarts, curr.start);
      errors.push(
        `${displayPath}: hunk #${prev.hunkIndex + 1} and hunk #${curr.hunkIndex + 1} overlap near line ${line}. Combine them into one hunk using the current file text as the target.`
      );
    }
  }
  if (errors.length > 0) {
    return {
      newNormalized: normalizedContent,
      appliedMatches: 0,
      spans: [],
      shiftedHunks: [],
      errors
    };
  }
  const pieces = [];
  let cursor = 0;
  for (const span of spans) {
    pieces.push(normalizedContent.slice(cursor, span.start));
    pieces.push(span.replacement);
    cursor = span.end;
  }
  pieces.push(normalizedContent.slice(cursor));
  return {
    newNormalized: pieces.join(""),
    appliedMatches: spans.length,
    spans,
    shiftedHunks,
    errors: []
  };
}
function buildNormToRawOffsetMap(rawContent, normLength) {
  const map = new Int32Array(normLength + 1);
  let normIdx = 0;
  for (let rawIdx = 0; rawIdx < rawContent.length; rawIdx++) {
    if (rawContent[rawIdx] === "\r" && rawContent[rawIdx + 1] === "\n") {
      map[normIdx++] = rawIdx;
      rawIdx++;
    } else {
      map[normIdx++] = rawIdx;
    }
  }
  map[normIdx] = rawContent.length;
  return map;
}
function detectLocalSpanEol(rawContent, rawStart, rawEnd, fallbackEol) {
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = rawStart; i < rawEnd; i++) {
    if (rawContent[i] === "\n") {
      if (i > rawStart && rawContent[i - 1] === "\r") crlfCount++;
      else lfOnlyCount++;
    }
  }
  if (crlfCount > lfOnlyCount) return "\r\n";
  if (lfOnlyCount > crlfCount) return "\n";
  for (let i = rawEnd; i < rawContent.length; i++) {
    if (rawContent[i] === "\n") {
      return i > 0 && rawContent[i - 1] === "\r" ? "\r\n" : "\n";
    }
  }
  for (let i = rawStart - 1; i >= 0; i--) {
    if (rawContent[i] === "\n") {
      return i > 0 && rawContent[i - 1] === "\r" ? "\r\n" : "\n";
    }
  }
  return fallbackEol;
}
function applySpansPreservingMixedEol(rawContent, normLength, spans, fallbackEol) {
  const normToRaw = buildNormToRawOffsetMap(rawContent, normLength);
  const pieces = [];
  let rawCursor = 0;
  for (const span of spans) {
    const rawStart = normToRaw[span.start];
    const rawEnd = normToRaw[span.end];
    pieces.push(rawContent.slice(rawCursor, rawStart));
    const localEol = detectLocalSpanEol(rawContent, rawStart, rawEnd, fallbackEol);
    pieces.push(
      localEol === "\r\n" ? span.replacement.replace(/\n/g, "\r\n") : span.replacement
    );
    rawCursor = rawEnd;
  }
  pieces.push(rawContent.slice(rawCursor));
  return pieces.join("");
}
function countLines(text) {
  if (!text) return 0;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  if (end === 0) return 1;
  let count = 1;
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n") count++;
  }
  return count;
}
async function readFileHeaderBytes(filePath, maxBytes = OVERWRITE_HEADER_PEEK_BYTES) {
  const fh = await fs5.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
function classifyNonTextOverwriteBuffer(buf, relPath) {
  const utf16Bom = detectUtf16Bom(buf);
  if (utf16Bom) {
    return `${relPath}: UTF-16 encoded file is not supported (convert to UTF-8 first) [${utf16Bom}]`;
  }
  if (isLikelyBinary(buf)) {
    return `${relPath}: Cannot overwrite binary file with text content`;
  }
  return null;
}
async function readOverwriteOriginal(writeTargetPath, size, relPath) {
  if (size > OVERWRITE_HEADER_PEEK_BYTES) {
    const header = await readFileHeaderBytes(writeTargetPath, OVERWRITE_HEADER_PEEK_BYTES);
    const nonTextErr2 = classifyNonTextOverwriteBuffer(header, relPath);
    if (nonTextErr2) {
      return { ok: false, error: nonTextErr2 };
    }
  }
  const buffer = await fs5.readFile(writeTargetPath);
  const nonTextErr = classifyNonTextOverwriteBuffer(buffer, relPath);
  if (nonTextErr) {
    return { ok: false, error: nonTextErr };
  }
  return { ok: true, buffer };
}
function isGitInternalPath(filePath, platform = process.platform) {
  const segments = filePath.split(/[\\/]+/);
  for (const rawSeg of segments) {
    if (!rawSeg) continue;
    let seg = rawSeg.toLowerCase();
    if (platform === "win32") {
      seg = seg.replace(/[. ]+$/, "").replace(/:.*$/, "").replace(/[. ]+$/, "");
    }
    if (seg === ".git") {
      return true;
    }
  }
  return false;
}
function isPathWithinDir(targetPath, baseDir, platform = process.platform) {
  const pathMod = platform === "win32" ? path5.win32 : path5.posix;
  const normBase = platform === "win32" ? pathMod.resolve(baseDir).toLowerCase() : pathMod.resolve(baseDir);
  const normTarget = platform === "win32" ? pathMod.resolve(targetPath).toLowerCase() : pathMod.resolve(targetPath);
  const rel = pathMod.relative(normBase, normTarget);
  if (rel === "") {
    return true;
  }
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}
function isOutsideCwdWriteAllowed(env = process.env) {
  let raw;
  if (process.platform === "win32") {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === "AGY_FAST_ALLOW_OUTSIDE_CWD") {
        raw = value;
        break;
      }
    }
  } else {
    raw = env.AGY_FAST_ALLOW_OUTSIDE_CWD;
  }
  const norm = (raw ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}
async function canonicalizeTargetPath(absPath) {
  try {
    return await fs5.realpath(absPath);
  } catch {
    const trailingSegments = [];
    let current = absPath;
    while (true) {
      const parent = path5.dirname(current);
      if (parent === current) {
        return absPath;
      }
      trailingSegments.push(path5.basename(current));
      current = parent;
      try {
        const realAncestor = await fs5.realpath(current);
        return path5.join(realAncestor, ...trailingSegments.reverse());
      } catch {
      }
    }
  }
}
async function findMissingAncestorDirs(dir) {
  const missing = [];
  let current = path5.resolve(dir);
  while (true) {
    try {
      await fs5.lstat(current);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        break;
      }
      missing.push(current);
      const parent = path5.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return missing;
}
async function commitPlannedWrites(plans) {
  const previous = pendingEditCommit;
  let release;
  pendingEditCommit = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const current = await fs5.lstat(target).catch((err) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      let matches = false;
      if (plan.originalSymlinkTarget !== null && plan.originalSymlinkTarget !== void 0) {
        matches = current?.isSymbolicLink() === true && await fs5.readlink(target) === plan.originalSymlinkTarget;
      } else if (!plan.existed) {
        matches = current === null;
      } else if (current?.isFile() && plan.originalBuffer !== null) {
        matches = current.size === plan.originalBuffer.length && (await fs5.readFile(target)).equals(plan.originalBuffer);
      }
      if (!matches) {
        throw new Error(`Edit conflict: ${plan.relPath} changed after planning; re-read and retry`);
      }
    }
    await writePlannedFiles(plans);
  } finally {
    release();
  }
}
async function writePlannedFiles(plans) {
  const written = [];
  const createdDirs = [];
  const createdDirSet = /* @__PURE__ */ new Set();
  try {
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const dir = path5.dirname(target);
      const missingDirs = await findMissingAncestorDirs(dir);
      for (let i = missingDirs.length - 1; i >= 0; i--) {
        const d = missingDirs[i];
        if (!createdDirSet.has(d)) {
          createdDirSet.add(d);
          createdDirs.push(d);
        }
      }
      await fs5.mkdir(dir, { recursive: true });
      const tmpPath = path5.join(
        dir,
        `.agy-tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      );
      try {
        await fs5.writeFile(tmpPath, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          await fs5.chmod(tmpPath, plan.originalMode);
        }
      } catch (tmpErr) {
        try {
          await fs5.unlink(tmpPath);
        } catch {
        }
        throw tmpErr;
      }
      try {
        await fs5.rename(tmpPath, target);
        written.push(plan);
      } catch (renameErr) {
        try {
          await fs5.unlink(tmpPath);
        } catch {
        }
        if (createdDirSet.has(target)) throw renameErr;
        written.push(plan);
        if (plan.originalSymlinkTarget) {
          try {
            await fs5.unlink(target);
          } catch {
          }
        }
        await fs5.writeFile(target, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          try {
            await fs5.chmod(target, plan.originalMode);
          } catch {
          }
        }
        void renameErr;
      }
    }
  } catch (err) {
    const rollbackFailures = [];
    for (let i = written.length - 1; i >= 0; i--) {
      const item = written[i];
      const target = item.writeTargetPath;
      try {
        if (item.originalSymlinkTarget) {
          await fs5.unlink(target).catch(() => {
          });
          await fs5.symlink(item.originalSymlinkTarget, target);
        } else if (item.existed && item.originalBuffer !== null) {
          await fs5.writeFile(target, item.originalBuffer);
          if (item.originalMode !== null && process.platform !== "win32") {
            await fs5.chmod(target, item.originalMode);
          }
        } else if (!item.existed) {
          await fs5.unlink(target).catch((unlinkErr) => {
            if (unlinkErr.code !== "ENOENT") throw unlinkErr;
          });
        }
      } catch (rollbackErr) {
        rollbackFailures.push(`${item.relPath}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`);
      }
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      try {
        await fs5.rmdir(createdDirs[i]);
      } catch (cleanupErr) {
        if (cleanupErr.code !== "ENOENT") {
          rollbackFailures.push(`${createdDirs[i]}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    if (rollbackFailures.length > 0) {
      throw new Error(formatErrorBulletsWithinBytes(
        "Write failed (rollback incomplete; inspect affected files before retrying):",
        [`Original write error: ${message}`, ...rollbackFailures],
        DEFAULT_INLINE_MAX_BYTES
      ));
    }
    throw new Error(`Write failed (changes rolled back): ${message}`);
  }
}
function corruptedEditsError(items) {
  return {
    text: formatCorruptedArrayError({
      header: "Validation failed (0 files modified)",
      toolName: "apply_edits",
      items,
      fallbackAdvice: "fall back to built-in edit_file / write_file for this batch only. Use apply_edits again for the next batch."
    }),
    isError: true
  };
}
function resolveHunkFieldWithAliases(rawHunk, canonicalKey, aliasKeys) {
  const hasCanonical = rawHunk[canonicalKey] !== void 0;
  const presentAliases = aliasKeys.filter((key) => rawHunk[key] !== void 0);
  if (hasCanonical) {
    const canonicalVal = rawHunk[canonicalKey];
    for (const aliasKey of presentAliases) {
      if (rawHunk[aliasKey] !== canonicalVal) {
        return {
          ok: false,
          error: `conflicting '${canonicalKey}' and alias '${aliasKey}' (values differ; omit the alias or make them identical)`
        };
      }
    }
    return { ok: true, value: canonicalVal };
  }
  if (presentAliases.length === 0) {
    return { ok: true, value: void 0 };
  }
  const firstKey = presentAliases[0];
  const firstVal = rawHunk[firstKey];
  for (let k = 1; k < presentAliases.length; k++) {
    const otherKey = presentAliases[k];
    if (rawHunk[otherKey] !== firstVal) {
      return {
        ok: false,
        error: `conflicting aliases '${firstKey}' and '${otherKey}' (values differ; use '${canonicalKey}')`
      };
    }
  }
  return { ok: true, value: firstVal };
}
function normalizeEditHunk(rawHunk) {
  const targetRes = resolveHunkFieldWithAliases(rawHunk, "target", [
    "oldText",
    "old_string"
  ]);
  const replacementRes = resolveHunkFieldWithAliases(rawHunk, "replacement", [
    "newText",
    "new_string"
  ]);
  const errors = [];
  if (!targetRes.ok) errors.push(targetRes.error);
  if (!replacementRes.ok) errors.push(replacementRes.error);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    hunk: {
      ...rawHunk,
      target: targetRes.value,
      replacement: replacementRes.value
    }
  };
}
function formatErrorBulletsWithinBytes(heading, errors, maxBytes) {
  const full = `${heading}
- ${errors.join("\n- ")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const headingPrefix = `${heading}
`;
  const availBytes = maxBytes - Buffer.byteLength(headingPrefix, "utf8");
  if (availBytes <= 64 || errors.length <= 1) {
    return truncateWithByteNotice(full, maxBytes);
  }
  const fittedBullets = fitSectionsToByteBudget(
    errors.map((e) => `- ${e}`),
    availBytes,
    availBytes,
    "\n"
  );
  const assembled = `${headingPrefix}${fittedBullets}`;
  return Buffer.byteLength(assembled, "utf8") <= maxBytes ? assembled : truncateWithByteNotice(assembled, maxBytes);
}
function formatAppliedCountPhrase(totalCount, noOpCount, dryRun) {
  if (dryRun) {
    return noOpCount > 0 ? `${totalCount} valid (${noOpCount} unchanged)` : `${totalCount} valid`;
  }
  const writtenCount = totalCount - noOpCount;
  return noOpCount > 0 ? `${writtenCount} written, ${noOpCount} unchanged` : `${writtenCount} written`;
}
function formatAppliedSummaryCompact(totalCount, noOpCount, dryRun) {
  if (dryRun) {
    return noOpCount > 0 ? `${totalCount} file(s) valid (${noOpCount} unchanged)` : `${totalCount} file(s) valid`;
  }
  const writtenCount = totalCount - noOpCount;
  return noOpCount > 0 ? `${writtenCount} file(s) written, ${noOpCount} unchanged` : `${writtenCount} file(s) written`;
}
function compactSummaryLinesToBytes(header, summaryLines, noOpCount, maxBytes, options) {
  const dryRun = options?.dryRun ?? false;
  const full = `${header}
${summaryLines.join("\n")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const countSummary = formatAppliedSummaryCompact(summaryLines.length, noOpCount, dryRun);
  const totalPhrase = formatAppliedCountPhrase(summaryLines.length, noOpCount, dryRun);
  const minimal = options?.minimalFallback ?? `${header} (${countSummary}; list omitted to preserve verify diagnostics)`;
  const headerPrefix = `${header}
`;
  const kept = [];
  let usedBytes = Buffer.byteLength(headerPrefix, "utf8");
  for (let i = 0; i < summaryLines.length; i++) {
    const line = summaryLines[i];
    const remaining = summaryLines.length - (i + 1);
    const omitNotice = remaining > 0 ? `
... (+${remaining} more applied file(s) omitted; total ${totalPhrase})` : "";
    const lineBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (usedBytes + lineBytes + Buffer.byteLength(omitNotice, "utf8") > maxBytes) {
      break;
    }
    kept.push(line);
    usedBytes += lineBytes;
  }
  if (kept.length > 0) {
    const omitted = summaryLines.length - kept.length;
    return omitted > 0 ? `${headerPrefix}${kept.join("\n")}
... (+${omitted} more applied file(s) omitted; total ${totalPhrase})` : `${headerPrefix}${kept.join("\n")}`;
  }
  if (options?.truncateMinimal === false) {
    return minimal;
  }
  return Buffer.byteLength(minimal, "utf8") <= maxBytes ? minimal : truncateWithByteNotice(minimal, maxBytes);
}
function formatBestEffortPartialResult(params) {
  const {
    partialHeader,
    errors,
    summaryLines,
    noOpCount,
    dryRun,
    verifySkipped,
    maxBytes,
    diffBlocks
  } = params;
  const failedHeading = dryRun ? "Failed (correct these files and retry the full dry run):" : "Failed (retry all intended edits for these failed files; skip applied files):";
  const failedFull = `${failedHeading}
- ${errors.join("\n- ")}`;
  const appliedFull = `Applied:
${summaryLines.join("\n")}`;
  const verifyNote = verifySkipped ? "Verify skipped because failed file(s) remain; fix only the failed file(s) and re-run verify." : "";
  const joinSections = (failedText, appliedText) => {
    const parts = [partialHeader, failedText, appliedText];
    if (verifyNote) parts.push(verifyNote);
    return parts.join("\n\n");
  };
  const fullText = joinSections(failedFull, appliedFull);
  if (Buffer.byteLength(fullText, "utf8") <= maxBytes) {
    if (diffBlocks && diffBlocks.length > 0) {
      const remaining = maxBytes - Buffer.byteLength(fullText, "utf8") - 2;
      const packedDiff = packCompactDiffsWithinBudget(diffBlocks, remaining);
      if (packedDiff) {
        return `${fullText}

${packedDiff}`;
      }
    }
    return fullText;
  }
  const countSummary = formatAppliedSummaryCompact(summaryLines.length, noOpCount, dryRun);
  const minimalApplied = `Applied: ${countSummary} (list omitted to preserve failure diagnostics).`;
  const fixedBytes = Buffer.byteLength(partialHeader, "utf8") + 4 + // "\n\n" before failed + "\n\n" before applied
  (verifyNote ? 2 + Buffer.byteLength(verifyNote, "utf8") : 0);
  const minAppliedBytes = Math.min(
    Buffer.byteLength(appliedFull, "utf8"),
    Buffer.byteLength(minimalApplied, "utf8")
  );
  const maxFailedBytes = Math.max(256, maxBytes - fixedBytes - minAppliedBytes);
  const failedSection = formatErrorBulletsWithinBytes(
    failedHeading,
    errors,
    maxFailedBytes
  );
  const remainingForApplied = maxBytes - fixedBytes - Buffer.byteLength(failedSection, "utf8");
  const appliedSection = compactSummaryLinesToBytes(
    "Applied:",
    summaryLines,
    noOpCount,
    remainingForApplied,
    {
      dryRun,
      minimalFallback: minimalApplied,
      truncateMinimal: false
    }
  );
  const assembled = joinSections(failedSection, appliedSection);
  return Buffer.byteLength(assembled, "utf8") <= maxBytes ? assembled : truncateWithByteNotice(assembled, maxBytes);
}
function splitDiffLines(text) {
  if (text.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  if (text.endsWith("\n")) {
    return { lines: text.slice(0, -1).split("\n"), hasTrailingNewline: true };
  }
  return { lines: text.split("\n"), hasTrailingNewline: false };
}
function computeLineDiffOps(oldLines, newLines, oldBase = 0, newBase = 0) {
  const ops = [];
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    ops.push({
      kind: " ",
      line: oldLines[prefix],
      oldIdx: oldBase + prefix,
      newIdx: newBase + prefix
    });
    prefix++;
  }
  let suffix = 0;
  while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) {
    suffix++;
  }
  const aEnd = oldLines.length - suffix;
  const bEnd = newLines.length - suffix;
  const aLen = aEnd - prefix;
  const bLen = bEnd - prefix;
  if (aLen > 0 || bLen > 0) {
    if (aLen === 0) {
      for (let j = prefix; j < bEnd; j++) {
        ops.push({ kind: "+", line: newLines[j], oldIdx: oldBase + prefix, newIdx: newBase + j });
      }
    } else if (bLen === 0) {
      for (let i = prefix; i < aEnd; i++) {
        ops.push({ kind: "-", line: oldLines[i], oldIdx: oldBase + i, newIdx: newBase + prefix });
      }
    } else if (aLen * bLen <= DIFF_LCS_CELL_LIMIT) {
      const cols = bLen + 1;
      const dp = new Int32Array((aLen + 1) * cols);
      for (let i2 = aLen - 1; i2 >= 0; i2--) {
        const row = i2 * cols;
        const nextRow = (i2 + 1) * cols;
        for (let j2 = bLen - 1; j2 >= 0; j2--) {
          if (oldLines[prefix + i2] === newLines[prefix + j2]) {
            dp[row + j2] = dp[nextRow + j2 + 1] + 1;
          } else {
            const down = dp[nextRow + j2];
            const right = dp[row + j2 + 1];
            dp[row + j2] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < aLen && j < bLen) {
        if (oldLines[prefix + i] === newLines[prefix + j]) {
          ops.push({
            kind: " ",
            line: oldLines[prefix + i],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          ops.push({
            kind: "-",
            line: oldLines[prefix + i],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          i++;
        } else {
          ops.push({
            kind: "+",
            line: newLines[prefix + j],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          j++;
        }
      }
      while (i < aLen) {
        ops.push({
          kind: "-",
          line: oldLines[prefix + i],
          oldIdx: oldBase + prefix + i,
          newIdx: newBase + prefix + j
        });
        i++;
      }
      while (j < bLen) {
        ops.push({
          kind: "+",
          line: newLines[prefix + j],
          oldIdx: oldBase + prefix + i,
          newIdx: newBase + prefix + j
        });
        j++;
      }
    } else {
      for (let i = prefix; i < aEnd; i++) {
        ops.push({ kind: "-", line: oldLines[i], oldIdx: oldBase + i, newIdx: newBase + prefix });
      }
      for (let j = prefix; j < bEnd; j++) {
        ops.push({ kind: "+", line: newLines[j], oldIdx: oldBase + aEnd, newIdx: newBase + j });
      }
    }
  }
  for (let s = 0; s < suffix; s++) {
    const oldI = aEnd + s;
    const newI = bEnd + s;
    ops.push({
      kind: " ",
      line: oldLines[oldI],
      oldIdx: oldBase + oldI,
      newIdx: newBase + newI
    });
  }
  return ops;
}
function formatUnifiedHunksFromOps(ops, contextLines = DIFF_CONTEXT_LINES) {
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== " ") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return [];
  const clusters = [];
  let clusterStart = changeIndices[0];
  let clusterEnd = changeIndices[0];
  for (let i = 1; i < changeIndices.length; i++) {
    const idx = changeIndices[i];
    if (idx - clusterEnd <= contextLines * 2 + 1) {
      clusterEnd = idx;
    } else {
      clusters.push({ start: clusterStart, end: clusterEnd });
      clusterStart = idx;
      clusterEnd = idx;
    }
  }
  clusters.push({ start: clusterStart, end: clusterEnd });
  return clusters.map(({ start, end }) => {
    const winStart = Math.max(0, start - contextLines);
    const winEnd = Math.min(ops.length - 1, end + contextLines);
    const hunkOps = ops.slice(winStart, winEnd + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const op of hunkOps) {
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
    }
    const firstOp = hunkOps[0];
    const oldStart = oldCount === 0 ? firstOp.oldIdx : firstOp.oldIdx + 1;
    const newStart = newCount === 0 ? firstOp.newIdx : firstOp.newIdx + 1;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    const body = hunkOps.map((op) => `${op.kind}${op.line}`);
    return `${header}
${body.join("\n")}`;
  });
}
function buildCompactDiffForHunkPlans(relPath, normalizedOriginal, spans) {
  if (spans.length === 0) return "";
  const lineStarts = computeLineStarts(normalizedOriginal);
  const { lines: oldLines, hasTrailingNewline: oldTrailingNl } = splitDiffLines(normalizedOriginal);
  const maxLineIdx = Math.max(0, oldLines.length - 1);
  const rawGroups = [];
  for (const span of spans) {
    const rawStartLine = offsetToLine(lineStarts, span.start) - 1;
    const startLineIdx = Math.min(maxLineIdx, rawStartLine);
    let endLineIdx = span.end > span.start ? Math.min(maxLineIdx, offsetToLine(lineStarts, span.end - 1) - 1) : startLineIdx;
    if (endLineIdx < oldLines.length - 1 && span.end > span.start && normalizedOriginal[span.end - 1] === "\n" && (span.replacement.length > 0 || span.start > (lineStarts[startLineIdx] ?? 0)) && !span.replacement.endsWith("\n")) {
      endLineIdx++;
    }
    const prev = rawGroups[rawGroups.length - 1];
    if (prev && startLineIdx <= prev.endLineIdx + DIFF_CONTEXT_LINES * 2 + 1) {
      prev.endLineIdx = Math.max(prev.endLineIdx, endLineIdx);
      prev.spans.push(span);
    } else {
      rawGroups.push({ startLineIdx, endLineIdx, spans: [span] });
    }
  }
  const computeRegionNewText = (group) => {
    const byteStart = lineStarts[group.startLineIdx] ?? 0;
    const byteEnd = group.endLineIdx + 1 < lineStarts.length && group.endLineIdx + 1 < oldLines.length ? lineStarts[group.endLineIdx + 1] : normalizedOriginal.length;
    const pieces = [];
    let cursor = byteStart;
    for (const sp of group.spans) {
      pieces.push(normalizedOriginal.slice(cursor, sp.start));
      pieces.push(sp.replacement);
      cursor = sp.end;
    }
    pieces.push(normalizedOriginal.slice(cursor, byteEnd));
    return pieces.join("");
  };
  const groups = [];
  let gi = 0;
  while (gi < rawGroups.length) {
    const current = {
      startLineIdx: rawGroups[gi].startLineIdx,
      endLineIdx: rawGroups[gi].endLineIdx,
      spans: [...rawGroups[gi].spans]
    };
    gi++;
    while (true) {
      while (gi < rawGroups.length && rawGroups[gi].startLineIdx <= current.endLineIdx + DIFF_CONTEXT_LINES * 2 + 1) {
        const nxt = rawGroups[gi];
        current.endLineIdx = Math.max(current.endLineIdx, nxt.endLineIdx);
        current.spans.push(...nxt.spans);
        gi++;
      }
      if (current.endLineIdx >= oldLines.length - 1) {
        break;
      }
      const regionNewText = computeRegionNewText(current);
      if (regionNewText.length === 0 || regionNewText.endsWith("\n")) {
        break;
      }
      current.endLineIdx++;
    }
    groups.push(current);
  }
  const allHunks = [];
  let cumulativeDelta = 0;
  for (const group of groups) {
    const regionStart = group.startLineIdx;
    const regionEnd = group.endLineIdx;
    const regionNewText = computeRegionNewText(group);
    const regionOldLines = oldLines.slice(regionStart, regionEnd + 1);
    const regionNewLines = splitDiffLines(regionNewText).lines;
    const ctxBeforeStart = Math.max(0, regionStart - DIFF_CONTEXT_LINES);
    const ctxAfterEnd = Math.min(oldLines.length - 1, regionEnd + DIFF_CONTEXT_LINES);
    const newRegionStart = regionStart + cumulativeDelta;
    const ops = [];
    for (let i = ctxBeforeStart; i < regionStart; i++) {
      ops.push({
        kind: " ",
        line: oldLines[i],
        oldIdx: i,
        newIdx: i + cumulativeDelta
      });
    }
    ops.push(
      ...computeLineDiffOps(regionOldLines, regionNewLines, regionStart, newRegionStart)
    );
    const afterNewDelta = cumulativeDelta + (regionNewLines.length - regionOldLines.length);
    for (let i = regionEnd + 1; i <= ctxAfterEnd; i++) {
      ops.push({
        kind: " ",
        line: oldLines[i],
        oldIdx: i,
        newIdx: i + afterNewDelta
      });
    }
    allHunks.push(...formatUnifiedHunksFromOps(ops, DIFF_CONTEXT_LINES));
    cumulativeDelta = afterNewDelta;
  }
  if (allHunks.length === 0) {
    const lastOld = oldLines.length;
    const lastNew = lastOld + cumulativeDelta;
    const note = oldTrailingNl ? "trailing newline removed" : "trailing newline added";
    allHunks.push(`@@ -${lastOld},0 +${lastNew},0 @@
\\ ${note}`);
  }
  return `--- a/${relPath}
+++ b/${relPath}
${allHunks.join("\n")}`;
}
function buildCompactDiffForCreate(relPath, originalBuffer, createBodyNormalized, existed) {
  const { lines: newLines, hasTrailingNewline: newTrailingNl } = splitDiffLines(createBodyNormalized);
  if (!existed || !originalBuffer) {
    if (newLines.length === 0) {
      return `--- /dev/null
+++ b/${relPath}
@@ -0,0 +0,0 @@
 (empty file)`;
    }
    const shown = newLines.slice(0, CREATED_DIFF_MAX_LINES);
    const omitted = newLines.length - shown.length;
    const body = shown.map((l) => `+${l}`).join("\n");
    const suffix = omitted > 0 ? `
... (+${omitted} more created line(s))` : "";
    return `--- /dev/null
+++ b/${relPath}
@@ -0,0 +1,${newLines.length} @@
${body}${suffix}`;
  }
  const rawOld = (hasUtf8Bom(originalBuffer) ? originalBuffer.subarray(3) : originalBuffer).toString("utf8");
  const { lines: oldLines, hasTrailingNewline: oldTrailingNl } = splitDiffLines(
    rawOld.replace(/\r\n/g, "\n")
  );
  const ops = computeLineDiffOps(oldLines, newLines, 0, 0);
  const hunks = formatUnifiedHunksFromOps(ops, DIFF_CONTEXT_LINES);
  if (hunks.length === 0) {
    if (oldTrailingNl === newTrailingNl) return "";
    const note = oldTrailingNl ? "trailing newline removed" : "trailing newline added";
    hunks.push(`@@ -${oldLines.length},0 +${newLines.length},0 @@
\\ ${note}`);
  }
  return `--- a/${relPath}
+++ b/${relPath}
${hunks.join("\n")}`;
}
function packCompactDiffsWithinBudget(diffBlocks, maxBytes) {
  if (diffBlocks.length === 0 || maxBytes < 140) return "";
  const joined = diffBlocks.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) {
    return joined;
  }
  const footer = "\n... [diff truncated to fit 8800B budget; line stats above remain complete]";
  const contentBudget = maxBytes - Buffer.byteLength(footer, "utf8");
  if (contentBudget < 80) return "";
  const kept = [];
  let usedBytes = 0;
  let truncated = false;
  for (const block of diffBlocks) {
    const sepBeforeBlock = kept.length > 0 ? 1 : 0;
    const blockBytes = sepBeforeBlock + Buffer.byteLength(block, "utf8");
    if (usedBytes + blockBytes <= contentBudget) {
      kept.push(...block.split("\n"));
      usedBytes += blockBytes;
      continue;
    }
    const blockLines = block.split("\n");
    const candidateLines = [];
    let candidateBytes = usedBytes;
    let lastBodyEnd = 0;
    for (let lineIdx = 0; lineIdx < blockLines.length; lineIdx++) {
      const line = blockLines[lineIdx];
      const sep = kept.length > 0 || candidateLines.length > 0 ? 1 : 0;
      const lineBytes = sep + Buffer.byteLength(line, "utf8");
      if (candidateBytes + lineBytes > contentBudget) {
        break;
      }
      candidateLines.push(line);
      candidateBytes += lineBytes;
      if (lineIdx >= 2 && !line.startsWith("@@ ")) {
        lastBodyEnd = candidateLines.length;
      }
    }
    truncated = true;
    if (lastBodyEnd > 0) {
      const validSlice = candidateLines.slice(0, lastBodyEnd);
      const validText = validSlice.join("\n");
      usedBytes += (kept.length > 0 ? 1 : 0) + Buffer.byteLength(validText, "utf8");
      kept.push(...validSlice);
      break;
    }
  }
  if (kept.length === 0) {
    return truncated ? "... [diff omitted to fit 8800B budget; line stats above remain complete]" : "";
  }
  return truncated ? `${kept.join("\n")}${footer}` : kept.join("\n");
}
async function runApplyEdits(input, testHooks) {
  const parsedEdits = parseMaybeJsonArray(input?.edits);
  if (!parsedEdits.ok) {
    if (parsedEdits.kind === "corrupted_literal" || parsedEdits.kind === "wrong_type" && (typeof input?.edits === "boolean" || input?.edits === null)) {
      return corruptedEditsError([
        {
          label: "edits",
          value: parsedEdits.kind === "corrupted_literal" ? parsedEdits.value : input.edits,
          expected: "an array of edit objects"
        }
      ]);
    }
    if (parsedEdits.kind === "invalid_json") {
      return {
        text: withValidationExample(
          `Error: 'edits' is not a valid JSON array (0 files modified): ${parsedEdits.detail}`,
          TOOL_VALIDATION_EXAMPLES.apply_edits
        ),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'edits' must be a non-empty JSON array string (or array) of file edit objects.",
        TOOL_VALIDATION_EXAMPLES.apply_edits
      ),
      isError: true
    };
  }
  const rawEdits = parsedEdits.value;
  if (rawEdits.length === 0) {
    return corruptedEditsError([
      { label: "edits", value: rawEdits, expected: "a non-empty array of edit objects" }
    ]);
  }
  if (rawEdits.length > 50) {
    return {
      text: "Error: 'edits' supports at most 50 file entries per call.",
      isError: true
    };
  }
  const corruptedItems = [];
  const normalizedEdits = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const rawEntry = rawEdits[i];
    if (!isPlainObject(rawEntry)) {
      corruptedItems.push({ label: `edits[${i}]`, value: rawEntry, expected: "an edit object" });
      continue;
    }
    let normalizedHunks;
    const hunkAliasErrors = [];
    if (rawEntry.hunks !== void 0) {
      const parsedHunks = parseMaybeJsonArray(rawEntry.hunks);
      if (!parsedHunks.ok) {
        corruptedItems.push({
          label: `edits[${i}].hunks`,
          value: parsedHunks.kind === "corrupted_literal" ? parsedHunks.value : rawEntry.hunks,
          expected: "an array of hunk objects"
        });
        continue;
      }
      let hunkCorrupted = false;
      const resolvedHunks = [];
      for (let j = 0; j < parsedHunks.value.length; j++) {
        const rawHunk = parsedHunks.value[j];
        if (!isPlainObject(rawHunk)) {
          corruptedItems.push({
            label: `edits[${i}].hunks[${j}]`,
            value: rawHunk,
            expected: "a hunk object"
          });
          hunkCorrupted = true;
          continue;
        }
        const normRes = normalizeEditHunk(rawHunk);
        if (!normRes.ok) {
          for (const message of normRes.errors) {
            hunkAliasErrors.push({ hunkIndex: j, message });
          }
        } else {
          resolvedHunks.push(normRes.hunk);
        }
      }
      if (hunkCorrupted) continue;
      normalizedHunks = resolvedHunks;
    }
    normalizedEdits.push({
      path: rawEntry.path,
      hunks: normalizedHunks,
      create: rawEntry.create,
      overwrite: rawEntry.overwrite,
      ...hunkAliasErrors.length > 0 ? { hunkAliasErrors } : {}
    });
  }
  if (corruptedItems.length > 0) {
    return corruptedEditsError(corruptedItems);
  }
  let validatedVerify = null;
  if (input.verify !== void 0) {
    if (typeof input.verify === "string") {
      if (input.verify.trim()) {
        validatedVerify = { command: input.verify };
      }
    } else if (isPlainObject(input.verify)) {
      const cmd = input.verify.command;
      if (typeof cmd !== "string" || !cmd.trim()) {
        return {
          text: withValidationExample(
            "Validation failed (0 files modified):\n- 'verify.command' must be a non-empty string.",
            TOOL_VALIDATION_EXAMPLES.apply_edits
          ),
          isError: true
        };
      }
      if (input.verify.cwd !== void 0 && typeof input.verify.cwd !== "string") {
        return {
          text: withValidationExample(
            "Validation failed (0 files modified):\n- 'verify.cwd' must be a string.",
            TOOL_VALIDATION_EXAMPLES.apply_edits
          ),
          isError: true
        };
      }
      const rawSpecTimeout = input.verify.timeoutSec;
      const parsedSpecTimeout = typeof rawSpecTimeout === "number" || typeof rawSpecTimeout === "string" && rawSpecTimeout.trim() !== "" ? Number(rawSpecTimeout) : void 0;
      validatedVerify = {
        command: cmd,
        cwd: input.verify.cwd,
        timeoutSec: parsedSpecTimeout !== void 0 && Number.isFinite(parsedSpecTimeout) ? parsedSpecTimeout : void 0
      };
    } else {
      return {
        text: withValidationExample(
          "Validation failed (0 files modified):\n- 'verify' must be a command string or { command, cwd?, timeoutSec? } object.",
          TOOL_VALIDATION_EXAMPLES.apply_edits
        ),
        isError: true
      };
    }
  }
  if (input.diff !== void 0 && typeof input.diff !== "boolean") {
    return {
      text: withValidationExample(
        "Validation failed (0 files modified):\n- 'diff' must be a boolean.",
        TOOL_VALIDATION_EXAMPLES.apply_edits
      ),
      isError: true
    };
  }
  const includeDiff = input.diff === true;
  const baseCwd = resolvePath(input.cwd || process.cwd());
  const allowOutsideCwd = isOutsideCwdWriteAllowed();
  const canonicalBaseCwd = await canonicalizeTargetPath(baseCwd);
  if (!input.dryRun && validatedVerify?.cwd) {
    const resolvedVerifyCwd = resolvePath(validatedVerify.cwd, baseCwd);
    const canonicalVerifyCwd = await canonicalizeTargetPath(resolvedVerifyCwd);
    if (!allowOutsideCwd && (!isPathWithinDir(resolvedVerifyCwd, baseCwd) || !isPathWithinDir(canonicalVerifyCwd, canonicalBaseCwd))) {
      return {
        text: `Validation failed (0 files modified):
- 'verify.cwd' escapes workspace cwd (${baseCwd}): ${validatedVerify.cwd}. Pass the target project's 'cwd' explicitly, or set AGY_FAST_ALLOW_OUTSIDE_CWD=1 if cross-workspace execution is intentional.`,
        isError: true
      };
    }
    try {
      const st = await fs5.stat(resolvedVerifyCwd);
      if (!st.isDirectory()) {
        return {
          text: `Validation failed (0 files modified):
- 'verify.cwd' is not a directory: ${validatedVerify.cwd}`,
          isError: true
        };
      }
    } catch {
      return {
        text: `Validation failed (0 files modified):
- 'verify.cwd' directory not found: ${validatedVerify.cwd}`,
        isError: true
      };
    }
  }
  const mergedByPath = /* @__PURE__ */ new Map();
  const bestEffort = Boolean(input.bestEffort);
  const errors = [];
  const preValidationFailedKeys = /* @__PURE__ */ new Set();
  let hasSecurityValidationError = false;
  const resolvedPaths = await Promise.all(
    normalizedEdits.map(async (entry) => {
      if (typeof entry.path !== "string" || !entry.path.trim()) {
        return null;
      }
      const absPath = resolvePath(entry.path, baseCwd);
      const writeTargetPath = await canonicalizeTargetPath(absPath);
      return { absPath, writeTargetPath };
    })
  );
  for (let i = 0; i < normalizedEdits.length; i++) {
    const entry = normalizedEdits[i];
    const resolved = resolvedPaths[i];
    if (!resolved) {
      preValidationFailedKeys.add(`__invalid_index_${i}`);
      errors.push(`edits[${i}]: 'path' must be a non-empty string`);
      if (entry.hunkAliasErrors) {
        for (const err of entry.hunkAliasErrors) {
          errors.push(`edits[${i}] hunk #${err.hunkIndex + 1}: ${err.message}`);
        }
      }
      continue;
    }
    const { absPath, writeTargetPath } = resolved;
    const relPath = toPosixPath(path5.relative(baseCwd, absPath)) || path5.basename(absPath);
    const markPreValidationFailed = () => {
      preValidationFailedKeys.add(writeTargetPath);
      mergedByPath.delete(writeTargetPath);
    };
    if (entry.hunkAliasErrors && entry.hunkAliasErrors.length > 0) {
      for (const err of entry.hunkAliasErrors) {
        errors.push(`${relPath} hunk #${err.hunkIndex + 1}: ${err.message}`);
      }
      markPreValidationFailed();
      continue;
    }
    if (!allowOutsideCwd && (!isPathWithinDir(absPath, baseCwd) || !isPathWithinDir(writeTargetPath, canonicalBaseCwd))) {
      hasSecurityValidationError = true;
      errors.push(
        `${relPath}: refusing to write outside workspace cwd (${baseCwd}). Pass the target project's 'cwd' explicitly, or set AGY_FAST_ALLOW_OUTSIDE_CWD=1 if cross-workspace writes are intentional`
      );
      markPreValidationFailed();
      continue;
    }
    if (isGitInternalPath(absPath) || isGitInternalPath(writeTargetPath)) {
      hasSecurityValidationError = true;
      errors.push(`${relPath}: refusing to modify Git internal metadata path (.git)`);
      markPreValidationFailed();
      continue;
    }
    const hasCreate = typeof entry.create === "string";
    const hasHunks = Array.isArray(entry.hunks) && entry.hunks.length > 0;
    if (!hasCreate && !hasHunks) {
      errors.push(`${relPath}: must specify either non-empty 'hunks' or 'create'`);
      markPreValidationFailed();
      continue;
    }
    if (hasCreate && hasHunks) {
      errors.push(`${relPath}: cannot specify both 'create' and 'hunks' on the same entry`);
      markPreValidationFailed();
      continue;
    }
    if (preValidationFailedKeys.has(writeTargetPath)) {
      continue;
    }
    const existing = mergedByPath.get(writeTargetPath);
    if (!existing) {
      mergedByPath.set(writeTargetPath, {
        absPath,
        writeTargetPath,
        relPath,
        create: hasCreate ? entry.create : void 0,
        overwrite: entry.overwrite,
        hunks: hasHunks ? [...entry.hunks] : []
      });
    } else {
      if (hasCreate || existing.create !== void 0) {
        errors.push(`${relPath}: duplicate entries cannot mix 'create' with other edits`);
        markPreValidationFailed();
        continue;
      }
      existing.hunks.push(...entry.hunks);
    }
  }
  if (errors.length > 0 && (!bestEffort || hasSecurityValidationError || mergedByPath.size === 0)) {
    const exampleSuffix = `
Example: ${TOOL_VALIDATION_EXAMPLES.apply_edits}`;
    const exampleSuffixBytes = Buffer.byteLength(exampleSuffix, "utf8");
    const formatted = formatErrorBulletsWithinBytes(
      "Validation failed (0 files modified):",
      errors,
      DEFAULT_INLINE_MAX_BYTES - exampleSuffixBytes
    );
    return {
      text: withValidationExample(formatted, TOOL_VALIDATION_EXAMPLES.apply_edits),
      isError: true
    };
  }
  const prefetchedFiles = /* @__PURE__ */ new Map();
  await Promise.all(
    [...mergedByPath.values()].filter((item) => item.create === void 0).map(async (item) => {
      try {
        const data = await readTextFile(item.writeTargetPath);
        prefetchedFiles.set(item.writeTargetPath, { ok: true, data });
      } catch (error) {
        prefetchedFiles.set(item.writeTargetPath, { ok: false, error });
      }
    })
  );
  const plans = [];
  for (const item of mergedByPath.values()) {
    if (item.create !== void 0) {
      let exists = false;
      let originalBuffer = null;
      let originalMode = null;
      let originalSymlinkTarget = null;
      try {
        const lst = await fs5.lstat(item.writeTargetPath);
        let st = null;
        try {
          st = await fs5.stat(item.writeTargetPath);
        } catch (statErr) {
          if (lst.isSymbolicLink() && statErr?.code === "ENOENT") {
            exists = true;
            if (!item.overwrite) {
              errors.push(
                `${item.relPath}: dangling symlink already exists (set overwrite: true to replace it)`
              );
              continue;
            }
            originalSymlinkTarget = await fs5.readlink(item.writeTargetPath);
          } else {
            throw statErr;
          }
        }
        if (st) {
          if (st.isDirectory()) {
            errors.push(`${item.relPath}: target path is a directory`);
            continue;
          }
          exists = true;
          if (!item.overwrite) {
            errors.push(
              `${item.relPath}: file already exists (set overwrite: true to replace it)`
            );
            continue;
          }
          originalMode = st.mode & 4095;
          const origRes = await readOverwriteOriginal(
            item.writeTargetPath,
            st.size,
            item.relPath
          );
          if (!origRes.ok) {
            errors.push(origRes.error);
            continue;
          }
          originalBuffer = origRes.buffer;
        }
      } catch (err) {
        if (err?.code === "ENOENT") {
          exists = false;
          originalBuffer = null;
          originalMode = null;
        } else {
          errors.push(
            `${item.relPath}: ${err instanceof Error ? err.message : String(err)}`
          );
          continue;
        }
      }
      const originalHadBom = originalBuffer ? hasUtf8Bom(originalBuffer) : false;
      const oldLines = originalBuffer ? countLines((originalHadBom ? originalBuffer.subarray(3) : originalBuffer).toString("utf8")) : 0;
      const newContent2 = originalHadBom && !item.create.startsWith("\uFEFF") ? `\uFEFF${item.create}` : item.create;
      const isNoOp2 = exists && originalBuffer !== null && originalSymlinkTarget === null && Buffer.byteLength(newContent2, "utf8") === originalBuffer.length && Buffer.from(newContent2, "utf8").equals(originalBuffer);
      const createBody = item.create.startsWith("\uFEFF") ? item.create.slice(1) : item.create;
      const newLines = countLines(createBody);
      const diffText2 = includeDiff && !isNoOp2 ? buildCompactDiffForCreate(
        item.relPath,
        originalBuffer,
        createBody.replace(/\r\n/g, "\n"),
        exists
      ) : void 0;
      plans.push({
        absPath: item.absPath,
        writeTargetPath: item.writeTargetPath,
        relPath: item.relPath,
        existed: exists,
        originalBuffer,
        originalMode,
        originalSymlinkTarget,
        newContent: newContent2,
        hunkCount: 1,
        lineDelta: isNoOp2 ? 0 : newLines - oldLines,
        created: !exists,
        isNoOp: isNoOp2,
        diffText: diffText2
      });
      continue;
    }
    let fileData;
    const prefetched = prefetchedFiles.get(item.writeTargetPath);
    if (prefetched) {
      if (!prefetched.ok) {
        const err = prefetched.error;
        errors.push(
          `${item.relPath}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      fileData = prefetched.data;
    } else {
      try {
        fileData = await readTextFile(item.writeTargetPath);
      } catch (err) {
        errors.push(
          `${item.relPath}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
    }
    if (!isUtf8(fileData.rawBuffer)) {
      errors.push(
        `${item.relPath}: file is not valid UTF-8 (hunk edits would corrupt non-UTF-8 bytes; convert to UTF-8 first or rewrite the whole file with create + overwrite: true)`
      );
      continue;
    }
    const normalizedOriginal = fileData.mixedEol || fileData.eol === "\r\n" ? fileData.rawContent.replace(/\r\n/g, "\n") : fileData.rawContent;
    const planned = planHunksForContent(normalizedOriginal, item.hunks, item.relPath);
    if (planned.errors.length > 0) {
      errors.push(...planned.errors);
      continue;
    }
    const normalizedUnchanged = planned.newNormalized === normalizedOriginal;
    let newContent = "";
    let isNoOp = normalizedUnchanged;
    if (!normalizedUnchanged) {
      const finalContent = fileData.mixedEol ? applySpansPreservingMixedEol(
        fileData.rawContent,
        normalizedOriginal.length,
        planned.spans,
        fileData.eol
      ) : fileData.eol === "\r\n" ? planned.newNormalized.replace(/\n/g, "\r\n") : planned.newNormalized;
      newContent = fileData.hasBom && !finalContent.startsWith("\uFEFF") ? `\uFEFF${finalContent}` : finalContent;
      isNoOp = Buffer.byteLength(newContent, "utf8") === fileData.rawBuffer.length && Buffer.from(newContent, "utf8").equals(fileData.rawBuffer);
    }
    const lineDelta = normalizedUnchanged ? 0 : countLines(planned.newNormalized) - countLines(normalizedOriginal);
    const diffText = includeDiff && !isNoOp ? buildCompactDiffForHunkPlans(
      item.relPath,
      normalizedOriginal,
      planned.spans
    ) : void 0;
    plans.push({
      absPath: item.absPath,
      writeTargetPath: item.writeTargetPath,
      relPath: item.relPath,
      existed: true,
      originalBuffer: fileData.rawBuffer,
      originalMode: fileData.mode,
      newContent,
      hunkCount: planned.appliedMatches,
      lineDelta,
      created: false,
      isNoOp,
      ...planned.shiftedHunks.length > 0 ? { shiftedHunks: planned.shiftedHunks } : {},
      diffText
    });
  }
  if (errors.length > 0 && (!bestEffort || plans.length === 0)) {
    const heading = bestEffort ? "Edit aborted (0 files modified):" : "Atomic edit aborted (0 files modified):";
    const prefix = `${heading}
Retry the full corrected batch.`;
    const hasSchemaTypeError = errors.some(
      (e) => e.includes("'target' must be") || e.includes("'replacement' must be") || e.includes("must be an object with 'target' and 'replacement'")
    );
    if (hasSchemaTypeError) {
      const exampleSuffix = `
Example: ${TOOL_VALIDATION_EXAMPLES.apply_edits}`;
      const exampleSuffixBytes = Buffer.byteLength(exampleSuffix, "utf8");
      const formatted = formatErrorBulletsWithinBytes(
        prefix,
        errors,
        DEFAULT_INLINE_MAX_BYTES - exampleSuffixBytes
      );
      return {
        text: withValidationExample(formatted, TOOL_VALIDATION_EXAMPLES.apply_edits),
        isError: true
      };
    }
    return {
      text: formatErrorBulletsWithinBytes(prefix, errors, DEFAULT_INLINE_MAX_BYTES),
      isError: true
    };
  }
  if (!input.dryRun) {
    try {
      await commitPlannedWrites(plans);
    } catch (err) {
      return {
        text: truncateWithByteNotice(err instanceof Error ? err.message : String(err), DEFAULT_INLINE_MAX_BYTES),
        isError: true
      };
    }
  }
  const summaryLines = plans.map((p) => {
    if (p.isNoOp) {
      return `- ${p.relPath}: unchanged (no-op: replacement identical to target)`;
    }
    const deltaStr = p.lineDelta >= 0 ? `+${p.lineDelta}` : `${p.lineDelta}`;
    const shiftedNote = p.shiftedHunks && p.shiftedHunks.length > 0 ? `; auto-shifted ${p.shiftedHunks.join(", ")}` : "";
    const action = p.created ? "created" : `updated (${p.hunkCount} match${p.hunkCount === 1 ? "" : "es"}${shiftedNote})`;
    return `- ${p.relPath}: ${action}, lines ${deltaStr}`;
  });
  const noOpCount = plans.filter((p) => p.isNoOp).length;
  const writtenCount = plans.length - noOpCount;
  if (bestEffort && errors.length > 0) {
    const totalFiles = mergedByPath.size + preValidationFailedKeys.size;
    const failedFileCount = Math.max(1, totalFiles - plans.length);
    const unchangedSuffix = noOpCount > 0 ? `, ${noOpCount} unchanged` : "";
    const partialHeader = input.dryRun ? `Partial dry-run (${plans.length}/${totalFiles} file(s) valid; ${failedFileCount} file(s) failed):` : `Partial edit applied (${writtenCount}/${totalFiles} file(s) written${unchangedSuffix}; ${failedFileCount} file(s) failed \u2014 do NOT re-send applied files):`;
    const diffBlocks = includeDiff ? plans.map((p) => p.diffText).filter((d) => Boolean(d)) : void 0;
    return {
      text: formatBestEffortPartialResult({
        partialHeader,
        errors,
        summaryLines,
        noOpCount,
        dryRun: Boolean(input.dryRun),
        verifySkipped: Boolean(!input.dryRun && validatedVerify),
        maxBytes: DEFAULT_INLINE_MAX_BYTES,
        diffBlocks
      }),
      isError: true
    };
  }
  const header = input.dryRun ? `Dry run validated ${plans.length} file(s) (0 files modified):` : noOpCount > 0 ? `Applied edits to ${writtenCount} file(s) (${noOpCount} unchanged):` : `Applied edits to ${plans.length} file(s):`;
  const appliedFull = `${header}
${summaryLines.join("\n")}`;
  if (!input.dryRun && validatedVerify) {
    const verifySpec = validatedVerify;
    const verifyCwd = verifySpec.cwd ? resolvePath(verifySpec.cwd, baseCwd) : baseCwd;
    const timeoutCandidate = verifySpec.timeoutSec ?? input.verifyTimeoutSec;
    const hasExplicitVerifyTimeout = (typeof timeoutCandidate === "number" || typeof timeoutCandidate === "string" && timeoutCandidate.trim() !== "") && Number.isFinite(Number(timeoutCandidate));
    const defaultVerifyTimeoutMs = testHooks?.defaultVerifyTimeoutMs !== void 0 && Number.isFinite(testHooks.defaultVerifyTimeoutMs) && testHooks.defaultVerifyTimeoutMs > 0 ? Math.trunc(testHooks.defaultVerifyTimeoutMs) : 6e4;
    const timeoutMs = hasExplicitVerifyTimeout ? Math.max(1, Math.min(MCP_CALL_BUDGET_SEC, Math.trunc(Number(timeoutCandidate)))) * 1e3 : defaultVerifyTimeoutMs;
    const rawMaxVerifyChars = Number(input.maxVerifyChars ?? 4e3);
    const maxVerifyChars = Number.isFinite(rawMaxVerifyChars) ? Math.max(300, Math.min(7500, Math.trunc(rawMaxVerifyChars))) : 4e3;
    const res = await runShellCommandAsync(verifySpec.command, {
      cwd: verifyCwd,
      timeoutMs
    });
    const status = res.timedOut ? "TIMEOUT" : res.error ? "ERROR" : res.exitCode === 0 ? "PASS" : `FAIL (${formatExitFailureLabel(res.exitCode, res.signal)})`;
    const verifyPrefix = `

Verify [${status} in ${res.durationMs}ms] \`${verifySpec.command}\`:
`;
    const preparedVerify = prepareCompactCommandOutput({
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      error: res.error
    });
    const verifyScopedHeader = status === "PASS" ? header : `${header} [VERIFY ${status} \u2014 fix before proceeding]`;
    const verifyAppliedFull = `${verifyScopedHeader}
${summaryLines.join("\n")}`;
    const minApplied = `${verifyScopedHeader} (${formatAppliedSummaryCompact(summaryLines.length, noOpCount, false)}; list omitted to preserve verify diagnostics)`;
    const reservedForApplied = status === "PASS" ? Math.min(
      Buffer.byteLength(appliedFull, "utf8"),
      DEFAULT_INLINE_MAX_BYTES - 512
    ) : Math.min(
      Buffer.byteLength(verifyAppliedFull, "utf8"),
      Buffer.byteLength(minApplied, "utf8")
    );
    const maxVerifyBodyBytes = Math.max(
      256,
      DEFAULT_INLINE_MAX_BYTES - reservedForApplied - Buffer.byteLength(verifyPrefix, "utf8")
    );
    const renderVerifyResponse = (bodyCharLimit, bodyByteLimit, totalByteLimit) => {
      let targetChars = Math.min(bodyCharLimit, bodyByteLimit);
      let rendered = renderPreparedCompactCommandOutput(
        preparedVerify,
        targetChars
      );
      let formatted = rendered.text;
      let verifyTruncated = rendered.truncated;
      for (let iter = 0; iter < 4; iter++) {
        const actualBytes = Buffer.byteLength(formatted, "utf8");
        if (actualBytes <= bodyByteLimit || targetChars <= 64) break;
        targetChars = Math.max(
          64,
          Math.floor(targetChars * (bodyByteLimit / actualBytes) * 0.94)
        );
        rendered = renderPreparedCompactCommandOutput(
          preparedVerify,
          targetChars
        );
        formatted = rendered.text;
        if (rendered.truncated) verifyTruncated = true;
      }
      if (Buffer.byteLength(formatted, "utf8") > bodyByteLimit) {
        formatted = truncateHeadTailWithByteNotice(formatted, bodyByteLimit);
        verifyTruncated = true;
      }
      const verifySection = `${verifyPrefix}${formatted}`;
      const remainingAppliedBytes = totalByteLimit - Buffer.byteLength(verifySection, "utf8");
      const appliedSection2 = compactSummaryLinesToBytes(
        verifyScopedHeader,
        summaryLines,
        noOpCount,
        Math.max(64, remainingAppliedBytes)
      );
      const combined = `${appliedSection2}${verifySection}`;
      if (Buffer.byteLength(combined, "utf8") <= totalByteLimit) {
        return { text: combined, appliedSection: appliedSection2, verifyTruncated };
      }
      return {
        text: truncateWithByteNotice(combined, totalByteLimit),
        appliedSection: appliedSection2,
        verifyTruncated: true
      };
    };
    const initialVerify = renderVerifyResponse(
      maxVerifyChars,
      maxVerifyBodyBytes,
      DEFAULT_INLINE_MAX_BYTES
    );
    let finalText = initialVerify.text;
    let appliedSection = initialVerify.appliedSection;
    let spillFooter = "";
    if (initialVerify.verifyTruncated) {
      const rawOut = normalizeTerminalOutput(res.stdout);
      const rawErr = normalizeTerminalOutput(res.stderr);
      const rawCombined = [rawOut, rawErr].filter(Boolean).join("\n");
      const rawVerifyBody = res.error ? `spawn error: ${res.error}` : res.timedOut ? rawCombined ? `TIMED OUT
${rawCombined}` : "TIMED OUT (no output)" : rawCombined || "(no output)";
      const rawVerifySpill = `Verify [${status} in ${res.durationMs}ms] \`${verifySpec.command}\`:
${rawVerifyBody}
`;
      const reservation = reserveSpill({
        tool: "apply_edits",
        rawContent: rawVerifySpill,
        totalMaxChars: Math.min(maxVerifyChars, DEFAULT_INLINE_MAX_BYTES),
        totalMaxBytes: DEFAULT_INLINE_MAX_BYTES,
        availableBodyChars: maxVerifyChars,
        availableBodyBytes: maxVerifyBodyBytes,
        minBodyChars: 240,
        minBodyBytes: 240
      });
      if (reservation) {
        const footer = reservation.commit();
        if (footer) {
          const reduced = renderVerifyResponse(
            maxVerifyChars - reservation.footerChars,
            maxVerifyBodyBytes - reservation.footerBytes,
            DEFAULT_INLINE_MAX_BYTES - reservation.footerBytes
          );
          const withFooter = `${reduced.text}${footer}`;
          if (Buffer.byteLength(withFooter, "utf8") <= DEFAULT_INLINE_MAX_BYTES) {
            finalText = reduced.text;
            spillFooter = footer;
            appliedSection = reduced.appliedSection;
          }
        }
      }
    }
    if (includeDiff && status === "PASS" && appliedSection === appliedFull) {
      const diffBlocks = plans.map((p) => p.diffText).filter((d) => Boolean(d));
      if (diffBlocks.length > 0) {
        const remaining = DEFAULT_INLINE_MAX_BYTES - Buffer.byteLength(finalText, "utf8") - Buffer.byteLength(spillFooter, "utf8") - 2;
        const packedDiff = packCompactDiffsWithinBudget(diffBlocks, remaining);
        if (packedDiff) {
          finalText = `${finalText}

${packedDiff}`;
        }
      }
    }
    if (res.timedOut && !hasExplicitVerifyTimeout) {
      const verifyTimeoutTip = `
Tip: verify hit default 60s timeout; set verifyTimeoutSec (up to ${MCP_CALL_BUDGET_SEC}s) or defer >60s checks to run_command.`;
      const currentBytes = Buffer.byteLength(finalText, "utf8") + Buffer.byteLength(spillFooter, "utf8");
      if (currentBytes + Buffer.byteLength(verifyTimeoutTip, "utf8") <= DEFAULT_INLINE_MAX_BYTES) {
        finalText = `${finalText}${verifyTimeoutTip}`;
      }
    }
    return {
      text: spillFooter ? `${finalText}${spillFooter}` : finalText,
      isError: false
    };
  }
  if (includeDiff) {
    const diffBlocks = plans.map((p) => p.diffText).filter((d) => Boolean(d));
    const appliedBytes = Buffer.byteLength(appliedFull, "utf8");
    if (diffBlocks.length > 0 && appliedBytes <= DEFAULT_INLINE_MAX_BYTES) {
      const remaining = DEFAULT_INLINE_MAX_BYTES - appliedBytes - 2;
      const packedDiff = packCompactDiffsWithinBudget(diffBlocks, remaining);
      if (packedDiff) {
        return {
          text: `${appliedFull}

${packedDiff}`,
          isError: false
        };
      }
    }
  }
  return {
    text: truncateWithByteNotice(appliedFull, DEFAULT_INLINE_MAX_BYTES),
    isError: false
  };
}
var MAX_NEARBY_LINES, MAX_DRIFT_RECOVERY_LINES, MAX_WS_SCAN_LINES, MAX_WS_COMPARISONS, MAX_EXTRA_WS_MATCHES, MAX_CLOSEST_EVALUATIONS, HUGE_FILE_FALLBACK_WINDOW_RADIUS, TAB_MARKER_LEGEND, MAX_AMBIGUOUS_CONTEXT_OCCURRENCES, MAX_AMBIGUOUS_CONTEXT_LOOKAROUND, MAX_AMBIGUOUS_TIE_BREAK_LOOKBACK, MAX_AMBIGUOUS_CONTEXT_CHARS, OVERWRITE_HEADER_PEEK_BYTES, pendingEditCommit, DIFF_CONTEXT_LINES, CREATED_DIFF_MAX_LINES, DIFF_LCS_CELL_LIMIT;
var init_apply_edits = __esm({
  "src/tools/apply-edits.ts"() {
    "use strict";
    init_arg_validation();
    init_exec_utils();
    init_fs_utils();
    init_output_filter();
    init_spill();
    MAX_NEARBY_LINES = 26;
    MAX_DRIFT_RECOVERY_LINES = 50;
    MAX_WS_SCAN_LINES = 5e4;
    MAX_WS_COMPARISONS = 2e5;
    MAX_EXTRA_WS_MATCHES = 50;
    MAX_CLOSEST_EVALUATIONS = 2e3;
    HUGE_FILE_FALLBACK_WINDOW_RADIUS = 2e3;
    TAB_MARKER_LEGEND = " (\u2192 = \\t tab; use real \\t in target, not \u2192)";
    MAX_AMBIGUOUS_CONTEXT_OCCURRENCES = 5;
    MAX_AMBIGUOUS_CONTEXT_LOOKAROUND = 3;
    MAX_AMBIGUOUS_TIE_BREAK_LOOKBACK = 15;
    MAX_AMBIGUOUS_CONTEXT_CHARS = 75;
    OVERWRITE_HEADER_PEEK_BYTES = 8192;
    pendingEditCommit = Promise.resolve();
    DIFF_CONTEXT_LINES = 2;
    CREATED_DIFF_MAX_LINES = 40;
    DIFF_LCS_CELL_LIMIT = 4e4;
  }
});

// src/utils/fuzzy-match.ts
function findContiguousIndex(haystack, needle) {
  const maxStart = haystack.length - needle.length;
  for (let start = 0; start <= maxStart; start++) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}
function isAscii(text) {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return false;
  }
  return true;
}
function compileFuzzyTokens(query) {
  const trimmed = query.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  const rawTokens = trimmed.split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return null;
  return rawTokens.map((token) => {
    const rawAscii = isAscii(token);
    const lower = token.toLowerCase();
    const ascii = rawAscii && isAscii(lower);
    return {
      lower,
      isAscii: ascii,
      hasSlash: lower.includes("/"),
      chars: ascii ? null : [...lower]
    };
  });
}
function subsequenceCostPrepared(queryLower, queryIsAscii, queryChars, targetLower, targetIsAscii, targetChars) {
  if (!queryLower) return 2147483647;
  if (queryIsAscii && targetIsAscii) {
    const contiguousAt2 = targetLower.indexOf(queryLower);
    if (contiguousAt2 >= 0) {
      return contiguousAt2 === 0 ? -100 : -60 + Math.min(25, contiguousAt2);
    }
    let cursor2 = 0;
    let first2 = -1;
    let last2 = -1;
    const hLen = targetLower.length;
    for (let i = 0; i < queryLower.length; i++) {
      const targetCode = queryLower.charCodeAt(i);
      while (cursor2 < hLen && targetLower.charCodeAt(cursor2) !== targetCode) cursor2++;
      if (cursor2 === hLen) return void 0;
      if (first2 < 0) first2 = cursor2;
      last2 = cursor2++;
    }
    return Math.max(0, last2 - first2 + 1 - queryLower.length) - (first2 === 0 ? 20 : 0);
  }
  const lowered = targetChars ?? [...targetLower];
  const query = queryChars ?? [...queryLower];
  const contiguousAt = findContiguousIndex(lowered, query);
  if (contiguousAt >= 0) {
    return contiguousAt === 0 ? -100 : -60 + Math.min(25, contiguousAt);
  }
  let cursor = 0;
  let first = -1;
  let last = -1;
  for (const ch of query) {
    while (cursor < lowered.length && lowered[cursor] !== ch) cursor++;
    if (cursor === lowered.length) return void 0;
    if (first < 0) first = cursor;
    last = cursor++;
  }
  return Math.max(0, last - first + 1 - query.length) - (first === 0 ? 20 : 0);
}
function scorePreparedSubsequence(token, targetLower, targetIsAscii, targetChars) {
  const cost = subsequenceCostPrepared(
    token.lower,
    token.isAscii,
    token.chars,
    targetLower,
    targetIsAscii,
    targetChars
  );
  return cost === void 0 ? -1 : Math.max(1, 1e3 - cost);
}
function scoreCompiledFuzzyPath(tokens, candidatePosix) {
  const candidateLower = candidatePosix.toLowerCase();
  const candidateAscii = isAscii(candidatePosix) && isAscii(candidateLower);
  const slashIdx = candidatePosix.lastIndexOf("/");
  let basenameLower;
  let basenameAscii;
  if (candidateAscii) {
    basenameLower = slashIdx === -1 ? candidateLower : candidateLower.slice(slashIdx + 1);
    basenameAscii = true;
  } else {
    const basename = slashIdx === -1 ? candidatePosix : candidatePosix.slice(slashIdx + 1);
    basenameLower = basename.toLowerCase();
    basenameAscii = isAscii(basename) && isAscii(basenameLower);
  }
  let candidateChars = null;
  let basenameChars = null;
  let totalScore = 0;
  for (const token of tokens) {
    if ((!token.isAscii || !candidateAscii) && candidateChars === null) {
      candidateChars = [...candidateLower];
    }
    const fullScore = scorePreparedSubsequence(
      token,
      candidateLower,
      candidateAscii,
      candidateChars
    );
    if (fullScore < 0) return -1;
    let baseScore = -1;
    if (!token.hasSlash) {
      if ((!token.isAscii || !basenameAscii) && basenameChars === null) {
        basenameChars = [...basenameLower];
      }
      baseScore = scorePreparedSubsequence(
        token,
        basenameLower,
        basenameAscii,
        basenameChars
      );
    }
    totalScore += baseScore >= 0 ? Math.max(fullScore, baseScore + 45) : fullScore;
    if (basenameLower === token.lower) totalScore += 60;
  }
  return totalScore;
}
function rankFuzzyPaths(query, candidates, maxResults) {
  const tokens = compileFuzzyTokens(query);
  if (!tokens) return { matches: [], totalMatched: 0 };
  const scored = [];
  for (const candidate of candidates) {
    const score = scoreCompiledFuzzyPath(tokens, candidate);
    if (score >= 0) scored.push({ path: candidate, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    matches: scored.slice(0, maxResults),
    totalMatched: scored.length
  };
}
var init_fuzzy_match = __esm({
  "src/utils/fuzzy-match.ts"() {
    "use strict";
  }
});

// src/tools/batch-search.ts
import { spawn as spawn2 } from "node:child_process";
import { promises as fs6 } from "node:fs";
import os5 from "node:os";
import path6 from "node:path";
function getRemainingMs(deadline) {
  return Math.max(0, deadline - Date.now());
}
function getEffectiveWalkTimeoutMs(budget) {
  return Math.min(budget.walkTimeoutMs, getRemainingMs(budget.callDeadline));
}
function resolveDefaultContentMaxResults(summary, batchSize) {
  if (summary || batchSize <= 1) return 40;
  if (batchSize === 2) return 25;
  if (batchSize <= 4) return 18;
  return 12;
}
function resolveDefaultGlobMaxResults(batchSize) {
  if (batchSize <= 1) return 80;
  if (batchSize === 2) return 50;
  if (batchSize <= 4) return 35;
  return 25;
}
function tokenizeArgs(input) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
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
function validateReadonlyGitArgs(pattern) {
  const rawTokens = tokenizeArgs(pattern.trim());
  const tokens = rawTokens[0] === "git" ? rawTokens.slice(1) : rawTokens;
  if (tokens.length === 0) {
    throw new Error("Empty git query. Example: 'status --short' or 'log -n 5 --oneline'");
  }
  const subcmd = tokens[0];
  if (subcmd.startsWith("-")) {
    throw new Error(
      `Git query must start with a read-only subcommand (got '${subcmd}')`
    );
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (read-only only: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")})`
    );
  }
  const rest = tokens.slice(1);
  for (const arg of rest) {
    if (arg === "&&" || arg === "||" || arg === ";" || arg === "|") {
      throw new Error(
        `Shell operator '${arg}' is not supported in git queries; split chained commands into separate batch_search queries`
      );
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagName) || arg.startsWith("--output=") || flagName === "--ext" || flagName.startsWith("--ext-") || flagName.startsWith("--textc") || arg.startsWith("-c") && arg.length > 2) {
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
            `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`
          );
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (ch === "u" || ch === "M") break;
          if (ch === "v") {
            throw new Error(
              `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`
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
            `Expected commit ref after commit filter flag (got '${arg}')`
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!hasListFlag) {
          throw new Error(
            "Positional branch arguments are only allowed with --list in read-only mode"
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (!ALLOWED_BRANCH_VALUE_FLAGS.has(flagName) && !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) && !ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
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
        } else if (!ALLOWED_BRANCH_BOOL_FLAGS.has(flagName) && !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
        }
        if (flagName === "--list" || ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName) || ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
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
          `Positional branch argument '${arg}' is only allowed with --list in read-only mode`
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
            `Expected commit ref after commit filter flag (got '${arg}')`
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!allowsPositionals) {
          throw new Error(
            "Positional tag arguments are only allowed with --list in read-only mode"
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (!ALLOWED_TAG_VALUE_FLAGS.has(flagName) && !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) && !ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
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
        } else if (!ALLOWED_TAG_BOOL_FLAGS.has(flagName) && !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
        }
        if (flagName === "--list" || ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName) || ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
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
          `Positional tag argument '${arg}' is only allowed with --list in read-only mode`
        );
      }
    }
  } else if (subcmd === "remote") {
    let remoteSubcmd = null;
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
        const okFlag = remoteSubcmd === "show" && arg === "-n" || remoteSubcmd === "get-url" && (arg === "--push" || arg === "--all");
        if (!okFlag) {
          throw new Error(
            `Flag '${arg}' is not allowed for read-only git remote ${remoteSubcmd}`
          );
        }
      } else if (arg.includes("://") || arg.includes(":") || arg.includes("/") || arg.includes("\\")) {
        throw new Error(
          `Remote target '${arg}' must be a configured remote name, not a URL or path`
        );
      }
    }
  }
  return ["--no-pager", subcmd, ...rest];
}
function resolveFileTypeGlobs(fileType) {
  if (fileType === void 0) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}
function fileTypeMatcher(fileType) {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path6.basename(file)));
}
async function resolveTargetStat(searchRoot, targetStat) {
  if (targetStat) return targetStat;
  const st = await fs6.stat(searchRoot);
  return { isFile: st.isFile(), size: st.size };
}
function formatSkipFileSize(bytes) {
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
function matchesSingleFileGlob(glob, relPosix, filePath) {
  const negated = glob.startsWith("!");
  const rawGlob = negated ? glob.slice(1) : glob;
  const globRe = globToRegExp(rawGlob);
  const matched = globRe.test(relPosix) || globRe.test(path6.basename(filePath));
  return negated ? !matched : matched;
}
async function checkExplicitFileTargetSkip(params) {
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
    return `Skipped ${relPosix}: exceeds 2.0 MiB file-size limit (${formatSkipFileSize(fileSize)}; max 2.0 MiB) \u2014 use read_file(StartLine, EndLine) or rg instead.`;
  }
  const fh = await fs6.open(searchRoot, "r");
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
function hasSlashInsideGroup(pattern) {
  let braceDepth = 0;
  let inBracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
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
function compileGlobDirFilter(pattern) {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/");
  const trailingSlash = normalized.length > 1 && normalized.endsWith("/");
  const body = trailingSlash ? normalized.slice(0, -1) : normalized;
  if (!body || !body.includes("/") && !trailingSlash || hasSlashInsideGroup(body)) {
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
  const dirRegexes = [];
  for (let i = 0; i < prefixCount; i++) {
    dirRegexes.push(globToRegExp(segments[i]));
  }
  const hasRecursive = starStarIdx !== -1;
  return (relPosixDir) => {
    const parts = relPosixDir.split("/");
    if (!hasRecursive && parts.length >= segments.length) {
      return false;
    }
    const checkCount = Math.min(parts.length, dirRegexes.length);
    for (let i = 0; i < checkCount; i++) {
      if (!dirRegexes[i].test(parts[i])) {
        return false;
      }
    }
    return true;
  };
}
function combineDirFilters(a, b) {
  if (a && b) return (relPosixDir, dirName) => a(relPosixDir, dirName) && b(relPosixDir, dirName);
  return a ?? b;
}
function buildFastRelDisplayMapper(baseCwd, searchRoot) {
  const rootRel = toPosixPath(path6.relative(baseCwd, searchRoot));
  const useFastPrefix = Boolean(
    rootRel === "" || !rootRel.startsWith("..") && !path6.isAbsolute(rootRel)
  );
  if (useFastPrefix) {
    return (rel) => rootRel ? `${rootRel}/${rel}` : rel;
  }
  return (rel) => relativeFile(baseCwd, path6.join(searchRoot, rel));
}
function computeRgThreads(batchSize) {
  if (batchSize < 3) return 0;
  const cpus = typeof os5.availableParallelism === "function" ? os5.availableParallelism() : os5.cpus().length;
  return Math.max(2, Math.min(4, Math.floor((cpus || 4) / 2)));
}
function resolveRgTargetContext(baseCwd, searchRoot) {
  const relNative = path6.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd = relRoot === "" || relRoot !== ".." && !relRoot.startsWith("../") && !path6.isAbsolute(relRoot);
  const rgSearchTarget = isInsideBaseCwd ? !relNative ? "." : relNative === "-" ? `.${path6.sep}-` : relNative : searchRoot;
  const rootSegments = isInsideBaseCwd ? relRoot ? relRoot.split("/") : [] : toPosixPath(searchRoot).split("/").filter(Boolean);
  return { relRoot, isInsideBaseCwd, rgSearchTarget, rootSegments };
}
function appendRgNoiseAndExcludeArgs(args, noIgnore, rootSegments, positiveGlob, excludeMatcher) {
  const rgNoiseDirs = noIgnore ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS;
  for (const dir of rgNoiseDirs) {
    if (!rootSegments.includes(dir) && !(positiveGlob && globTargetsDir(positiveGlob, dir))) {
      args.push(`--glob=!**/${dir}/**`);
    }
  }
  for (const globArg of excludeMatcher.rgGlobs) {
    args.push(globArg);
  }
}
async function mapWithConcurrency(items, concurrency, fn) {
  if (items.length <= 1 || concurrency >= items.length) {
    return Promise.all(items.map(fn));
  }
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}
function normalizeQueryExclude(raw) {
  if (raw === void 0 || raw === null) return [];
  const parsed = parseMaybeJsonArray(raw);
  if (!parsed.ok) {
    throw new Error(
      withValidationExample(
        "'exclude' must be an array of glob strings.",
        TOOL_VALIDATION_EXAMPLES.batch_search
      )
    );
  }
  const out = [];
  for (const item of parsed.value) {
    if (typeof item !== "string") {
      throw new Error(
        withValidationExample(
          "'exclude' must be an array of glob strings.",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}
function normalizeExcludePattern(raw) {
  let pat = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const hadTrailingSlash = pat.endsWith("/");
  pat = pat.replace(/\/+$/, "").replace(/^\/+/, "");
  if (!pat) return "";
  if (hadTrailingSlash && !pat.endsWith("/**")) {
    return `${pat}/**`;
  }
  return pat;
}
function compileExcludeMatcher(excludes, baseCwd, searchRoot) {
  if (excludes.length === 0) {
    return {
      hasExcludes: false,
      isFileExcluded: () => false,
      isDirExcluded: () => false,
      isSingleFileExcluded: () => false,
      rgGlobs: []
    };
  }
  const relNative = path6.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd = relRoot === "" || relRoot !== ".." && !relRoot.startsWith("../") && !path6.isAbsolute(relRoot);
  const cwdPrefix = isInsideBaseCwd && relRoot ? relRoot : "";
  const fileChecks = [];
  const dirChecks = [];
  const rgGlobs = [];
  for (const raw of excludes) {
    const pat = normalizeExcludePattern(raw);
    if (!pat) continue;
    if (!pat.includes("/")) {
      const re = globToRegExp(pat);
      fileChecks.push(
        (relPosix, base, cwdRel) => re.test(base) || re.test(relPosix) || cwdRel !== null && re.test(cwdRel)
      );
      dirChecks.push(
        (relPosixDir, dirName, cwdRelDir) => re.test(dirName) || re.test(relPosixDir) || cwdRelDir !== null && re.test(cwdRelDir)
      );
      rgGlobs.push(`--glob=!${pat}`, `--glob=!**/${pat}/**`);
      continue;
    }
    const fileRe = globToRegExp(pat);
    const endsWithDeepGlob = pat.endsWith("/**");
    const dirPat = endsWithDeepGlob ? pat.slice(0, -3) : pat;
    const dirRe = dirPat ? globToRegExp(dirPat) : null;
    fileChecks.push(
      (relPosix, _base, cwdRel) => fileRe.test(relPosix) || cwdRel !== null && fileRe.test(cwdRel)
    );
    dirChecks.push(
      (relPosixDir, _dirName, cwdRelDir) => dirRe !== null && (dirRe.test(relPosixDir) || cwdRelDir !== null && dirRe.test(cwdRelDir)) || fileRe.test(relPosixDir) || cwdRelDir !== null && fileRe.test(cwdRelDir)
    );
    rgGlobs.push(`--glob=!${pat}`);
    if (endsWithDeepGlob && dirPat) {
      rgGlobs.push(dirPat.includes("/") ? `--glob=!${dirPat}` : `--glob=!/${dirPat}`);
    }
    if (cwdPrefix && !pat.startsWith("**/") && pat !== cwdPrefix && !pat.startsWith(`${cwdPrefix}/`)) {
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
      rgGlobs: []
    };
  }
  const isFileExcluded = (relPosix) => {
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    const cwdRel = cwdPrefix ? `${cwdPrefix}/${relPosix}` : null;
    return fileChecks.some((fn) => fn(relPosix, base, cwdRel));
  };
  const isDirExcluded = (relPosixDir, dirName) => {
    const cwdRelDir = cwdPrefix ? `${cwdPrefix}/${relPosixDir}` : null;
    return dirChecks.some((fn) => fn(relPosixDir, dirName, cwdRelDir));
  };
  const isSingleFileExcluded = (relPosix) => {
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    if (fileChecks.some((fn) => fn(relPosix, base, null))) {
      return true;
    }
    const parts = relPosix.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const dirName = parts[i];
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
    rgGlobs
  };
}
function runRgJsonStream(params) {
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
    matchesType
  } = params;
  return new Promise((resolve) => {
    const orderedFiles = [];
    const byFile = /* @__PURE__ */ new Map();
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
    let pendingChunks = [];
    const stderrChunks = [];
    let child;
    try {
      child = spawn2(rgBin, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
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
        anyFileTruncated
      });
      return;
    }
    let killFallbackTimer = null;
    const finish = (exitCode, error) => {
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
        anyFileTruncated
      });
    };
    const stopChild = (isTimeout) => {
      if (isTimeout) timedOut = true;
      else earlyStopped = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.kill("SIGTERM");
      } catch {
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
    const processJsonLine = (rawLine) => {
      if (!rawLine.trim()) return true;
      let ev;
      try {
        ev = JSON.parse(rawLine);
      } catch {
        return true;
      }
      if (ev.type === "begin") {
        const rawFile2 = ev.data?.path?.text ?? (ev.data?.path?.bytes ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8") : void 0);
        skipCurrentFile = Boolean(!rawFile2 || !matchesType(rawFile2));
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
      if (skipCurrentFile || ev.type !== "match" && ev.type !== "context") {
        return true;
      }
      const rawFile = ev.data?.path?.text ?? (ev.data?.path?.bytes ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8") : void 0);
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
          lines: /* @__PURE__ */ new Map()
        };
        byFile.set(relFile, fileState);
        orderedFiles.push(relFile);
      }
      const rawBuf = ev.data?.lines?.bytes ? Buffer.from(ev.data.lines.bytes, "base64") : null;
      const rawText = ev.data?.lines?.text ?? (rawBuf ? rawBuf.toString("utf8") : "");
      const lineText = rawText.replace(/\r?\n$/, "");
      if (ev.type === "context") {
        if (fileState.fileCapped || totalKeptMatches >= maxResults) {
          if (fileState.lastKeptMatchLine !== -1 && lineNumber <= fileState.lastKeptMatchLine + contextLines) {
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
      const submatchRanges = [];
      if (Array.isArray(ev.data?.submatches) && ev.data.submatches.length > 0) {
        let utf8Buf = rawBuf;
        const isAsciiOnly = !utf8Buf && Buffer.byteLength(rawText, "utf8") === rawText.length;
        const byteToChar = (byteOffset) => {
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
            if (fileState.lastKeptMatchLine !== -1 && line <= fileState.lastKeptMatchLine + contextLines && !fileState.lines.has(line)) {
              fileState.lines.set(line, { lineNumber: line, text, isMatch: false });
            }
            if (atGlobalCap && (fileState.lastKeptMatchLine === -1 || line > fileState.lastKeptMatchLine + contextLines)) {
              stopChild(false);
              return false;
            }
          } else {
            let matchStart;
            let matchEnd;
            if (submatchRanges.length > 0) {
              const hit = submatchRanges.find(
                (r) => r.start === r.end ? r.start >= segStart && r.start <= segEnd : r.start <= segEnd && r.end > segStart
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
              ...matchStart !== void 0 ? { matchStart, matchEnd } : {}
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
    const processCompleteText = (text) => {
      let start = 0;
      while (start < text.length) {
        const nl = text.indexOf("\n", start);
        const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
        if (!processJsonLine(line)) return;
        if (nl === -1) break;
        start = nl + 1;
      }
    };
    child.stdout?.on("data", (chunk) => {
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
        const lastNl = slice.lastIndexOf(10);
        if (lastNl === -1) {
          pendingChunks.push(slice);
        } else {
          const completeBuf = pendingChunks.length > 0 ? Buffer.concat([...pendingChunks, slice.subarray(0, lastNl + 1)]) : slice.subarray(0, lastNl + 1);
          pendingChunks = lastNl + 1 < slice.length ? [slice.subarray(lastNl + 1)] : [];
          processCompleteText(completeBuf.toString("utf8"));
        }
      }
      if (stdoutTruncated && !earlyStopped && !timedOut) {
        pendingChunks = [];
        stopChild(true);
        timedOut = false;
      }
    });
    child.stderr?.on("data", (chunk) => {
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
async function runTextOrRegexWithRg(query, searchRoot, baseCwd, budget, queryMaxDepth, batchSize = 1, excludes = [], targetStat) {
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
      excludeMatcher
    });
    if (skipReason) {
      return { files: [], totalMatches: 0, truncated: false, skipReason };
    }
  }
  const perFileCap = isFileTarget ? maxResults : Math.min(maxResults, 50);
  const positiveGlob = query.glob && !query.glob.startsWith("!") ? query.glob : null;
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
  if (!isFileTarget && queryMaxDepth !== void 0) {
    args.push("--max-depth", String(queryMaxDepth));
  }
  const rgThreads = !isFileTarget ? computeRgThreads(batchSize) : 0;
  if (rgThreads > 0) {
    args.push("--threads", String(rgThreads));
  }
  const { rgSearchTarget, rootSegments } = resolveRgTargetContext(baseCwd, searchRoot);
  if (!isFileTarget) {
    appendRgNoiseAndExcludeArgs(
      args,
      query.noIgnore === true,
      rootSegments,
      positiveGlob,
      excludeMatcher
    );
  }
  const rgBin = await resolveRipgrepPath() ?? "rg";
  let rgTimedOut = false;
  const runRg = async (runArgs, opts) => {
    const remainingMs2 = getRemainingMs(budget.callDeadline);
    if (remainingMs2 <= 0) {
      rgTimedOut = true;
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false
      };
    }
    const res = await execBinaryAsync(rgBin, runArgs, {
      cwd: baseCwd,
      timeoutMs: Math.max(250, Math.min(15e3, remainingMs2)),
      maxOutputBytes: 2 * 1024 * 1024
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
  const cutShort = (res) => res.truncated || res.timedOut || res.exitCode === null;
  if (summary) {
    const res = await runRg([
      ...args,
      ...query.outputMode === "count" ? [query.multiline ? "--count-matches" : "--count", "--with-filename", "--null"] : ["--files-with-matches", "--null"],
      "--",
      query.pattern,
      rgSearchTarget
    ]);
    const files2 = [];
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
      files2.push({ file: relativeFile(baseCwd, rawFile), lines: [], count: Number.isFinite(count) ? count : 0 });
    }
    files2.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    return {
      files: files2.slice(0, maxResults),
      totalMatches: 0,
      truncated: files2.length > maxResults || cutShort(res),
      ...rgTimedOut ? { budgetExceeded: true } : {}
    };
  }
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
  }
  const maxCountArgs = ["--max-count", String(perFileCap + 1)];
  const sortArgs = !isFileTarget ? [query.sortBy === "mtime" ? "--sortr=modified" : "--sort=path"] : [];
  const streamRes = await runRgJsonStream({
    rgBin,
    args: [
      ...args,
      ...sortArgs,
      ...maxCountArgs,
      "--json",
      ...contextLines > 0 ? ["-C", String(contextLines)] : [],
      "--",
      query.pattern,
      rgSearchTarget
    ],
    cwd: baseCwd,
    baseCwd,
    timeoutMs: Math.min(15e3, remainingMs),
    maxOutputBytes: 2 * 1024 * 1024,
    maxResults,
    perFileCap,
    contextLines,
    multiline: Boolean(query.multiline),
    matchesType
  });
  if (streamRes.timedOut) {
    rgTimedOut = true;
  }
  if (streamRes.error) {
    throw new Error(`rg spawn error: ${streamRes.error}`);
  }
  if (!streamRes.earlyStopped && !streamRes.timedOut && !streamRes.stdoutTruncated && streamRes.exitCode === 2 && (isFileTarget || streamRes.stderr.trim())) {
    throw new Error(streamRes.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
  }
  const files = [];
  let totalMatches = 0;
  let truncated = streamRes.sawExtraMatch || streamRes.anyFileTruncated || streamRes.stdoutTruncated || streamRes.timedOut || !streamRes.earlyStopped && streamRes.exitCode === null;
  for (const relFile of streamRes.orderedFiles) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const state = streamRes.byFile.get(relFile);
    if (!state || state.keptMatches === 0) continue;
    const budgetRemaining = Math.min(perFileCap, maxResults - totalMatches);
    const sorted = [...state.lines.values()].sort((a, b) => a.lineNumber - b.lineNumber);
    const lines = [];
    let kept = 0;
    let lastKeptMatchLine = -1;
    for (const line of sorted) {
      if (line.isMatch) {
        if (kept === budgetRemaining) {
          truncated = true;
          if (lastKeptMatchLine !== -1 && line.lineNumber <= lastKeptMatchLine + contextLines) {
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
    ...rgTimedOut ? { budgetExceeded: true } : {}
  };
}
function* multilineMatches(content, regex) {
  let previousEnd = -1;
  for (const match of content.matchAll(regex)) {
    const start = match.index;
    if (start === content.length && (content.length === 0 || content.endsWith("\n"))) break;
    if (match[0] === "") {
      if (start === previousEnd || content[start - 1] === "\r" && content[start] === "\n") continue;
    }
    previousEnd = start + match[0].length;
    yield match;
  }
}
function multilineMatchLines(content, regex, limit) {
  const results = [];
  let line = 0;
  let lineStart = 0;
  let nextBreak = content.indexOf("\n");
  for (const match of multilineMatches(content, regex)) {
    const start = match.index;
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
        const lineEnd = rawLineEnd > lineStart && content[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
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
async function runTextOrRegexWithNode(query, searchRoot, baseCwd, budget, queryMaxDepth, queryBatchSize = 1, excludes = [], targetStat) {
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const defaultMaxResults = resolveDefaultContentMaxResults(summary, queryBatchSize);
  const maxResults = clampInt(query.maxResults, 1, 200, defaultMaxResults);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const flags = (query.caseSensitive === false ? "i" : "") + (query.multiline ? "gmsu" : "");
  let regex;
  if (query.type === "regex") {
    try {
      regex = new RegExp(query.pattern, flags);
    } catch (err) {
      if (flags.includes("u")) {
        try {
          regex = new RegExp(query.pattern, flags.replace("u", ""));
        } catch {
          throw new Error(
            `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else {
        throw new Error(
          `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`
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
  const rawGlob = query.glob ? globNegated ? query.glob.slice(1) : query.glob : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const globMatchesFile = (relPosix) => {
    if (!matchesType(relPosix)) return false;
    if (!globRegex) return true;
    let matched = globRegex.test(relPosix);
    if (!matched && !rawGlob.includes("/")) {
      const base = relPosix.split("/").pop() ?? relPosix;
      matched = globRegex.test(base);
    }
    return globNegated ? !matched : matched;
  };
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const resolvedStat = await resolveTargetStat(searchRoot, targetStat);
  const perFileCap = resolvedStat.isFile ? maxResults : Math.min(maxResults, 50);
  let targetFiles;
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
      excludeMatcher
    });
    if (skipReason) {
      return { files: [], totalMatches: 0, truncated: false, skipReason };
    }
    targetFiles = [{ abs: searchRoot, rel: relPosix }];
  } else {
    const includeHidden = Boolean(
      rawGlob && !globNegated && patternTargetsHidden(rawGlob)
    );
    const ignoreDirs = resolveWalkIgnoreDirs(
      query.noIgnore === true,
      searchRoot,
      rawGlob && !globNegated ? rawGlob : null
    );
    const walkMaxDepth = queryMaxDepth !== void 0 ? queryMaxDepth - 1 : void 0;
    const globDirFilter = rawGlob && !globNegated ? compileGlobDirFilter(rawGlob) : null;
    const targetedIgnoreDirs = rawGlob && !globNegated ? [...query.noIgnore === true ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS].filter(
      (dir) => globTargetsDir(rawGlob, dir)
    ) : [];
    const cacheKey = buildDirCacheKey({
      searchRoot,
      noIgnore: query.noIgnore === true,
      maxDepth: queryMaxDepth,
      includeHidden,
      excludes,
      targetedIgnoreDirs
    });
    const canUseCache = budget.dirListCache.has(cacheKey) || !globDirFilter && (!rawGlob && !typeGlobs || (budget.dirListKeyCounts.get(cacheKey) ?? 0) >= 2);
    let walked = null;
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
        useRg: false
      });
      if (cached) {
        const needsNarrowFallback = cached.truncated && !cached.timedOut && !cached.dirsTruncated && Boolean(rawGlob || typeGlobs);
        if (!needsNarrowFallback) {
          const filtered = rawGlob || typeGlobs ? cached.filesRelFromRoot.filter(globMatchesFile) : cached.filesRelFromRoot;
          walked = {
            files: filtered,
            truncated: cached.truncated,
            ...cached.timedOut ? { timedOut: true } : {},
            ...cached.dirsTruncated ? { dirsTruncated: true } : {}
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
        excludeMatcher.hasExcludes ? (relPosixDir, dirName) => !excludeMatcher.isDirExcluded(relPosixDir, dirName) : void 0,
        globDirFilter ?? void 0
      );
      walked = await walkFiles(searchRoot, {
        maxFiles: 8e3,
        includeHidden,
        ignoreDirs,
        fileFilter: excludeMatcher.hasExcludes ? (relPosix) => globMatchesFile(relPosix) && !excludeMatcher.isFileExcluded(relPosix) : globMatchesFile,
        ...combinedDirFilter ? { dirFilter: combinedDirFilter } : {},
        timeoutMs: walkRemainingMs,
        maxDirs: budget.walkMaxDirs,
        ...walkMaxDepth !== void 0 ? { maxDepth: walkMaxDepth } : {}
      });
    }
    discoveryTruncated = walked.truncated;
    if (walked.timedOut || walked.dirsTruncated) {
      discoveryBudgetExceeded = true;
    }
    const toDisplayRel = buildFastRelDisplayMapper(baseCwd, searchRoot);
    targetFiles = walked.files.map((rel) => ({
      abs: path6.join(searchRoot, rel),
      rel: toDisplayRel(rel)
    }));
    targetFiles.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  }
  const canBufPrecheck = query.type === "text" && query.caseSensitive !== false && !query.multiline && query.pattern.length > 0 && !query.pattern.includes("\uFFFD");
  const patternBuf = canBufPrecheck ? Buffer.from(query.pattern, "utf8") : null;
  const canTextCaseInsensitivePrecheck = query.type === "text" && query.caseSensitive === false && !query.multiline && query.pattern.length > 0;
  let wholeFileRegex = null;
  const regexHasDollar = query.type === "regex" && query.pattern.includes("$");
  const regexUnsafeForWholeFile = query.type === "regex" && /\(\?<?[=!]|\(\?[a-z]*-[a-z]*m/.test(query.pattern);
  if (query.type === "regex" && !query.multiline && !regexUnsafeForWholeFile) {
    try {
      wholeFileRegex = new RegExp(
        regex.source,
        `${query.caseSensitive === false ? "i" : ""}m`
      );
    } catch {
      wholeFileRegex = null;
    }
  }
  const files = [];
  let totalMatches = 0;
  let truncated = false;
  const buildFileMatches = (relFile, allLines, keptMatches) => {
    const lineMap = /* @__PURE__ */ new Map();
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
              text: allLines[j],
              isMatch: true,
              ...match.matchStart !== void 0 ? { matchStart: match.matchStart, matchEnd: match.matchEnd } : {}
            });
          }
        } else if (!prev) {
          lineMap.set(ln, {
            lineNumber: ln,
            text: allLines[j],
            isMatch: false
          });
        }
      }
    }
    return {
      file: relFile,
      lines: [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber)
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
      batch.map(async ({ abs: absFile, rel: relFile }) => {
        try {
          const fh = await fs6.open(absFile, "r");
          let buf;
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
          if (wholeFileRegex && (!regexHasDollar || buf.indexOf(13) === -1)) {
            if (!wholeFileRegex.test(content)) return null;
          }
          let lines = [];
          let matchedLines = [];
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
            let pos = 0;
            const len = content.length;
            while (pos < len) {
              const nl = content.indexOf("\n", pos);
              const rawEnd = nl === -1 ? len : nl;
              const lineEnd = rawEnd > pos && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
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
              const line = lines[idx];
              const m = regex.exec(line);
              if (m) {
                if (matchedLines.length >= perFileCap) {
                  fileTruncated = true;
                  break;
                }
                matchedLines.push({
                  lineIndex: idx,
                  matchStart: m.index,
                  matchEnd: m.index + m[0].length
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
            fileTruncated
          };
        } catch {
          return null;
        }
      })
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
  const dirSkipReason = files.length === 0 && skippedLargeCount > 0 && !discoveryBudgetExceeded && !scanTimedOut ? `(no matches; skipped ${skippedLargeCount} file(s) > 2.0 MiB, e.g. ${firstSkippedLargeFile})` : void 0;
  return {
    files,
    totalMatches,
    truncated: truncated || anyFileTruncated || discoveryTruncated,
    ...discoveryBudgetExceeded || scanTimedOut ? { budgetExceeded: true } : {},
    ...dirSkipReason ? { skipReason: dirSkipReason } : {}
  };
}
function buildGlobFallbackPlan(pattern, entryNoun = "files") {
  if (!pattern.includes("{") && pattern.includes("|")) {
    const terms = pattern.split("|").map((part) => part.trim()).filter(Boolean);
    if (terms.length >= 2) {
      const termMatchers = terms.map((term) => {
        const hasGlobMeta = /[*?[\]{}]/.test(term);
        if (hasGlobMeta) {
          try {
            const re = globToRegExp(term);
            const matchBase = !term.includes("/");
            return (relPosix, base) => re.test(relPosix) || matchBase && re.test(base);
          } catch {
          }
        }
        const needle = term.toLowerCase();
        return (relPosix) => relPosix.toLowerCase().includes(needle);
      });
      const allBare = terms.every((t) => !/[*?[\]{}/]/.test(t));
      const label = allBare ? `**/*{${terms.join(",")}}*` : `{${terms.join(",")}}`;
      return {
        match: (relPosix, base) => termMatchers.some((fn) => fn(relPosix, base)),
        matchedNote: `[note: exact glob matched 0 ${entryNoun}; auto-expanded regex '|' to "${label}" (glob uses * and {a,b}, not |)]`,
        emptyMessage: `(no ${entryNoun} matched; hint: glob uses * and {a,b}, not regex |)`
      };
    }
  }
  if (/^[A-Za-z0-9_-]+$/.test(pattern)) {
    const needle = pattern.toLowerCase();
    return {
      match: (relPosix) => relPosix.toLowerCase().includes(needle),
      matchedNote: `[note: exact glob "${pattern}" matched 0 ${entryNoun}; showing case-insensitive path matches for "*${pattern}*"]`,
      emptyMessage: `(no ${entryNoun} matched)`
    };
  }
  return null;
}
function resolveGlobEntryMode(query) {
  if (query.onlyDirs === true) return "dirs";
  if (query.includeDirs === true) return "both";
  return "files";
}
function buildDirCacheKey(params) {
  const normExcludes = params.excludes.map(normalizeExcludePattern).filter(Boolean).sort();
  const normTargeted = [...params.targetedIgnoreDirs].sort();
  return JSON.stringify([
    params.searchRoot,
    params.noIgnore,
    params.maxDepth ?? null,
    params.includeHidden,
    normExcludes,
    normTargeted,
    params.entryMode ?? "files"
  ]);
}
async function runRgFiles(params) {
  const remainingMs = getRemainingMs(params.budget.callDeadline);
  if (remainingMs <= 0) {
    return { files: [], truncated: true, timedOut: true };
  }
  const rgBin = await resolveRipgrepPath() ?? "rg";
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
  if (params.queryMaxDepth !== void 0) {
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
    params.excludeMatcher
  );
  args.push("--", ".");
  const res = await execBinaryAsync(rgBin, args, {
    cwd: params.searchRoot,
    timeoutMs: Math.max(250, Math.min(15e3, remainingMs)),
    maxOutputBytes: 2 * 1024 * 1024
  });
  const rgErrored = Boolean(res.error) || res.exitCode === 2 && !res.stdout && Boolean(res.stderr.trim());
  if (rgErrored) {
    return null;
  }
  const files = [];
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
    timedOut: res.timedOut
  };
}
function getOrPopulateSharedDirList(params) {
  const existing = params.budget.dirListCache.get(params.cacheKey);
  if (existing) return existing;
  const entryMode = params.entryMode ?? "files";
  const promise = (async () => {
    if (entryMode === "files" && params.useRg && params.budget.walkMaxDirs === DEFAULT_WALK_MAX_DIRS) {
      const rgRes = await runRgFiles({
        searchRoot: params.searchRoot,
        baseCwd: params.baseCwd,
        noIgnore: params.noIgnore,
        includeHidden: params.includeHidden,
        queryMaxDepth: params.queryMaxDepth,
        batchSize: params.batchSize,
        excludeMatcher: params.excludeMatcher,
        budget: params.budget
      });
      if (rgRes) {
        return {
          filesRelFromRoot: rgRes.files,
          truncated: rgRes.truncated,
          ...rgRes.timedOut ? { timedOut: true } : {}
        };
      }
    }
    const walkRemainingMs = getEffectiveWalkTimeoutMs(params.budget);
    if (walkRemainingMs <= 0) {
      return { filesRelFromRoot: [], truncated: true, timedOut: true };
    }
    const walkMaxDepth = params.queryMaxDepth !== void 0 ? params.queryMaxDepth - 1 : void 0;
    const walked = await walkFiles(params.searchRoot, {
      maxFiles: 8e3,
      includeHidden: params.includeHidden,
      ignoreDirs: params.ignoreDirs,
      ...entryMode === "dirs" ? { onlyDirs: true } : entryMode === "both" ? { includeDirs: true } : {},
      ...params.excludeMatcher.hasExcludes ? {
        fileFilter: (relPosix) => !params.excludeMatcher.isFileExcluded(relPosix),
        dirFilter: (relPosixDir, dirName) => !params.excludeMatcher.isDirExcluded(relPosixDir, dirName)
      } : {},
      timeoutMs: walkRemainingMs,
      maxDirs: params.budget.walkMaxDirs,
      ...walkMaxDepth !== void 0 ? { maxDepth: walkMaxDepth } : {}
    });
    return {
      filesRelFromRoot: walked.files,
      truncated: walked.truncated,
      ...walked.timedOut ? { timedOut: true } : {},
      ...walked.dirsTruncated ? { dirsTruncated: true } : {}
    };
  })();
  params.budget.dirListCache.set(params.cacheKey, promise);
  return promise;
}
async function formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, sortBy, notePrefix, entryNoun = "files") {
  const relPrefix = toPosixPath(path6.relative(baseCwd, searchRoot));
  const sortedFiles = [...walked.files];
  if (sortBy === "mtime") {
    if (!walked.preSortedMtime) {
      const mtimes = /* @__PURE__ */ new Map();
      for (let i = 0; i < sortedFiles.length; i += 64) {
        await Promise.all(sortedFiles.slice(i, i + 64).map(async (file) => {
          const statTarget = file.endsWith("/") ? file.slice(0, -1) : file;
          const stat = await fs6.lstat(path6.join(searchRoot, statTarget)).catch(() => void 0);
          mtimes.set(file, stat?.mtimeMs ?? -Infinity);
        }));
      }
      sortedFiles.sort((a, b) => mtimes.get(b) - mtimes.get(a) || (a < b ? -1 : a > b ? 1 : 0));
    }
  } else {
    sortedFiles.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  }
  const items = sortedFiles.slice(0, maxResults).map((f) => {
    if (!relPrefix || relPrefix === ".") return f;
    return `${relPrefix}/${f}`;
  });
  const truncated = walked.truncated || sortedFiles.length > maxResults;
  const header = notePrefix ? `${notePrefix}
` : "";
  if (!truncated) {
    return `${header}${items.join("\n")}`;
  }
  const omitted = sortedFiles.slice(maxResults);
  const dirCounts = /* @__PURE__ */ new Map();
  for (const f of omitted) {
    const slash = f.indexOf("/");
    const bucket = slash === -1 ? "(root)" : `${f.slice(0, slash)}/`;
    dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 6).map(([dir, cnt]) => `${dir} (${cnt})`);
  const totalLabel = walked.truncated ? `${walked.files.length}+` : String(walked.files.length);
  const dirSummary = topDirs.length > 0 ? `; omitted dirs: ${topDirs.join(", ")}` : "";
  const budgetNote = walked.timedOut || walked.dirsTruncated ? "; scan budget reached \u2014 narrow 'path' or 'glob'" : "";
  const suffix = `
... [truncated at ${maxResults} of ${totalLabel} ${entryNoun}${dirSummary}${budgetNote}]`;
  return `${header}${items.join("\n")}${suffix}`;
}
async function runGlobQuery(query, searchRoot, baseCwd, isFileTarget, budget, queryMaxDepth, batchSize = 1, excludes = [], useRg = false) {
  const defaultMaxResults = resolveDefaultGlobMaxResults(batchSize);
  const maxResults = clampInt(query.maxResults, 1, 300, defaultMaxResults);
  const walkMaxDepth = queryMaxDepth !== void 0 ? queryMaxDepth - 1 : void 0;
  const pattern = query.pattern.trim() || "**/*";
  const matcher = globToRegExp(pattern);
  const matchBasename = !pattern.includes("/");
  const includeHidden = patternTargetsHidden(pattern);
  const entryMode = resolveGlobEntryMode(query);
  const onlyDirs = entryMode === "dirs";
  const includeDirs = entryMode !== "files";
  const entryNoun = onlyDirs ? "directories" : includeDirs ? "entries" : "files";
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const ignoreDirs = resolveWalkIgnoreDirs(
    query.noIgnore === true,
    searchRoot,
    query.noIgnore === true ? pattern : null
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
    const base = path6.basename(searchRoot);
    const matched = matcher.test(rel) || matchBasename && matcher.test(base);
    if (matched) return rel;
    if (fallback) {
      return fallback.match(rel, base) ? `${fallback.matchedNote}
${rel}` : fallback.emptyMessage;
    }
    return `(no ${entryNoun} matched)`;
  }
  const scanLimit = query.sortBy === "mtime" ? Math.max(maxResults + 1, 1e3) : Math.max(maxResults + 1, Math.min(600, maxResults * 6));
  const globDirFilter = !fallback ? compileGlobDirFilter(pattern) : null;
  const patternEndsWithSlash = /\/$/.test(pattern.replace(/\\/g, "/"));
  const matchesCandidate = (relPosix) => {
    const isDir = relPosix.endsWith("/");
    if (isDir) {
      if (patternEndsWithSlash) {
        return matcher.test(relPosix);
      }
      const cleanRel = relPosix.slice(0, -1);
      const slash2 = cleanRel.lastIndexOf("/");
      const base2 = slash2 === -1 ? cleanRel : cleanRel.slice(slash2 + 1);
      return matcher.test(cleanRel) || matchBasename && matcher.test(base2);
    }
    if (patternEndsWithSlash) return false;
    const slash = relPosix.lastIndexOf("/");
    const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
    return matcher.test(relPosix) || matchBasename && matcher.test(base);
  };
  const evaluateCandidateList = (candidates, listTruncated, timedOut, dirsTruncated, preSortedMtime) => {
    const exactMatches = [];
    const fallbackMatches = [];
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
          ...timedOut ? { timedOut: true } : {},
          ...dirsTruncated ? { dirsTruncated: true } : {},
          ...preSortedMtime ? { preSortedMtime: true } : {}
        },
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        void 0,
        entryNoun
      );
    }
    if (fallback && fallbackMatches.length > 0) {
      return formatGlobWalkResult(
        {
          files: fallbackMatches,
          truncated: fallbackHitLimit || listTruncated,
          ...timedOut ? { timedOut: true } : {},
          ...dirsTruncated ? { dirsTruncated: true } : {},
          ...preSortedMtime ? { preSortedMtime: true } : {}
        },
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        fallback.matchedNote,
        entryNoun
      );
    }
    if (timedOut || dirsTruncated) {
      return `(no ${entryNoun} matched before scan budget reached \u2014 narrow 'path' or 'glob')`;
    }
    return fallback ? fallback.emptyMessage : `(no ${entryNoun} matched)`;
  };
  const targetedIgnoreDirs = query.noIgnore === true ? RG_NO_IGNORE_NOISE_DIRS.filter((dir) => globTargetsDir(pattern, dir)) : [];
  const cacheKey = buildDirCacheKey({
    searchRoot,
    noIgnore: query.noIgnore === true,
    maxDepth: queryMaxDepth,
    includeHidden,
    excludes,
    targetedIgnoreDirs,
    entryMode
  });
  const isBroadPattern = pattern === "*" || pattern === "**/*";
  const canUseCache = budget.dirListCache.has(cacheKey) || !globDirFilter && (budget.dirListKeyCounts.get(cacheKey) ?? 0) >= 2;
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
      entryMode
    });
    if (cached) {
      const needsTargetedRescan = cached.truncated && !cached.timedOut && !cached.dirsTruncated && !isBroadPattern && !cached.filesRelFromRoot.some(matchesCandidate);
      if (!needsTargetedRescan) {
        return evaluateCandidateList(
          cached.filesRelFromRoot,
          cached.truncated,
          cached.timedOut,
          cached.dirsTruncated,
          false
        );
      }
    }
  }
  if (entryMode === "files" && useRg && budget.walkMaxDirs === DEFAULT_WALK_MAX_DIRS) {
    const normalizedRgGlob = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/");
    const positiveRgGlob = !fallback && !pattern.startsWith("!") && normalizedRgGlob ? normalizedRgGlob : null;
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
      sortByMtime: query.sortBy === "mtime"
    });
    if (rgRes) {
      return evaluateCandidateList(
        rgRes.files,
        rgRes.truncated,
        rgRes.timedOut,
        false,
        query.sortBy === "mtime"
      );
    }
  }
  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (walkRemainingMs <= 0) {
    return `(no ${entryNoun} matched before scan budget reached \u2014 narrow 'path' or 'glob')`;
  }
  const fallbackFiles = [];
  let fallbackTruncated = false;
  const excludeDirFilter = excludeMatcher.hasExcludes ? (relPosixDir, dirName) => !excludeMatcher.isDirExcluded(relPosixDir, dirName) : void 0;
  const walked = await walkFiles(searchRoot, {
    maxFiles: scanLimit,
    includeHidden,
    ignoreDirs,
    ...onlyDirs ? { onlyDirs: true } : includeDirs ? { includeDirs: true } : {},
    ...excludeDirFilter ? { dirFilter: excludeDirFilter } : {},
    ...globDirFilter ? { dirDescendFilter: (relPosixDir) => globDirFilter(relPosixDir) } : {},
    ...includeDirs ? {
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
      }
    } : {},
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    ...walkMaxDepth !== void 0 ? { maxDepth: walkMaxDepth } : {},
    shouldStop: () => fallbackTruncated,
    fileFilter: (relPosix) => {
      if (excludeMatcher.hasExcludes && excludeMatcher.isFileExcluded(relPosix)) {
        return false;
      }
      const slash = relPosix.lastIndexOf("/");
      const base = slash === -1 ? relPosix : relPosix.slice(slash + 1);
      if (matcher.test(relPosix) || matchBasename && matcher.test(base)) {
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
    }
  });
  if (walked.files.length > 0) {
    return formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, query.sortBy, void 0, entryNoun);
  }
  if (fallback && fallbackFiles.length > 0) {
    return formatGlobWalkResult(
      {
        files: fallbackFiles,
        truncated: fallbackTruncated || Boolean(walked.timedOut || walked.dirsTruncated),
        ...walked.timedOut ? { timedOut: true } : {},
        ...walked.dirsTruncated ? { dirsTruncated: true } : {}
      },
      searchRoot,
      baseCwd,
      maxResults,
      query.sortBy,
      fallback.matchedNote,
      entryNoun
    );
  }
  if (walked.timedOut || walked.dirsTruncated) {
    return `(no ${entryNoun} matched before scan budget reached \u2014 narrow 'path' or 'glob')`;
  }
  if (fallback) {
    return fallback.emptyMessage;
  }
  return `(no ${entryNoun} matched)`;
}
function relativeFile(baseCwd, file) {
  return toPosixPath(path6.relative(baseCwd, path6.resolve(baseCwd, file))) || path6.basename(file);
}
async function runFuzzyQuery(query, searchRoot, baseCwd, isFileTarget, budget, queryMaxDepth, excludes = [], useRg = false, batchSize = 1) {
  const pattern = query.pattern.trim();
  if (!pattern) throw new Error("Fuzzy pattern must not be blank");
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const excludeMatcher = compileExcludeMatcher(excludes, baseCwd, searchRoot);
  const maxResults = clampInt(query.maxResults, 1, 200, 30);
  const walkMaxDepth = queryMaxDepth !== void 0 ? queryMaxDepth - 1 : void 0;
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
    const { matches: matches2 } = rankFuzzyPaths(pattern, [rel], maxResults);
    return matches2.length > 0 ? matches2[0].path : "(no files matched)";
  }
  let candidates = null;
  let candidatesTruncated = false;
  let budgetHit = false;
  const toDisplayRel = buildFastRelDisplayMapper(baseCwd, searchRoot);
  const cacheKey = buildDirCacheKey({
    searchRoot,
    noIgnore: query.noIgnore === true,
    maxDepth: queryMaxDepth,
    includeHidden,
    excludes,
    targetedIgnoreDirs: []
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
      useRg
    });
    if (cached) {
      const needsTargetedTypeScan = cached.truncated && !cached.timedOut && !cached.dirsTruncated && Boolean(typeGlobs);
      if (!needsTargetedTypeScan) {
        const filtered = typeGlobs ? cached.filesRelFromRoot.filter(matchesType) : cached.filesRelFromRoot;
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
      matchesType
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
      return "(no files matched before scan budget reached \u2014 narrow 'path')";
    }
    const walked = await walkFiles(searchRoot, {
      maxFiles: 8e3,
      includeHidden,
      ignoreDirs,
      fileFilter: excludeMatcher.hasExcludes ? (relPosix) => matchesType(relPosix) && !excludeMatcher.isFileExcluded(relPosix) : matchesType,
      ...excludeMatcher.hasExcludes ? { dirFilter: (relPosixDir, dirName) => !excludeMatcher.isDirExcluded(relPosixDir, dirName) } : {},
      timeoutMs: walkRemainingMs,
      maxDirs: budget.walkMaxDirs,
      ...walkMaxDepth !== void 0 ? { maxDepth: walkMaxDepth } : {}
    });
    candidates = walked.files.map(toDisplayRel);
    candidatesTruncated = walked.truncated;
    budgetHit = Boolean(walked.timedOut || walked.dirsTruncated);
  }
  const { matches, totalMatched } = rankFuzzyPaths(pattern, candidates, maxResults);
  if (matches.length === 0) {
    return budgetHit ? "(no files matched before scan budget reached \u2014 narrow 'path')" : "(no files matched)";
  }
  const body = matches.map((match) => match.path).join("\n");
  const budgetNote = budgetHit ? "; scan budget reached \u2014 narrow 'path'" : "";
  const footer = candidatesTruncated || totalMatched > maxResults ? `
... [truncated; showing ${matches.length} files${budgetNote}]` : "";
  return body + footer;
}
function hardenGitExecArgs(validatedArgs) {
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
    let hasRev = false;
    let expectVal = false;
    let dashDashIdx = -1;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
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
      subArgs = dashDashIdx === -1 ? [...rest, "HEAD"] : [...rest.slice(0, dashDashIdx), "HEAD", ...rest.slice(dashDashIdx)];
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
    ...subcmd ? [subcmd, ...subArgs] : subArgs
  ];
}
async function runGitQuery(query, searchRoot, budget) {
  const gitArgs = validateReadonlyGitArgs(query.pattern);
  const execArgs = hardenGitExecArgs(gitArgs);
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    throw new Error("git query timed out");
  }
  const res = await execBinaryAsync("git", execArgs, {
    cwd: searchRoot,
    timeoutMs: Math.max(250, Math.min(1e4, remainingMs)),
    maxOutputBytes: 512 * 1024,
    env: withNonInteractiveGitEnv()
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
function isHighSurrogate(code) {
  return code >= 55296 && code <= 56319;
}
function isLowSurrogate(code) {
  return code >= 56320 && code <= 57343;
}
function formatLineSnippet(line, maxChars = MAX_SEARCH_LINE_CHARS) {
  const text = line.text;
  if (text.length <= maxChars) return text;
  if (!line.isMatch || line.matchStart === void 0) {
    return `${sliceSafeChars(text, maxChars)}...`;
  }
  const len = text.length;
  const mStart = clampInt(line.matchStart, 0, len);
  const mEnd = line.matchEnd !== void 0 ? clampInt(line.matchEnd, mStart, len) : mStart;
  const prefix = sliceSafeChars(text, maxChars);
  if (mStart < prefix.length && mEnd <= prefix.length) {
    return `${prefix}...`;
  }
  const matchLen = mEnd - mStart;
  const lead = matchLen >= maxChars ? Math.min(Math.floor(maxChars * 0.1), mStart) : Math.min(
    Math.min(80, Math.floor(maxChars * 0.35)),
    Math.floor((maxChars - matchLen) / 2)
  );
  let winStart = Math.max(0, mStart - lead);
  let winEnd = Math.min(len, winStart + maxChars);
  if (winEnd === len) {
    winStart = Math.max(0, winEnd - maxChars);
  }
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
function formatFileMatches(files, totalMatches, truncated) {
  if (files.length === 0) {
    return "(no matches)";
  }
  const blocks = [];
  for (const fm of files) {
    const lines = fm.lines.map((l) => {
      const sep = l.isMatch ? ":" : "-";
      return `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
    });
    blocks.push(`${fm.file}
${lines.join("\n")}`);
  }
  const footer = truncated ? `
... [truncated at ${totalMatches} matches]` : "";
  return `${blocks.join("\n")}${footer}`;
}
function measureCost(text) {
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}
function fileOmissionMarker(omitted) {
  if (omitted <= 0) return "";
  return `
  ... (+${omitted} more ${omitted === 1 ? "match" : "matches"})`;
}
function buildTruncatedNotice(shownMatches, totalMatches, shownFiles, totalFiles, maxResultsTruncated, omittedContextOnly) {
  const totalLabel = maxResultsTruncated ? `${totalMatches}+` : `${totalMatches}`;
  const filesLabel = shownFiles < totalFiles ? `across ${shownFiles} of ${totalFiles} files` : totalFiles === 1 ? "in 1 file" : `across ${totalFiles} files`;
  if (omittedContextOnly) {
    return `
... [truncated: showed all ${shownMatches} ${shownMatches === 1 ? "match" : "matches"} ${filesLabel}; omitted context lines${maxResultsTruncated ? `; capped at ${totalMatches} matches` : ""}]`;
  }
  return `
... [truncated: showed ${shownMatches} of ${totalLabel} matches ${filesLabel}]`;
}
function fitShrunkMatchLine(line, maxChars, maxBytes) {
  const prefix = `  ${line.lineNumber}: `;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const availChars = maxChars - prefix.length;
  const availBytes = maxBytes - prefixBytes;
  if (availChars < 24 || availBytes < 24) return null;
  let winBudget = Math.min(
    MAX_SEARCH_LINE_CHARS,
    Math.max(16, Math.min(availChars, availBytes) - 6)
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
      availBytes / Math.max(1, fullBytes - prefixBytes)
    );
    const nextWin = Math.floor(Math.min(winBudget, snippet.length) * ratio) - 4;
    if (nextWin < 16 || nextWin >= winBudget) break;
    winBudget = nextWin;
  }
  return null;
}
function formatBudgetedContentSection(params) {
  const {
    header,
    files,
    totalMatches,
    maxResultsTruncated,
    contextLines,
    charBudget,
    byteBudget
  } = params;
  const headerCost = measureCost(header);
  if (charBudget <= headerCost.chars + 40 || byteBudget <= headerCost.bytes + 40) {
    return null;
  }
  const states = [];
  let totalContextCount = 0;
  for (const fm of files) {
    const matchEntries = [];
    const contextEntries = [];
    let firstMatchLine;
    for (const l of fm.lines) {
      const sep = l.isMatch ? ":" : "-";
      const formatted = `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
      const entry = {
        lineNumber: l.lineNumber,
        isMatch: l.isMatch,
        formatted,
        cost: {
          chars: 1 + formatted.length,
          bytes: 1 + Buffer.byteLength(formatted, "utf8")
        }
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
        bytes: 1 + Buffer.byteLength(fm.file, "utf8")
      },
      matchEntries,
      contextEntries,
      firstMatchLine,
      shownMatches: 0,
      selectedContexts: [],
      selectedLineNums: /* @__PURE__ */ new Set()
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
  let allFilesFirstChars = headerCost.chars;
  let allFilesFirstBytes = headerCost.bytes;
  for (const st of states) {
    const first = st.matchEntries[0];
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
      totalFiles === actualTotalMatches
    )
  );
  if (allFilesFirstChars + allShownInitialNotice.chars <= charBudget && allFilesFirstBytes + allShownInitialNotice.bytes <= byteBudget) {
    for (const st of states) {
      const first = st.matchEntries[0];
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
        false
      )
    );
    const minOmittedNotice = totalFiles > 1 ? measureCost(
      `
... [+${totalFiles} more files; use outputMode: "files_with_matches"]`
    ) : { chars: 0, bytes: 0 };
    const bodyChars = Math.max(0, charBudget - headerCost.chars - worstTruncNotice.chars);
    const bodyBytes = Math.max(0, byteBudget - headerCost.bytes - worstTruncNotice.bytes);
    const targetOmittedChars = totalFiles > 1 ? Math.max(minOmittedNotice.chars, Math.min(220, Math.floor(bodyChars * 0.25))) : 0;
    const targetOmittedBytes = totalFiles > 1 ? Math.max(minOmittedNotice.bytes, Math.min(220, Math.floor(bodyBytes * 0.25))) : 0;
    const tryAddFirstMatch = (st, reserveChars, reserveBytes) => {
      const first = st.matchEntries[0];
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
      const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      if (usedChars + addChars + worstTruncNotice.chars + reserveChars <= charBudget && usedBytes + addBytes + worstTruncNotice.bytes + reserveBytes <= byteBudget) {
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
        const availLineChars = charBudget - usedChars - st.headerCost.chars - markerCost.chars - worstTruncNotice.chars - minOmittedNotice.chars - 1;
        const availLineBytes = byteBudget - usedBytes - st.headerCost.bytes - markerCost.bytes - worstTruncNotice.bytes - minOmittedNotice.bytes - 1;
        const shrunk = fitShrunkMatchLine(st.firstMatchLine, availLineChars, availLineBytes);
        if (shrunk) {
          const shrunkCost = {
            chars: 1 + shrunk.length,
            bytes: 1 + Buffer.byteLength(shrunk, "utf8")
          };
          st.matchEntries[0] = {
            ...st.matchEntries[0],
            formatted: shrunk,
            cost: shrunkCost
          };
          st.shownMatches = 1;
          st.selectedLineNums.add(st.matchEntries[0].lineNumber);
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
  if (shownFiles === totalFiles) {
    const matchExhausted = new Array(totalFiles).fill(false);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let f = 0; f < totalFiles; f++) {
        if (matchExhausted[f]) continue;
        const st = states[f];
        if (st.shownMatches >= st.matchEntries.length) {
          matchExhausted[f] = true;
          continue;
        }
        const entry = st.matchEntries[st.shownMatches];
        const prevMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - st.shownMatches)
        );
        const nextMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - (st.shownMatches + 1))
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
            nextShownMatches === actualTotalMatches
          )
        );
        if (usedChars + deltaChars + nextNoticeCost.chars <= charBudget && usedBytes + deltaBytes + nextNoticeCost.bytes <= byteBudget) {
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
      const eligibleByFile = states.map((st) => {
        if (st.contextEntries.length === 0) return [];
        const renderedMatches = st.matchEntries.slice(0, st.shownMatches).map((m) => m.lineNumber);
        const unrenderedSet = new Set(
          st.matchEntries.slice(st.shownMatches).map((m) => m.lineNumber)
        );
        const eligible = [];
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
          shownMatches === actualTotalMatches
        )
      );
      const pickedCtxIdx = states.map(() => /* @__PURE__ */ new Set());
      let ctxProgressed = true;
      while (ctxProgressed) {
        ctxProgressed = false;
        for (let f = 0; f < totalFiles; f++) {
          const candidates = eligibleByFile[f];
          if (candidates.length === 0) continue;
          const st = states[f];
          const picked = pickedCtxIdx[f];
          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            if (picked.has(cIdx)) continue;
            const ctx = candidates[cIdx];
            if (!st.selectedLineNums.has(ctx.lineNumber - 1) && !st.selectedLineNums.has(ctx.lineNumber + 1)) {
              continue;
            }
            if (usedChars + ctx.cost.chars + noticeCost.chars <= charBudget && usedBytes + ctx.cost.bytes + noticeCost.bytes <= byteBudget) {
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
  const parts = [header];
  for (let f = 0; f < shownFiles; f++) {
    const st = states[f];
    parts.push(`
${st.file}`);
    const chosenLines = [
      ...st.matchEntries.slice(0, st.shownMatches),
      ...st.selectedContexts
    ].sort((a, b) => a.lineNumber - b.lineNumber);
    for (const line of chosenLines) {
      parts.push(`
${line.formatted}`);
    }
    const omittedInFile = st.matchEntries.length - st.shownMatches;
    if (omittedInFile > 0) {
      parts.push(fileOmissionMarker(omittedInFile));
    }
  }
  const omittedContextOnly = shownFiles === totalFiles && shownMatches === actualTotalMatches && shownContexts < totalContextCount;
  const truncLine = shownFiles < totalFiles || shownMatches < actualTotalMatches || shownContexts < totalContextCount ? buildTruncatedNotice(
    shownMatches,
    actualTotalMatches,
    shownFiles,
    totalFiles,
    maxResultsTruncated,
    omittedContextOnly
  ) : maxResultsTruncated ? `
... [truncated at ${totalMatches} matches]` : "";
  let omittedFilesLine = "";
  if (shownFiles < totalFiles) {
    const bodySoFar = parts.join("");
    const truncCost = measureCost(truncLine);
    const remChars = charBudget - bodySoFar.length - truncCost.chars;
    const remBytes = byteBudget - Buffer.byteLength(bodySoFar, "utf8") - truncCost.bytes;
    const unshown = states.slice(shownFiles);
    const allItems = unshown.map((st) => `${st.file} (${st.matchEntries.length})`);
    const allLine = `
... [more files: ${allItems.join(", ")}]`;
    if (allLine.length <= remChars && Buffer.byteLength(allLine, "utf8") <= remBytes) {
      omittedFilesLine = allLine;
    } else {
      const named = [];
      let bestLine = "";
      for (let i = 0; i < unshown.length; i++) {
        const item = allItems[i];
        const leftAfter = unshown.length - (i + 1);
        const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
        const suffix = leftAfter > 0 ? `, +${leftAfter} more ${leftAfter === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]` : "]";
        const candidate = `
... [more files: ${list}${suffix}`;
        if (candidate.length <= remChars && Buffer.byteLength(candidate, "utf8") <= remBytes) {
          named.push(item);
          bestLine = candidate;
        } else {
          break;
        }
      }
      if (bestLine) {
        omittedFilesLine = bestLine;
      } else {
        const fallback = `
... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`;
        const shortFallback = `
... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}]`;
        if (fallback.length <= remChars && Buffer.byteLength(fallback, "utf8") <= remBytes) {
          omittedFilesLine = fallback;
        } else if (shortFallback.length <= remChars && Buffer.byteLength(shortFallback, "utf8") <= remBytes) {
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
async function executeSingleQuery(query, index, baseCwd, useRg, budget, batchSize = 1) {
  const header = `## Query ${index + 1} [${query.type}] ${query.pattern}${query.path ? ` (in ${query.path})` : ""}`;
  try {
    if (!query.pattern || typeof query.pattern !== "string") {
      throw new Error(
        withValidationExample(
          "Query 'pattern' must be a non-empty string",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.multiline !== void 0 && typeof query.multiline !== "boolean") {
      throw new Error(
        withValidationExample(
          "multiline must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.outputMode !== void 0 && !["content", "files_with_matches", "count"].includes(query.outputMode)) {
      throw new Error(
        withValidationExample(
          "Invalid outputMode",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.sortBy !== void 0 && !["path", "mtime"].includes(query.sortBy)) {
      throw new Error(
        withValidationExample(
          "Invalid sortBy",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.noIgnore !== void 0 && query.noIgnore !== null && typeof query.noIgnore !== "boolean") {
      throw new Error(
        withValidationExample(
          "'noIgnore' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.includeDirs !== void 0 && query.includeDirs !== null && typeof query.includeDirs !== "boolean") {
      throw new Error(
        withValidationExample(
          "'includeDirs' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.onlyDirs !== void 0 && query.onlyDirs !== null && typeof query.onlyDirs !== "boolean") {
      throw new Error(
        withValidationExample(
          "'onlyDirs' must be a boolean.",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    const queryMaxDepth = normalizeQueryMaxDepth(query.maxDepth);
    const excludes = normalizeQueryExclude(query.exclude);
    const searchRoot = query.path ? resolvePath(query.path, baseCwd) : baseCwd;
    let targetStat;
    try {
      targetStat = await fs6.stat(searchRoot);
    } catch {
      throw new Error(`Path does not exist: ${query.path || baseCwd}`);
    }
    if (query.type === "git") {
      const gitCwd = targetStat.isFile() ? path6.dirname(searchRoot) : searchRoot;
      const out = await runGitQuery(query, gitCwd, budget);
      return { header, text: `${header}
${out}` };
    }
    if (query.type === "glob") {
      const out = await runGlobQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget, queryMaxDepth, batchSize, excludes, useRg);
      return { header, text: `${header}
${out}` };
    }
    if (query.type === "fuzzy") {
      const out = await runFuzzyQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget, queryMaxDepth, excludes, useRg, batchSize);
      return { header, text: `${header}
${out}` };
    }
    if (query.type === "text" || query.type === "regex") {
      const targetInfo = { isFile: targetStat.isFile(), size: targetStat.size };
      let res;
      if (useRg) {
        try {
          res = await runTextOrRegexWithRg(query, searchRoot, baseCwd, budget, queryMaxDepth, batchSize, excludes, targetInfo);
        } catch (err) {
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
        return { header, text: `${header}
${res.skipReason}` };
      }
      const budgetNote = res.budgetExceeded ? "; scan budget reached \u2014 narrow 'path' or 'glob'" : "";
      if (query.outputMode === "count" || query.outputMode === "files_with_matches") {
        const body = res.files.map(({ file, count }) => query.outputMode === "count" ? `${file}: ${count} ${query.multiline ? "matches" : "matching lines"}` : file).join("\n") || (res.budgetExceeded ? "(no matches before scan budget reached \u2014 narrow 'path' or 'glob')" : "(no matches)");
        const footer = res.truncated && res.files.length > 0 ? `
... [truncated; showing ${res.files.length} files${budgetNote}]` : "";
        return { header, text: `${header}
${body}${footer}` };
      }
      const formattedBody = res.files.length === 0 && res.budgetExceeded ? "(no matches before scan budget reached \u2014 narrow 'path' or 'glob')" : formatFileMatches(res.files, res.totalMatches, res.truncated) + (res.budgetExceeded && res.files.length > 0 ? "\n... [scan budget reached \u2014 narrow 'path' or 'glob']" : "");
      const text = `${header}
${formattedBody}`;
      return {
        header,
        text,
        contentResult: res.files.length > 0 ? {
          files: res.files,
          totalMatches: res.totalMatches,
          truncated: res.truncated,
          contextLines: clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0)
        } : void 0
      };
    }
    throw new Error(
      withValidationExample(
        `Unsupported query type: ${String(query.type)}`,
        TOOL_VALIDATION_EXAMPLES.batch_search
      )
    );
  } catch (err) {
    return { header, text: `${header}
ERROR: ${err instanceof Error ? err.message : String(err)}` };
  }
}
async function runBatchSearch(input, options = {}) {
  const parsedQueries = parseMaybeJsonArray(input?.queries);
  if (!parsedQueries.ok) {
    if (parsedQueries.kind === "corrupted_literal" || parsedQueries.kind === "wrong_type" && (typeof input?.queries === "boolean" || input?.queries === null)) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "batch_search",
          items: [
            {
              label: "queries",
              value: parsedQueries.kind === "corrupted_literal" ? parsedQueries.value : input.queries,
              expected: "an array of query objects"
            }
          ],
          fallbackAdvice: "split into smaller queries or use a single compound read-only run_command."
        }),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search
      ),
      isError: true
    };
  }
  const rawQueries = parsedQueries.value;
  if (rawQueries.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search
      ),
      isError: true
    };
  }
  if (rawQueries.length > 20) {
    return {
      text: "Error: 'queries' supports at most 20 queries per call.",
      isError: true
    };
  }
  const corruptedQueries = [];
  for (let i = 0; i < rawQueries.length; i++) {
    if (!isPlainObject(rawQueries[i])) {
      corruptedQueries.push({
        label: `queries[${i}]`,
        value: rawQueries[i],
        expected: "a query object ({ type, pattern, ... })"
      });
    }
  }
  if (corruptedQueries.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "batch_search",
        items: corruptedQueries,
        fallbackAdvice: "split into smaller queries or use a single compound read-only run_command."
      }),
      isError: true
    };
  }
  const queries = rawQueries;
  let baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs6.stat(baseCwd);
    if (st.isFile()) {
      baseCwd = path6.dirname(baseCwd);
    } else if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }
  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8500);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const needsRg = queries.some(
    (q) => q.type === "text" || q.type === "regex" || q.type === "fuzzy" || q.type === "glob" && q.includeDirs !== true && q.onlyDirs !== true
  );
  const useRg = needsRg && !options.forceNodeFallback && await isRipgrepAvailable();
  const callTimeoutMs = options.callTimeoutMs !== void 0 && Number.isFinite(options.callTimeoutMs) && options.callTimeoutMs > 0 ? Math.max(1, Math.trunc(options.callTimeoutMs)) : DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS;
  const walkTimeoutMs = options.walkTimeoutMs !== void 0 && Number.isFinite(options.walkTimeoutMs) && options.walkTimeoutMs > 0 ? Math.max(1, Math.trunc(options.walkTimeoutMs)) : DEFAULT_WALK_TIMEOUT_MS;
  const walkMaxDirs = options.walkMaxDirs !== void 0 && Number.isFinite(options.walkMaxDirs) && options.walkMaxDirs > 0 ? Math.max(1, Math.trunc(options.walkMaxDirs)) : DEFAULT_WALK_MAX_DIRS;
  const dirListKeyCounts = /* @__PURE__ */ new Map();
  for (const q of queries) {
    if (!q || typeof q !== "object") continue;
    if (q.type !== "glob" && q.type !== "fuzzy" && (useRg || q.type !== "text" && q.type !== "regex")) {
      continue;
    }
    try {
      const maxDepth = normalizeQueryMaxDepth(q.maxDepth);
      const excludes = normalizeQueryExclude(q.exclude);
      const searchRoot = typeof q.path === "string" && q.path ? resolvePath(q.path, baseCwd) : baseCwd;
      const noIgnore = q.noIgnore === true;
      let includeHidden = false;
      let rawPattern = null;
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
      const targetedIgnoreDirs = rawPattern ? [...noIgnore ? RG_NO_IGNORE_NOISE_DIRS : DEFAULT_IGNORE_DIRS].filter(
        (dir) => globTargetsDir(rawPattern, dir)
      ) : [];
      const key = buildDirCacheKey({
        searchRoot,
        noIgnore,
        maxDepth,
        includeHidden,
        excludes,
        targetedIgnoreDirs,
        entryMode: q.type === "glob" ? resolveGlobEntryMode(q) : "files"
      });
      dirListKeyCounts.set(key, (dirListKeyCounts.get(key) ?? 0) + 1);
    } catch {
    }
  }
  const budget = {
    callDeadline: Date.now() + callTimeoutMs,
    walkTimeoutMs,
    walkMaxDirs,
    dirListCache: /* @__PURE__ */ new Map(),
    dirListKeyCounts
  };
  const batchSize = queries.length;
  const executed = await mapWithConcurrency(
    queries,
    MAX_BATCH_QUERY_CONCURRENCY,
    (q, idx) => executeSingleQuery(q, idx, baseCwd, useRg, budget, batchSize)
  );
  const separator = "\n\n";
  const rawSections = executed.map((e) => e.text);
  const joined = rawSections.join(separator);
  const joinedBytes = Buffer.byteLength(joined, "utf8");
  const sepChars = separator.length * Math.max(0, rawSections.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, rawSections.length - 1);
  const rawCharLens = rawSections.map((s) => s.length);
  const rawByteLens = rawSections.map((s) => Buffer.byteLength(s, "utf8"));
  const broadScanTip = '\n... [tip: for broad scans, use outputMode: "files_with_matches" or "count"]';
  const broadScanTipBytes = Buffer.byteLength(broadScanTip, "utf8");
  const overBaseChars = joined.length > maxChars;
  const overBaseBytes = joinedBytes > maxBytes;
  const hasBroadContentTruncation = executed.some(
    (ex) => Boolean(ex.contentResult) && (ex.contentResult.truncated && ex.contentResult.totalMatches >= 40 || (overBaseChars || overBaseBytes) && (ex.contentResult.totalMatches >= 10 || ex.contentResult.totalMatches >= 4 && ex.text.length >= 1200))
  );
  const renderFittedSections = (targetMaxChars, targetMaxBytes) => {
    const overChars = joined.length > targetMaxChars;
    const overBytes = joinedBytes > targetMaxBytes;
    let finalSections = rawSections;
    if (overChars || overBytes) {
      const byteBudgets = overBytes ? computeWaterFillBudgets(rawByteLens, Math.max(0, targetMaxBytes - sepBytes)) : rawByteLens.map(() => targetMaxBytes);
      const charBudgets = overChars ? computeWaterFillBudgets(rawCharLens, Math.max(0, targetMaxChars - sepChars)) : computeWaterFillBudgets(
        rawCharLens.map(
          (len, idx) => rawByteLens[idx] > byteBudgets[idx] ? targetMaxChars : len
        ),
        Math.max(0, targetMaxChars - sepChars)
      );
      finalSections = executed.map((ex, idx) => {
        const charBudget = charBudgets[idx] ?? 0;
        const byteBudget = byteBudgets[idx] ?? 0;
        if (!ex.contentResult || rawCharLens[idx] <= charBudget && rawByteLens[idx] <= byteBudget) {
          return ex.text;
        }
        const budgeted = formatBudgetedContentSection({
          header: ex.header,
          files: ex.contentResult.files,
          totalMatches: ex.contentResult.totalMatches,
          maxResultsTruncated: ex.contentResult.truncated,
          contextLines: ex.contentResult.contextLines,
          charBudget,
          byteBudget
        });
        return budgeted ?? ex.text;
      });
    }
    return fitSectionsToByteBudget(finalSections, targetMaxChars, targetMaxBytes, separator);
  };
  const hasInlineFilesModeHint = (text) => text.includes('use outputMode: "files_with_matches"]');
  const renderWithOptionalTip = (targetMaxChars, targetMaxBytes, allowShrinkForTip) => {
    if (!allowShrinkForTip) {
      if (hasBroadContentTruncation && !hasInlineFilesModeHint(initialFitted) && initialFitted.length + broadScanTip.length <= targetMaxChars && Buffer.byteLength(initialFitted, "utf8") + broadScanTipBytes <= targetMaxBytes) {
        return `${initialFitted}${broadScanTip}`;
      }
      return initialFitted;
    }
    if (hasBroadContentTruncation && targetMaxChars >= 400 + broadScanTip.length && targetMaxBytes >= 400 + broadScanTipBytes) {
      const fitted = renderFittedSections(
        targetMaxChars - broadScanTip.length,
        targetMaxBytes - broadScanTipBytes
      );
      if (!hasInlineFilesModeHint(fitted) && fitted.length + broadScanTip.length <= targetMaxChars && Buffer.byteLength(fitted, "utf8") + broadScanTipBytes <= targetMaxBytes) {
        return `${fitted}${broadScanTip}`;
      }
    }
    return renderFittedSections(targetMaxChars, targetMaxBytes);
  };
  const initialFitted = renderFittedSections(maxChars, maxBytes);
  const wasTruncated = overBaseChars || overBaseBytes || initialFitted !== joined;
  if (wasTruncated) {
    const spillContent = joined.endsWith("\n") ? joined : `${joined}
`;
    const reservation = reserveSpill({
      tool: "batch_search",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: Math.max(0, maxChars - sepChars),
      availableBodyBytes: Math.max(0, maxBytes - sepBytes)
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reducedText = renderWithOptionalTip(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
          true
        );
        const withFooter = `${reducedText}${footer}`;
        if (withFooter.length <= maxChars && Buffer.byteLength(withFooter, "utf8") <= maxBytes) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }
  return {
    text: renderWithOptionalTip(maxChars, maxBytes, wasTruncated),
    isError: false
  };
}
function patternTargetsHidden(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return /(?:^|[/,{])\.[^./]/.test(normalized);
}
function globTargetsDir(glob, dir) {
  const normalized = glob.replace(/\\/g, "/").replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}
function resolveWalkIgnoreDirs(noIgnore, searchRoot, rawPattern) {
  if (noIgnore) {
    const rootSegments = toPosixPath(searchRoot).split("/").filter(Boolean);
    const ignoreDirs = /* @__PURE__ */ new Set();
    for (const dir of RG_NO_IGNORE_NOISE_DIRS) {
      if (!rootSegments.includes(dir) && !(rawPattern && globTargetsDir(rawPattern, dir))) {
        ignoreDirs.add(dir);
      }
    }
    return ignoreDirs;
  }
  if (rawPattern) {
    let ignoreDirs = null;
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
function normalizeQueryMaxDepth(raw) {
  if (raw === void 0 || raw === null) return void 0;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    throw new Error(
      withValidationExample(
        "'maxDepth' must be an integer >= 1",
        TOOL_VALIDATION_EXAMPLES.batch_search
      )
    );
  }
  return raw;
}
function clampInt(val, min, max, fallback = min) {
  const num = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
var MAX_CONTEXT_LINES, MAX_SEARCH_FILE_BYTES, MAX_BATCH_QUERY_CONCURRENCY, DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS, DEFAULT_WALK_TIMEOUT_MS, DEFAULT_WALK_MAX_DIRS, READONLY_GIT_SUBCOMMANDS, FORBIDDEN_GIT_GLOBAL_FLAGS, ALLOWED_BRANCH_BOOL_FLAGS, ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS, ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS, ALLOWED_BRANCH_COMMIT_VALUE_FLAGS, ALLOWED_BRANCH_VALUE_FLAGS, ALLOWED_BRANCH_SHORT_CHARS, ALLOWED_TAG_BOOL_FLAGS, ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS, ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS, ALLOWED_TAG_COMMIT_VALUE_FLAGS, ALLOWED_TAG_VALUE_FLAGS, ALLOWED_TAG_SHORT_CHARS, ALLOWED_REMOTE_SUBCOMMANDS, FILE_TYPE_GLOBS, RG_NO_IGNORE_NOISE_DIRS, SHORTLOG_VALUE_FLAGS, SHORTLOG_REV_SELECTOR_FLAGS, MAX_SEARCH_LINE_CHARS;
var init_batch_search = __esm({
  "src/tools/batch-search.ts"() {
    "use strict";
    init_arg_validation();
    init_exec_utils();
    init_fuzzy_match();
    init_fs_utils();
    init_output_filter();
    init_spill();
    MAX_CONTEXT_LINES = 10;
    MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
    MAX_BATCH_QUERY_CONCURRENCY = 6;
    DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS = 6e4;
    DEFAULT_WALK_TIMEOUT_MS = 12e3;
    DEFAULT_WALK_MAX_DIRS = 2e4;
    READONLY_GIT_SUBCOMMANDS = /* @__PURE__ */ new Set([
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
      "remote"
    ]);
    FORBIDDEN_GIT_GLOBAL_FLAGS = /* @__PURE__ */ new Set([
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
      "--work-tree"
    ]);
    ALLOWED_BRANCH_BOOL_FLAGS = /* @__PURE__ */ new Set([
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
      "--quiet"
    ]);
    ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
      "--abbrev",
      "--color",
      "--column"
    ]);
    ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
      "--merged",
      "--no-merged"
    ]);
    ALLOWED_BRANCH_COMMIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
      "--contains",
      "--no-contains",
      "--points-at"
    ]);
    ALLOWED_BRANCH_VALUE_FLAGS = /* @__PURE__ */ new Set([
      "--contains",
      "--no-contains",
      "--points-at",
      "--sort",
      "--format"
    ]);
    ALLOWED_BRANCH_SHORT_CHARS = /* @__PURE__ */ new Set(["a", "r", "v", "l", "q", "i"]);
    ALLOWED_TAG_BOOL_FLAGS = /* @__PURE__ */ new Set([
      "--list",
      "--no-color",
      "--ignore-case",
      "--omit-empty",
      "--no-column"
    ]);
    ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
      "--color",
      "--column"
    ]);
    ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
      "--merged",
      "--no-merged"
    ]);
    ALLOWED_TAG_COMMIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
      "--contains",
      "--no-contains",
      "--points-at"
    ]);
    ALLOWED_TAG_VALUE_FLAGS = /* @__PURE__ */ new Set([
      "--contains",
      "--no-contains",
      "--points-at",
      "--sort",
      "--format"
    ]);
    ALLOWED_TAG_SHORT_CHARS = /* @__PURE__ */ new Set(["l", "i"]);
    ALLOWED_REMOTE_SUBCOMMANDS = /* @__PURE__ */ new Set(["show", "get-url"]);
    FILE_TYPE_GLOBS = {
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
      shell: ["*.sh", "*.bash", "*.zsh"]
    };
    RG_NO_IGNORE_NOISE_DIRS = [".git", "node_modules"];
    SHORTLOG_VALUE_FLAGS = /* @__PURE__ */ new Set([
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
      "--skip"
    ]);
    SHORTLOG_REV_SELECTOR_FLAGS = /* @__PURE__ */ new Set([
      "--all",
      "--branches",
      "--tags",
      "--remotes",
      "--glob",
      "--stdin"
    ]);
    MAX_SEARCH_LINE_CHARS = 240;
  }
});

// src/tools/read-slices.ts
import path7 from "node:path";
function isRegexStartContext(line, slashIdx) {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(line[j])) j--;
  if (j < 0) return true;
  const prev = line[j];
  if ("=(,:![&|?{};~+-*%^<>".includes(prev)) return true;
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(line[k])) k--;
  const word = line.slice(k + 1, j + 1);
  return word === "return" || word === "case" || word === "throw" || word === "in" || word === "of" || word === "typeof" || word === "void" || word === "delete" || word === "new";
}
function isJsxSelfClosingSlash(line, slashIdx) {
  if (line[slashIdx + 1] !== ">") return false;
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(line[j])) j--;
  if (j >= 0 && line[j] !== "}") return false;
  return line[slashIdx + 2] !== "/";
}
function scanBracesOnLine(line, state, lang, ignoreBracesInParensBeforeOpen = false, alreadySeenOpen = false, tracker) {
  let open = 0;
  let close = 0;
  let openParen = 0;
  let closeParen = 0;
  let parenDepth = state.parenDepth ?? 0;
  let bracketDepth = state.bracketDepth ?? 0;
  let seenOpen = alreadySeenOpen;
  let inSingle = false;
  let inDouble = false;
  let inRegex = false;
  let inRegexClass = false;
  let escape = false;
  let lastCodeChar = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }
    if (state.rustRawHashes !== void 0 && state.rustRawHashes !== null) {
      if (ch === '"') {
        const needed = state.rustRawHashes;
        let matched = true;
        for (let h = 1; h <= needed; h++) {
          if (line[i + h] !== "#") {
            matched = false;
            break;
          }
        }
        if (matched) {
          state.rustRawHashes = null;
          i += needed;
          lastCodeChar = '"';
        }
      }
      continue;
    }
    if (escape) {
      escape = false;
      continue;
    }
    if (inRegex) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === "[") {
        inRegexClass = true;
      } else if (ch === "]") {
        inRegexClass = false;
      } else if (ch === "/" && !inRegexClass) {
        inRegex = false;
        lastCodeChar = "/";
      }
      continue;
    }
    if (state.inBacktick) {
      if (ch === "\\" && lang !== "go") {
        escape = true;
      } else if (ch === "`") {
        state.inBacktick = false;
        lastCodeChar = "`";
      } else if (lang === "js" && ch === "$" && next === "{") {
        state.inBacktick = false;
        state.templateExprStack.push(0);
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") escape = true;
      else if (ch === "'") {
        inSingle = false;
        lastCodeChar = "'";
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escape = true;
      else if (ch === '"') {
        inDouble = false;
        lastCodeChar = '"';
      }
      continue;
    }
    if (lang === "shell" && ch === "#" && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) {
      break;
    }
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust") && ch === "/" && next === "/") break;
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust") && ch === "/" && next === "*") {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (lang === "rust" && (ch === "r" || (ch === "b" || ch === "c") && next === "r") && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
      const hashStart = ch === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (line[hashStart + hashes] === "#") hashes++;
      if (line[hashStart + hashes] === '"') {
        state.rustRawHashes = hashes;
        i = hashStart + hashes;
        continue;
      }
    }
    if (lang === "js" && ch === "/" && next !== "/" && next !== "*" && !isJsxSelfClosingSlash(line, i) && line[i - 1] !== "<" && isRegexStartContext(line, i)) {
      inRegex = true;
      inRegexClass = false;
      continue;
    }
    if (ch === "'" && lang !== "json") {
      if (lang === "rust") {
        if (next === "\\" || line[i + 2] === "'") {
          inSingle = true;
        }
        continue;
      }
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`" && (lang === "js" || lang === "c" || lang === "go")) {
      state.inBacktick = true;
      continue;
    }
    if (tracker && ch === "=" && next === ">") {
      tracker.hasArrow = true;
    }
    if (ch === "{") {
      if (state.templateExprStack.length > 0) {
        state.templateExprStack[state.templateExprStack.length - 1] += 1;
      } else {
        const inParensOrBrackets = parenDepth > 0 || bracketDepth > 0;
        if (tracker) {
          const id = tracker.braceEndLines.length;
          tracker.braceEndLines.push(0);
          tracker.braceStack.push({ id, line: tracker.lineIdx, inParensOrBrackets });
          if (!inParensOrBrackets) {
            tracker.topOpensOnLine.push(id);
          }
        }
        if (!(ignoreBracesInParensBeforeOpen && !seenOpen && inParensOrBrackets)) {
          open++;
          seenOpen = true;
        }
      }
      lastCodeChar = "{";
    } else if (ch === "}") {
      if (state.templateExprStack.length > 0) {
        const top = state.templateExprStack[state.templateExprStack.length - 1];
        if (top === 0) {
          state.templateExprStack.pop();
          state.inBacktick = true;
        } else {
          state.templateExprStack[state.templateExprStack.length - 1] = top - 1;
        }
      } else {
        const inParensOrBrackets = parenDepth > 0 || bracketDepth > 0;
        if (tracker) {
          const popped = tracker.braceStack.pop();
          if (popped) {
            tracker.braceEndLines[popped.id] = tracker.lineIdx + 1;
            if (!popped.inParensOrBrackets) {
              const idxInLine = tracker.topOpensOnLine.indexOf(popped.id);
              if (idxInLine >= 0) {
                tracker.topOpensOnLine.splice(idxInLine, 1);
                tracker.hasClosedTopBrace = true;
              }
            }
          }
        }
        if (!(ignoreBracesInParensBeforeOpen && !seenOpen && inParensOrBrackets)) {
          close++;
        }
      }
      lastCodeChar = "}";
    } else if (ch === "(") {
      openParen++;
      parenDepth++;
      lastCodeChar = "(";
      if (tracker) {
        const isFirstOnLine = !tracker.seenParenOnLine;
        tracker.seenParenOnLine = true;
        tracker.parenStack.push({ line: tracker.lineIdx, isFirstOnLine });
      }
    } else if (ch === ")") {
      closeParen++;
      parenDepth = Math.max(0, parenDepth - 1);
      lastCodeChar = ")";
      if (tracker) {
        const popped = tracker.parenStack.pop();
        if (popped && popped.isFirstOnLine) {
          tracker.firstParenEndLine[popped.line] = tracker.lineIdx + 1;
        }
      }
    } else if (ch === "[") {
      bracketDepth++;
      lastCodeChar = "[";
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      lastCodeChar = "]";
    } else if (!/\s/.test(ch)) {
      lastCodeChar = ch;
    }
  }
  state.parenDepth = parenDepth;
  state.bracketDepth = bracketDepth;
  return {
    open,
    close,
    openParen,
    closeParen,
    endsWithSemi: lastCodeChar === ";",
    lastCodeChar
  };
}
function computeFileSpans(lines, lang) {
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
    bracketDepth: 0,
    rustRawHashes: null
  };
  const tracker = {
    lineIdx: 0,
    parenStack: [],
    braceStack: [],
    braceEndLines: [],
    firstParenEndLine: new Array(lines.length).fill(0),
    topOpensOnLine: [],
    hasClosedTopBrace: false,
    seenParenOnLine: false,
    hasArrow: false
  };
  const lineInfo = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const startsInCommentOrString = state.inBlockComment || state.inBacktick || state.rustRawHashes !== void 0 && state.rustRawHashes !== null;
    const braceDepthBefore = tracker.braceStack.length;
    tracker.lineIdx = i;
    tracker.topOpensOnLine.length = 0;
    tracker.hasClosedTopBrace = false;
    tracker.seenParenOnLine = false;
    tracker.hasArrow = false;
    const { endsWithSemi, lastCodeChar } = scanBracesOnLine(
      lines[i],
      state,
      lang,
      false,
      false,
      tracker
    );
    lineInfo[i] = {
      startsInCommentOrString,
      braceDepthBefore,
      parenDepthAfter: state.parenDepth ?? 0,
      bracketDepthAfter: state.bracketDepth ?? 0,
      endsWithSemi,
      lastCodeChar,
      hasArrow: tracker.hasArrow,
      firstParenEndLine: 0,
      firstUnclosedTopBraceId: tracker.topOpensOnLine[0] ?? -1,
      hasClosedTopBrace: tracker.hasClosedTopBrace
    };
  }
  for (let i = 0; i < lines.length; i++) {
    lineInfo[i].firstParenEndLine = tracker.firstParenEndLine[i] ?? 0;
  }
  for (const unclosed of tracker.braceStack) {
    tracker.braceEndLines[unclosed.id] = lines.length;
  }
  return { lineInfo, braceEndLines: tracker.braceEndLines };
}
function resolveBraceBlockEnd(info, braceEndLines, startIdx, lang) {
  const maxScan = Math.min(info.length, startIdx + 41);
  for (let k = startIdx; k < maxScan; k++) {
    const li = info[k];
    if (li.firstUnclosedTopBraceId >= 0) {
      let endLine = braceEndLines[li.firstUnclosedTopBraceId];
      if (lang === "go" || lang === "js") {
        while (endLine > 0 && endLine - 1 <= startIdx + 40 && info[endLine - 1].firstUnclosedTopBraceId >= 0) {
          const nextEnd = braceEndLines[info[endLine - 1].firstUnclosedTopBraceId];
          if (nextEnd <= endLine) break;
          endLine = nextEnd;
        }
      }
      return endLine;
    }
    if (li.hasClosedTopBrace && li.parenDepthAfter <= 0 && li.bracketDepthAfter <= 0) {
      if (lang === "js" && li.lastCodeChar === ">" && k <= startIdx + 12) {
        continue;
      }
      return k + 1;
    }
    if (li.parenDepthAfter <= 0 && li.bracketDepthAfter <= 0 && li.endsWithSemi) {
      return k + 1;
    }
  }
  return startIdx + 1;
}
function resolveParenCallEnd(info, startIdx) {
  const end = info[startIdx]?.firstParenEndLine ?? 0;
  return end > 0 ? end : startIdx + 1;
}
function findTypeAliasEnd(lines, startIdx, info, braceEndLines) {
  const firstLine = lines[startIdx] ?? "";
  const eqIdx = firstLine.indexOf("=");
  const rhs = eqIdx >= 0 ? firstLine.slice(eqIdx + 1) : firstLine;
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  const firstScan = scanBracesOnLine(rhs, state, "js");
  if (firstScan.open > firstScan.close) {
    return resolveBraceBlockEnd(info, braceEndLines, startIdx, "js");
  }
  if (firstScan.endsWithSemi && firstScan.openParen <= firstScan.closeParen) {
    return startIdx + 1;
  }
  let endIdx = startIdx;
  let parenBal = firstScan.openParen - firstScan.closeParen;
  let prevLast = firstScan.lastCodeChar;
  const maxScan = Math.min(lines.length - 1, startIdx + 40);
  while (endIdx < maxScan) {
    const nextLine = lines[endIdx + 1] ?? "";
    const nextTrim = nextLine.trim();
    if (!nextTrim) break;
    const isContinuation = parenBal > 0 || prevLast === "=" || prevLast === "|" || prevLast === "&" || prevLast === "?" || prevLast === ":" || /^[ \t]+(?:[|&?:]|\w+\s*\?*:)/.test(nextLine);
    if (!isContinuation) break;
    endIdx++;
    const scan = scanBracesOnLine(nextLine, state, "js");
    if (scan.open > scan.close) {
      return resolveBraceBlockEnd(info, braceEndLines, endIdx, "js");
    }
    parenBal += scan.openParen - scan.closeParen;
    prevLast = scan.lastCodeChar;
    if (scan.endsWithSemi && parenBal <= 0) break;
  }
  return endIdx + 1;
}
function hasBraceWithin(info, startIdx, maxLookahead = 10) {
  const end = Math.min(info.length, startIdx + maxLookahead);
  for (let k = startIdx; k < end; k++) {
    const li = info[k];
    if (li.firstUnclosedTopBraceId >= 0 || li.hasClosedTopBrace) {
      return true;
    }
    if (li.parenDepthAfter <= 0 && li.bracketDepthAfter <= 0 && li.endsWithSemi) {
      return false;
    }
  }
  return false;
}
function hasArrowAfterParams(info, startIdx, maxLookahead = 12) {
  const end = Math.min(info.length, startIdx + maxLookahead);
  let closedParams = false;
  for (let k = startIdx + 1; k < end; k++) {
    const li = info[k];
    if (!closedParams) {
      if (li.parenDepthAfter <= 0) {
        closedParams = true;
      } else {
        continue;
      }
    }
    if (li.hasArrow) return true;
    if (li.endsWithSemi || li.firstUnclosedTopBraceId >= 0) return false;
  }
  return false;
}
function skipTsBalancedAngles(line, startIdx) {
  let depth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let i = startIdx; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "=" && line[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (ch === "<") depth++;
      else if (ch === ">") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  }
  return -1;
}
function matchTsVariableFunction(line) {
  const head = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
  if (!head || !head[1]) return null;
  const name = head[1];
  let i = head[0].length;
  while (i < line.length && (line[i] === " " || line[i] === "	")) i++;
  if (line[i] === ":") {
    i++;
    let parenDepth2 = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let angleDepth = 0;
    let quote2 = null;
    let foundAssign = false;
    for (; i < line.length; i++) {
      const ch = line[i];
      if (quote2) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === quote2) quote2 = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote2 = ch;
        continue;
      }
      if (ch === "=" && line[i + 1] === ">") {
        i++;
        continue;
      }
      if (ch === "(") parenDepth2++;
      else if (ch === ")") parenDepth2 = Math.max(0, parenDepth2 - 1);
      else if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "<") angleDepth++;
      else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
      else if (ch === "=" && line[i + 1] !== "=" && parenDepth2 === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        i++;
        foundAssign = true;
        break;
      }
    }
    if (!foundAssign) return null;
  } else if (line[i] === "=" && line[i + 1] !== ">" && line[i + 1] !== "=") {
    i++;
  } else {
    return null;
  }
  while (i < line.length && (line[i] === " " || line[i] === "	")) i++;
  if (line.startsWith("async", i) && /\s/.test(line[i + 5] ?? "")) {
    i += 5;
    while (i < line.length && (line[i] === " " || line[i] === "	")) i++;
  }
  if (/^function\b/.test(line.slice(i))) {
    return { name, needsMultilineArrowCheck: false };
  }
  if (line[i] === "<") {
    const afterAngles = skipTsBalancedAngles(line, i);
    if (afterAngles < 0) return null;
    i = afterAngles;
    while (i < line.length && (line[i] === " " || line[i] === "	")) i++;
    if (line[i] !== "(") return null;
  }
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(line.slice(i))) {
    return { name, needsMultilineArrowCheck: false };
  }
  if (line[i] !== "(") return null;
  let parenDepth = 0;
  let quote = null;
  let closedAt = -1;
  for (let j = i; j < line.length; j++) {
    const ch = line[j];
    if (quote) {
      if (ch === "\\") {
        j++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        closedAt = j + 1;
        break;
      }
    }
  }
  if (closedAt < 0) {
    return { name, needsMultilineArrowCheck: true };
  }
  let retParen = 0;
  let retBrace = 0;
  let retBracket = 0;
  let retQuote = null;
  for (let j = closedAt; j < line.length; j++) {
    const ch = line[j];
    if (retQuote) {
      if (ch === "\\") {
        j++;
        continue;
      }
      if (ch === retQuote) retQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      retQuote = ch;
      continue;
    }
    if (ch === "(") retParen++;
    else if (ch === ")") retParen = Math.max(0, retParen - 1);
    else if (ch === "{") retBrace++;
    else if (ch === "}") retBrace = Math.max(0, retBrace - 1);
    else if (ch === "[") retBracket++;
    else if (ch === "]") retBracket = Math.max(0, retBracket - 1);
    else if (ch === "=" && line[j + 1] === ">" && retParen === 0 && retBrace === 0 && retBracket === 0) {
      return { name, needsMultilineArrowCheck: false };
    } else if (ch === ";" && retParen === 0 && retBrace === 0 && retBracket === 0) {
      return null;
    }
  }
  return null;
}
function extractTsJsSymbols(lines) {
  const symbols = [];
  const patterns = [
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      kind: "class",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
      kind: "interface",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/,
      kind: "type",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
      kind: "enum",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      kind: "function",
      nameGroup: 1
    }
  ];
  const methodHeaderRe = /^([ \t]{1,4})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/;
  const controlKeywords = /* @__PURE__ */ new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "else",
    "try",
    "return",
    "new",
    "throw",
    "await",
    "super",
    "typeof",
    "delete"
  ]);
  const routeRegisterRe = /^[ \t]{1,6}(?:app|router|server|fastify)\.(get|post|put|patch|delete|all|route)\s*(?:<[^>]*>)?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testSuiteRe = /^(?:describe|suite)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testCaseRe = /^[ \t]{0,4}(?:it|test)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "js");
  let currentClassEnd = -1;
  let currentClassIndent = -1;
  let currentFnEnd = -1;
  let currentSuiteEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lineInfo[i].startsInCommentOrString) continue;
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    let matchedTop = false;
    if (!line.startsWith(" ") && !line.startsWith("	")) {
      for (const p of patterns) {
        const m = p.re.exec(line);
        if (m && m[p.nameGroup]) {
          const endLine = p.kind === "type" ? findTypeAliasEnd(lines, i, lineInfo, braceEndLines) : resolveBraceBlockEnd(lineInfo, braceEndLines, i, "js");
          symbols.push({
            kind: p.kind,
            name: m[p.nameGroup],
            startLine: i + 1,
            endLine,
            depth: 0
          });
          if (p.kind === "class") {
            currentClassEnd = endLine;
            currentClassIndent = -1;
          } else if (p.kind === "function" && endLine - (i + 1) >= 40) {
            currentFnEnd = endLine;
          }
          matchedTop = true;
          break;
        }
      }
      if (!matchedTop) {
        const mv = matchTsVariableFunction(line);
        if (mv && (!mv.needsMultilineArrowCheck || hasArrowAfterParams(lineInfo, i, 12))) {
          const endLine = resolveBraceBlockEnd(lineInfo, braceEndLines, i, "js");
          symbols.push({
            kind: "function",
            name: mv.name,
            startLine: i + 1,
            endLine,
            depth: 0
          });
          if (endLine - (i + 1) >= 40) {
            currentFnEnd = endLine;
          }
          matchedTop = true;
        }
      }
      if (!matchedTop) {
        const ms = testSuiteRe.exec(line);
        if (ms && ms[1]) {
          const endLine = resolveParenCallEnd(lineInfo, i);
          symbols.push({
            kind: "suite",
            name: ms[1].slice(0, 64),
            startLine: i + 1,
            endLine,
            depth: 0
          });
          currentSuiteEnd = endLine;
          matchedTop = true;
        }
      }
    }
    if (!matchedTop && i + 1 <= currentClassEnd) {
      const mm = methodHeaderRe.exec(line);
      if (mm && mm[1] && mm[2] && !controlKeywords.has(mm[2])) {
        const indentWidth = mm[1].replace(/\t/g, "  ").length;
        if (currentClassIndent === -1) {
          currentClassIndent = indentWidth;
        }
        if (indentWidth === currentClassIndent && hasBraceWithin(lineInfo, i, 10)) {
          const endLine = resolveBraceBlockEnd(lineInfo, braceEndLines, i, "js");
          symbols.push({
            kind: "method",
            name: mm[2],
            startLine: i + 1,
            endLine,
            depth: 1
          });
        }
      }
    } else if (!matchedTop && i + 1 <= currentFnEnd) {
      const mr = routeRegisterRe.exec(line);
      if (mr && mr[1] && mr[2]) {
        const endLine = resolveParenCallEnd(lineInfo, i);
        symbols.push({
          kind: "route",
          name: `${mr[1].toUpperCase()} ${mr[2]}`,
          startLine: i + 1,
          endLine,
          depth: 1
        });
      }
    } else if (!matchedTop) {
      const mt = testCaseRe.exec(line);
      if (mt && mt[1]) {
        const endLine = resolveParenCallEnd(lineInfo, i);
        symbols.push({
          kind: "test",
          name: mt[1].slice(0, 64),
          startLine: i + 1,
          endLine,
          depth: i + 1 <= currentSuiteEnd ? 1 : 0
        });
      }
    }
  }
  return symbols;
}
function indentWidthOf(line) {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "	") width += 4;
    else break;
  }
  return width;
}
function resolveIndentBlockEnds(lines, items, isLineSkipped) {
  const endLines = new Array(items.length);
  const activeStack = [];
  let tailStack = [];
  let nextItem = 0;
  const pickTailEnd = (itemIndent, minLineIdx) => {
    for (let k = tailStack.length - 1; k >= 0; k--) {
      const entry = tailStack[k];
      if (entry.indent > itemIndent) {
        return Math.max(minLineIdx, entry.lineIdx);
      }
    }
    return minLineIdx;
  };
  for (let j = 0; j < lines.length; j++) {
    const skipped = isLineSkipped(j);
    const line = lines[j];
    const trimmed = line.trim();
    const isComment = !skipped && trimmed.startsWith("#");
    const isCode = !skipped && trimmed.length > 0 && !isComment;
    const curIndent = isCode || isComment ? indentWidthOf(line) : 0;
    if (isCode) {
      while (activeStack.length > 0) {
        const top = activeStack[activeStack.length - 1];
        if (j > top.headerEndIdx && curIndent <= top.indent) {
          endLines[top.itemIdx] = pickTailEnd(top.indent, top.headerEndIdx);
          activeStack.pop();
        } else {
          break;
        }
      }
    }
    while (nextItem < items.length && items[nextItem].startIdx === j) {
      const it = items[nextItem];
      activeStack.push({
        itemIdx: nextItem,
        indent: it.indent,
        headerEndIdx: it.headerEndIdx
      });
      nextItem++;
    }
    if (skipped || isCode) {
      tailStack = [{ lineIdx: j, indent: Infinity }];
    } else if (isComment) {
      while (tailStack.length > 0 && tailStack[tailStack.length - 1].indent <= curIndent) {
        tailStack.pop();
      }
      tailStack.push({ lineIdx: j, indent: curIndent });
    }
  }
  while (activeStack.length > 0) {
    const top = activeStack.pop();
    endLines[top.itemIdx] = pickTailEnd(top.indent, top.headerEndIdx);
  }
  return endLines;
}
function matchPythonStringStart(text, pos) {
  let quoteStart = -1;
  let isFString = false;
  const ch = text[pos];
  if (ch === "'" || ch === '"') {
    quoteStart = pos;
  } else if (pos === 0 || !/[A-Za-z0-9_]/.test(text[pos - 1])) {
    const p2 = text.slice(pos, pos + 2).toLowerCase();
    if ((p2 === "rf" || p2 === "fr" || p2 === "rb" || p2 === "br") && (text[pos + 2] === "'" || text[pos + 2] === '"')) {
      quoteStart = pos + 2;
      isFString = p2.includes("f");
    } else {
      const p1 = (ch ?? "").toLowerCase();
      if ((p1 === "r" || p1 === "u" || p1 === "b" || p1 === "f") && (text[pos + 1] === "'" || text[pos + 1] === '"')) {
        quoteStart = pos + 1;
        isFString = p1 === "f";
      }
    }
  }
  if (quoteStart < 0) return null;
  const qChar = text[quoteStart];
  const triple = qChar === "'" ? "'''" : '"""';
  if (text.startsWith(triple, quoteStart)) {
    return { nextIdx: quoteStart + 3, quote: triple, isFString };
  }
  return { nextIdx: quoteStart + 1, quote: qChar, isFString };
}
function stepPythonLexFrame(text, pos, stack) {
  const top = stack[stack.length - 1];
  const ch = text[pos];
  if (top.kind === "string") {
    if (ch === "\\" && pos + 1 < text.length) {
      return pos + 2;
    }
    if (top.isFString && ch === "{") {
      if (text[pos + 1] === "{") return pos + 2;
      stack.push({ kind: "expr", braceDepth: 1, parenDepth: 0 });
      return pos + 1;
    }
    if (top.isFString && ch === "}" && text[pos + 1] === "}") {
      return pos + 2;
    }
    if (top.quote.length === 3) {
      if (text.startsWith(top.quote, pos)) {
        stack.pop();
        return pos + 3;
      }
      return pos + 1;
    }
    if (ch === top.quote) {
      stack.pop();
      return pos + 1;
    }
    if (ch === "\n" || ch === "\r") {
      stack.pop();
      return pos + 1;
    }
    return pos + 1;
  }
  if (ch === "#") {
    let next = pos + 1;
    while (next < text.length && text[next] !== "\n") next++;
    return next;
  }
  const strStart = matchPythonStringStart(text, pos);
  if (strStart) {
    stack.push({
      kind: "string",
      quote: strStart.quote,
      isFString: strStart.isFString
    });
    return strStart.nextIdx;
  }
  if (top.braceDepth === 1 && top.parenDepth === 0 && ch === ":" && text[pos + 1] !== "=") {
    let specDepth = 1;
    let next = pos + 1;
    while (next < text.length && specDepth > 0) {
      if (text[next] === "\\" && next + 1 < text.length) {
        next += 2;
        continue;
      }
      if (text[next] === "{") specDepth++;
      else if (text[next] === "}") specDepth--;
      next++;
    }
    if (specDepth === 0) {
      stack.pop();
    }
    return next;
  }
  if (ch === "(" || ch === "[") {
    top.parenDepth++;
    return pos + 1;
  }
  if (ch === ")" || ch === "]") {
    top.parenDepth = Math.max(0, top.parenDepth - 1);
    return pos + 1;
  }
  if (ch === "{") {
    top.braceDepth++;
    return pos + 1;
  }
  if (ch === "}") {
    top.braceDepth--;
    if (top.braceDepth === 0) {
      stack.pop();
    }
    return pos + 1;
  }
  return pos + 1;
}
function extractPythonSymbols(lines) {
  const symbols = [];
  const re = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/;
  const isContinuation = new Array(lines.length).fill(false);
  const inStringContinuation = new Array(lines.length).fill(false);
  const lexStack = [];
  let bracketDepth = 0;
  let backslashContinued = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const topFrame = lexStack.length > 0 ? lexStack[lexStack.length - 1] : null;
    inStringContinuation[i] = backslashContinued || topFrame !== null && topFrame.kind === "string";
    if (!inStringContinuation[i] && (bracketDepth > 0 || lexStack.length > 0) && re.test(line)) {
      bracketDepth = 0;
      lexStack.length = 0;
      const defIndent = indentWidthOf(line);
      for (let k = i - 1; k >= 0; k--) {
        if (inStringContinuation[k]) break;
        const t = lines[k].trim();
        if (!t || t.startsWith("#")) {
          isContinuation[k] = false;
          continue;
        }
        if (t.startsWith("@") && indentWidthOf(lines[k]) === defIndent) {
          isContinuation[k] = false;
          continue;
        }
        break;
      }
    }
    isContinuation[i] = inStringContinuation[i] || bracketDepth > 0 || lexStack.length > 0;
    backslashContinued = false;
    let j = 0;
    while (j < line.length) {
      if (lexStack.length > 0) {
        if (line[j] === "\\" && j === line.length - 1) {
          backslashContinued = true;
          break;
        }
        j = stepPythonLexFrame(line, j, lexStack);
        continue;
      }
      if (line[j] === "#") break;
      const strStart = matchPythonStringStart(line, j);
      if (strStart) {
        lexStack.push({
          kind: "string",
          quote: strStart.quote,
          isFString: strStart.isFString
        });
        j = strStart.nextIdx;
        continue;
      }
      const ch = line[j];
      if (ch === "(" || ch === "[" || ch === "{") bracketDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (ch === "\\" && j === line.length - 1) {
        backslashContinued = true;
      }
      j++;
    }
    if (!backslashContinued) {
      while (lexStack.length > 0) {
        const top = lexStack[lexStack.length - 1];
        if (top.kind === "string" && top.quote.length === 1) {
          lexStack.pop();
        } else {
          break;
        }
      }
    }
  }
  const raw = [];
  for (let i = 0; i < lines.length; i++) {
    if (isContinuation[i]) continue;
    const m = re.exec(lines[i]);
    if (!m) continue;
    const indent = indentWidthOf(m[1]);
    raw.push({ indent, rawKind: m[2], name: m[3], defIdx: i });
  }
  const extractPythonStringLiteral = (expr) => {
    const s = expr.trim();
    let idx = 0;
    if (s.length >= 2 && (s[0] === "r" || s[0] === "R" || s[0] === "u" || s[0] === "U") && (s[1] === "'" || s[1] === '"')) {
      idx = 1;
    }
    const q = s[idx];
    if (q !== "'" && q !== '"') return null;
    if (s.startsWith(q.repeat(3), idx)) return null;
    idx++;
    let out = "";
    while (idx < s.length) {
      const ch = s[idx];
      if (ch === "\\" && idx + 1 < s.length) {
        const next = s[idx + 1];
        if (next === "\n" || next === "\r") return null;
        out += ch + next;
        idx += 2;
        continue;
      }
      if (ch === q) {
        return idx === s.length - 1 && !/[\r\n\t\x00-\x1f]/.test(out) ? out : null;
      }
      if (ch === "\n" || ch === "\r" || ch === "	") return null;
      out += ch;
      idx++;
    }
    return null;
  };
  const splitTopLevelPythonArgs = (argsText) => {
    const parts = [];
    const stack = [];
    let depth = 0;
    let start = 0;
    let k = 0;
    while (k < argsText.length) {
      if (stack.length > 0) {
        k = stepPythonLexFrame(argsText, k, stack);
        continue;
      }
      const strStart = matchPythonStringStart(argsText, k);
      if (strStart) {
        stack.push({
          kind: "string",
          quote: strStart.quote,
          isFString: strStart.isFString
        });
        k = strStart.nextIdx;
        continue;
      }
      const ch = argsText[k];
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === "," && depth === 0) {
        const seg = argsText.slice(start, k).trim();
        if (seg) parts.push(seg);
        start = k + 1;
      }
      k++;
    }
    const tail = argsText.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  };
  const parsePythonDecorators = (rawBlock) => {
    const parsed = [];
    let i = 0;
    let atLineStart = true;
    const skipToLineEnd = () => {
      while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
      if (rawBlock[i] === "\n") i++;
      atLineStart = true;
    };
    const skipDecoratorExpression = () => {
      const stack = [];
      let exprDepth = 0;
      while (i < rawBlock.length) {
        if (stack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, stack);
          continue;
        }
        const cur = rawBlock[i];
        if (cur === "\n") {
          i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "\r") {
          i++;
          if (rawBlock[i] === "\n") i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "#") {
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          continue;
        }
        if (cur === "\\") {
          if (rawBlock[i + 1] === "\n") {
            i += 2;
            continue;
          }
          if (rawBlock[i + 1] === "\r" && rawBlock[i + 2] === "\n") {
            i += 3;
            continue;
          }
          i++;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          stack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(" || cur === "[" || cur === "{") {
          exprDepth++;
        } else if (cur === ")" || cur === "]" || cur === "}") {
          exprDepth = Math.max(0, exprDepth - 1);
        }
        i++;
      }
      atLineStart = true;
    };
    while (i < rawBlock.length) {
      const ch = rawBlock[i];
      if (ch === "\n" || ch === "\r") {
        i++;
        atLineStart = true;
        continue;
      }
      if (ch === " " || ch === "	") {
        i++;
        continue;
      }
      if (ch === "#") {
        skipToLineEnd();
        continue;
      }
      if (!atLineStart || ch !== "@") {
        atLineStart = false;
        skipDecoratorExpression();
        continue;
      }
      i++;
      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "	")) i++;
      const nameStart = i;
      while (i < rawBlock.length && /[A-Za-z0-9_.\s]/.test(rawBlock[i]) && rawBlock[i] !== "\n" && rawBlock[i] !== "\r") {
        if (rawBlock[i] === "(" || rawBlock[i] === "#") break;
        i++;
      }
      const compactName = rawBlock.slice(nameStart, i).replace(/\s+/g, "");
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(compactName)) {
        skipDecoratorExpression();
        continue;
      }
      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "	")) i++;
      const nextCh = rawBlock[i];
      if (nextCh !== "(") {
        if (nextCh === void 0 || nextCh === "\n" || nextCh === "\r" || nextCh === "#") {
          parsed.push({ name: compactName });
        }
        skipDecoratorExpression();
        continue;
      }
      i++;
      let parenDepth = 1;
      const stack = [];
      const argChunks = [];
      let segStart = i;
      let closed = false;
      while (i < rawBlock.length && parenDepth > 0) {
        if (stack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, stack);
          continue;
        }
        const cur = rawBlock[i];
        if (cur === "#") {
          argChunks.push(rawBlock.slice(segStart, i));
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          if (rawBlock[i] === "\n") {
            argChunks.push("\n");
            i++;
          }
          segStart = i;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          stack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(") {
          parenDepth++;
        } else if (cur === ")") {
          parenDepth--;
          if (parenDepth === 0) {
            argChunks.push(rawBlock.slice(segStart, i));
            i++;
            closed = true;
            break;
          }
        }
        i++;
      }
      if (closed) {
        parsed.push({ name: compactName, args: argChunks.join("") });
      }
      skipDecoratorExpression();
    }
    return parsed;
  };
  const NON_ROUTE_RECEIVER_SEGMENTS = /* @__PURE__ */ new Set([
    "mock",
    "mocker",
    "responses",
    "respx",
    "httpretty"
  ]);
  const MAX_ROUTE_PATH_LEN = 100;
  const extractPythonDecoratorDetail = (fromIdx, toIdx) => {
    if (fromIdx >= toIdx) return void 0;
    const decorators = parsePythonDecorators(lines.slice(fromIdx, toIdx).join("\n"));
    if (decorators.length === 0) return void 0;
    const tags = [];
    for (const dec of decorators) {
      const routeMatch = /^(.+)\.(route|api_route|get|post|put|delete|patch|options|head)$/.exec(
        dec.name
      );
      if (!routeMatch || dec.args === void 0) continue;
      const receiver = routeMatch[1];
      const receiverSegments = receiver.split(".");
      if (receiver === "cache" || receiverSegments.some((seg) => NON_ROUTE_RECEIVER_SEGMENTS.has(seg))) {
        continue;
      }
      const topArgs = splitTopLevelPythonArgs(dec.args);
      let routePath = null;
      let kwMethodsExpr = null;
      for (const arg of topArgs) {
        const pathKw = /^(?:path|rule)\s*=\s*([\s\S]+)$/.exec(arg);
        if (pathKw && routePath === null) {
          routePath = extractPythonStringLiteral(pathKw[1]);
        }
        const methodsKw = /^methods\s*=\s*([\[\(\{][\s\S]*[\]\)\}])$/.exec(arg);
        if (methodsKw && kwMethodsExpr === null) {
          kwMethodsExpr = methodsKw[1];
        }
      }
      if (routePath === null && topArgs[0] && !/^[A-Za-z_]\w*\s*=/.test(topArgs[0])) {
        routePath = extractPythonStringLiteral(topArgs[0]);
      }
      if (!routePath || !routePath.startsWith("/")) continue;
      const displayPath = routePath.length > MAX_ROUTE_PATH_LEN ? `${routePath.slice(0, MAX_ROUTE_PATH_LEN - 3)}...` : routePath;
      const verb = routeMatch[2];
      let methodLabel = verb === "route" || verb === "api_route" ? "" : verb.toUpperCase();
      if (!methodLabel && kwMethodsExpr) {
        const inner = kwMethodsExpr.slice(1, -1);
        const methods = splitTopLevelPythonArgs(inner).map((item) => extractPythonStringLiteral(item)).filter((val) => val !== null && /^[A-Za-z]+$/.test(val)).map((val) => val.toUpperCase());
        if (methods.length > 0) {
          methodLabel = methods.join("|");
        }
      }
      tags.push(methodLabel ? `route ${methodLabel} ${displayPath}` : `route ${displayPath}`);
      if (tags.length >= 2) break;
    }
    if (tags.length === 0) {
      for (const dec of decorators) {
        if (dec.name === "dataclass" || dec.name === "dataclasses.dataclass") {
          tags.push("@dataclass");
          break;
        }
        if (dec.name === "pytest.fixture") {
          tags.push("@pytest.fixture");
          break;
        }
      }
    }
    return tags.length > 0 ? `(${tags.join("; ")})` : void 0;
  };
  const endIndices = resolveIndentBlockEnds(
    lines,
    raw.map((item) => ({
      startIdx: item.defIdx,
      headerEndIdx: item.defIdx,
      indent: item.indent
    })),
    (idx) => isContinuation[idx] === true
  );
  const scopeStack = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    let startIdx = item.defIdx;
    for (let j = item.defIdx - 1; j >= 0; j--) {
      if (isContinuation[j] || !lines[j].trim()) continue;
      const trimmed = lines[j].trimStart();
      if (trimmed.startsWith("#")) continue;
      if (!trimmed.startsWith("@") || indentWidthOf(lines[j]) !== item.indent) break;
      startIdx = j;
    }
    const startLine = startIdx + 1;
    const endLine = Math.max(item.defIdx + 1, endIndices[idx] + 1);
    while (scopeStack.length > 0 && (scopeStack[scopeStack.length - 1].endLine < startLine || scopeStack[scopeStack.length - 1].indent >= item.indent)) {
      scopeStack.pop();
    }
    const depth = scopeStack.length;
    const kind = item.rawKind === "class" ? "class" : scopeStack.length > 0 && scopeStack[scopeStack.length - 1].kind === "class" ? "method" : "function";
    const detail = extractPythonDecoratorDetail(startIdx, item.defIdx);
    symbols.push({
      kind,
      name: item.name,
      startLine,
      endLine,
      depth,
      ...detail ? { detail } : {}
    });
    scopeStack.push({ indent: item.indent, endLine, kind });
  }
  return symbols;
}
function stripLeadingGdAnnotations(text) {
  let rest = text;
  while (rest.startsWith("@")) {
    const m = /^@[A-Za-z_]\w*/.exec(rest);
    if (!m) break;
    let idx = m[0].length;
    while (idx < rest.length && (rest[idx] === " " || rest[idx] === "	")) idx++;
    if (rest[idx] === "(") {
      let depth = 0;
      let quote = null;
      while (idx < rest.length) {
        const ch = rest[idx];
        if (quote) {
          if (ch === "\\") {
            idx += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0) {
              idx++;
              break;
            }
          }
        }
        idx++;
      }
    }
    while (idx < rest.length && (rest[idx] === " " || rest[idx] === "	")) idx++;
    rest = rest.slice(idx);
  }
  return rest;
}
function extractGdScriptSymbols(rawLines) {
  const lines = rawLines.map((l, idx) => {
    const clean = l.endsWith("\r") ? l.slice(0, -1) : l;
    return idx === 0 ? clean.replace(/^\uFEFF/, "") : clean;
  });
  const info = new Array(lines.length);
  let activeTriple = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const startsInTriple = activeTriple !== null;
    let openBrace = 0;
    let closeBrace = 0;
    let openParen = 0;
    let closeParen = 0;
    let hasCode = startsInTriple;
    let j = 0;
    while (j < line.length) {
      if (activeTriple) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(activeTriple, j)) {
          activeTriple = null;
          j += 3;
          continue;
        }
        j++;
      } else {
        const ch = line[j];
        if (ch === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          activeTriple = line.startsWith('"""', j) ? '"""' : "'''";
          hasCode = true;
          j += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          hasCode = true;
          j++;
          while (j < line.length && line[j] !== ch) {
            if (line[j] === "\\") j += 2;
            else j++;
          }
          if (j < line.length) j++;
          continue;
        }
        if (ch !== " " && ch !== "	") {
          hasCode = true;
          if (ch === "{") openBrace++;
          else if (ch === "}") closeBrace++;
          else if (ch === "(") openParen++;
          else if (ch === ")") closeParen++;
        }
        j++;
      }
    }
    info[i] = {
      startsInTriple,
      openBrace,
      closeBrace,
      openParen,
      closeParen,
      hasCode
    };
  }
  const raw = [];
  const classNameRe = /^class_name\s+([A-Za-z_]\w*)\b/;
  const classRe = /^class\s+([A-Za-z_]\w*)\b/;
  const funcRe = /^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/;
  const signalRe = /^signal\s+([A-Za-z_]\w*)\b/;
  const enumRe = /^enum(?:\s+([A-Za-z_]\w*))?\s*(?:\{|$|#)/;
  for (let i = 0; i < lines.length; i++) {
    if (info[i].startsInTriple) continue;
    const line = lines[i];
    const indentStr = /^[ \t]*/.exec(line)?.[0] ?? "";
    const afterIndent = line.slice(indentStr.length);
    if (!afterIndent || afterIndent.startsWith("#")) continue;
    const rest = stripLeadingGdAnnotations(afterIndent);
    if (!rest || rest.startsWith("#")) continue;
    const indent = indentStr.replace(/\t/g, "    ").length;
    let m = classNameRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "class_name", name: m[1], startIdx: i });
      continue;
    }
    m = classRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "class", name: m[1], startIdx: i });
      continue;
    }
    m = funcRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "func", name: m[1], startIdx: i });
      continue;
    }
    m = signalRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "signal", name: m[1], startIdx: i });
      continue;
    }
    m = enumRe.exec(rest);
    if (m) {
      if (!m[1] && info[i].openBrace === 0) {
        let nextCodeIdx = i + 1;
        while (nextCodeIdx < lines.length && !info[nextCodeIdx].hasCode) {
          nextCodeIdx++;
        }
        if (nextCodeIdx >= lines.length || info[nextCodeIdx].openBrace === 0) {
          continue;
        }
      }
      raw.push({
        indent,
        rawKind: "enum",
        name: m[1] ?? "<anonymous>",
        startIdx: i
      });
    }
  }
  const symbols = [];
  const classStack = [];
  const indentItems = [];
  const indentItemPos = /* @__PURE__ */ new Map();
  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    if (item.rawKind !== "class" && item.rawKind !== "func") continue;
    let headerEndIdx = item.startIdx;
    let parenDepth = info[item.startIdx].openParen - info[item.startIdx].closeParen;
    const maxHeaderScan = Math.min(lines.length - 1, item.startIdx + 40);
    while (parenDepth > 0 && headerEndIdx < maxHeaderScan) {
      headerEndIdx++;
      parenDepth += info[headerEndIdx].openParen - info[headerEndIdx].closeParen;
    }
    if (parenDepth > 0) headerEndIdx = item.startIdx;
    indentItemPos.set(idx, indentItems.length);
    indentItems.push({
      startIdx: item.startIdx,
      headerEndIdx,
      indent: item.indent
    });
  }
  const indentEnds = resolveIndentBlockEnds(
    lines,
    indentItems,
    (idx) => info[idx].startsInTriple
  );
  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    let endIdx = item.startIdx;
    if (item.rawKind === "class_name") {
      endIdx = item.startIdx;
    } else if (item.rawKind === "signal") {
      let parenDepth = info[item.startIdx].openParen - info[item.startIdx].closeParen;
      const maxSigScan = Math.min(lines.length - 1, item.startIdx + 40);
      while (parenDepth > 0 && endIdx < maxSigScan) {
        endIdx++;
        parenDepth += info[endIdx].openParen - info[endIdx].closeParen;
      }
      if (parenDepth > 0) endIdx = item.startIdx;
    } else if (item.rawKind === "enum") {
      let braceDepth = 0;
      let seenOpen = false;
      const maxEnumScan = Math.min(lines.length - 1, item.startIdx + 500);
      for (let k = item.startIdx; k <= maxEnumScan; k++) {
        const li = info[k];
        if (li.openBrace > 0) seenOpen = true;
        braceDepth += li.openBrace - li.closeBrace;
        if (seenOpen && braceDepth <= 0) {
          endIdx = k;
          break;
        }
        if (!seenOpen && k > item.startIdx && li.hasCode && li.openBrace === 0) {
          break;
        }
      }
      if (seenOpen && braceDepth > 0) {
        endIdx = maxEnumScan;
      }
    } else {
      endIdx = indentEnds[indentItemPos.get(idx)];
    }
    const startLine = item.startIdx + 1;
    const endLine = Math.max(startLine, endIdx + 1);
    while (classStack.length > 0 && (classStack[classStack.length - 1].endLine < startLine || classStack[classStack.length - 1].indent >= item.indent)) {
      classStack.pop();
    }
    const depth = classStack.length > 0 ? classStack.length : item.indent > 0 ? Math.max(1, Math.floor(item.indent / 4)) : 0;
    const kind = item.rawKind === "func" ? item.indent > 0 ? "method" : "function" : item.rawKind;
    symbols.push({
      kind,
      name: item.name,
      startLine,
      endLine,
      depth
    });
    if (item.rawKind === "class") {
      classStack.push({ indent: item.indent, endLine });
    }
  }
  return symbols;
}
function extractGoSymbols(lines) {
  const symbols = [];
  const funcRe = /^func\s+(?:\(([^)]+)\)\s+)?([A-Za-z_]\w*)/;
  const typeRe = /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(struct|interface)\b/;
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "go");
  for (let i = 0; i < lines.length; i++) {
    if (lineInfo[i].startsInCommentOrString) continue;
    const line = lines[i];
    const fm = funcRe.exec(line);
    if (fm && fm[2]) {
      const recv = fm[1]?.trim();
      const name = recv ? `(${recv}) ${fm[2]}` : fm[2];
      symbols.push({
        kind: recv ? "method" : "function",
        name,
        startLine: i + 1,
        endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "go"),
        depth: 0
      });
      continue;
    }
    const tm = typeRe.exec(line);
    if (tm && tm[1] && tm[2]) {
      symbols.push({
        kind: tm[2],
        name: tm[1],
        startLine: i + 1,
        endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "go"),
        depth: 0
      });
    }
  }
  return symbols;
}
function parseRustHeader(line) {
  const prefixRe = /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*(fn|struct|enum|trait|impl|mod)\b/;
  const m = prefixRe.exec(line);
  if (!m || !m[2]) return null;
  const indent = m[1].length;
  if (indent > 4) return null;
  const kind = m[2];
  let pos = m[0].length;
  while (pos < line.length && (line[pos] === " " || line[pos] === "	")) pos++;
  if (pos >= line.length) return null;
  const nameStart = pos;
  let angleDepth = 0;
  let quote = null;
  for (; pos < line.length; pos++) {
    const ch = line[pos];
    if (quote) {
      if (ch === "\\") {
        pos++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if (ch === "/" && (line[pos + 1] === "/" || line[pos + 1] === "*")) {
      break;
    }
    if (ch === "<") {
      angleDepth++;
      continue;
    }
    if (ch === ">") {
      if (pos > 0 && line[pos - 1] === "-") {
        continue;
      }
      if (angleDepth > 0) {
        angleDepth--;
      } else {
        break;
      }
      continue;
    }
    if (angleDepth > 0) {
      continue;
    }
    if (ch === "(" || ch === "{" || ch === ";") {
      break;
    }
    if (kind !== "impl" && kind !== "trait" && /\s/.test(ch) && /^where\b/.test(line.slice(pos + 1).trimStart())) {
      break;
    }
    if (kind === "impl" && /\s/.test(ch) && /^where\b/.test(line.slice(pos + 1).trimStart())) {
      break;
    }
  }
  const name = line.slice(nameStart, pos).trim();
  if (!name || !/^[A-Za-z_<]/.test(name)) return null;
  if (kind !== "impl" && name.startsWith("<")) return null;
  return { indent, kind, name };
}
function extractRustSymbols(lines) {
  const symbols = [];
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "rust");
  for (let i = 0; i < lines.length; i++) {
    if (lineInfo[i].startsInCommentOrString) continue;
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      continue;
    }
    const parsed = parseRustHeader(line);
    if (!parsed) continue;
    symbols.push({
      kind: parsed.kind,
      name: parsed.name,
      startLine: i + 1,
      endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "rust"),
      depth: parsed.indent > 0 ? 1 : 0
    });
  }
  return symbols;
}
function hasEqualsOutsideParens(line, openParenIdx) {
  if (line.slice(0, openParenIdx).includes("=")) {
    return true;
  }
  let parenDepth = 0;
  let quote = null;
  for (let i = openParenIdx; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "=" && parenDepth === 0) return true;
  }
  return false;
}
function extractCLikeSymbols(lines) {
  const symbols = [];
  const typeRe = /^([ \t]{0,4})(?:(?:public|private|protected|internal|static|final|abstract|sealed|data|open|export|partial)\s+)*(class|interface|enum|struct|record|protocol|namespace)\s+([A-Za-z_]\w*)/;
  const kwFuncRe = /^([ \t]{0,4})(?:(?:public|private|protected|internal|static|final|override|virtual|inline|async|suspend|open|mutating)\s+)*(?:fun|func)\s+([A-Za-z_]\w*)/;
  const cMethodRe = /^([ \t]{0,4})(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|inline|constexpr|extern|async|synchronized|native|unsigned|signed|const)\s+)*(?:[A-Za-z_~][\w:<>,\[\]\s*&]*?\s+)([A-Za-z_~][\w:]*)\s*\([^;]*$/;
  const excludedNames = /* @__PURE__ */ new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "else",
    "return",
    "sizeof",
    "alignof",
    "decltype",
    "new",
    "delete",
    "throw",
    "typedef",
    "using",
    "case"
  ]);
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "c");
  for (let i = 0; i < lines.length; i++) {
    if (lineInfo[i].startsInCommentOrString) continue;
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("#")) {
      continue;
    }
    const tm = typeRe.exec(line);
    if (tm && tm[2] && tm[3]) {
      const indented = (tm[1]?.length ?? 0) > 0;
      symbols.push({
        kind: tm[2],
        name: tm[3],
        startLine: i + 1,
        endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c"),
        depth: indented ? 1 : 0
      });
      continue;
    }
    const fm = kwFuncRe.exec(line);
    if (fm && fm[2]) {
      const indented = (fm[1]?.length ?? 0) > 0;
      symbols.push({
        kind: indented ? "method" : "function",
        name: fm[2],
        startLine: i + 1,
        endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c"),
        depth: indented ? 1 : 0
      });
      continue;
    }
    const cm = cMethodRe.exec(line);
    if (cm && cm[2] && !excludedNames.has(cm[2])) {
      const nameOffset = line.indexOf(cm[2], cm[1]?.length ?? 0);
      const openParenIdx = nameOffset >= 0 ? line.indexOf("(", nameOffset + cm[2].length) : -1;
      if (openParenIdx >= 0 && !hasEqualsOutsideParens(line, openParenIdx) && hasBraceWithin(lineInfo, i, 8)) {
        const indented = (cm[1]?.length ?? 0) > 0;
        symbols.push({
          kind: indented ? "method" : "function",
          name: cm[2],
          startLine: i + 1,
          endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c"),
          depth: indented ? 1 : 0
        });
      }
    }
  }
  return symbols;
}
function extractShellSymbols(lines) {
  const symbols = [];
  const re = /^(?:function\s+([A-Za-z_][\w-]*)\s*(?:\(\))?|([A-Za-z_][\w-]*)\s*\(\))\s*\{/;
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "shell");
  for (let i = 0; i < lines.length; i++) {
    if (lineInfo[i].startsInCommentOrString) continue;
    const m = re.exec(lines[i]);
    if (!m) continue;
    const name = m[1] || m[2];
    if (!name) continue;
    symbols.push({
      kind: "function",
      name,
      startLine: i + 1,
      endLine: resolveBraceBlockEnd(lineInfo, braceEndLines, i, "shell"),
      depth: 0
    });
  }
  return symbols;
}
function extractMarkdownSymbols(lines) {
  const raw = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar !== null) {
      const cm = (fenceChar === "`" ? /^\s*(`{3,})\s*$/ : /^\s*(~{3,})\s*$/).exec(line);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const fm = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fm && fm[1]) {
      const ch = fm[1][0];
      if (ch === "~" || !fm[2].includes("`")) {
        fenceChar = ch;
        fenceLen = fm[1].length;
        continue;
      }
    }
    const m = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (m && m[1] && m[2]) {
      raw.push({ level: m[1].length, name: m[2], startLine: i + 1 });
    }
  }
  return raw.map((item, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j].level <= item.level) {
        endLine = raw[j].startLine - 1;
        break;
      }
    }
    return {
      kind: `h${item.level}`,
      name: item.name,
      startLine: item.startLine,
      endLine: Math.max(item.startLine, endLine),
      depth: item.level - 1
    };
  });
}
function extractJsonYamlSymbols(lines, isJson) {
  const symbols = [];
  if (isJson) {
    let keyIndent = null;
    for (let i = 0; i < lines.length; i++) {
      const m = /^([ \t]+)"([^"]+)"\s*:/.exec(lines[i]);
      if (m && m[1] && m[2]) {
        if (keyIndent === null) {
          keyIndent = m[1];
        }
        if (m[1] === keyIndent) {
          symbols.push({
            kind: "key",
            name: m[2],
            startLine: i + 1,
            endLine: i + 1,
            depth: 0
          });
        }
      }
    }
    for (let idx = 0; idx < symbols.length; idx++) {
      const cur = symbols[idx];
      const nextStart = idx + 1 < symbols.length ? symbols[idx + 1].startLine - 1 : lines.length - 1;
      let endLine = Math.max(cur.startLine, nextStart);
      while (endLine > cur.startLine && /^\s*[}\]]?,?\s*$/.test(lines[endLine - 1] ?? "") && idx === symbols.length - 1) {
        endLine--;
      }
      cur.endLine = endLine;
    }
    return symbols;
  }
  const re = /^([A-Za-z0-9_.-]+)\s*:/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m && m[1]) {
      symbols.push({
        kind: "key",
        name: m[1],
        startLine: i + 1,
        endLine: i + 1,
        depth: 0
      });
    }
  }
  for (let idx = 0; idx < symbols.length; idx++) {
    const cur = symbols[idx];
    let endLine = idx + 1 < symbols.length ? symbols[idx + 1].startLine - 1 : lines.length;
    while (endLine > cur.startLine && !(lines[endLine - 1] ?? "").trim()) {
      endLine--;
    }
    cur.endLine = Math.max(cur.startLine, endLine);
  }
  return symbols;
}
function extractCssSymbols(lines, compactOnly = false) {
  const symbols = [];
  const { lineInfo, braceEndLines } = computeFileSpans(lines, "c");
  const atRuleRe = /^@(layer|media|keyframes|supports|container|font-face|theme)\b([^{;]*)/i;
  const tokenBlockRe = /^(:root\b|html(?:\[[^\]]+\]|\.[A-Za-z_-][\w-]*)?(?=\s|[,{])|\[data-theme[^\]]*\]|body\b)[^{;]*\{/;
  const sectionCommentRe = /^\/\*\s*[=\-*#]*\s*([^*/=][^*/]{1,70}?)\s*[=\-*#]*\s*\*\/$/;
  for (let i = 0; i < lines.length; i++) {
    const li = lineInfo[i];
    const trimmed = lines[i].trim();
    if (!li.startsInCommentOrString && li.braceDepthBefore === 0 && trimmed) {
      const cm = sectionCommentRe.exec(trimmed);
      if (cm && cm[1] && /[A-Za-z0-9\u4e00-\u9fff]/.test(cm[1])) {
        symbols.push({
          kind: "section",
          name: cm[1].trim().slice(0, 64),
          startLine: i + 1,
          endLine: i + 1,
          depth: 0
        });
      } else {
        const am = atRuleRe.exec(trimmed);
        if (am && am[1]) {
          const endLine = trimmed.includes("{") ? resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c") : i + 1;
          const rest = (am[2] ?? "").trim().replace(/\s+/g, " ").slice(0, 56);
          symbols.push({
            kind: `@${am[1].toLowerCase()}`,
            name: rest || `@${am[1].toLowerCase()}`,
            startLine: i + 1,
            endLine,
            depth: 0
          });
        } else {
          const tm = tokenBlockRe.exec(trimmed);
          if (tm && tm[1]) {
            const endLine = resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c");
            const header = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
            symbols.push({
              kind: "tokens",
              name: header || tm[1],
              startLine: i + 1,
              endLine,
              depth: 0
            });
          }
        }
      }
    }
  }
  if (!compactOnly && symbols.length < 10) {
    let lastAddedLine = -999;
    const seen = new Set(symbols.map((s) => s.startLine));
    for (let i = 0; i < lines.length && symbols.length < 40; i++) {
      const li = lineInfo[i];
      const trimmed = lines[i].trim();
      if (!li.startsInCommentOrString && li.braceDepthBefore === 0 && !seen.has(i + 1) && i - lastAddedLine >= 10 && /^[.#\[a-zA-Z*:]/.test(trimmed) && trimmed.includes("{") && !trimmed.startsWith("@")) {
        const sel = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
        if (sel) {
          const endLine = resolveBraceBlockEnd(lineInfo, braceEndLines, i, "c");
          symbols.push({
            kind: "rule",
            name: sel,
            startLine: i + 1,
            endLine,
            depth: 0
          });
          lastAddedLine = i;
        }
      }
    }
    symbols.sort((a, b) => a.startLine - b.startLine);
  }
  return symbols;
}
function leadingWhitespaceCols(line, tabWidth = 4) {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") cols += 1;
    else if (ch === "	") cols += tabWidth;
    else break;
  }
  return cols;
}
function stripLeadingCols(line, colsToStrip, tabWidth = 4) {
  if (colsToStrip <= 0) return line;
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < colsToStrip) {
    const ch = line[idx];
    if (ch === " ") {
      cols += 1;
      idx++;
    } else if (ch === "	") {
      cols += tabWidth;
      idx++;
    } else {
      break;
    }
  }
  if (cols > colsToStrip) {
    return " ".repeat(cols - colsToStrip) + line.slice(idx);
  }
  return line.slice(idx);
}
function dedentBlockLines(lines, skipFirstLineForIndent = false) {
  const startIdx = skipFirstLineForIndent ? 1 : 0;
  let firstNonEmptyIndent = -1;
  let minPosCols = Infinity;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cols = leadingWhitespaceCols(line);
    if (firstNonEmptyIndent === -1) firstNonEmptyIndent = cols;
    if (cols > 0 && cols < minPosCols) minPosCols = cols;
  }
  if (firstNonEmptyIndent <= 0 || !Number.isFinite(minPosCols) || minPosCols <= 0) {
    return lines;
  }
  return lines.map((line, idx) => {
    if (idx < startIdx || !line.trim()) return line;
    return stripLeadingCols(line, minPosCols);
  });
}
function findMatchingBrace2(text, start, maxLookahead = 2e3) {
  const limit = Math.min(text.length, start + maxLookahead);
  let depth = 0;
  let quote = null;
  let escape = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
function findClosingMustache(text, start, maxLookahead = 2e3) {
  const limit = Math.min(text.length, start + maxLookahead);
  let quote = null;
  let escape = false;
  for (let i = start + 2; i + 1 < limit; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "}" && text[i + 1] === "}") {
      return i;
    }
  }
  return -1;
}
function parseHtmlAttrs(attrText) {
  const attrs = /* @__PURE__ */ new Map();
  let vueSlot;
  let i = 0;
  const len = attrText.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(attrText[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>"'`]/.test(attrText[i])) i++;
    const rawName = attrText.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }
    const lowerName = rawName.toLowerCase();
    if (!vueSlot && rawName.startsWith("#") && rawName.length > 1) {
      vueSlot = rawName.slice(1);
    } else if (!vueSlot && lowerName.startsWith("v-slot:") && rawName.length > 7) {
      vueSlot = rawName.slice(7);
    }
    while (i < len && /\s/.test(attrText[i])) i++;
    let value = "";
    if (i < len && attrText[i] === "=") {
      i++;
      while (i < len && /\s/.test(attrText[i])) i++;
      if (i < len) {
        const ch = attrText[i];
        if (ch === '"' || ch === "'") {
          const quote = ch;
          i++;
          const valStart = i;
          while (i < len && attrText[i] !== quote) i++;
          value = attrText.slice(valStart, i);
          if (i < len) i++;
        } else if (ch === "{") {
          const endBrace = findMatchingBrace2(attrText, i);
          if (endBrace >= 0) {
            value = attrText.slice(i, endBrace + 1);
            i = endBrace + 1;
          } else {
            const valStart = i;
            while (i < len && !/[\s/>]/.test(attrText[i])) i++;
            value = attrText.slice(valStart, i);
          }
        } else {
          const valStart = i;
          while (i < len && !/[\s/>]/.test(attrText[i])) i++;
          value = attrText.slice(valStart, i);
        }
      }
    }
    if (!attrs.has(lowerName)) {
      attrs.set(lowerName, value);
    }
  }
  return { attrs, vueSlot };
}
function normalizeInlineAttr(value, maxChars) {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact ? sliceSafeChars(compact, maxChars) : "";
}
function formatHtmlTagLabel(displayTag, lowerTag, rawAttrs, parsed) {
  if (lowerTag === "script" || lowerTag === "style") {
    const compact = normalizeInlineAttr(rawAttrs, 40);
    return compact ? `<${lowerTag} ${compact}>` : `<${lowerTag}>`;
  }
  const idVal = normalizeInlineAttr(parsed.attrs.get("id"), 36);
  if (idVal) {
    return `<${displayTag} #${idVal}>`;
  }
  const testIdVal = normalizeInlineAttr(parsed.attrs.get("data-testid"), 36);
  if (testIdVal) {
    return `<${displayTag} data-testid="${testIdVal}">`;
  }
  const roleVal = normalizeInlineAttr(parsed.attrs.get("role"), 36);
  if (roleVal) {
    return `<${displayTag} role="${roleVal}">`;
  }
  const slotVal = normalizeInlineAttr(parsed.vueSlot, 36);
  if (lowerTag === "template" && slotVal) {
    return `<template #${slotVal}>`;
  }
  return `<${displayTag}>`;
}
function isJsScriptType(typeAttr) {
  if (typeAttr === void 0) return true;
  const mime = typeAttr.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return !mime || mime === "module" || mime === "text/javascript" || mime === "application/javascript" || mime === "text/ecmascript" || mime === "application/ecmascript" || mime === "text/typescript" || mime === "ts" || mime === "tsx" || mime === "jsx";
}
function isCommentDecorChar(ch) {
  return ch === "=" || ch === "-" || ch === "*" || ch === "#" || ch === "~" || ch === ":" || ch === " " || ch === "	" || ch === "\r" || ch === "\n";
}
function extractCommentLandmark(inner) {
  let start = 0;
  let end = inner.length;
  while (start < end && isCommentDecorChar(inner[start])) start++;
  while (end > start && isCommentDecorChar(inner[end - 1])) end--;
  const cleaned = inner.slice(start, end);
  if (cleaned.length < 2 || cleaned.length > 60) return null;
  if (/[<>]/.test(cleaned)) return null;
  if (/^(?:eslint|prettier|istanbul|c8|v8|@ts-)/i.test(cleaned)) return null;
  if (!/[A-Za-z0-9\u4e00-\u9fff]/.test(cleaned)) return null;
  return cleaned;
}
function extractTemplateSymbols(rawLines, mode = "html") {
  if (rawLines.length === 0) return [];
  const lines = rawLines[0].startsWith("\uFEFF") ? [rawLines[0].slice(1), ...rawLines.slice(1)] : rawLines;
  const text = lines.join("\n");
  const lineStarts = new Array(lines.length);
  let acc = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    lineStarts[idx] = acc;
    acc += lines[idx].length + 1;
  }
  const offsetToLineIdx = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = lo + hi + 1 >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const symbols = [];
  const stack = [];
  const stackTagCounts = /* @__PURE__ */ new Map();
  const pushFrame = (frame) => {
    stack.push(frame);
    stackTagCounts.set(frame.lowerTag, (stackTagCounts.get(frame.lowerTag) ?? 0) + 1);
  };
  const popFrame = () => {
    const frame = stack.pop();
    const prev = stackTagCounts.get(frame.lowerTag) ?? 0;
    if (prev <= 1) stackTagCounts.delete(frame.lowerTag);
    else stackTagCounts.set(frame.lowerTag, prev - 1);
    return frame;
  };
  let emittedCount = 0;
  let noCloseSingle = false;
  let noCloseDouble = false;
  let noCloseScript = false;
  let noCloseStyle = false;
  let noCloseBodyBrace = false;
  let noCloseMustache = false;
  const noCloseRawSkip = /* @__PURE__ */ new Set();
  let nextRightBrace = text.indexOf("}");
  let nextCloseMustache = mode === "vue" ? text.indexOf("}}") : -1;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (mode === "svelte" && !noCloseBodyBrace) {
      const bracePos = text.indexOf("{", i);
      if (bracePos >= 0 && bracePos < lt) {
        if (nextRightBrace !== -1 && nextRightBrace < bracePos) {
          nextRightBrace = text.indexOf("}", bracePos);
        }
        if (nextRightBrace === -1) {
          noCloseBodyBrace = true;
        } else if (nextRightBrace < bracePos + 2e3) {
          const endBrace = findMatchingBrace2(text, bracePos);
          if (endBrace >= 0) {
            i = endBrace + 1;
            continue;
          }
          i = bracePos + 1;
          continue;
        } else if (nextRightBrace < lt) {
          i = nextRightBrace + 1;
          continue;
        }
      }
    } else if (mode === "vue" && !noCloseMustache) {
      const mustachePos = text.indexOf("{{", i);
      if (mustachePos >= 0 && mustachePos < lt) {
        if (nextCloseMustache !== -1 && nextCloseMustache < mustachePos + 2) {
          nextCloseMustache = text.indexOf("}}", mustachePos + 2);
        }
        if (nextCloseMustache === -1) {
          noCloseMustache = true;
        } else if (nextCloseMustache < mustachePos + 2e3) {
          const endMustache = findClosingMustache(text, mustachePos);
          if (endMustache >= 0) {
            i = endMustache + 2;
            continue;
          }
          i = mustachePos + 2;
          continue;
        } else if (nextCloseMustache < lt) {
          i = nextCloseMustache + 2;
          continue;
        }
      }
    }
    i = lt;
    if (text.startsWith("<!--", i)) {
      if (text.startsWith("<!-->", i)) {
        i += 5;
        continue;
      }
      if (text.startsWith("<!--->", i)) {
        i += 6;
        continue;
      }
      const startLineIdx2 = offsetToLineIdx(i);
      const stdClose = text.indexOf("-->", i + 4);
      const bangClose = text.indexOf("--!>", i + 4);
      let closePos = -1;
      let closeLen = 3;
      if (stdClose >= 0 && (bangClose < 0 || stdClose <= bangClose)) {
        closePos = stdClose;
        closeLen = 3;
      } else if (bangClose >= 0) {
        closePos = bangClose;
        closeLen = 4;
      }
      if (closePos < 0) {
        break;
      }
      const endLineIdx = offsetToLineIdx(closePos + closeLen - 1);
      if (startLineIdx2 === endLineIdx && closeLen === 3) {
        const lineTrim = lines[startLineIdx2].trim();
        if (lineTrim.startsWith("<!--") && lineTrim.endsWith("-->") && lineTrim.indexOf("-->", 4) === lineTrim.length - 3) {
          const landmark = extractCommentLandmark(text.slice(i + 4, closePos));
          if (landmark) {
            const ln = startLineIdx2 + 1;
            symbols.push({
              kind: "section",
              name: landmark,
              startLine: ln,
              endLine: ln,
              depth: Math.min(MAX_HTML_DEPTH, emittedCount)
            });
          }
        }
      }
      i = closePos + closeLen;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const closePos = text.indexOf("]]>", i + 9);
      i = closePos < 0 ? len : closePos + 3;
      continue;
    }
    const nextCh = text[i + 1];
    if (nextCh === "?") {
      const closePi = text.indexOf("?>", i + 2);
      if (closePi >= 0) {
        i = closePi + 2;
      } else {
        const closeGt = text.indexOf(">", i + 2);
        i = closeGt >= 0 ? closeGt + 1 : len;
      }
      continue;
    }
    if (nextCh === "!") {
      let quote2 = null;
      let j2 = i + 2;
      while (j2 < len) {
        const c = text[j2];
        if (quote2) {
          if (c === quote2 || c === "\n") quote2 = null;
        } else if (c === '"' || c === "'") {
          quote2 = c;
        } else if (c === ">") {
          j2++;
          break;
        }
        j2++;
      }
      i = j2;
      continue;
    }
    if (nextCh === "/") {
      const nameStart = i + 2;
      if (nameStart >= len || !/[A-Za-z]/.test(text[nameStart])) {
        i += 2;
        continue;
      }
      let j2 = nameStart + 1;
      while (j2 < len && /[A-Za-z0-9:._-]/.test(text[j2])) j2++;
      const closeLowerTag = text.slice(nameStart, j2).toLowerCase();
      while (j2 < len && text[j2] !== ">") j2++;
      if (j2 < len && text[j2] === ">") j2++;
      const closeLine = offsetToLineIdx(Math.max(i, j2 - 1)) + 1;
      if ((stackTagCounts.get(closeLowerTag) ?? 0) > 0) {
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].lowerTag === closeLowerTag) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx >= 0) {
          for (let s = stack.length - 1; s > matchIdx; s--) {
            const unclosed = popFrame();
            if (unclosed.emitted) {
              emittedCount = Math.max(0, emittedCount - 1);
              if (unclosed.symbol) {
                unclosed.symbol.endLine = Math.max(
                  unclosed.symbol.endLine,
                  closeLine > unclosed.startLine ? closeLine - 1 : unclosed.startLine
                );
              }
            }
          }
          const matched = popFrame();
          if (matched.emitted) {
            emittedCount = Math.max(0, emittedCount - 1);
            if (matched.symbol) {
              matched.symbol.endLine = Math.max(matched.symbol.endLine, closeLine);
            }
          }
        }
      }
      i = j2;
      continue;
    }
    if (!nextCh || !/[A-Za-z]/.test(nextCh)) {
      i++;
      continue;
    }
    const tagStart = i;
    let nameEnd = i + 1;
    while (nameEnd < len && /[A-Za-z0-9:._-]/.test(text[nameEnd])) nameEnd++;
    const afterNameCh = text[nameEnd];
    if (afterNameCh !== void 0 && !/[\s/>]/.test(afterNameCh)) {
      i = nameEnd;
      continue;
    }
    const rawTag = text.slice(i + 1, nameEnd);
    const lowerTag = rawTag.toLowerCase();
    const headerLimit = Math.min(len, nameEnd + MAX_TAG_HEADER_SCAN);
    let j = nameEnd;
    let quote = null;
    let braceDepth = 0;
    let braceQuote = null;
    let braceEscape = false;
    let lastUnquotedNonWs = "";
    let foundGt = false;
    while (j < headerLimit) {
      const c = text[j];
      if (braceDepth > 0) {
        if (braceEscape) {
          braceEscape = false;
        } else if (braceQuote) {
          if (c === "\\") braceEscape = true;
          else if (c === braceQuote) braceQuote = null;
        } else if (c === '"' || c === "'" || c === "`") {
          braceQuote = c;
        } else if (c === "{") {
          braceDepth++;
        } else if (c === "}") {
          braceDepth--;
          if (braceDepth === 0) lastUnquotedNonWs = "}";
        }
        j++;
        continue;
      }
      if (quote) {
        if (c === quote) quote = null;
        j++;
        continue;
      }
      if ((c === '"' || c === "'") && lastUnquotedNonWs === "=") {
        if (c === '"' && !noCloseDouble || c === "'" && !noCloseSingle) {
          quote = c;
        }
        lastUnquotedNonWs = c;
        j++;
        continue;
      }
      if (c === "{") {
        if (nextRightBrace !== -1 && nextRightBrace < j) {
          nextRightBrace = text.indexOf("}", j);
        }
        if (nextRightBrace === -1 || nextRightBrace >= headerLimit) {
          foundGt = false;
          break;
        }
        braceDepth = 1;
        braceQuote = null;
        braceEscape = false;
        j++;
        continue;
      }
      if (c === "<") {
        foundGt = false;
        break;
      }
      if (c === "&" && text[j + 1] === "&" || c === "|" && text[j + 1] === "|" || c === "=" && text[j + 1] === ">") {
        foundGt = false;
        break;
      }
      if (c === ">") {
        foundGt = true;
        break;
      }
      if (!/\s/.test(c)) {
        lastUnquotedNonWs = c;
      }
      j++;
    }
    if (!foundGt) {
      if (j === len) {
        if (quote === '"') noCloseDouble = true;
        else if (quote === "'") noCloseSingle = true;
      }
      i = tagStart + 1;
      continue;
    }
    const gtPos = j;
    const selfClosing = lastUnquotedNonWs === "/";
    const rawAttrSlice = text.slice(
      nameEnd,
      selfClosing ? text.lastIndexOf("/", gtPos) : gtPos
    );
    const startLineIdx = offsetToLineIdx(tagStart);
    const openEndLineIdx = offsetToLineIdx(gtPos);
    const startLine = startLineIdx + 1;
    const openEndLine = openEndLineIdx + 1;
    if (HTML_RAW_SKIP_TAGS.has(lowerTag)) {
      if (selfClosing || noCloseRawSkip.has(lowerTag)) {
        i = gtPos + 1;
        continue;
      }
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
      closeRe.lastIndex = gtPos + 1;
      const closeMatch = closeRe.exec(text);
      if (closeMatch) {
        i = closeMatch.index + closeMatch[0].length;
      } else {
        noCloseRawSkip.add(lowerTag);
        i = gtPos + 1;
      }
      continue;
    }
    if (lowerTag === "script" || lowerTag === "style") {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const tagDepth = Math.min(MAX_HTML_DEPTH, emittedCount);
      const label = formatHtmlTagLabel(lowerTag, lowerTag, rawAttrSlice, parsed);
      if (selfClosing) {
        symbols.push({
          kind: lowerTag,
          name: label,
          startLine,
          endLine: openEndLine,
          depth: tagDepth
        });
        i = gtPos + 1;
        continue;
      }
      const noCloseLatch = lowerTag === "script" ? noCloseScript : noCloseStyle;
      let closeMatch = null;
      if (!noCloseLatch) {
        const closeRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
        closeRe.lastIndex = gtPos + 1;
        closeMatch = closeRe.exec(text);
        if (!closeMatch) {
          if (lowerTag === "script") noCloseScript = true;
          else noCloseStyle = true;
        }
      }
      let closeStart;
      let endLine;
      let nextPos;
      if (closeMatch) {
        closeStart = closeMatch.index;
        const closeEndPos = closeMatch.index + closeMatch[0].length;
        endLine = Math.max(startLine, offsetToLineIdx(closeEndPos - 1) + 1);
        nextPos = closeEndPos;
      } else if (lowerTag === "script" && parsed.attrs.has("src")) {
        closeStart = gtPos + 1;
        endLine = openEndLine;
        nextPos = gtPos + 1;
      } else {
        closeStart = len;
        endLine = Math.max(startLine, lines.length);
        nextPos = len;
      }
      symbols.push({
        kind: lowerTag,
        name: label,
        startLine,
        endLine,
        depth: tagDepth
      });
      const shouldRecurse = closeStart > gtPos + 1 && (lowerTag === "style" || !parsed.attrs.has("src") && isJsScriptType(parsed.attrs.get("type")));
      if (shouldRecurse) {
        const closeLineIdx = offsetToLineIdx(
          closeStart < len ? closeStart : Math.max(0, len - 1)
        );
        const innerLines = [];
        let innerBaseLineIdx;
        let hasFirstRest = false;
        if (openEndLineIdx === closeLineIdx) {
          innerBaseLineIdx = openEndLineIdx;
          const singleInner = text.slice(gtPos + 1, closeStart);
          if (singleInner.trim()) {
            innerLines.push(singleInner);
          }
        } else {
          const openLineEnd = openEndLineIdx + 1 < lineStarts.length ? lineStarts[openEndLineIdx + 1] - 1 : len;
          const firstRest = text.slice(gtPos + 1, openLineEnd);
          if (firstRest.trim()) {
            innerBaseLineIdx = openEndLineIdx;
            innerLines.push(firstRest.trimStart());
            hasFirstRest = true;
          } else {
            innerBaseLineIdx = openEndLineIdx + 1;
          }
          for (let li = openEndLineIdx + 1; li < closeLineIdx; li++) {
            innerLines.push(lines[li]);
          }
          if (closeStart < len) {
            const lastPrefix = text.slice(lineStarts[closeLineIdx], closeStart);
            if (lastPrefix.trim()) {
              innerLines.push(lastPrefix);
            }
          } else if (closeLineIdx >= openEndLineIdx + 1) {
            innerLines.push(lines[closeLineIdx]);
          }
        }
        if (innerLines.some((l) => l.trim().length > 0)) {
          const dedented = dedentBlockLines(innerLines, hasFirstRest);
          const innerSyms = lowerTag === "script" ? extractTsJsSymbols(dedented) : extractCssSymbols(dedented, true);
          for (const s of innerSyms) {
            const childStart = s.startLine + innerBaseLineIdx;
            const childEnd = Math.max(childStart, s.endLine + innerBaseLineIdx);
            symbols.push({
              kind: s.kind,
              name: s.name,
              startLine: childStart,
              endLine: childEnd,
              depth: Math.min(MAX_HTML_DEPTH, tagDepth + 1 + s.depth)
            });
          }
        }
      }
      i = nextPos;
      continue;
    }
    const isVoid = HTML_VOID_ELEMENTS.has(lowerTag);
    const isComponent = COMPONENT_LANDMARK_RE.test(rawTag);
    const isSemantic = HTML_SEMANTIC_TAGS.has(lowerTag);
    const isContainer = HTML_CONTAINER_TAGS.has(lowerTag);
    let shouldEmit = false;
    let emittedSymbol;
    if (isComponent || isSemantic || isContainer) {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const hasIdentityAttr = Boolean(parsed.attrs.get("id")?.trim()) || Boolean(parsed.attrs.get("data-testid")?.trim()) || Boolean(parsed.attrs.get("role")?.trim());
      const keepTemplate = lowerTag !== "template" || emittedCount === 0 || Boolean(parsed.vueSlot) || hasIdentityAttr;
      if (keepTemplate && (isComponent || isSemantic || isContainer && hasIdentityAttr)) {
        shouldEmit = true;
        const displayTag = isComponent ? rawTag : lowerTag;
        const kind = lowerTag === "template" ? "template" : isComponent ? "component" : "block";
        emittedSymbol = {
          kind,
          name: formatHtmlTagLabel(displayTag, lowerTag, rawAttrSlice, parsed),
          startLine,
          endLine: openEndLine,
          depth: Math.min(MAX_HTML_DEPTH, emittedCount)
        };
        symbols.push(emittedSymbol);
      }
    }
    if (!selfClosing && !isVoid) {
      pushFrame({
        lowerTag,
        startLine,
        emitted: shouldEmit,
        symbol: emittedSymbol
      });
      if (shouldEmit) emittedCount++;
    }
    i = gtPos + 1;
  }
  const eofLine = lines.length;
  while (stack.length > 0) {
    const frame = popFrame();
    if (frame.emitted && frame.symbol) {
      frame.symbol.endLine = Math.max(frame.symbol.endLine, eofLine);
    }
  }
  return symbols;
}
function extractHtmlSymbols(lines) {
  return extractTemplateSymbols(lines, "html");
}
function extractSfcSymbols(lines, mode) {
  const symbols = extractTemplateSymbols(lines, mode);
  return symbols.length > 0 ? symbols : extractTsJsSymbols(lines);
}
function extractSymbolsFromLines(filePath, lines) {
  const ext = path7.extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return extractTsJsSymbols(lines);
    case ".html":
    case ".htm":
      return extractHtmlSymbols(lines);
    case ".vue":
      return extractSfcSymbols(lines, "vue");
    case ".svelte":
      return extractSfcSymbols(lines, "svelte");
    case ".css":
    case ".scss":
    case ".less":
    case ".pcss":
      return extractCssSymbols(lines);
    case ".py":
    case ".pyi":
      return extractPythonSymbols(lines);
    case ".gd":
      return extractGdScriptSymbols(lines);
    case ".go":
      return extractGoSymbols(lines);
    case ".rs":
      return extractRustSymbols(lines);
    case ".java":
    case ".kt":
    case ".kts":
    case ".cs":
    case ".swift":
    case ".c":
    case ".cc":
    case ".cpp":
    case ".h":
    case ".hpp":
      return extractCLikeSymbols(lines);
    case ".sh":
    case ".bash":
    case ".zsh":
      return extractShellSymbols(lines);
    case ".md":
    case ".mdx":
      return extractMarkdownSymbols(lines);
    case ".json":
      return extractJsonYamlSymbols(lines, true);
    case ".yaml":
    case ".yml":
      return extractJsonYamlSymbols(lines, false);
    default:
      return extractTsJsSymbols(lines);
  }
}
function formatSymbolLine(s) {
  const indent = "  ".repeat(s.depth);
  const span = s.endLine > s.startLine ? `L${s.startLine}-L${s.endLine}` : `L${s.startLine}`;
  const detail = s.detail ? ` ${s.detail}` : "";
  return `${indent}${span} [${s.kind}] ${s.name}${detail}`;
}
function formatNestedOmissionFooter(omittedNested, compact = false) {
  return compact ? `
... (+${omittedNested} nested)` : `
... (+${omittedNested} nested symbols omitted)`;
}
function pickTopLevelOmissionFooter(omittedTop, minStart, maxEnd, hasOmittedNested, availChars, availBytes) {
  const candidates = [
    hasOmittedNested ? `
... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted, plus nested; use batch_search or read_file)` : `
... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted; use batch_search or read_file)`,
    `
... (+${omittedTop} more in L${minStart}-L${maxEnd} omitted)`,
    `
... (+${omittedTop} L${minStart}-L${maxEnd})`
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}
function packOutlineToBudget(header, symbols, charBudget, byteBudget) {
  const items = symbols.map((sym) => {
    const line = formatSymbolLine(sym);
    return {
      line,
      chars: line.length + 1,
      // +1 for leading '\n'
      bytes: Buffer.byteLength(line, "utf8") + 1
    };
  });
  const headerChars = header.length;
  const headerBytes = Buffer.byteLength(header, "utf8");
  let fullChars = headerChars;
  let fullBytes = headerBytes;
  for (const item of items) {
    fullChars += item.chars;
    fullBytes += item.bytes;
  }
  if (fullChars <= charBudget && fullBytes <= byteBudget) {
    return `${header}
${items.map((it) => it.line).join("\n")}`;
  }
  const byDepth = /* @__PURE__ */ new Map();
  for (let idx = 0; idx < symbols.length; idx++) {
    const d = symbols[idx].depth;
    let list = byDepth.get(d);
    if (!list) {
      list = [];
      byDepth.set(d, list);
    }
    list.push(idx);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const topDepth = depths[0] ?? 0;
  const topIndices = byDepth.get(topDepth) ?? [];
  const nestedTotalCount = symbols.length - topIndices.length;
  let topChars = headerChars;
  let topBytes = headerBytes;
  for (const idx of topIndices) {
    topChars += items[idx].chars;
    topBytes += items[idx].bytes;
  }
  if (nestedTotalCount > 0) {
    const fullNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, false).length;
    const compactNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, true).length;
    const fitsFullNested = topChars + fullNestedFooterLen <= charBudget && topBytes + fullNestedFooterLen <= byteBudget;
    const fitsCompactNested = !fitsFullNested && topChars + compactNestedFooterLen <= charBudget && topBytes + compactNestedFooterLen <= byteBudget;
    if (fitsFullNested || fitsCompactNested) {
      const useCompact = !fitsFullNested;
      const selected = new Set(topIndices);
      let usedChars = topChars;
      let usedBytes = topBytes;
      let omittedNested = nestedTotalCount;
      let stopped = false;
      for (const d of depths) {
        if (d === topDepth) continue;
        if (stopped) break;
        const indices = byDepth.get(d);
        for (const idx of indices) {
          const item = items[idx];
          const nextOmitted = omittedNested - 1;
          const nextFooterLen = nextOmitted > 0 ? formatNestedOmissionFooter(nextOmitted, useCompact).length : 0;
          if (usedChars + item.chars + nextFooterLen <= charBudget && usedBytes + item.bytes + nextFooterLen <= byteBudget) {
            selected.add(idx);
            usedChars += item.chars;
            usedBytes += item.bytes;
            omittedNested = nextOmitted;
          } else {
            stopped = true;
            break;
          }
        }
      }
      const ordered = [...selected].sort((a, b) => a - b);
      const footer = omittedNested > 0 ? formatNestedOmissionFooter(omittedNested, useCompact) : "";
      if (ordered.length === 0) {
        return `${header}${footer}`;
      }
      return `${header}
${ordered.map((idx) => items[idx].line).join("\n")}${footer}`;
    }
  }
  const m = topIndices.length;
  const suffixMinStart = new Array(m);
  const suffixMaxEnd = new Array(m);
  for (let k = m - 1; k >= 0; k--) {
    const sym = symbols[topIndices[k]];
    if (k === m - 1) {
      suffixMinStart[k] = sym.startLine;
      suffixMaxEnd[k] = sym.endLine;
    } else {
      suffixMinStart[k] = Math.min(sym.startLine, suffixMinStart[k + 1]);
      suffixMaxEnd[k] = Math.max(sym.endLine, suffixMaxEnd[k + 1]);
    }
  }
  const tryPackPrefixWithTier = (tier) => {
    let usedChars = headerChars;
    let usedBytes = headerBytes;
    let pickedCount = 0;
    let chosenFooter = "";
    for (let k = 0; k < m; k++) {
      const nextOmitted = m - (k + 1);
      const item = items[topIndices[k]];
      if (nextOmitted === 0) {
        const nestedFooter = nestedTotalCount > 0 ? formatNestedOmissionFooter(nestedTotalCount, tier === "compact") : "";
        const nestedFooterBytes = nestedFooter ? Buffer.byteLength(nestedFooter, "utf8") : 0;
        if (usedChars + item.chars + nestedFooter.length <= charBudget && usedBytes + item.bytes + nestedFooterBytes <= byteBudget) {
          pickedCount = k + 1;
          chosenFooter = nestedFooter;
        }
        break;
      }
      const remChars = charBudget - (usedChars + item.chars);
      const remBytes = byteBudget - (usedBytes + item.bytes);
      const candFooter = tier === "full" ? (() => {
        const full = nestedTotalCount > 0 ? `
... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]}-L${suffixMaxEnd[k + 1]} omitted, plus nested; use batch_search or read_file)` : `
... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]}-L${suffixMaxEnd[k + 1]} omitted; use batch_search or read_file)`;
        return full.length <= remChars && Buffer.byteLength(full, "utf8") <= remBytes ? full : null;
      })() : pickTopLevelOmissionFooter(
        nextOmitted,
        suffixMinStart[k + 1],
        suffixMaxEnd[k + 1],
        nestedTotalCount > 0,
        remChars,
        remBytes
      );
      if (candFooter !== null) {
        usedChars += item.chars;
        usedBytes += item.bytes;
        pickedCount = k + 1;
        chosenFooter = candFooter;
      } else {
        break;
      }
    }
    return { pickedCount, footer: chosenFooter };
  };
  let packed = tryPackPrefixWithTier("full");
  if (packed.pickedCount === 0) {
    packed = tryPackPrefixWithTier("compact");
  }
  if (packed.pickedCount > 0) {
    const pickedLines = topIndices.slice(0, packed.pickedCount).map((idx) => items[idx].line);
    return `${header}
${pickedLines.join("\n")}${packed.footer}`;
  }
  const fallbackFooter = m > 0 ? pickTopLevelOmissionFooter(
    m,
    suffixMinStart[0],
    suffixMaxEnd[0],
    nestedTotalCount > 0,
    charBudget - headerChars,
    byteBudget - headerBytes
  ) : null;
  return fallbackFooter ? `${header}${fallbackFooter}` : header;
}
async function runReadSlices(input) {
  const corruptedItems = [];
  let outlines = [];
  let sliceFormatError = null;
  if (input?.outlines !== void 0) {
    const parsedOutlines = parseMaybeStringOrJsonArray(input.outlines);
    if (!parsedOutlines.ok) {
      if (parsedOutlines.kind === "corrupted_literal" || input.outlines === null || typeof input.outlines === "boolean") {
        corruptedItems.push({
          label: "outlines",
          value: parsedOutlines.kind === "corrupted_literal" ? parsedOutlines.value : input.outlines,
          expected: "an array of file path strings"
        });
      } else {
        sliceFormatError = withValidationExample(
          `Error: 'outlines' must be an array of non-empty file path strings (${parsedOutlines.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices
        );
      }
    } else {
      for (let i = 0; i < parsedOutlines.value.length; i++) {
        const item = parsedOutlines.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `outlines[${i}]`,
            value: item,
            expected: "a non-empty file path string"
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: outlines[${i}] must be a non-empty file path string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
        }
      }
      if (corruptedItems.length === 0 && sliceFormatError === null) {
        outlines = parsedOutlines.value;
      }
    }
  }
  let slices = [];
  const parseSliceShorthand = (raw, label) => {
    const trimmed = raw.trim();
    const match = /^(.+):(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/.exec(trimmed);
    if (!match || !match[1].trim()) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must use 'path:start-end' or 'path:start1-end1,start2-end2' format (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range
        );
      }
      return null;
    }
    const filePath = match[1].trim();
    const ranges = match[2].split(",").map((part) => {
      const seg = part.trim();
      const dash = seg.indexOf("-");
      if (dash === -1) {
        const n = Number(seg);
        return [n, n];
      }
      return [Number(seg.slice(0, dash)), Number(seg.slice(dash + 1))];
    });
    return { path: filePath, ranges };
  };
  if (input?.slices !== void 0) {
    const parsedSlices = parseMaybeJsonArray(input.slices);
    if (!parsedSlices.ok) {
      if (parsedSlices.kind === "corrupted_literal" || input.slices === null || typeof input.slices === "boolean") {
        corruptedItems.push({
          label: "slices",
          value: parsedSlices.kind === "corrupted_literal" ? parsedSlices.value : input.slices,
          expected: "an array of slice objects ({ path, ranges }) or 'path:start-end' strings"
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'slices' must be an array of slice objects ({ path, ranges }) or 'path:start-end' strings (${parsedSlices.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices
        );
      }
    } else {
      const normalizedSlices = [];
      for (let i = 0; i < parsedSlices.value.length; i++) {
        const item = parsedSlices.value[i];
        if (typeof item === "string") {
          const parsed = parseSliceShorthand(item, `slices[${i}]`);
          if (parsed) normalizedSlices.push(parsed);
          continue;
        }
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `slices[${i}]`,
            value: item,
            expected: "a slice object ({ path, ranges }) or 'path:start-end' string"
          });
          continue;
        }
        if (!isPlainObject(item)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}] must be a slice object ({ path, ranges }) or 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
          continue;
        }
        if (item.ranges === null || typeof item.ranges === "boolean") {
          corruptedItems.push({
            label: `slices[${i}].ranges`,
            value: item.ranges,
            expected: "an array of [startLine, endLine] pairs"
          });
        } else if (item.ranges !== void 0 && !Array.isArray(item.ranges)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}].ranges must be an array of [startLine, endLine] pairs.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
        } else if (Array.isArray(item.ranges)) {
          for (let j = 0; j < item.ranges.length; j++) {
            const r = item.ranges[j];
            if (typeof r === "boolean" || r === null) {
              corruptedItems.push({
                label: `slices[${i}].ranges[${j}]`,
                value: r,
                expected: "a [startLine, endLine] pair"
              });
            }
          }
        }
        normalizedSlices.push(item);
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSlices);
      }
    }
  }
  if (input?.lineRanges !== void 0) {
    const parsedSpecs = parseMaybeStringOrJsonArray(input.lineRanges);
    if (!parsedSpecs.ok) {
      if (parsedSpecs.kind === "corrupted_literal" || input.lineRanges === null || typeof input.lineRanges === "boolean") {
        corruptedItems.push({
          label: "lineRanges",
          value: parsedSpecs.kind === "corrupted_literal" ? parsedSpecs.value : input.lineRanges,
          expected: "an array of 'path:start-end' strings"
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'lineRanges' must be an array of 'path:start-end' strings (${parsedSpecs.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range
        );
      }
    } else {
      const normalizedSpecs = [];
      for (let i = 0; i < parsedSpecs.value.length; i++) {
        const item = parsedSpecs.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `lineRanges[${i}]`,
            value: item,
            expected: "a 'path:start-end' string"
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: lineRanges[${i}] must be a non-empty 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_line_range
            );
          }
        } else {
          const parsed = parseSliceShorthand(item, `lineRanges[${i}]`);
          if (parsed) normalizedSpecs.push(parsed);
        }
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSpecs);
      }
    }
  }
  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "read_slices",
        items: corruptedItems,
        fallbackAdvice: "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls."
      }),
      isError: true
    };
  }
  if (sliceFormatError !== null) {
    return { text: sliceFormatError, isError: true };
  }
  if (outlines.length === 0 && slices.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one entry in 'outlines', 'slices', or 'lineRanges'.",
        TOOL_VALIDATION_EXAMPLES.read_slices
      ),
      isError: true
    };
  }
  if (outlines.length > MAX_OUTLINES || slices.length > MAX_SLICE_FILES) {
    return {
      text: `Error: limits exceeded (max ${MAX_OUTLINES} outlines and ${MAX_SLICE_FILES} slice files per call).`,
      isError: true
    };
  }
  return runReadSlicesValidated({
    cwd: input.cwd,
    outlines,
    slices,
    maxChars: input.maxChars
  });
}
async function runReadSlicesValidated(params) {
  const { cwd, outlines, slices } = params;
  const baseCwd = resolvePath(cwd || process.cwd());
  const rawMaxChars = Number(params.maxChars ?? 8500);
  const maxChars = Number.isFinite(rawMaxChars) ? Math.max(1e3, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.trunc(rawMaxChars))) : 8500;
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const fileCache = /* @__PURE__ */ new Map();
  async function loadLines(absPath) {
    const cached = fileCache.get(absPath);
    if (cached) return cached;
    const data = await readTextFile(absPath, void 0, { decodeUtf16: true });
    const lines = data.content.replace(/\r\n/g, "\n").split("\n");
    const entry = { lines, size: data.size };
    fileCache.set(absPath, entry);
    return entry;
  }
  const sectionEntries = [];
  if (outlines.length > 0) {
    const outlineResults = await Promise.all(
      outlines.map(async (rawPath) => {
        const absPath = resolvePath(rawPath, baseCwd);
        const relPath = toPosixPath(path7.relative(baseCwd, absPath)) || path7.basename(absPath);
        try {
          const { lines } = await loadLines(absPath);
          const symbols = extractSymbolsFromLines(absPath, lines);
          const header = `## Outline: ${relPath} (${lines.length} lines)`;
          if (symbols.length === 0) {
            return {
              kind: "static",
              fullText: `${header}
(no top-level symbols detected)`
            };
          }
          const formatted = symbols.map(formatSymbolLine);
          return {
            kind: "outline",
            header,
            symbols,
            fullText: `${header}
${formatted.join("\n")}`
          };
        } catch (err) {
          return {
            kind: "static",
            fullText: `## Outline: ${relPath}
ERROR: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      })
    );
    sectionEntries.push(...outlineResults);
  }
  if (slices.length > 0) {
    const sliceResults = await Promise.all(
      slices.map(async (req) => {
        if (!req || typeof req.path !== "string" || !req.path.trim()) {
          return {
            kind: "static",
            fullText: "## Slice: (invalid)\nERROR: 'path' must be a non-empty string"
          };
        }
        const absPath = resolvePath(req.path, baseCwd);
        const relPath = toPosixPath(path7.relative(baseCwd, absPath)) || path7.basename(absPath);
        if (!Array.isArray(req.ranges) || req.ranges.length === 0) {
          return {
            kind: "static",
            fullText: `## Slice: ${relPath}
ERROR: 'ranges' must be a non-empty array of [startLine, endLine] pairs`
          };
        }
        try {
          const { lines } = await loadLines(absPath);
          const totalLines = lines.length;
          const blocks = [];
          for (const range of req.ranges) {
            if (!Array.isArray(range) || range.length < 2) {
              blocks.push("ERROR: each range must be [startLine, endLine]");
              continue;
            }
            const rawStart = Math.trunc(Number(range[0]));
            const rawEnd = Math.trunc(Number(range[1]));
            if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
              blocks.push(`ERROR: invalid range [${String(range[0])}, ${String(range[1])}]`);
              continue;
            }
            const start = Math.max(1, rawStart);
            const end = Math.min(totalLines, rawEnd);
            if (start > totalLines) {
              blocks.push(
                `--- L${rawStart}-L${rawEnd} (out of bounds; file has ${totalLines} lines) ---`
              );
              continue;
            }
            if (end < start) {
              blocks.push(
                `ERROR: startLine (${rawStart}) > endLine (${rawEnd})`
              );
              continue;
            }
            const width = String(end).length;
            const snippet = [`--- L${start}-L${end} (of ${totalLines}) ---`];
            for (let ln = start; ln <= end; ln++) {
              const num = String(ln).padStart(width, " ");
              snippet.push(`${num}: ${lines[ln - 1] ?? ""}`);
            }
            blocks.push(snippet.join("\n"));
          }
          return {
            kind: "static",
            fullText: `## Slice: ${relPath} (${totalLines} lines)
${blocks.join("\n")}`
          };
        } catch (err) {
          return {
            kind: "static",
            fullText: `## Slice: ${relPath}
ERROR: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      })
    );
    sectionEntries.push(...sliceResults);
  }
  const separator = "\n\n";
  const sepChars = separator.length * Math.max(0, sectionEntries.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, sectionEntries.length - 1);
  const charSizes = sectionEntries.map((s) => s.fullText.length);
  const byteSizes = sectionEntries.map(
    (s) => Buffer.byteLength(s.fullText, "utf8")
  );
  const rawChars = charSizes.reduce((sum, n) => sum + n, 0) + sepChars;
  const rawBytes = byteSizes.reduce((sum, n) => sum + n, 0) + sepBytes;
  const isOverBudget = rawChars > maxChars || rawBytes > maxBytes;
  if (!isOverBudget) {
    return {
      text: sectionEntries.map((s) => s.fullText).join(separator),
      isError: false
    };
  }
  const activeTip = slices.length > 0 ? SLICE_TRUNCATION_TIP : outlines.length > 20 ? OUTLINE_BATCH_TIP : null;
  const applyTip = activeTip !== null && maxChars > activeTip.length + 200;
  const tipChars = applyTip ? activeTip.length : 0;
  const tipBytes = applyTip ? Buffer.byteLength(activeTip, "utf8") : 0;
  const bodyMaxChars = maxChars - tipChars;
  const bodyMaxBytes = maxBytes - tipBytes;
  const availChars = Math.max(0, bodyMaxChars - sepChars);
  const availBytes = Math.max(0, bodyMaxBytes - sepBytes);
  const charBudgets = computeWaterFillBudgets(charSizes, availChars);
  const byteBudgets = computeWaterFillBudgets(byteSizes, availBytes);
  const sections = sectionEntries.map((entry, idx) => {
    if (entry.kind === "outline" && (charSizes[idx] > charBudgets[idx] || byteSizes[idx] > byteBudgets[idx])) {
      return packOutlineToBudget(
        entry.header,
        entry.symbols,
        charBudgets[idx],
        byteBudgets[idx]
      );
    }
    return entry.fullText;
  });
  const body = fitSectionsToByteBudget(
    sections,
    bodyMaxChars,
    bodyMaxBytes,
    separator
  );
  return {
    text: applyTip ? `${body}${activeTip}` : body,
    isError: false
  };
}
async function runQuickOutline(input) {
  const rawInput = input;
  const rawPaths = rawInput?.paths !== void 0 ? rawInput.paths : rawInput?.outlines !== void 0 ? rawInput.outlines : rawInput?.files;
  if (rawPaths === void 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline
      ),
      isError: true
    };
  }
  const parsedPaths = parseMaybeStringOrJsonArray(rawPaths);
  const corruptedItems = [];
  let firstInvalidError = null;
  if (!parsedPaths.ok) {
    if (parsedPaths.kind === "corrupted_literal" || rawPaths === null || typeof rawPaths === "boolean") {
      corruptedItems.push({
        label: "paths",
        value: parsedPaths.kind === "corrupted_literal" ? parsedPaths.value : rawPaths,
        expected: "an array of file path strings"
      });
    } else {
      firstInvalidError = withValidationExample(
        `Error: 'paths' must be an array of non-empty file path strings (${parsedPaths.detail}).`,
        TOOL_VALIDATION_EXAMPLES.quick_outline
      );
    }
  } else {
    for (let i = 0; i < parsedPaths.value.length; i++) {
      const item = parsedPaths.value[i];
      if (item === null || typeof item === "boolean") {
        corruptedItems.push({
          label: `paths[${i}]`,
          value: item,
          expected: "a non-empty file path string"
        });
      } else if (typeof item !== "string" || !item.trim()) {
        if (firstInvalidError === null) {
          firstInvalidError = withValidationExample(
            `Error: paths[${i}] must be a non-empty file path string.`,
            TOOL_VALIDATION_EXAMPLES.quick_outline
          );
        }
      }
    }
  }
  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "quick_outline",
        items: corruptedItems,
        fallbackAdvice: "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls."
      }),
      isError: true
    };
  }
  if (firstInvalidError !== null) {
    return { text: firstInvalidError, isError: true };
  }
  const paths = parsedPaths.value;
  if (paths.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline
      ),
      isError: true
    };
  }
  if (paths.length > MAX_OUTLINES) {
    return {
      text: `Error: limit exceeded (max ${MAX_OUTLINES} paths per call).`,
      isError: true
    };
  }
  return runReadSlicesValidated({
    cwd: input?.cwd,
    outlines: paths,
    slices: [],
    maxChars: input?.maxChars
  });
}
var HTML_VOID_ELEMENTS, HTML_RAW_SKIP_TAGS, HTML_SEMANTIC_TAGS, HTML_CONTAINER_TAGS, COMPONENT_LANDMARK_RE, MAX_HTML_DEPTH, MAX_TAG_HEADER_SCAN, MAX_OUTLINES, MAX_SLICE_FILES, SLICE_TRUNCATION_TIP, OUTLINE_BATCH_TIP;
var init_read_slices = __esm({
  "src/tools/read-slices.ts"() {
    "use strict";
    init_arg_validation();
    init_fs_utils();
    init_output_filter();
    HTML_VOID_ELEMENTS = /* @__PURE__ */ new Set([
      "area",
      "base",
      "br",
      "col",
      "embed",
      "hr",
      "img",
      "input",
      "link",
      "meta",
      "param",
      "source",
      "track",
      "wbr"
    ]);
    HTML_RAW_SKIP_TAGS = /* @__PURE__ */ new Set([
      "textarea",
      "title",
      "xmp",
      "noembed",
      "noframes"
    ]);
    HTML_SEMANTIC_TAGS = /* @__PURE__ */ new Set([
      "head",
      "body",
      "header",
      "nav",
      "main",
      "aside",
      "section",
      "article",
      "footer",
      "form",
      "dialog",
      "template"
    ]);
    HTML_CONTAINER_TAGS = /* @__PURE__ */ new Set([
      "div",
      "ul",
      "ol",
      "table",
      "fieldset",
      "details"
    ]);
    COMPONENT_LANDMARK_RE = /^(?:[A-Z][A-Za-z0-9]*\.)?(?:[A-Z][A-Za-z0-9]*)?(?:Modal|Drawer|Dialog|Panel|Tabs?|View|Page|Form)$/;
    MAX_HTML_DEPTH = 2;
    MAX_TAG_HEADER_SCAN = 8192;
    MAX_OUTLINES = 40;
    MAX_SLICE_FILES = 30;
    SLICE_TRUNCATION_TIP = "\n[tip: MCP responses are hard-capped <=8.8KB inline; for >150 lines across files, use parallel file-read calls if available]";
    OUTLINE_BATCH_TIP = "\n[tip: outlining >20 files splits the 8.8KB cap thinly; batch 10-20 files per call for fuller outlines]";
  }
});

// src/tools/run-checks.ts
import { promises as fs7 } from "node:fs";
import { performance } from "node:perf_hooks";
function parseShellPreference(raw, fieldLabel) {
  if (raw === void 0 || raw === null) {
    return { ok: true, value: void 0 };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: `Error: '${fieldLabel}' must be one of: auto, powershell, pwsh, cmd.`
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (!VALID_SHELL_PREFERENCES.has(normalized)) {
    return {
      ok: false,
      error: `Error: '${fieldLabel}' must be one of: auto, powershell, pwsh, cmd (received ${JSON.stringify(raw)}).`
    };
  }
  return { ok: true, value: normalized };
}
async function mapWithConcurrency2(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function runWorker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
function shrinkPassBlocks(passEntries, passPoolChars, passPoolBytes, blocks) {
  const noCmds = passEntries.map((p) => `${p.compactHeader}: ${p.body}`);
  const totalNoCmdChars = noCmds.reduce((sum, s) => sum + s.length, 0);
  const totalNoCmdBytes = noCmds.reduce(
    (sum, s) => sum + Buffer.byteLength(s, "utf8"),
    0
  );
  let passChars = 0;
  let passBytes = 0;
  let truncated = false;
  if (totalNoCmdChars <= passPoolChars && totalNoCmdBytes <= passPoolBytes) {
    const cmdOverheadChars = passEntries.map(
      (p, idx) => p.fullBlock.length - noCmds[idx].length
    );
    const cmdOverheadBytes = passEntries.map(
      (p, idx) => Buffer.byteLength(p.fullBlock, "utf8") - Buffer.byteLength(noCmds[idx], "utf8")
    );
    const extraCharShares = computeWaterFillBudgets(
      cmdOverheadChars,
      passPoolChars - totalNoCmdChars
    );
    const extraByteShares = computeWaterFillBudgets(
      cmdOverheadBytes,
      passPoolBytes - totalNoCmdBytes
    );
    for (let idx = 0; idx < passEntries.length; idx++) {
      const p = passEntries[idx];
      const keepFull = cmdOverheadChars[idx] <= (extraCharShares[idx] ?? 0) && cmdOverheadBytes[idx] <= (extraByteShares[idx] ?? 0);
      const chosen = keepFull ? p.fullBlock : noCmds[idx];
      if (chosen !== p.fullBlock) truncated = true;
      blocks[p.index] = chosen;
      passChars += chosen.length;
      passBytes += Buffer.byteLength(chosen, "utf8");
    }
    return { passChars, passBytes, truncated };
  }
  const passCharShares = computeWaterFillBudgets(
    noCmds.map((s) => s.length),
    passPoolChars
  );
  const passByteShares = computeWaterFillBudgets(
    noCmds.map((s) => Buffer.byteLength(s, "utf8")),
    passPoolBytes
  );
  for (let idx = 0; idx < passEntries.length; idx++) {
    const p = passEntries[idx];
    const noCmd = noCmds[idx];
    const shareChars = passCharShares[idx] ?? 0;
    const shareBytes = passByteShares[idx] ?? 0;
    let shrunk = noCmd;
    if (noCmd.length > shareChars || Buffer.byteLength(noCmd, "utf8") > shareBytes) {
      const hdrBytes = Buffer.byteLength(p.compactHeader, "utf8");
      const bodyCharsAvail = shareChars - p.compactHeader.length - 2;
      const bodyBytesAvail = shareBytes - hdrBytes - 2;
      if (bodyCharsAvail >= 8 && bodyBytesAvail >= 8) {
        const trimmedBody = sliceUtf8Bytes(
          sliceSafeChars(p.body, bodyCharsAvail - 3),
          bodyBytesAvail - 3
        );
        shrunk = trimmedBody.length > 0 ? `${p.compactHeader}: ${trimmedBody}...` : p.compactHeader;
      } else if (p.compactHeader.length <= shareChars && hdrBytes <= shareBytes) {
        shrunk = p.compactHeader;
      } else {
        shrunk = sliceUtf8Bytes(
          sliceSafeChars(p.compactHeader, shareChars),
          shareBytes
        );
      }
    }
    if (shrunk !== p.fullBlock) truncated = true;
    blocks[p.index] = shrunk;
    passChars += shrunk.length;
    passBytes += Buffer.byteLength(shrunk, "utf8");
  }
  return { passChars, passBytes, truncated };
}
async function runChecks(input, budgetMs = MCP_CALL_BUDGET_SEC * 1e3, testHooks) {
  const parsedCommands = parseMaybeJsonArray(input?.commands);
  if (!parsedCommands.ok) {
    if (parsedCommands.kind === "corrupted_literal" || parsedCommands.kind === "wrong_type" && (typeof input?.commands === "boolean" || input?.commands === null)) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "run_checks",
          items: [
            {
              label: "commands",
              value: parsedCommands.kind === "corrupted_literal" ? parsedCommands.value : input.commands,
              expected: "an array of command specs"
            }
          ],
          fallbackAdvice: "immediately fall back to a single compound run_command call."
        }),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks
      ),
      isError: true
    };
  }
  const rawCommands = parsedCommands.value;
  if (rawCommands.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks
      ),
      isError: true
    };
  }
  if (rawCommands.length > 12) {
    return {
      text: "Error: 'commands' supports at most 12 commands per call.",
      isError: true
    };
  }
  const corruptedCommands = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    if (typeof raw !== "string" && !isPlainObject(raw)) {
      corruptedCommands.push({
        label: `commands[${i}]`,
        value: raw,
        expected: "a command string or object ({ name?, command, cwd?, timeoutSec? })"
      });
    }
  }
  if (corruptedCommands.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "run_checks",
        items: corruptedCommands,
        fallbackAdvice: "immediately fall back to a single compound run_command call."
      }),
      isError: true
    };
  }
  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs7.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }
  const concurrency = clampInt2(input.concurrency, 1, 8, 4);
  const parsedDefaultTimeout = parseTimeoutSec(input.timeoutSec);
  const defaultTimeoutSec = parsedDefaultTimeout.clampedSec ?? DEFAULT_RUN_CHECKS_TIMEOUT_SEC;
  const fallbackDefaultTimeoutMs = testHooks?.defaultTimeoutMs !== void 0 && Number.isFinite(testHooks.defaultTimeoutMs) && testHooks.defaultTimeoutMs > 0 ? Math.trunc(testHooks.defaultTimeoutMs) : defaultTimeoutSec * 1e3;
  const outputMode = input.outputMode === "full" ? "full" : "compact";
  const maxChars = clampInt2(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8e3);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const parsedDefaultShell = parseShellPreference(input.shell, "shell");
  if (!parsedDefaultShell.ok) {
    return { text: parsedDefaultShell.error, isError: true };
  }
  const defaultShell = parsedDefaultShell.value;
  const parsedEntries = [];
  const uniqueCmdCwds = /* @__PURE__ */ new Set();
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    const spec = typeof raw === "string" ? { command: raw } : raw;
    if (!spec || typeof spec.command !== "string" || !spec.command.trim()) {
      parsedEntries.push({
        index: i,
        name: "",
        command: "",
        trimmedSpecCwd: "",
        cmdCwd: baseCwd,
        timeoutMs: 0,
        explicitTimeout: false,
        syncError: withValidationExample(
          `Error: commands[${i}] must contain a non-empty 'command' string.`,
          TOOL_VALIDATION_EXAMPLES.run_checks
        )
      });
      break;
    }
    if (spec.cwd !== void 0 && spec.cwd !== null && typeof spec.cwd !== "string") {
      parsedEntries.push({
        index: i,
        name: "",
        command: "",
        trimmedSpecCwd: "",
        cmdCwd: baseCwd,
        timeoutMs: 0,
        explicitTimeout: false,
        syncError: `Error: commands[${i}].cwd must be a string path.`
      });
      break;
    }
    const parsedSpecShell = parseShellPreference(spec.shell, `commands[${i}].shell`);
    if (!parsedSpecShell.ok) {
      parsedEntries.push({
        index: i,
        name: "",
        command: "",
        trimmedSpecCwd: "",
        cmdCwd: baseCwd,
        timeoutMs: 0,
        explicitTimeout: false,
        syncError: parsedSpecShell.error
      });
      break;
    }
    const trimmedSpecCwd = spec.cwd?.trim() || "";
    const cmdCwd = trimmedSpecCwd ? resolvePath(trimmedSpecCwd, baseCwd) : baseCwd;
    if (trimmedSpecCwd && cmdCwd !== baseCwd) {
      uniqueCmdCwds.add(cmdCwd);
    }
    const parsedSpecTimeout = parseTimeoutSec(spec.timeoutSec);
    const explicitTimeout = parsedSpecTimeout.provided || parsedDefaultTimeout.provided;
    const timeoutMs = parsedSpecTimeout.provided ? parsedSpecTimeout.clampedSec * 1e3 : parsedDefaultTimeout.provided ? parsedDefaultTimeout.clampedSec * 1e3 : fallbackDefaultTimeoutMs;
    parsedEntries.push({
      index: i,
      name: spec.name?.trim() || `check-${i + 1}`,
      command: spec.command.trim(),
      trimmedSpecCwd,
      cmdCwd,
      timeoutMs,
      explicitTimeout,
      shell: parsedSpecShell.value ?? defaultShell
    });
  }
  const cwdStatErrors = /* @__PURE__ */ new Map();
  if (uniqueCmdCwds.size > 0) {
    await Promise.all(
      [...uniqueCmdCwds].map(async (dir) => {
        try {
          const st = await fs7.stat(dir);
          if (!st.isDirectory()) {
            cwdStatErrors.set(dir, "not_dir");
          }
        } catch {
          cwdStatErrors.set(dir, "missing");
        }
      })
    );
  }
  const normalized = [];
  for (const entry of parsedEntries) {
    if (entry.syncError) {
      return { text: entry.syncError, isError: true };
    }
    if (entry.trimmedSpecCwd) {
      const cwdErr = cwdStatErrors.get(entry.cmdCwd);
      if (cwdErr === "not_dir") {
        return {
          text: `Error: commands[${entry.index}].cwd is not a directory: ${entry.cmdCwd}`,
          isError: true
        };
      }
      if (cwdErr === "missing") {
        return {
          text: `Error: commands[${entry.index}].cwd does not exist: ${entry.cmdCwd}`,
          isError: true
        };
      }
    }
    normalized.push({
      index: entry.index,
      name: entry.name,
      command: entry.command,
      cwd: entry.cmdCwd,
      timeoutMs: entry.timeoutMs,
      explicitTimeout: entry.explicitTimeout,
      shell: entry.shell
    });
  }
  const safeBudgetMs = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.max(100, Math.trunc(budgetMs)) : MCP_CALL_BUDGET_SEC * 1e3;
  const wallStart = performance.now();
  const deadline = wallStart + safeBudgetMs;
  const outcomes = await mapWithConcurrency2(
    normalized,
    concurrency,
    async (spec) => {
      const remainingMs = deadline - performance.now();
      if (remainingMs < 100) {
        return { spec, result: null, passed: false, budgetCapped: true };
      }
      const budgetCapped = remainingMs < spec.timeoutMs;
      const result = await runShellCommandAsync(spec.command, {
        cwd: spec.cwd,
        timeoutMs: Math.min(spec.timeoutMs, remainingMs),
        shell: spec.shell
      });
      const passed = !result.error && !result.timedOut && result.exitCode === 0;
      return { spec, result, passed, budgetCapped };
    }
  );
  const wallMs = Math.round(performance.now() - wallStart);
  const passedCount = outcomes.filter((o) => o.passed).length;
  const notRunCount = outcomes.filter((o) => !o.result).length;
  const failedCount = outcomes.length - passedCount - notRunCount;
  const counts = [`${passedCount}/${outcomes.length} passed`];
  if (failedCount > 0) counts.push(`${failedCount} failed`);
  if (notRunCount > 0) {
    counts.push(
      `${notRunCount} not run (call time budget of ${Math.round(safeBudgetMs / 1e3)}s used up; run them in another call)`
    );
  }
  const summaryHeader = `Checks: ${counts.join(", ")} (wall: ${wallMs}ms)`;
  const separator = "\n\n";
  const MAX_ECHOED_CMD_CHARS = 200;
  const MAX_ECHOED_CMD_BYTES = 200;
  const capCmdDisplay = (cmd, maxCmdChars, maxCmdBytes) => {
    if (cmd.length <= maxCmdChars && Buffer.byteLength(cmd, "utf8") <= maxCmdBytes) {
      return cmd;
    }
    const charCap = Math.max(8, maxCmdChars - 3);
    const byteCap = Math.max(8, maxCmdBytes - 3);
    return `${sliceUtf8Bytes(sliceSafeChars(cmd, charCap), byteCap)}...`;
  };
  const formatEchoedCommand = (cmd, maxCmdChars = MAX_ECHOED_CMD_CHARS, maxCmdBytes = MAX_ECHOED_CMD_BYTES) => {
    const singleLine = cmd.replace(/\s*\r?\n\s*/g, " ").trim();
    return capCmdDisplay(singleLine, maxCmdChars, maxCmdBytes);
  };
  const formatNotRunBlock = (spec, availChars) => {
    const baseHeader = `## [NOT RUN] ${spec.name}`;
    const notRunBudgetTotal = failedCount > 0 ? Math.min(availChars, Math.floor(availChars * 0.35)) : availChars;
    const perNotRunShare = Math.floor(
      notRunBudgetTotal / Math.max(1, notRunCount)
    );
    const cmdRoom = perNotRunShare - baseHeader.length - 3;
    if (cmdRoom < 16) {
      return baseHeader.length <= perNotRunShare || perNotRunShare < 16 ? baseHeader : `${sliceSafeChars(baseHeader, perNotRunShare - 3)}...`;
    }
    const perNotRunCap = Math.min(180, cmdRoom);
    const shortCmd = formatEchoedCommand(spec.command, perNotRunCap, perNotRunCap);
    return `${baseHeader}
$ ${shortCmd}`;
  };
  const formatCmdHeaderPrefix = (headerLine, cmd, blockCharShare, blockByteShare) => {
    const previewCmd = formatEchoedCommand(cmd);
    const fullPrefix = `${headerLine}
$ ${previewCmd}
`;
    const headerLineBytes = Buffer.byteLength(headerLine, "utf8");
    const fullPrefixBytes = Buffer.byteLength(fullPrefix, "utf8");
    const maxPrefixChars = Math.max(
      headerLine.length + 24,
      Math.floor(blockCharShare * 0.35)
    );
    const maxPrefixBytes = Math.max(
      headerLineBytes + 24,
      Math.floor(blockByteShare * 0.35)
    );
    if (fullPrefix.length <= maxPrefixChars && fullPrefixBytes <= maxPrefixBytes) {
      return fullPrefix;
    }
    const remChars = blockCharShare - headerLine.length - 1;
    const remBytes = blockByteShare - headerLineBytes - 1;
    if (remChars < 48 || remBytes < 48) {
      return `${headerLine}
`;
    }
    const maxCmdChars = Math.min(
      MAX_ECHOED_CMD_CHARS,
      Math.max(20, maxPrefixChars - headerLine.length - 4)
    );
    const maxCmdBytes = Math.min(
      MAX_ECHOED_CMD_BYTES,
      Math.max(20, maxPrefixBytes - headerLineBytes - 4)
    );
    const displayCmd = formatEchoedCommand(cmd, maxCmdChars, maxCmdBytes);
    return `${headerLine}
$ ${displayCmd}
`;
  };
  const fullModeTip = '\nTip: omit outputMode (defaults to "compact") for pass/fail checks to preserve failure logs.';
  const fullModeTipBytes = Buffer.byteLength(fullModeTip, "utf8");
  const timeoutTip = buildTimeoutTip(outcomes, safeBudgetMs);
  const timeoutTipBytes = Buffer.byteLength(timeoutTip, "utf8");
  const normalizedCombined = new Array(outcomes.length);
  const fullPreparedEntries = outputMode === "full" ? outcomes.map(({ spec, result, passed }, idx) => {
    if (!result) {
      return { notRun: true, spec };
    }
    const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : passed ? "PASS" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge}] ${spec.name} (${result.durationMs}ms)`;
    const fullPrefix = `${headerLine}
$ ${formatEchoedCommand(spec.command)}
`;
    const combined = result.error ? "" : [
      normalizeTerminalOutput(result.stdout),
      normalizeTerminalOutput(result.stderr)
    ].filter(Boolean).join("\n");
    normalizedCombined[idx] = combined;
    const rawBody = result.error ? `spawn error: ${result.error}` : combined || "(no output)";
    const fullBlock = `${fullPrefix}${rawBody}`;
    return {
      notRun: false,
      spec,
      headerLine,
      fullPrefix,
      rawBody,
      fullBlock,
      charSize: fullBlock.length,
      byteSize: Buffer.byteLength(fullBlock, "utf8")
    };
  }) : null;
  const hasPassingOutputInFullMode = outputMode === "full" && fullPreparedEntries !== null && fullPreparedEntries.some(
    (entry, idx) => Boolean(outcomes[idx]?.passed) && !entry.notRun && entry.rawBody !== "(no output)"
  );
  let compactPassPrepared = null;
  let compactFailPrepared = null;
  if (outputMode !== "full") {
    compactPassPrepared = [];
    compactFailPrepared = [];
    for (let i = 0; i < outcomes.length; i++) {
      const { spec, result, passed } = outcomes[i];
      if (!result) continue;
      if (passed) {
        const prepared2 = prepareCompactCommandOutput({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          error: result.error
        });
        normalizedCombined[i] = prepared2.normalizedCombined;
        const meta = renderPreparedCompactCommandOutput(prepared2, 300);
        const compactHeader = `- [PASS ${result.durationMs}ms] ${spec.name}`;
        const fullBlock = `${compactHeader} (\`${spec.command}\`): ${meta.text}`;
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body: meta.text,
          fullBlock
        });
        continue;
      }
      const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
      const badgeLine = `## [${badge} ${result.durationMs}ms] ${spec.name}`;
      const header = `${badgeLine}
$ ${formatEchoedCommand(spec.command)}
`;
      const prepared = prepareCompactCommandOutput({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        error: result.error
      });
      normalizedCombined[i] = prepared.normalizedCombined;
      const pass1Ceiling = Math.max(maxChars, prepared.bodyText.length + 256);
      const pass1Meta = renderPreparedCompactCommandOutput(prepared, pass1Ceiling);
      compactFailPrepared.push({
        index: i,
        spec,
        badgeLine,
        header,
        prepared,
        pass1Body: pass1Meta.text,
        pass1Block: `${header}${pass1Meta.text}`,
        pass1Truncated: pass1Meta.truncated
      });
    }
  }
  const renderOutput = (targetMaxChars, targetMaxBytes) => {
    const bodyBudget = Math.max(0, targetMaxChars - summaryHeader.length - separator.length);
    const bodyByteBudget = Math.max(
      0,
      targetMaxBytes - Buffer.byteLength(summaryHeader, "utf8") - Buffer.byteLength(separator, "utf8")
    );
    const totalSepChars = separator.length * Math.max(0, outcomes.length - 1);
    const totalSepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, outcomes.length - 1);
    const availChars = Math.max(0, bodyBudget - totalSepChars);
    const availBytes = Math.max(0, bodyByteBudget - totalSepBytes);
    let truncated = false;
    let fullModeTruncated = false;
    let blocks;
    if (outputMode === "full" && fullPreparedEntries) {
      const rawEntries = fullPreparedEntries.map((entry) => {
        if (entry.notRun) {
          const block = formatNotRunBlock(entry.spec, availChars);
          return {
            notRun: true,
            block,
            charSize: block.length,
            byteSize: Buffer.byteLength(block, "utf8")
          };
        }
        return entry;
      });
      const totalRawFullChars = rawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const totalRawFullBytes = rawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const willTruncateFull = totalRawFullChars > availChars || totalRawFullBytes > availBytes;
      const canReserveTimeoutTip = timeoutTip.length > 0 && bodyBudget >= 400 + timeoutTip.length && bodyByteBudget >= 400 + timeoutTipBytes;
      const canReserveFullTip = willTruncateFull && hasPassingOutputInFullMode && bodyBudget >= 400 + fullModeTip.length + (canReserveTimeoutTip ? timeoutTip.length : 0) && bodyByteBudget >= 400 + fullModeTipBytes + (canReserveTimeoutTip ? timeoutTipBytes : 0);
      const reserveTipChars = (canReserveFullTip ? fullModeTip.length : 0) + (canReserveTimeoutTip ? timeoutTip.length : 0);
      const reserveTipBytes = (canReserveFullTip ? fullModeTipBytes : 0) + (canReserveTimeoutTip ? timeoutTipBytes : 0);
      const fullCharBudgets = computeWaterFillBudgets(
        rawEntries.map((e) => e.charSize),
        Math.max(0, availChars - reserveTipChars)
      );
      const fullByteBudgets = computeWaterFillBudgets(
        rawEntries.map((e) => e.byteSize),
        Math.max(0, availBytes - reserveTipBytes)
      );
      blocks = rawEntries.map((entry, idx) => {
        if (entry.notRun) return entry.block;
        const charShare = fullCharBudgets[idx] ?? 0;
        const byteShare = fullByteBudgets[idx] ?? 0;
        if (entry.charSize <= charShare && entry.byteSize <= byteShare) {
          return entry.fullBlock;
        }
        truncated = true;
        fullModeTruncated = true;
        const prefix = formatCmdHeaderPrefix(
          entry.headerLine,
          entry.spec.command,
          charShare,
          byteShare
        );
        const allowedChars = Math.max(0, charShare - prefix.length);
        const allowedBytes = Math.max(
          0,
          byteShare - Buffer.byteLength(prefix, "utf8")
        );
        let body = entry.rawBody;
        if (Buffer.byteLength(body, "utf8") > allowedBytes) {
          body = truncateHeadTailWithByteNotice(body, allowedBytes);
        }
        if (body.length > allowedChars) {
          body = truncateHeadTailWithNotice(body, allowedChars);
        }
        return `${prefix}${body}`;
      });
    } else {
      blocks = new Array(outcomes.length);
      const passEntries = compactPassPrepared ?? [];
      const failEntries = compactFailPrepared ?? [];
      let notRunChars = 0;
      let notRunBytes = 0;
      let passChars = 0;
      let passBytes = 0;
      for (let i = 0; i < outcomes.length; i++) {
        const { spec, result } = outcomes[i];
        if (!result) {
          const block = formatNotRunBlock(spec, availChars);
          blocks[i] = block;
          notRunChars += block.length;
          notRunBytes += Buffer.byteLength(block, "utf8");
        }
      }
      for (const p of passEntries) {
        blocks[p.index] = p.fullBlock;
        passChars += p.fullBlock.length;
        passBytes += Buffer.byteLength(p.fullBlock, "utf8");
      }
      const availAfterNotRunChars = Math.max(0, availChars - notRunChars);
      const availAfterNotRunBytes = Math.max(0, availBytes - notRunBytes);
      if (failEntries.length > 0) {
        const rawFailPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const rawFailPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);
        if (passEntries.length > 0) {
          const totalFailDemandChars = failEntries.reduce(
            (sum, f) => sum + f.pass1Block.length,
            0
          );
          const totalFailDemandBytes = failEntries.reduce(
            (sum, f) => sum + Buffer.byteLength(f.pass1Block, "utf8"),
            0
          );
          const maxFailCeilingChars = Math.floor(availAfterNotRunChars * 0.85);
          const maxFailCeilingBytes = Math.floor(availAfterNotRunBytes * 0.85);
          const failFloorChars = Math.min(
            maxFailCeilingChars,
            Math.max(
              failEntries.reduce(
                (sum, f) => sum + Math.min(f.header.length, 120) + Math.min(f.pass1Body.length, 160),
                0
              ),
              Math.floor(availAfterNotRunChars * 0.6)
            )
          );
          const failFloorBytes = Math.min(
            maxFailCeilingBytes,
            Math.max(
              failEntries.reduce(
                (sum, f) => sum + Math.min(Buffer.byteLength(f.header, "utf8"), 120) + Math.min(Buffer.byteLength(f.pass1Body, "utf8"), 160),
                0
              ),
              Math.floor(availAfterNotRunBytes * 0.6)
            )
          );
          const desiredFailChars = Math.min(totalFailDemandChars, failFloorChars);
          const desiredFailBytes = Math.min(totalFailDemandBytes, failFloorBytes);
          if (rawFailPoolChars < desiredFailChars || rawFailPoolBytes < desiredFailBytes) {
            const passPoolChars = Math.max(
              0,
              availAfterNotRunChars - Math.max(rawFailPoolChars, desiredFailChars)
            );
            const passPoolBytes = Math.max(
              0,
              availAfterNotRunBytes - Math.max(rawFailPoolBytes, desiredFailBytes)
            );
            const passShrink = shrinkPassBlocks(
              passEntries,
              passPoolChars,
              passPoolBytes,
              blocks
            );
            passChars = passShrink.passChars;
            passBytes = passShrink.passBytes;
            if (passShrink.truncated) truncated = true;
          }
        }
        const failPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const failPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);
        const charBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => entry.pass1Block.length),
          failPoolChars
        );
        const byteBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => Buffer.byteLength(entry.pass1Block, "utf8")),
          failPoolBytes
        );
        for (let j = 0; j < failEntries.length; j++) {
          const entry = failEntries[j];
          if (entry.pass1Truncated) truncated = true;
          const blockCharBudget = charBlockBudgets[j] ?? 0;
          const blockByteBudget = byteBlockBudgets[j] ?? 0;
          const pass1BodyBytes = Buffer.byteLength(entry.pass1Body, "utf8");
          const effectiveHeader = formatCmdHeaderPrefix(
            entry.badgeLine,
            entry.spec.command,
            blockCharBudget,
            blockByteBudget
          );
          const headerChars = effectiveHeader.length;
          const headerBytes = Buffer.byteLength(effectiveHeader, "utf8");
          const allowedBodyChars = Math.max(0, blockCharBudget - headerChars);
          const allowedBodyBytes = Math.max(0, blockByteBudget - headerBytes);
          if (entry.pass1Body.length <= allowedBodyChars && pass1BodyBytes <= allowedBodyBytes) {
            blocks[entry.index] = `${effectiveHeader}${entry.pass1Body}`;
            continue;
          }
          truncated = true;
          const bytesPerChar = pass1BodyBytes / Math.max(1, entry.pass1Body.length);
          let targetChars = Math.min(
            allowedBodyChars,
            Math.floor(allowedBodyBytes / Math.max(1, bytesPerChar))
          );
          let compactedBody = targetChars > 0 ? renderPreparedCompactCommandOutput(entry.prepared, targetChars).text : "";
          for (let iter = 0; iter < 4 && targetChars > 1; iter++) {
            const curBytes = Buffer.byteLength(compactedBody, "utf8");
            if (curBytes <= allowedBodyBytes) break;
            const basisChars = Math.min(targetChars, compactedBody.length);
            if (basisChars <= 1) {
              targetChars = 1;
              compactedBody = renderPreparedCompactCommandOutput(entry.prepared, 1).text;
              break;
            }
            targetChars = Math.max(
              1,
              Math.min(
                basisChars - 1,
                Math.floor(basisChars * (allowedBodyBytes / curBytes) * 0.98)
              )
            );
            compactedBody = renderPreparedCompactCommandOutput(
              entry.prepared,
              targetChars
            ).text;
          }
          if (Buffer.byteLength(compactedBody, "utf8") > allowedBodyBytes) {
            compactedBody = truncateHeadTailWithByteNotice(
              compactedBody,
              allowedBodyBytes
            );
          }
          if (compactedBody.length > allowedBodyChars) {
            compactedBody = truncateHeadTailWithNotice(
              compactedBody,
              allowedBodyChars
            );
          }
          blocks[entry.index] = `${effectiveHeader}${compactedBody}`;
        }
      } else if (passEntries.length > 0 && (passChars > availAfterNotRunChars || passBytes > availAfterNotRunBytes)) {
        const passShrink = shrinkPassBlocks(
          passEntries,
          availAfterNotRunChars,
          availAfterNotRunBytes,
          blocks
        );
        passChars = passShrink.passChars;
        passBytes = passShrink.passBytes;
        if (passShrink.truncated) truncated = true;
      }
    }
    const appendTimeoutTip = timeoutTip.length > 0 && bodyBudget >= 400 + timeoutTip.length && bodyByteBudget >= 400 + timeoutTipBytes;
    const appendFullTip = outputMode === "full" && fullModeTruncated && hasPassingOutputInFullMode && bodyBudget >= 400 + fullModeTip.length + (appendTimeoutTip ? timeoutTip.length : 0) && bodyByteBudget >= 400 + fullModeTipBytes + (appendTimeoutTip ? timeoutTipBytes : 0);
    const activeTip = `${appendFullTip ? fullModeTip : ""}${appendTimeoutTip ? timeoutTip : ""}`;
    const activeTipBytes = (appendFullTip ? fullModeTipBytes : 0) + (appendTimeoutTip ? timeoutTipBytes : 0);
    const nonEmptyBlocks = blocks.filter((b) => b.length > 0);
    const rawJoined = nonEmptyBlocks.join(separator);
    const fittedBlocks = fitSectionsToByteBudget(
      nonEmptyBlocks,
      activeTip ? Math.max(0, bodyBudget - activeTip.length) : bodyBudget,
      activeTip ? Math.max(0, bodyByteBudget - activeTipBytes) : bodyByteBudget,
      separator,
      "head-tail"
    );
    if (fittedBlocks !== rawJoined) truncated = true;
    let assembled = `${summaryHeader}${separator}${fittedBlocks}`;
    if (activeTip && assembled.length + activeTip.length <= targetMaxChars && Buffer.byteLength(assembled, "utf8") + activeTipBytes <= targetMaxBytes) {
      assembled = `${assembled}${activeTip}`;
    }
    let text = truncateWithNotice(assembled, targetMaxChars);
    if (text !== assembled) truncated = true;
    const byteCapped = truncateWithByteNotice(text, targetMaxBytes);
    if (byteCapped !== text) truncated = true;
    text = byteCapped;
    if (text.length > targetMaxChars) {
      const charClamped = truncateWithNotice(text, targetMaxChars);
      if (charClamped !== text) truncated = true;
      text = charClamped;
    }
    if (Buffer.byteLength(text, "utf8") > targetMaxBytes) {
      const hardByteClamped = sliceUtf8Bytes(text, targetMaxBytes);
      if (hardByteClamped !== text) truncated = true;
      text = hardByteClamped;
    }
    return { text, truncated, bodyBudget, bodyByteBudget };
  };
  const initial = renderOutput(maxChars, maxBytes);
  if (initial.truncated) {
    const spillContent = buildRunChecksSpillContent(
      summaryHeader,
      outcomes,
      normalizedCombined
    );
    const reservation = reserveSpill({
      tool: "run_checks",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: initial.bodyBudget,
      availableBodyBytes: initial.bodyByteBudget
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reduced = renderOutput(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes
        );
        const withFooter = `${reduced.text}${footer}`;
        if (withFooter.length <= maxChars && Buffer.byteLength(withFooter, "utf8") <= maxBytes) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }
  return { text: initial.text, isError: false };
}
function buildRunChecksSpillContent(summaryHeader, outcomes, normalizedCombined) {
  const sections = [summaryHeader];
  for (let i = 0; i < outcomes.length; i++) {
    const { spec, result, passed } = outcomes[i];
    if (!result) {
      sections.push(`## [NOT RUN] ${spec.name}
$ ${spec.command}`);
      continue;
    }
    const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : passed ? "PASS" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge} ${result.durationMs}ms] ${spec.name}
$ ${spec.command}`;
    if (result.error) {
      sections.push(`${headerLine}
spawn error: ${result.error}`);
      continue;
    }
    const combined = normalizedCombined?.[i] ?? [
      normalizeTerminalOutput(result.stdout),
      normalizeTerminalOutput(result.stderr)
    ].filter(Boolean).join("\n");
    const body = result.timedOut ? combined ? `TIMED OUT
${combined}` : "TIMED OUT (no output)" : combined || "(no output)";
    sections.push(`${headerLine}
${body}`);
  }
  return `${sections.join("\n\n")}
`;
}
function parseTimeoutSec(val) {
  if (typeof val !== "number" && typeof val !== "string") return { provided: false };
  if (typeof val === "string" && val.trim() === "") return { provided: false };
  const num = Number(val);
  if (!Number.isFinite(num)) return { provided: false };
  return {
    provided: true,
    clampedSec: Math.max(1, Math.min(MCP_CALL_BUDGET_SEC, Math.trunc(num)))
  };
}
function buildTimeoutTip(outcomes, safeBudgetMs) {
  const timedOut = outcomes.filter((o) => o.result?.timedOut);
  if (timedOut.length === 0) return "";
  const hitDefault = timedOut.some((o) => !o.spec.explicitTimeout && !o.budgetCapped);
  const hitSharedBudget = timedOut.some((o) => o.budgetCapped);
  const hitExplicitLong = timedOut.some(
    (o) => o.spec.explicitTimeout && !o.budgetCapped && o.spec.timeoutMs >= 6e4
  );
  const budgetSec = Math.round(safeBudgetMs / 1e3);
  if (hitDefault && hitSharedBudget) {
    return `
Tip: timed-out command(s) hit default ${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s timeoutSec or shared ${budgetSec}s MCP call budget; set timeoutSec (up to ${MCP_CALL_BUDGET_SEC}s) or defer >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s builds/suites to run_command. For >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s commands/renders/full test suites, run via run_command (NotificationTimeoutSeconds / IsDaemon: true) instead of run_checks (hard ${MCP_CALL_BUDGET_SEC}s MCP budget), or split into targeted/filtered commands.`;
  }
  if (hitDefault) {
    return `
Tip: command hit default ${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s timeoutSec; set timeoutSec (up to ${MCP_CALL_BUDGET_SEC}s shared MCP call budget) or defer >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s builds/suites to run_command. For >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s commands/renders/full test suites, run via run_command (NotificationTimeoutSeconds / IsDaemon: true), or pass explicit timeoutSec (up to ${MCP_CALL_BUDGET_SEC}) / split into targeted/filtered commands if slightly over ${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s.`;
  }
  if (hitSharedBudget) {
    return `
Tip: command hit remaining shared ${budgetSec}s MCP call budget; run fewer slow commands per call or defer slow builds/suites to run_command. For >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s commands/renders/full test suites, run via run_command (NotificationTimeoutSeconds / IsDaemon: true) instead of run_checks (hard ${MCP_CALL_BUDGET_SEC}s MCP budget), or pass explicit timeoutSec (up to ${MCP_CALL_BUDGET_SEC}) / split into targeted/filtered commands.`;
  }
  if (hitExplicitLong) {
    const canRaiseTimeout = timedOut.some(
      (o) => o.spec.explicitTimeout && !o.budgetCapped && o.spec.timeoutMs >= 6e4 && o.spec.timeoutMs < MCP_CALL_BUDGET_SEC * 1e3
    );
    const retryOption = canRaiseTimeout ? `or pass explicit timeoutSec (up to ${MCP_CALL_BUDGET_SEC}) / split into targeted/filtered commands if slightly over ${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s` : `or split into targeted/filtered commands`;
    return `
Tip: command hit timeoutSec (run_checks shares a hard ${MCP_CALL_BUDGET_SEC}s MCP call budget); for >${DEFAULT_RUN_CHECKS_TIMEOUT_SEC}s commands/renders/full test suites, run via run_command (NotificationTimeoutSeconds / IsDaemon: true) instead, ${retryOption}.`;
  }
  return "";
}
function clampInt2(val, min, max, fallback) {
  if (typeof val !== "number" && typeof val !== "string") return fallback;
  if (typeof val === "string" && val.trim() === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
var DEFAULT_RUN_CHECKS_TIMEOUT_SEC, VALID_SHELL_PREFERENCES;
var init_run_checks = __esm({
  "src/tools/run-checks.ts"() {
    "use strict";
    init_arg_validation();
    init_exec_utils();
    init_fs_utils();
    init_output_filter();
    init_spill();
    DEFAULT_RUN_CHECKS_TIMEOUT_SEC = 120;
    VALID_SHELL_PREFERENCES = /* @__PURE__ */ new Set(["auto", "powershell", "pwsh", "cmd"]);
  }
});

// src/cli-runner.ts
var cli_runner_exports = {};
__export(cli_runner_exports, {
  formatCliUsage: () => formatCliUsage,
  parseBatchSearchCliArgs: () => parseBatchSearchCliArgs,
  resolveCliToolAlias: () => resolveCliToolAlias,
  runAgyFastCli: () => runAgyFastCli,
  shouldCliExitNonZero: () => shouldCliExitNonZero
});
import { promises as fs10 } from "node:fs";
function resolveCliToolAlias(name) {
  if (!name) return null;
  return TOOL_ALIASES[name.trim().toLowerCase()] ?? null;
}
function formatCliUsage() {
  return [
    "agy-fast direct CLI mode (for Swarm workers, scripts, and non-MCP environments)",
    "",
    "Usage:",
    "  node <plugin>/dist/mcp-server.mjs --cli <command> [options] [args...]",
    "",
    "Commands (aliases):",
    "  outline | quick_outline <file...> [--cwd <dir>] [--max-chars <N>]",
    "  slice   | read_slices   <path:start-end,...> [--outline <file>] [--cwd <dir>] (positional path:s-e, not --lineRanges)",
    "  search  | batch_search  [--text <p>] [--regex <p>] [--glob <p>] [--fuzzy <p>] [--git <cmd>]",
    "                          [--pattern|--query <p>] [--type text|regex|glob|fuzzy|git]",
    "                          [--path <dir>] [--file-type <t>] [--glob-filter <g>] [--exclude <g>]",
    "                          [--output-mode content|files_with_matches|count] [--sort-by path|mtime]",
    "                          [--context <0..10>] [--max-results <N>] [--max-depth <N>] [-i|--ignore-case] [--multiline] [--no-ignore] [--include-dirs] [--only-dirs]",
    "                          (modifiers before a query scope only to that query; trailing modifiers apply to all)",
    "  check   | run_checks    <cmd...> [--compact|--full] [--concurrency <N>] [--timeout <sec>] [--shell auto|powershell|pwsh|cmd] (defaults to --compact)",
    "  edit    | apply_edits   [--best-effort] [--dry-run] [--diff] [--verify <cmd>] --from-file <edits.json> | --json '<json>' | --stdin",
    "",
    "JSON input (works for every command using the exact MCP tool schema):",
    "  --json '<json>'         Pass tool arguments JSON object (or shorthand array) inline",
    "  --file|--from-file <p>  Read tool arguments JSON from a UTF-8 file",
    "  --stdin                 Read tool arguments JSON from stdin (or pipe/heredoc with no positional args)",
    "  --cwd <dir>             Override working directory (defaults to shell CWD)",
    "  --max-chars <N>         Override output character cap (hard UTF-8 ceiling <= 8800 bytes)"
  ].join("\n");
}
function parseIntFlag(flag, raw) {
  if (raw === void 0 || !/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Expected integer value after ${flag}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer value after ${flag}: ${raw}`);
  }
  return n;
}
async function readStdinText(stream, explicitStdin) {
  if (!explicitStdin && stream.isTTY) {
    return "";
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let firstByteTimer;
    const cleanup = () => {
      if (firstByteTimer !== void 0) {
        clearTimeout(firstByteTimer);
        firstByteTimer = void 0;
      }
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };
    const finish = (text) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(text);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof stream.pause === "function") {
        stream.pause();
      }
      const maybeUnref = stream.unref;
      if (typeof maybeUnref === "function") {
        maybeUnref.call(stream);
      }
      reject(err);
    };
    const onData = (chunk) => {
      if (firstByteTimer !== void 0) {
        clearTimeout(firstByteTimer);
        firstByteTimer = void 0;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_CLI_STDIN_BYTES) {
        fail(new Error(`stdin payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err) => {
      fail(err);
    };
    if (!explicitStdin) {
      firstByteTimer = setTimeout(() => {
        if (totalBytes === 0) {
          if (typeof stream.pause === "function") {
            stream.pause();
          }
          finish("");
        }
      }, IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS);
    }
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    if (typeof stream.resume === "function") {
      stream.resume();
    }
  });
}
function parseJsonPayload(rawText, tool) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON input for '${tool}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (Array.isArray(parsed)) {
    if (tool === "batch_search") return { queries: parsed };
    if (tool === "apply_edits") return { edits: parsed };
    if (tool === "quick_outline") return { paths: parsed };
    if (tool === "read_slices") {
      if (parsed.every((item) => typeof item === "string")) {
        return { lineRanges: parsed };
      }
      return { slices: parsed };
    }
    if (tool === "run_checks") {
      return {
        commands: parsed.map(
          (item) => typeof item === "string" ? { command: item } : item
        )
      };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { ...parsed };
  }
  throw new Error(`JSON input for '${tool}' must be an object (or shorthand array).`);
}
function applySearchModifiers(q, mods) {
  const existingExclude = q.exclude;
  const result = {
    ...q,
    ...mods.path !== void 0 && q.path === void 0 ? { path: mods.path } : {},
    ...mods.fileType !== void 0 && q.fileType === void 0 ? { fileType: mods.fileType } : {},
    ...mods.glob !== void 0 && q.glob === void 0 ? { glob: mods.glob } : {},
    ...mods.exclude !== void 0 && existingExclude === void 0 ? { exclude: [...mods.exclude] } : {},
    ...mods.outputMode !== void 0 && q.outputMode === void 0 ? { outputMode: mods.outputMode } : {},
    ...mods.sortBy !== void 0 && q.sortBy === void 0 ? { sortBy: mods.sortBy } : {},
    ...mods.contextLines !== void 0 && q.contextLines === void 0 ? { contextLines: mods.contextLines } : {},
    ...mods.maxResults !== void 0 && q.maxResults === void 0 ? { maxResults: mods.maxResults } : {},
    ...mods.maxDepth !== void 0 && q.maxDepth === void 0 ? { maxDepth: mods.maxDepth } : {},
    ...mods.caseSensitive !== void 0 && q.caseSensitive === void 0 ? { caseSensitive: mods.caseSensitive } : {},
    ...mods.multiline !== void 0 && q.multiline === void 0 ? { multiline: mods.multiline } : {},
    ...mods.noIgnore !== void 0 && q.noIgnore === void 0 ? { noIgnore: mods.noIgnore } : {},
    ...mods.includeDirs !== void 0 && q.includeDirs === void 0 ? { includeDirs: mods.includeDirs } : {},
    ...mods.onlyDirs !== void 0 && q.onlyDirs === void 0 ? { onlyDirs: mods.onlyDirs } : {}
  };
  return result;
}
function getMisusedFlagHint(tool, flag) {
  const eqIdx = flag.startsWith("--") ? flag.indexOf("=") : -1;
  const normalized = (eqIdx > 2 ? flag.slice(0, eqIdx) : flag).toLowerCase();
  const hint = MISUSED_FLAG_HINTS[tool]?.[normalized];
  return hint ? ` ${hint}` : "";
}
function parseToolFlags(tool, rawArgs) {
  const opts = {
    showHelp: false,
    explicitStdin: false,
    positionals: [],
    searchQueries: [],
    implicitTypeQueryIndices: /* @__PURE__ */ new Set(),
    trailingSearchMods: {},
    outlineFiles: []
  };
  let pendingMods = {};
  let pendingType;
  const pushScopedQuery = (base, explicitType) => {
    const idx = opts.searchQueries.length;
    opts.searchQueries.push(applySearchModifiers(base, pendingMods));
    if (!explicitType) {
      opts.implicitTypeQueryIndices.add(idx);
    }
    pendingMods = {};
    pendingType = void 0;
  };
  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const rawArg = rawArgs[i];
    if (afterDoubleDash) {
      if (tool === "batch_search") {
        const explicit = pendingType !== void 0;
        pushScopedQuery({ type: pendingType ?? "text", pattern: rawArg }, explicit);
      } else {
        opts.positionals.push(rawArg);
      }
      continue;
    }
    if (rawArg === "--") {
      afterDoubleDash = true;
      continue;
    }
    let arg = rawArg;
    let inlineValue;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      if (eqIdx > 2) {
        const candidateFlag = rawArg.slice(0, eqIdx);
        if (VALUE_LONG_FLAGS.has(candidateFlag)) {
          arg = candidateFlag;
          inlineValue = rawArg.slice(eqIdx + 1);
        }
      }
    }
    const consumeValue = () => {
      if (inlineValue !== void 0) {
        return inlineValue;
      }
      const next = rawArgs[i + 1];
      if (next === void 0) {
        throw new Error(`Missing value after ${arg}`);
      }
      i += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") {
      opts.showHelp = true;
      continue;
    }
    if (arg === "--cwd") {
      opts.cwd = consumeValue();
      continue;
    }
    if (arg === "--max-chars") {
      opts.maxChars = parseIntFlag(arg, consumeValue());
      continue;
    }
    if (arg === "--json") {
      if (opts.jsonRaw !== void 0) {
        throw new Error("Cannot pass '--json' more than once.");
      }
      opts.jsonRaw = consumeValue();
      continue;
    }
    if (arg === "--file" || arg === "--from-file") {
      if (opts.inputFile !== void 0) {
        throw new Error("Cannot pass '--file'/'--from-file' more than once.");
      }
      const val = consumeValue();
      if (!val.trim()) {
        throw new Error(`Missing file path after ${arg}`);
      }
      opts.inputFile = val;
      continue;
    }
    if (arg === "--stdin") {
      opts.explicitStdin = true;
      continue;
    }
    if (tool === "batch_search") {
      if (arg === "--text" || arg === "-t") {
        pushScopedQuery({ type: "text", pattern: consumeValue() }, true);
        continue;
      }
      if (arg === "--regex" || arg === "-r") {
        pushScopedQuery({ type: "regex", pattern: consumeValue() }, true);
        continue;
      }
      if (arg === "--glob" || arg === "-g") {
        pushScopedQuery({ type: "glob", pattern: consumeValue() }, true);
        continue;
      }
      if (arg === "--fuzzy" || arg === "-f") {
        pushScopedQuery({ type: "fuzzy", pattern: consumeValue() }, true);
        continue;
      }
      if (arg === "--git") {
        pushScopedQuery({ type: "git", pattern: consumeValue() }, true);
        continue;
      }
      if (arg === "--type") {
        const rawType = consumeValue().trim().toLowerCase();
        if (!SEARCH_QUERY_TYPES.has(rawType)) {
          throw new Error(
            `Invalid --type: ${rawType} (expected text, regex, glob, fuzzy, or git)`
          );
        }
        pendingType = rawType;
        continue;
      }
      if (arg === "--pattern" || arg === "--query" || arg === "-q") {
        const explicit = pendingType !== void 0;
        pushScopedQuery({ type: pendingType ?? "text", pattern: consumeValue() }, explicit);
        continue;
      }
      if (arg === "--path" || arg === "--paths" || arg === "-p") {
        pendingMods.path = consumeValue();
        continue;
      }
      if (arg === "--file-type") {
        pendingMods.fileType = consumeValue();
        continue;
      }
      if (arg === "--glob-filter") {
        pendingMods.glob = consumeValue();
        continue;
      }
      if (arg === "--exclude") {
        const val = consumeValue();
        pendingMods.exclude = pendingMods.exclude ? [...pendingMods.exclude, val] : [val];
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue();
        if (mode !== "content" && mode !== "files_with_matches" && mode !== "count") {
          throw new Error(`Invalid --output-mode: ${mode}`);
        }
        pendingMods.outputMode = mode;
        continue;
      }
      if (arg === "--sort-by") {
        const sortBy = consumeValue();
        if (sortBy !== "path" && sortBy !== "mtime") {
          throw new Error(`Invalid --sort-by: ${sortBy}`);
        }
        pendingMods.sortBy = sortBy;
        continue;
      }
      if (arg === "--context" || arg === "-C") {
        pendingMods.contextLines = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-results") {
        pendingMods.maxResults = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-depth") {
        pendingMods.maxDepth = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--ignore-case" || arg === "-i") {
        pendingMods.caseSensitive = false;
        continue;
      }
      if (arg === "--multiline") {
        pendingMods.multiline = true;
        continue;
      }
      if (arg === "--no-ignore") {
        pendingMods.noIgnore = true;
        continue;
      }
      if (arg === "--include-dirs") {
        pendingMods.includeDirs = true;
        continue;
      }
      if (arg === "--only-dirs") {
        pendingMods.onlyDirs = true;
        continue;
      }
    } else if (tool === "read_slices") {
      if (arg === "--outline" || arg === "-o") {
        opts.outlineFiles.push(consumeValue());
        continue;
      }
    } else if (tool === "run_checks") {
      if (arg === "--compact") {
        opts.outputMode = "compact";
        continue;
      }
      if (arg === "--full") {
        opts.outputMode = "full";
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue();
        if (mode !== "compact" && mode !== "full") {
          throw new Error(`Invalid --output-mode for check: ${mode}`);
        }
        opts.outputMode = mode;
        continue;
      }
      if (arg === "--concurrency") {
        opts.concurrency = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--timeout") {
        opts.timeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--shell") {
        const rawShell = consumeValue().trim().toLowerCase();
        if (!VALID_SHELL_PREFERENCES2.has(rawShell)) {
          throw new Error(
            `Invalid --shell: ${rawShell} (expected auto, powershell, pwsh, or cmd)`
          );
        }
        opts.shell = rawShell;
        continue;
      }
    } else if (tool === "apply_edits") {
      if (arg === "--best-effort") {
        opts.bestEffort = true;
        continue;
      }
      if (arg === "--dry-run") {
        opts.dryRun = true;
        continue;
      }
      if (arg === "--diff") {
        opts.diff = true;
        continue;
      }
      if (arg === "--verify") {
        opts.verify = consumeValue();
        continue;
      }
      if (arg === "--verify-timeout") {
        opts.verifyTimeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-verify-chars") {
        opts.maxVerifyChars = parseIntFlag(arg, consumeValue());
        continue;
      }
    }
    if (arg.startsWith("-")) {
      throw new Error(
        `Unknown option '${rawArg}' for '${tool}'.${getMisusedFlagHint(tool, arg)} Valid flags: ${VALID_FLAGS_HINT[tool]}. Run with '--cli --help' for usage.`
      );
    }
    if (tool === "batch_search") {
      const explicit = pendingType !== void 0;
      pushScopedQuery({ type: pendingType ?? "text", pattern: rawArg }, explicit);
    } else {
      opts.positionals.push(rawArg);
    }
  }
  opts.trailingSearchType = pendingType;
  opts.trailingSearchMods = pendingMods;
  return opts;
}
function assembleBatchSearchQueries(opts) {
  return [
    ...opts.searchQueries.map(
      (q, idx) => opts.trailingSearchType !== void 0 && opts.implicitTypeQueryIndices.has(idx) ? { ...q, type: opts.trailingSearchType } : q
    ),
    ...opts.positionals.map(
      (pattern) => ({ type: opts.trailingSearchType ?? "text", pattern })
    )
  ].map((q) => applySearchModifiers(q, opts.trailingSearchMods));
}
function parseBatchSearchCliArgs(rawArgs) {
  const opts = parseToolFlags("batch_search", rawArgs);
  return {
    ...opts.cwd !== void 0 ? { cwd: opts.cwd } : {},
    queries: assembleBatchSearchQueries(opts),
    ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
  };
}
async function runAgyFastCli(argv, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const defaultCwd = io.cwd ?? process.cwd();
  const cmdArg = argv[0];
  if (!cmdArg || cmdArg === "--help" || cmdArg === "-h" || cmdArg === "help") {
    stdout.write(`${formatCliUsage()}
`);
    return 0;
  }
  const rest = argv.slice(1);
  const tool = resolveCliToolAlias(cmdArg);
  if (!tool) {
    stderr.write(
      `Error: unknown --cli command '${cmdArg}'. Expected one of: search, outline, slice, edit, check (or --help).
`
    );
    return 1;
  }
  let opts;
  try {
    opts = parseToolFlags(tool, rest);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
  if (opts.showHelp) {
    stdout.write(`${formatCliUsage()}
`);
    return 0;
  }
  const hasShorthandArgs = opts.positionals.length > 0 || opts.searchQueries.length > 0 || opts.outlineFiles.length > 0 || opts.trailingSearchType !== void 0 || Object.keys(opts.trailingSearchMods).length > 0;
  let jsonInput = null;
  try {
    const explicitJsonSources = [
      opts.jsonRaw !== void 0,
      opts.inputFile !== void 0,
      opts.explicitStdin
    ].filter(Boolean).length;
    if (explicitJsonSources > 1) {
      throw new Error("Cannot combine '--json', '--file'/'--from-file', and '--stdin'.");
    }
    if (explicitJsonSources > 0 && hasShorthandArgs) {
      throw new Error(
        "Cannot combine JSON input ('--json'/'--file'/'--from-file'/'--stdin') with positional arguments or shorthand query/outline flags."
      );
    }
    if (opts.jsonRaw !== void 0) {
      jsonInput = parseJsonPayload(opts.jsonRaw.replace(/^\uFEFF/, ""), tool);
    } else if (opts.inputFile !== void 0) {
      const trimmedInputFile = opts.inputFile.trim();
      const fileBaseDir = opts.cwd?.trim() ? resolvePath(opts.cwd.trim(), defaultCwd) : defaultCwd;
      let resolvedFile = resolvePath(trimmedInputFile, fileBaseDir);
      const fallbackFile = resolvePath(trimmedInputFile, defaultCwd);
      if (fallbackFile !== resolvedFile) {
        try {
          await fs10.access(resolvedFile);
        } catch (err) {
          const code = err?.code;
          if (code === "ENOENT") {
            try {
              await fs10.access(fallbackFile);
              resolvedFile = fallbackFile;
            } catch {
            }
          }
        }
      }
      const preStat = await fs10.stat(resolvedFile);
      if (!preStat.isFile()) {
        throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
      }
      if (preStat.size > MAX_CLI_STDIN_BYTES) {
        throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
      }
      let fh;
      try {
        fh = await fs10.open(resolvedFile, "r");
      } catch (err) {
        if (err?.code === "EISDIR") {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        throw err;
      }
      let rawBuf;
      try {
        const st = await fh.stat();
        if (!st.isFile()) {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        if (st.size > MAX_CLI_STDIN_BYTES) {
          throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
        }
        const chunks = [];
        let total = 0;
        const chunkBuf = Buffer.allocUnsafe(65536);
        while (true) {
          const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > MAX_CLI_STDIN_BYTES) {
            throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
          }
          chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
        }
        rawBuf = Buffer.concat(chunks, total);
      } finally {
        await fh.close();
      }
      const utf16 = detectUtf16Bom(rawBuf);
      if (utf16) {
        throw new Error(
          `--file payload is encoded as ${utf16}; save as UTF-8 (e.g. Set-Content -Encoding utf8 in PowerShell): ${opts.inputFile}`
        );
      }
      const fileText = rawBuf.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (!fileText) {
        throw new Error(`--file payload is empty: ${opts.inputFile}`);
      }
      jsonInput = parseJsonPayload(fileText, tool);
    } else if (opts.explicitStdin || !hasShorthandArgs) {
      const stdinText = (await readStdinText(stdin, opts.explicitStdin)).replace(/^\uFEFF/, "").trim();
      if (stdinText) {
        jsonInput = parseJsonPayload(stdinText, tool);
      }
    }
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
  let result;
  const jsonCwd = typeof jsonInput?.cwd === "string" && jsonInput.cwd.trim().length > 0 ? jsonInput.cwd.trim() : void 0;
  const rawCwd = opts.cwd?.trim() || jsonCwd;
  const effectiveCwd = rawCwd ? resolvePath(rawCwd, defaultCwd) : defaultCwd;
  if (tool === "batch_search") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      const queries = assembleBatchSearchQueries(opts);
      if (queries.length === 0) {
        stderr.write(
          "Error: 'search' requires at least one query (--text/--regex/--glob/--fuzzy/--git/--pattern, --json, --file, or JSON on stdin).\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        queries,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runBatchSearch(payload);
  } else if (tool === "quick_outline") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          "Error: 'outline' requires one or more file paths (e.g. --cli outline src/a.ts src/b.ts) or JSON input.\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        paths: opts.positionals,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runQuickOutline(payload);
  } else if (tool === "read_slices") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      if (opts.positionals.length === 0 && opts.outlineFiles.length === 0) {
        stderr.write(
          "Error: 'slice' requires lineRanges specs (e.g. src/a.ts:1-60), --outline <file>, or JSON input.\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        ...opts.outlineFiles.length > 0 ? { outlines: opts.outlineFiles } : {},
        ...opts.positionals.length > 0 ? { lineRanges: opts.positionals } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runReadSlices(payload);
  } else if (tool === "apply_edits") {
    if (!jsonInput) {
      stderr.write(
        `Error: 'edit' requires JSON input via --from-file <edits.json>, --json '<json>', or --stdin (e.g. {"edits":[...],"bestEffort":true}).
`
      );
      return 1;
    }
    const effectiveMaxVerifyChars = opts.maxVerifyChars ?? (opts.maxChars !== void 0 ? Math.max(300, Math.min(7500, opts.maxChars)) : void 0);
    const payload = {
      ...jsonInput,
      cwd: effectiveCwd,
      ...opts.bestEffort !== void 0 ? { bestEffort: opts.bestEffort } : {},
      ...opts.dryRun !== void 0 ? { dryRun: opts.dryRun } : {},
      ...opts.diff !== void 0 ? { diff: opts.diff } : {},
      ...opts.verify !== void 0 ? { verify: opts.verify } : {},
      ...opts.verifyTimeoutSec !== void 0 ? { verifyTimeoutSec: opts.verifyTimeoutSec } : {},
      ...effectiveMaxVerifyChars !== void 0 ? { maxVerifyChars: effectiveMaxVerifyChars } : {}
    };
    result = await runApplyEdits(payload);
  } else {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.outputMode !== void 0 ? { outputMode: opts.outputMode } : {},
        ...opts.concurrency !== void 0 ? { concurrency: opts.concurrency } : {},
        ...opts.timeoutSec !== void 0 ? { timeoutSec: opts.timeoutSec } : {},
        ...opts.shell !== void 0 ? { shell: opts.shell } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          `Error: 'check' requires one or more shell command strings (e.g. --cli check "npm run typecheck" "npm test") or JSON input.
`
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        commands: opts.positionals.map((command) => ({ command })),
        ...opts.outputMode !== void 0 ? { outputMode: opts.outputMode } : {},
        ...opts.concurrency !== void 0 ? { concurrency: opts.concurrency } : {},
        ...opts.timeoutSec !== void 0 ? { timeoutSec: opts.timeoutSec } : {},
        ...opts.shell !== void 0 ? { shell: opts.shell } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runChecks(payload);
  }
  stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}
`);
  return shouldCliExitNonZero(tool, result) ? 1 : 0;
}
function shouldCliExitNonZero(tool, result) {
  return result.isError || tool === "run_checks" && /^Checks:\s+\d+\/\d+\s+passed,\s+(?:[1-9]\d*\s+failed|[1-9]\d*\s+not run)\b/.test(
    result.text
  ) || tool === "apply_edits" && /(?:^|\n)Verify \[(?:FAIL|TIMEOUT|ERROR)\b/.test(result.text);
}
var MAX_CLI_STDIN_BYTES, IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS, TOOL_ALIASES, SEARCH_QUERY_TYPES, VALUE_LONG_FLAGS, MISUSED_FLAG_HINTS, VALID_FLAGS_HINT, VALID_SHELL_PREFERENCES2;
var init_cli_runner = __esm({
  "src/cli-runner.ts"() {
    "use strict";
    init_apply_edits();
    init_batch_search();
    init_read_slices();
    init_run_checks();
    init_exec_utils();
    init_fs_utils();
    MAX_CLI_STDIN_BYTES = 2 * 1024 * 1024;
    IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS = 500;
    TOOL_ALIASES = {
      search: "batch_search",
      batch_search: "batch_search",
      outline: "quick_outline",
      quick_outline: "quick_outline",
      slice: "read_slices",
      slices: "read_slices",
      read_slices: "read_slices",
      edit: "apply_edits",
      apply_edits: "apply_edits",
      check: "run_checks",
      checks: "run_checks",
      run_checks: "run_checks"
    };
    SEARCH_QUERY_TYPES = /* @__PURE__ */ new Set([
      "text",
      "regex",
      "glob",
      "fuzzy",
      "git"
    ]);
    VALUE_LONG_FLAGS = /* @__PURE__ */ new Set([
      "--cwd",
      "--max-chars",
      "--json",
      "--file",
      "--from-file",
      "--text",
      "--regex",
      "--glob",
      "--fuzzy",
      "--git",
      "--pattern",
      "--query",
      "--type",
      "--path",
      "--paths",
      "--file-type",
      "--glob-filter",
      "--exclude",
      "--output-mode",
      "--sort-by",
      "--context",
      "--max-results",
      "--max-depth",
      "--outline",
      "--concurrency",
      "--timeout",
      "--shell",
      "--verify",
      "--verify-timeout",
      "--max-verify-chars"
    ]);
    MISUSED_FLAG_HINTS = {
      batch_search: {
        "--queries": "Pass queries via --text/--regex/--glob/--fuzzy/--git flags or UTF-8 JSON (--from-file / --json / --stdin)."
      },
      read_slices: {
        "--lineranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
        "--line-ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
        "--slices": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
        "--range": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
        "--ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
        "--outlines": "Use --outline <file> (repeatable) instead of --outlines."
      },
      quick_outline: {
        "--paths": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
        "--path": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
        "-p": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
        "--files": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts)."
      },
      apply_edits: {
        "--edits": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', or --stdin.",
        "--hunks": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', or --stdin.",
        "--path": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', or --stdin.",
        "--target": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', or --stdin."
      },
      run_checks: {
        "--commands": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").',
        "--cmd": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").',
        "--cmds": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").'
      }
    };
    VALID_FLAGS_HINT = {
      batch_search: "--cwd --text -t --regex -r --glob -g --fuzzy -f --git --pattern --query -q --type --path --paths -p --file-type --glob-filter --exclude --output-mode --sort-by --context -C --max-results --max-depth -i --ignore-case --multiline --no-ignore --include-dirs --only-dirs --max-chars --json --file --from-file --stdin",
      quick_outline: "--cwd --max-chars --json --file --from-file --stdin",
      read_slices: "--cwd --outline -o --max-chars --json --file --from-file --stdin",
      apply_edits: "--cwd --best-effort --dry-run --diff --verify --verify-timeout --max-verify-chars --max-chars --json --file --from-file --stdin",
      run_checks: "--cwd --compact --full --output-mode --concurrency --timeout --shell --max-chars --json --file --from-file --stdin"
    };
    VALID_SHELL_PREFERENCES2 = /* @__PURE__ */ new Set([
      "auto",
      "powershell",
      "pwsh",
      "cmd"
    ]);
  }
});

// src/mcp-server.ts
import fs11 from "node:fs";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// src/mcp-server-core.ts
import fs9 from "node:fs";
import os6 from "node:os";
import path9 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/protocol/mcp.ts
import { fileURLToPath } from "node:url";
var SUPPORTED_PROTOCOL_VERSIONS = /* @__PURE__ */ new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
var DEFAULT_PROTOCOL_VERSION = "2025-03-26";
var ROOTS_REQUEST_TIMEOUT_MS = 1e3;
var MAX_KNOWN_ROOTS_IDS = 64;
var MAX_FRAME_BYTES = 64 * 1024 * 1024;
var McpStdioServer = class {
  tools = /* @__PURE__ */ new Map();
  serverName;
  serverVersion;
  inFlight = 0;
  stdinEnded = false;
  onDrainExit;
  onWorkspaceRoots;
  shouldRequestRoots;
  onInitialize;
  sendToClient;
  clientSupportsRoots = false;
  rootsDirty = false;
  rootsRequestCount = 0;
  lastAppliedRootsSeq = 0;
  pendingRoots = /* @__PURE__ */ new Map();
  knownRootsIds = /* @__PURE__ */ new Map();
  rootsWaiters = /* @__PURE__ */ new Set();
  activeOutgoingQueue = null;
  initWriteInFlight = 0;
  postInitOutgoingQueue = [];
  rootsTimeoutMs;
  maxFrameBytes;
  constructor(options) {
    this.serverName = options.name;
    this.serverVersion = options.version;
    this.onWorkspaceRoots = options.onWorkspaceRoots;
    this.shouldRequestRoots = options.shouldRequestRoots;
    this.onInitialize = options.onInitialize;
    this.rootsTimeoutMs = typeof options.rootsTimeoutMs === "number" && Number.isFinite(options.rootsTimeoutMs) && options.rootsTimeoutMs > 0 ? Math.trunc(options.rootsTimeoutMs) : ROOTS_REQUEST_TIMEOUT_MS;
    this.maxFrameBytes = typeof options.maxFrameBytes === "number" && Number.isFinite(options.maxFrameBytes) && options.maxFrameBytes > 0 ? Math.trunc(options.maxFrameBytes) : MAX_FRAME_BYTES;
  }
  flushRootsWaiters() {
    for (const waiter of this.rootsWaiters) {
      let stillWaiting = false;
      for (const pending of this.pendingRoots.values()) {
        if (pending.seq <= waiter.minSeq) {
          stillWaiting = true;
          break;
        }
      }
      if (!stillWaiting) {
        this.rootsWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }
  settleAllPendingRoots() {
    for (const pending of this.pendingRoots.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingRoots.clear();
    for (const waiter of this.rootsWaiters) {
      waiter.resolve();
    }
    this.rootsWaiters.clear();
  }
  waitForRoots() {
    if (this.pendingRoots.size === 0 || this.stdinEnded) {
      return Promise.resolve();
    }
    if (this.activeOutgoingQueue && this.activeOutgoingQueue.length > 0) {
      const tasks = this.activeOutgoingQueue.splice(0, this.activeOutgoingQueue.length);
      if (this.initWriteInFlight > 0) {
        this.postInitOutgoingQueue.push(...tasks);
      } else {
        for (const task of tasks) {
          try {
            task();
          } catch {
          }
        }
      }
    }
    const minSeq = this.rootsRequestCount;
    return new Promise((resolve) => {
      this.rootsWaiters.add({ minSeq, resolve });
    });
  }
  pruneKnownRootsIds() {
    if (this.knownRootsIds.size <= MAX_KNOWN_ROOTS_IDS) return;
    for (const key of this.knownRootsIds.keys()) {
      if (this.knownRootsIds.size <= MAX_KNOWN_ROOTS_IDS) break;
      if (!this.pendingRoots.has(key)) {
        this.knownRootsIds.delete(key);
      }
    }
  }
  // Tool calls wait for the pending answer (bounded by rootsTimeoutMs and stdin EOF),
  // so the first call already sees the workspace roots without ever deadlocking.
  requestRoots(useContentLength) {
    if (this.stdinEnded || !this.clientSupportsRoots || !this.onWorkspaceRoots || !this.sendToClient) {
      return;
    }
    this.rootsRequestCount += 1;
    const seq = this.rootsRequestCount;
    const id = `agy-fast-roots-${seq}`;
    const timer = setTimeout(() => {
      if (this.pendingRoots.delete(id)) {
        this.pruneKnownRootsIds();
        this.flushRootsWaiters();
      }
    }, this.rootsTimeoutMs);
    timer.unref();
    this.pendingRoots.set(id, { seq, timer });
    this.knownRootsIds.set(id, seq);
    this.pruneKnownRootsIds();
    const send = this.sendToClient;
    const sendTask = () => {
      if (this.stdinEnded) return;
      send({ jsonrpc: "2.0", id, method: "roots/list" }, useContentLength);
    };
    if (this.activeOutgoingQueue) {
      this.activeOutgoingQueue.push(sendTask);
    } else {
      sendTask();
    }
  }
  receiveRoots(result) {
    if (!result || typeof result !== "object") return;
    const rawRoots = result.roots;
    if (!Array.isArray(rawRoots)) return;
    const paths = [];
    for (const root of rawRoots) {
      if (!root || typeof root !== "object") continue;
      const uri = root.uri;
      if (typeof uri !== "string" || !/^file:/i.test(uri)) continue;
      try {
        paths.push(fileURLToPath(uri));
      } catch {
      }
    }
    try {
      this.onWorkspaceRoots?.(paths);
    } catch {
    }
  }
  registerTool(definition, handler) {
    const name = typeof definition === "function" ? definition().name : definition.name;
    this.tools.set(name, { definition, handler });
  }
  async handleMessage(raw, useContentLength = false) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }
    const msg = raw;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== void 0;
    const id = hasId ? msg.id ?? null : null;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (!method && typeof id === "string" && this.knownRootsIds.has(id)) {
      const seq = this.knownRootsIds.get(id);
      this.knownRootsIds.delete(id);
      const pending = this.pendingRoots.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRoots.delete(id);
      }
      const errField = msg.error;
      const hasError = errField !== void 0 && errField !== null;
      try {
        if (!hasError && seq >= this.lastAppliedRootsSeq) {
          this.lastAppliedRootsSeq = seq;
          for (const [oldId, oldPending] of this.pendingRoots.entries()) {
            if (oldPending.seq < seq) {
              clearTimeout(oldPending.timer);
              this.pendingRoots.delete(oldId);
            }
          }
          this.receiveRoots(msg.result);
        }
      } finally {
        this.pruneKnownRootsIds();
        this.flushRootsWaiters();
      }
      return null;
    }
    if (!method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" }
      };
    }
    if (!hasId) {
      if (method === "notifications/initialized" || method === "notifications/roots/list_changed") {
        if (this.clientSupportsRoots) {
          this.rootsDirty = true;
        }
      }
      return null;
    }
    if (method === "initialize") {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      const capabilities = msg.params?.capabilities;
      this.clientSupportsRoots = capabilities?.roots !== null && typeof capabilities?.roots === "object" && !Array.isArray(capabilities?.roots);
      this.rootsDirty = this.clientSupportsRoots;
      const rawClientInfo = msg.params?.clientInfo;
      let clientInfo;
      if (rawClientInfo !== null && typeof rawClientInfo === "object" && !Array.isArray(rawClientInfo)) {
        const ci = rawClientInfo;
        clientInfo = {
          name: typeof ci.name === "string" ? ci.name : void 0,
          version: typeof ci.version === "string" ? ci.version : void 0
        };
      }
      try {
        this.onInitialize?.({ clientInfo, protocolVersion });
      } catch {
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion
          }
        }
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      const definitions = [...this.tools.values()].map(
        (t) => typeof t.definition === "function" ? t.definition() : t.definition
      );
      return { jsonrpc: "2.0", id, result: { tools: definitions } };
    }
    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    }
    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }
    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }
    if (method === "tools/call") {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const tool = this.tools.get(name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` }
        };
      }
      const rawArgs = msg.params?.arguments;
      let args;
      if (rawArgs === void 0 || rawArgs === null) {
        args = {};
      } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        args = rawArgs;
      } else if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
        try {
          const parsedArgs = JSON.parse(rawArgs);
          if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
            args = parsedArgs;
          } else {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: `Invalid params: 'arguments' for '${name}' must be a JSON object`
              }
            };
          }
        } catch {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Invalid params: malformed JSON string in 'arguments' for '${name}'`
            }
          };
        }
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Invalid params: 'arguments' for '${name}' must be an object (received ${Array.isArray(rawArgs) ? "array" : typeof rawArgs})`
          }
        };
      }
      try {
        const needRoots = this.clientSupportsRoots && Boolean(this.onWorkspaceRoots) && (this.shouldRequestRoots ? this.shouldRequestRoots(name, args) : true);
        if (needRoots) {
          if (this.rootsDirty && !this.stdinEnded) {
            this.rootsDirty = false;
            this.requestRoots(useContentLength);
          }
          await this.waitForRoots();
        }
        const res = await tool.handler(args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: res.text }],
            isError: Boolean(res.isError)
          }
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Tool error: ${message}` }],
            isError: true
          }
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }
  listen(input = process.stdin, output = process.stdout, onExit) {
    this.onDrainExit = onExit;
    const maxFrameBytes = this.maxFrameBytes;
    let chunks = [];
    let totalBytes = 0;
    let ndjsonNoNewlineCount = 0;
    let discardingOversizedLine = false;
    const clearBuffer = () => {
      chunks = [];
      totalBytes = 0;
      ndjsonNoNewlineCount = 0;
    };
    const peekBytes = (maxLen) => {
      if (totalBytes === 0 || maxLen <= 0) return Buffer.alloc(0);
      const head = chunks[0];
      if (head.length >= maxLen || chunks.length === 1) {
        return head.subarray(0, Math.min(head.length, maxLen));
      }
      const len = Math.min(totalBytes, maxLen);
      const parts = [];
      let remaining = len;
      for (let i = 0; i < chunks.length && remaining > 0; i++) {
        const c = chunks[i];
        if (c.length <= remaining) {
          parts.push(c);
          remaining -= c.length;
        } else {
          parts.push(c.subarray(0, remaining));
          remaining = 0;
        }
      }
      return Buffer.concat(parts, len);
    };
    const discardBytes = (n) => {
      let remaining = n;
      while (remaining > 0 && chunks.length > 0) {
        const head = chunks[0];
        if (head.length <= remaining) {
          chunks.shift();
          remaining -= head.length;
          totalBytes -= head.length;
        } else {
          chunks[0] = head.subarray(remaining);
          totalBytes -= remaining;
          remaining = 0;
        }
      }
      ndjsonNoNewlineCount = 0;
    };
    const takeBytes = (n) => {
      if (n <= 0) return Buffer.alloc(0);
      const head = chunks[0];
      if (head.length >= n) {
        const out = head.subarray(0, n);
        if (head.length === n) {
          chunks.shift();
        } else {
          chunks[0] = head.subarray(n);
        }
        totalBytes -= n;
        ndjsonNoNewlineCount = 0;
        return out;
      }
      const parts = [];
      let remaining = n;
      while (remaining > 0 && chunks.length > 0) {
        const cur = chunks[0];
        if (cur.length <= remaining) {
          parts.push(cur);
          chunks.shift();
          remaining -= cur.length;
        } else {
          parts.push(cur.subarray(0, remaining));
          chunks[0] = cur.subarray(remaining);
          remaining = 0;
        }
      }
      totalBytes -= n;
      ndjsonNoNewlineCount = 0;
      return Buffer.concat(parts, n);
    };
    const writeResponse = (payload, useContentLength) => {
      const serialized = JSON.stringify(payload);
      if (useContentLength) {
        const len = Buffer.byteLength(serialized, "utf8");
        output.write(`Content-Length: ${len}\r
\r
${serialized}`);
      } else {
        output.write(`${serialized}
`);
      }
    };
    this.sendToClient = (request, useContentLength) => writeResponse(request, useContentLength);
    let drainExitCalled = false;
    const triggerDrainExit = () => {
      if (drainExitCalled) return;
      drainExitCalled = true;
      this.onDrainExit?.();
    };
    const dispatchRawJson = (jsonText, useContentLength) => {
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        writeResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" }
          },
          useContentLength
        );
        return;
      }
      this.inFlight += 1;
      const finish = () => {
        this.inFlight -= 1;
        if (this.stdinEnded && this.inFlight === 0) {
          triggerDrainExit();
        }
      };
      const outgoingForCall = [];
      const flushOutgoingForCall = () => {
        for (const task of outgoingForCall) {
          task();
        }
      };
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request: empty batch" }
            },
            useContentLength
          );
          finish();
          return;
        }
        const prevQueue2 = this.activeOutgoingQueue;
        this.activeOutgoingQueue = outgoingForCall;
        let promises;
        try {
          promises = parsed.map((item) => this.handleMessage(item, useContentLength));
        } finally {
          this.activeOutgoingQueue = prevQueue2;
        }
        const isInitOnlyBatch = parsed.some(
          (item) => item !== null && typeof item === "object" && item.method === "initialize"
        ) && !parsed.some(
          (item) => item !== null && typeof item === "object" && item.method === "tools/call"
        );
        if (isInitOnlyBatch) {
          this.initWriteInFlight += 1;
        }
        const releaseInitFlush = () => {
          if (!isInitOnlyBatch) return;
          this.initWriteInFlight = Math.max(0, this.initWriteInFlight - 1);
          if (this.initWriteInFlight === 0 && this.postInitOutgoingQueue.length > 0) {
            const queued = this.postInitOutgoingQueue.splice(0, this.postInitOutgoingQueue.length);
            for (const task of queued) {
              try {
                task();
              } catch {
              }
            }
          }
        };
        void Promise.all(promises).then((responses) => {
          const nonNull = responses.filter(
            (r) => r !== null
          );
          if (nonNull.length > 0) {
            writeResponse(nonNull, useContentLength);
          }
          flushOutgoingForCall();
          releaseInitFlush();
        }).catch(() => {
          releaseInitFlush();
        }).finally(finish);
        return;
      }
      const isSingleInit = parsed !== null && typeof parsed === "object" && parsed.method === "initialize";
      if (isSingleInit) {
        this.initWriteInFlight += 1;
      }
      const releaseSingleInitFlush = () => {
        if (!isSingleInit) return;
        this.initWriteInFlight = Math.max(0, this.initWriteInFlight - 1);
        if (this.initWriteInFlight === 0 && this.postInitOutgoingQueue.length > 0) {
          const queued = this.postInitOutgoingQueue.splice(0, this.postInitOutgoingQueue.length);
          for (const task of queued) {
            try {
              task();
            } catch {
            }
          }
        }
      };
      const prevQueue = this.activeOutgoingQueue;
      this.activeOutgoingQueue = outgoingForCall;
      let promise;
      try {
        promise = this.handleMessage(parsed, useContentLength);
      } finally {
        this.activeOutgoingQueue = prevQueue;
      }
      void promise.then((response) => {
        if (response !== null) {
          writeResponse(response, useContentLength);
        }
        flushOutgoingForCall();
        releaseSingleInitFlush();
      }).catch(() => {
        releaseSingleInitFlush();
      }).finally(finish);
    };
    const drainBuffer = () => {
      while (totalBytes > 0) {
        if (discardingOversizedLine) {
          let foundNl = false;
          while (chunks.length > 0) {
            const head = chunks[0];
            const nlIdx = head.indexOf(10);
            if (nlIdx === -1) {
              chunks.shift();
              totalBytes -= head.length;
              continue;
            }
            discardingOversizedLine = false;
            if (nlIdx + 1 >= head.length) {
              chunks.shift();
            } else {
              chunks[0] = head.subarray(nlIdx + 1);
            }
            totalBytes -= nlIdx + 1;
            ndjsonNoNewlineCount = 0;
            foundNl = true;
            break;
          }
          if (!foundNl) {
            clearBuffer();
            break;
          }
          continue;
        }
        while (chunks.length > 0) {
          const head = chunks[0];
          let offset = 0;
          while (offset < head.length && (head[offset] === 10 || head[offset] === 13)) {
            offset++;
          }
          if (offset === 0) break;
          if (offset >= head.length) {
            chunks.shift();
          } else {
            chunks[0] = head.subarray(offset);
          }
          totalBytes -= offset;
          ndjsonNoNewlineCount = 0;
        }
        if (totalBytes === 0) break;
        const headerProbe = peekBytes(16).toString("latin1").toLowerCase();
        if (headerProbe.startsWith("content-length:") || headerProbe.startsWith("content-type:")) {
          const headerScan = peekBytes(16384).toString("latin1");
          const sepMatch = /\r?\n\r?\n/.exec(headerScan);
          if (!sepMatch) {
            if (totalBytes >= 16384) {
              writeResponse(
                {
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32600, message: "Invalid Request: header too large" }
                },
                true
              );
              clearBuffer();
            }
            break;
          }
          const sepIdx = sepMatch.index;
          const sepLen = sepMatch[0].length;
          const headerText = headerScan.slice(0, sepIdx);
          const clMatches = [...headerText.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
          if (clMatches.length !== 1) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request: invalid Content-Length header" }
              },
              true
            );
            discardBytes(sepIdx + sepLen);
            continue;
          }
          const contentLength = Number(clMatches[0][1]);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxFrameBytes) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request: Content-Length out of bounds" }
              },
              true
            );
            clearBuffer();
            break;
          }
          const bodyStart = sepIdx + sepLen;
          if (totalBytes < bodyStart + contentLength) {
            break;
          }
          discardBytes(bodyStart);
          const bodyText = takeBytes(contentLength).toString("utf8");
          dispatchRawJson(bodyText, true);
          continue;
        }
        let nlChunkIdx = -1;
        let nlByteOffset = -1;
        for (let i = ndjsonNoNewlineCount; i < chunks.length; i++) {
          const idx = chunks[i].indexOf(10);
          if (idx !== -1) {
            nlChunkIdx = i;
            nlByteOffset = idx;
            break;
          }
          ndjsonNoNewlineCount = i + 1;
        }
        if (nlChunkIdx === -1) {
          const lastChunk = chunks[chunks.length - 1];
          const endsWithCr = lastChunk !== void 0 && lastChunk[lastChunk.length - 1] === 13;
          const pendingLen = endsWithCr ? totalBytes - 1 : totalBytes;
          if (pendingLen > maxFrameBytes) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message: "Invalid Request: NDJSON message exceeds maximum allowed size"
                }
              },
              false
            );
            discardingOversizedLine = true;
            clearBuffer();
          }
          break;
        }
        let lineTotalBytes = nlByteOffset;
        for (let i = 0; i < nlChunkIdx; i++) {
          lineTotalBytes += chunks[i].length;
        }
        const hasCrBeforeNl = nlByteOffset > 0 ? chunks[nlChunkIdx][nlByteOffset - 1] === 13 : nlChunkIdx > 0 && chunks[nlChunkIdx - 1][chunks[nlChunkIdx - 1].length - 1] === 13;
        const lineLen = hasCrBeforeNl ? lineTotalBytes - 1 : lineTotalBytes;
        if (lineLen > maxFrameBytes) {
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: "Invalid Request: NDJSON message exceeds maximum allowed size"
              }
            },
            false
          );
          discardBytes(lineTotalBytes + 1);
          continue;
        }
        const lineBuf = takeBytes(lineTotalBytes);
        discardBytes(1);
        const line = lineBuf.toString("utf8").trim();
        if (line.length > 0) {
          dispatchRawJson(line, false);
        }
      }
    };
    input.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.length > 0) {
        chunks.push(buf);
        totalBytes += buf.length;
      }
      drainBuffer();
    });
    const handleInputClosed = (flushTrailing) => {
      if (this.stdinEnded) return;
      const wasDiscarding = discardingOversizedLine;
      discardingOversizedLine = false;
      const remaining = flushTrailing && !wasDiscarding && totalBytes > 0 ? takeBytes(totalBytes).toString("utf8").trim() : "";
      clearBuffer();
      this.stdinEnded = true;
      if (flushTrailing && remaining.length > 0) {
        const lowerRem = remaining.toLowerCase();
        if (!lowerRem.startsWith("content-length:") && !lowerRem.startsWith("content-type:")) {
          dispatchRawJson(remaining, false);
        }
      }
      this.settleAllPendingRoots();
      if (this.inFlight === 0) {
        triggerDrainExit();
      }
    };
    input.on("end", () => handleInputClosed(true));
    input.on("close", () => handleInputClosed(false));
    input.on("error", () => handleInputClosed(false));
  }
};

// src/mcp-server-core.ts
init_exec_utils();

// src/utils/host-compat.ts
import fs2 from "node:fs";
init_exec_utils();
init_output_filter();
import os2 from "node:os";
import path2 from "node:path";
var HOST_COMPAT_RULES = [
  {
    id: "agy-cli-1.5-call-mcp-tool-empty-edits",
    surface: "cli",
    minVersion: "1.5.0",
    // Antigravity CLI >= 1.5.8 supports `"eager": true` in mcp_config.json,
    // which registers typed native mcp_agy-fast_fast_* tools and bypasses
    // lazy call_mcp_tool altogether (keeping token-saving native array edits).
    // Pre-eager CLI 1.5.0-1.5.7 keeps the JSON-string workaround automatically;
    // any lazy/custom setup can still opt in via AGY_FAST_EDITS_FORMAT=string.
    maxVersionExclusive: "1.5.8",
    editsFormat: "string",
    reason: "Pre-eager Antigravity CLI 1.5.0-1.5.7 loads tools lazily via call_mcp_tool where long native edits arrays can drop to []; JSON array string avoids payload loss"
  }
];
function parseHostSemverParts(raw) {
  const m = /(?:^|[^0-9.])v?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?(?:-([0-9A-Za-z.-]+))?(?:$|[^0-9.])/.exec(
    raw.trim()
  );
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch) || major > 999999 || minor > 999999 || patch > 999999) {
    return null;
  }
  return { major, minor, patch, prerelease: m[4] ?? null };
}
function formatHostSemverParts(parts) {
  const base = `${parts.major}.${parts.minor}.${parts.patch}`;
  return parts.prerelease ? `${base}-${parts.prerelease}` : base;
}
function comparePrerelease(a, b) {
  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === void 0) return -1;
    if (bi === void 0) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}
function compareHostSemver(a, b) {
  const pa = parseHostSemverParts(a);
  const pb = parseHostSemverParts(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}
function parseEditsFormatMode(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "auto" || v === "array" || v === "string") return v;
  return null;
}
function parseHostOverride(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const m = /^(cli|desktop|app|antigravity|ide|unknown)(?:[@\-/\s](.+))?$/.exec(trimmed);
  if (!m) return null;
  const surface = m[1] === "app" || m[1] === "antigravity" ? "desktop" : m[1];
  if (m[2] !== void 0) {
    const parts = parseHostSemverParts(m[2]);
    if (!parts) return null;
    return { surface, version: formatHostSemverParts(parts) };
  }
  return { surface, version: null };
}
var EXPLICIT_THIRD_PARTY_CLIENT_RE = /^(?:claude(?:[-_\s]|$)|cursor(?:[-_\s]|$)|windsurf(?:[-_\s]|$)|vscode(?:[-_\s]|$)|visual[\s_-]+studio[\s_-]+code|codex(?:[-_\s]|$)|zed(?:[-_\s]|$)|cline(?:[-_\s]|$)|roo[-_\s]?code|continue(?:[-_\s]|$)|opencode(?:[-_\s]|$)|aider(?:[-_\s]|$)|goose(?:[-_\s]|$)|jetbrains(?:[-_\s]|$)|neovim(?:[-_\s]|$)|nvim(?:[-_\s]|$)|emacs(?:[-_\s]|$)|mcp[-_\s]?inspector(?:[-_\s]|$))/i;
function isExplicitThirdPartyClient(rawName) {
  if (typeof rawName !== "string") return false;
  return EXPLICIT_THIRD_PARTY_CLIENT_RE.test(rawName.trim());
}
function parseSurfaceFromClientName(rawName) {
  if (typeof rawName !== "string") return null;
  const s = rawName.trim().toLowerCase();
  if (!s || s.startsWith("agy-fast")) return null;
  if (/^(?:google[-_\s]?)?antigravity[-_\s]?cli$/.test(s) || /^agy(?:[-_\s]?cli)?$/.test(s)) {
    return "cli";
  }
  if (/^(?:google[-_\s]?)?antigravity[-_\s]?ide$/.test(s)) {
    return "ide";
  }
  if (/^(?:google[-_\s]?)?antigravity(?:[-_\s]?(?:2\.0|app|desktop))?$/.test(s)) {
    return "desktop";
  }
  return null;
}
function parseLsVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = parseHostSemverParts(trimmed);
  const version = parts ? formatHostSemverParts(parts) : null;
  if (/^(?:antigravity[-_\s]?)?cli(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "cli", version };
  }
  if (/^(?:antigravity[-_\s]?)?ide(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "ide", version };
  }
  if (/^(?:antigravity[-_\s]?)?(?:desktop|app)(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "desktop", version };
  }
  if (/^antigravity(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "desktop", version };
  }
  if (version) {
    return { surface: null, version };
  }
  return null;
}
function parseSurfaceFromPath(rawPath, allowTrailingAppDir = false) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const segs = rawPath.trim().replace(/\\/g, "/").split("/").filter(Boolean).map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] !== ".gemini") continue;
    const next = segs[i + 1];
    if (next === "antigravity-cli") return "cli";
    if (next === "antigravity-ide") return "ide";
    if (next === "antigravity") return "desktop";
  }
  if (allowTrailingAppDir && segs.length > 0) {
    const tail = segs[segs.length - 1];
    if (tail === "antigravity-cli") return "cli";
    if (tail === "antigravity-ide") return "ide";
    if (tail === "antigravity") return "desktop";
  }
  return null;
}
function detectHostIdentity(signals = {}) {
  const env = signals.env ?? process.env;
  const rawClientName = typeof signals.clientInfo?.name === "string" && signals.clientInfo.name.trim() ? signals.clientInfo.name.trim() : void 0;
  const rawClientVersion = typeof signals.clientInfo?.version === "string" && signals.clientInfo.version.trim() ? signals.clientInfo.version.trim() : void 0;
  const modelName = typeof signals.modelName === "string" && signals.modelName.trim() ? signals.modelName.trim() : void 0;
  const override = parseHostOverride(env.AGY_FAST_HOST);
  if (override) {
    return {
      surface: override.surface,
      version: override.version,
      source: "override",
      rawClientName,
      rawClientVersion,
      modelName
    };
  }
  if (isExplicitThirdPartyClient(rawClientName)) {
    return {
      surface: "unknown",
      version: null,
      source: "mcp:client-info",
      rawClientName,
      rawClientVersion,
      modelName
    };
  }
  const clientSurface = parseSurfaceFromClientName(rawClientName);
  const clientVerParts = clientSurface && rawClientVersion ? parseHostSemverParts(rawClientVersion) : null;
  const clientVersion = clientVerParts ? formatHostSemverParts(clientVerParts) : null;
  const hookSurface = parseSurfaceFromPath(signals.transcriptPath) ?? parseSurfaceFromPath(signals.artifactDirectoryPath);
  const lsInfo = parseLsVersion(env.ANTIGRAVITY_LS_VERSION);
  const appDataSurface = parseSurfaceFromPath(env.ANTIGRAVITY_APP_DATA_DIR, true);
  let surface = "unknown";
  let source = "unknown";
  if (clientSurface) {
    surface = clientSurface;
    source = "mcp:client-info";
  } else if (hookSurface) {
    surface = hookSurface;
    source = "hook:path";
  } else if (lsInfo?.surface) {
    surface = lsInfo.surface;
    source = "env:ls-version";
  } else if (appDataSurface) {
    surface = appDataSurface;
    source = "env:app-data-dir";
  }
  let version = null;
  if (clientSurface === surface && clientVersion) {
    version = clientVersion;
  } else if (surface !== "unknown" && lsInfo?.version && (lsInfo.surface === null || lsInfo.surface === surface)) {
    version = lsInfo.version;
  }
  return {
    surface,
    version,
    source,
    rawClientName,
    rawClientVersion,
    modelName
  };
}
function ruleMatchesIdentity(rule, identity) {
  if (rule.surface !== identity.surface) return false;
  if (rule.minVersion !== void 0 || rule.maxVersionExclusive !== void 0) {
    if (!identity.version) return false;
    if (rule.minVersion !== void 0 && compareHostSemver(identity.version, rule.minVersion) < 0) {
      return false;
    }
    if (rule.maxVersionExclusive !== void 0 && compareHostSemver(identity.version, rule.maxVersionExclusive) >= 0) {
      return false;
    }
  }
  return true;
}
function resolveHostCompat(signals = {}, rules = HOST_COMPAT_RULES) {
  const env = signals.env ?? process.env;
  const identity = detectHostIdentity(signals);
  let ruleEditsFormat;
  let callBudgetSec = MCP_CALL_BUDGET_SEC;
  let inlineMaxBytes = DEFAULT_INLINE_MAX_BYTES;
  const matchedRuleIds = [];
  const reasons = [];
  for (const rule of rules) {
    if (!ruleMatchesIdentity(rule, identity)) continue;
    matchedRuleIds.push(rule.id);
    if (rule.editsFormat !== void 0) ruleEditsFormat = rule.editsFormat;
    if (rule.callBudgetSec !== void 0) callBudgetSec = rule.callBudgetSec;
    if (rule.inlineMaxBytes !== void 0) inlineMaxBytes = rule.inlineMaxBytes;
    if (rule.reason) reasons.push(rule.reason);
  }
  const envMode = parseEditsFormatMode(env.AGY_FAST_EDITS_FORMAT);
  const cfgMode = parseEditsFormatMode(signals.configEditsFormat);
  let editsFormat = "array";
  let editsFormatSource = "token-saving-default";
  let reason = reasons[0] ?? "Defaulting to native array edits for lower output token usage (~2.6-3.3x cheaper than double-escaped JSON strings)";
  if (envMode === "array" || envMode === "string") {
    editsFormat = envMode;
    editsFormatSource = "env-override";
    reason = `Forced by AGY_FAST_EDITS_FORMAT=${envMode}`;
  } else if (envMode !== "auto" && (cfgMode === "array" || cfgMode === "string")) {
    editsFormat = cfgMode;
    editsFormatSource = "config-override";
    reason = `Configured in agy-fast config.json (editsFormat=${cfgMode})`;
  } else if (ruleEditsFormat !== void 0) {
    editsFormat = ruleEditsFormat;
    editsFormatSource = "compat-rule";
  }
  return {
    identity,
    editsFormat,
    editsFormatSource,
    callBudgetSec,
    inlineMaxBytes,
    matchedRuleIds,
    reason
  };
}
function getConfigPath(env = process.env) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const home = process.platform === "win32" ? env.USERPROFILE || env.HOME || os2.homedir() : env.HOME || env.USERPROFILE || os2.homedir();
  const cacheDir = custom ? path2.resolve(custom) : path2.join(home, ".gemini", "cache", "agy-fast");
  return path2.join(cacheDir, "config.json");
}
function readSavedEditsFormatSync(env = process.env) {
  try {
    const raw = fs2.readFileSync(getConfigPath(env), "utf8");
    const parsed = JSON.parse(raw);
    return parseEditsFormatMode(parsed?.editsFormat) ?? void 0;
  } catch {
    return void 0;
  }
}

// src/mcp-server-core.ts
init_apply_edits();
init_batch_search();
init_read_slices();
init_run_checks();

// src/utils/session-workspace.ts
import fs8 from "node:fs";
import path8 from "node:path";

// src/utils/snapshot.ts
init_exec_utils();
init_fs_utils();
init_output_filter();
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
var TIMEOUT_SENTINEL = Symbol("snapshot-timeout");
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
  return process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(dirPath) : path8.isAbsolute(dirPath);
}
function canonicalizeDirSync(dirPath) {
  const resolved = path8.resolve(dirPath);
  try {
    return typeof fs8.realpathSync.native === "function" ? fs8.realpathSync.native(resolved) : fs8.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function isSameOrSubdir(candidate, root) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path8.relative(normRoot, normCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path8.sep}`) && !path8.isAbsolute(rel);
}
function isInstalledPluginPath(dirPath) {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.gemini\/(?:config\/|antigravity[^/]*\/)?plugins|\.agents\/plugins)\/[^/]+(?:\/|$)/i.test(
    posix
  );
}
function detectPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  const allowLinkedDevCheckout = options.allowLinkedDevCheckout === true;
  const resolvedCandidate = path8.resolve(candidateDir);
  const canonCandidate = canonicalizeDirSync(resolvedCandidate);
  for (const envRoot of [env.PLUGIN_ROOT, env.AGY_PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const trimmedEnvRoot = envRoot.trim();
      const resolvedEnvRoot = path8.resolve(trimmedEnvRoot);
      const canonEnvRoot = canonicalizeDirSync(resolvedEnvRoot);
      if (isSameOrSubdir(canonCandidate, canonEnvRoot)) {
        if (!allowLinkedDevCheckout) {
          return trimmedEnvRoot;
        }
        const isDevCheckout = fs8.existsSync(
          path8.join(canonEnvRoot, "src", "mcp-server.ts")
        );
        if (!isDevCheckout || isSameOrSubdir(resolvedCandidate, resolvedEnvRoot) || isInstalledPluginPath(resolvedCandidate)) {
          return trimmedEnvRoot;
        }
      }
    }
  }
  const resolvedScriptRoot = path8.resolve(scriptPluginRoot);
  const canonScriptRoot = canonicalizeDirSync(resolvedScriptRoot);
  if (isSameOrSubdir(canonCandidate, canonScriptRoot)) {
    const isRuntimeOnlyInstall = fs8.existsSync(path8.join(canonScriptRoot, "plugin.json")) && !fs8.existsSync(path8.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(resolvedCandidate) || isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}

// src/utils/tool-availability.ts
var ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
];
var ALL_MCP_TOOL_SET = new Set(ALL_MCP_TOOLS);
function parseToolFilter(raw, sourceLabel = "--tools") {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  const invalid = parts.filter((p) => !ALL_MCP_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  return new Set(parts);
}

// src/mcp-server-core.ts
var SERVER_VERSION = "0.3.4";
var DEFAULT_PLUGIN_ROOT = path9.resolve(
  path9.dirname(fileURLToPath2(import.meta.url)),
  ".."
);
var ALL_MCP_TOOL_SET2 = new Set(ALL_MCP_TOOLS);
function normalizeProvidedTools(tools) {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid options.tools value (empty). Expected at least one tool from: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  const invalid = list.filter((name) => !ALL_MCP_TOOL_SET2.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in options.tools: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  return new Set(list);
}
var MINIMAL_SCHEMA_STRIPPED_KEYWORDS = /* @__PURE__ */ new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf"
]);
function parseSchemaCompatMode(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}
function sanitizeSchemaToMinimalSubset(node) {
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(
        value
      )) {
        props[propName] = propSchema !== null && typeof propSchema === "object" && !Array.isArray(propSchema) ? sanitizeSchemaToMinimalSubset(propSchema) : propSchema;
      }
      out.properties = props;
    } else if (key === "items" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      out.items = sanitizeSchemaToMinimalSubset(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map(
        (item) => item !== null && typeof item === "object" && !Array.isArray(item) ? sanitizeSchemaToMinimalSubset(item) : item
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}
function parseMcpServerCliArgs(argv, env = process.env) {
  let schemaCompat;
  let tools;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === void 0 || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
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
          error: err instanceof Error ? err.message : String(err)
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=") ? arg.slice("--schema-compat=".length) : argv[++i];
      if (rawValue === void 0 || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal)."
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`
        };
      }
      schemaCompat = parsed;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`
    };
  }
  if (tools === void 0) {
    const envTools = env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      try {
        tools = parseToolFilter(envTools, "AGY_FAST_TOOLS");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }
  const envDisabledTools = env.AGY_FAST_DISABLED_TOOLS?.trim();
  if (envDisabledTools) {
    try {
      const disabled = parseToolFilter(envDisabledTools, "AGY_FAST_DISABLED_TOOLS");
      const active = new Set(tools ?? ALL_MCP_TOOLS);
      for (const name of disabled) active.delete(name);
      if (active.size === 0) {
        return {
          ok: false,
          error: "All tools were disabled by AGY_FAST_DISABLED_TOOLS."
        };
      }
      tools = active;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }
  return { ok: true, help: false, schemaCompat, tools };
}
function printMcpServerHelp() {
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
      ""
    ].join("\n")
  );
}
function isSameDir(a, b) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function getHomeCandidates(env) {
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const homes = [env.HOME, env.USERPROFILE, driveHome].map((h) => typeof h === "string" ? h.trim() : "").filter((h) => h && isFullAbsolutePath(h));
  if (homes.length === 0 && env === process.env) {
    try {
      const osHome = os6.homedir();
      if (isFullAbsolutePath(osHome)) homes.push(osHome);
    } catch {
    }
  }
  return homes;
}
function expandHomeForCwdCheck(rawPath, env) {
  const home = getHomeCandidates(env)[0];
  if (!home) return null;
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path9.join(home, rawPath.slice(2));
  }
  return null;
}
function normalizeFileCwdToDirSync(candidate) {
  const resolved = path9.resolve(candidate);
  try {
    if (fs9.statSync(resolved).isFile()) {
      return path9.dirname(resolved);
    }
  } catch {
  }
  return candidate;
}
function detectNonWorkspaceCwd(env, currentCwd) {
  const canonCwd = canonicalizeDirSync(currentCwd);
  if (path9.parse(canonCwd).root === canonCwd) {
    return { dir: canonCwd, place: "the filesystem root" };
  }
  for (const home of getHomeCandidates(env)) {
    if (home && isSameDir(canonCwd, canonicalizeDirSync(home))) {
      return { dir: canonCwd, place: "the home directory" };
    }
  }
  return null;
}
function detectPluginInstallCwd(env, currentCwd, scriptPluginRoot) {
  return detectPluginInstallDir(currentCwd, scriptPluginRoot, env);
}
function parseMaybeArrayForCwdCheck(raw, allowBareString = false) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    if (allowBareString) return [trimmed];
  }
  return null;
}
function extractLineRangePathPrefix(spec) {
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return "";
  const suffix = trimmed.slice(colonIdx + 1);
  if (!/^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(suffix)) return "";
  return trimmed.slice(0, colonIdx).trim();
}
function nearestExistingDirSync(targetPath) {
  let cur = path9.resolve(targetPath);
  for (let depth = 0; depth < 32; depth++) {
    try {
      const st = fs9.statSync(cur);
      if (st.isDirectory()) return cur;
      const parent = path9.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    } catch {
      const parent = path9.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}
function findCommonExistingDirSync(dirs) {
  if (dirs.length === 0) return null;
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const norm = (segment) => caseInsensitive ? segment.toLowerCase() : segment;
  const first = path9.resolve(dirs[0]);
  const firstRoot = path9.parse(first).root;
  const splitSegments = (dir, root) => {
    const rest = dir.slice(root.length);
    return rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
  };
  let commonSegments = splitSegments(first, firstRoot);
  for (let i = 1; i < dirs.length; i++) {
    const cur = path9.resolve(dirs[i]);
    const curRoot = path9.parse(cur).root;
    if (norm(curRoot) !== norm(firstRoot)) {
      return nearestExistingDirSync(first);
    }
    const segs = splitSegments(cur, curRoot);
    let matchLen = 0;
    const limit = Math.min(commonSegments.length, segs.length);
    while (matchLen < limit && norm(commonSegments[matchLen]) === norm(segs[matchLen])) {
      matchLen++;
    }
    commonSegments = commonSegments.slice(0, matchLen);
  }
  const candidate = commonSegments.length === 0 ? firstRoot : path9.join(firstRoot, ...commonSegments);
  return nearestExistingDirSync(candidate) ?? nearestExistingDirSync(first);
}
function inferCwdFromExplicitAbsoluteTargets(toolName, args) {
  const absTargets = [];
  if (toolName === "quick_outline") {
    const rawPaths = args.paths !== void 0 ? args.paths : args.outlines !== void 0 ? args.outlines : args.files;
    const paths = parseMaybeArrayForCwdCheck(rawPaths, true);
    if (!paths || paths.length === 0) return null;
    for (const item of paths) {
      if (typeof item !== "string" || !isFullAbsolutePath(item.trim())) return null;
      absTargets.push(item.trim());
    }
  } else if (toolName === "read_slices") {
    const outlines = args.outlines !== void 0 ? parseMaybeArrayForCwdCheck(args.outlines, true) : [];
    const slices = args.slices !== void 0 ? parseMaybeArrayForCwdCheck(args.slices, false) : [];
    const lineRanges = args.lineRanges !== void 0 ? parseMaybeArrayForCwdCheck(args.lineRanges, true) : [];
    if (!outlines || !slices || !lineRanges) return null;
    if (outlines.length === 0 && slices.length === 0 && lineRanges.length === 0) return null;
    for (const o of outlines) {
      if (typeof o !== "string" || !isFullAbsolutePath(o.trim())) return null;
      absTargets.push(o.trim());
    }
    for (const s of slices) {
      if (typeof s === "string") {
        const p2 = extractLineRangePathPrefix(s);
        if (!p2 || !isFullAbsolutePath(p2)) return null;
        absTargets.push(p2);
        continue;
      }
      if (!s || typeof s !== "object" || Array.isArray(s)) return null;
      const p = s.path;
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
    const hasVerify = args.verify !== void 0 && args.verify !== null && (typeof args.verify !== "string" || args.verify.trim() !== "");
    if (hasVerify) {
      if (typeof args.verify === "object" && !Array.isArray(args.verify) && typeof args.verify.cwd === "string" && isFullAbsolutePath(args.verify.cwd.trim())) {
        absTargets.push(args.verify.cwd.trim());
      } else {
        return null;
      }
    }
    const edits = parseMaybeArrayForCwdCheck(args.edits, false);
    if (!edits || edits.length === 0) return null;
    for (const e of edits) {
      if (!e || typeof e !== "object" || Array.isArray(e)) return null;
      const p = e.path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "batch_search") {
    const queries = parseMaybeArrayForCwdCheck(args.queries, false);
    if (!queries || queries.length === 0) return null;
    for (const q of queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const p = q.path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "run_checks") {
    const commands = parseMaybeArrayForCwdCheck(args.commands, false);
    if (!commands || commands.length === 0) return null;
    for (const c of commands) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const cCwd = c.cwd;
      if (typeof cCwd !== "string" || !isFullAbsolutePath(cCwd.trim())) return null;
      absTargets.push(cCwd.trim());
    }
  }
  if (absTargets.length === 0) return null;
  const existingDirs = absTargets.map(nearestExistingDirSync).filter((dir) => dir !== null);
  return findCommonExistingDirSync(existingDirs);
}
function formatCwdGuidance(toolName, kind) {
  const base = kind === "omitted" ? "Pass the active workspace root explicitly in 'cwd'" : "Pass an absolute workspace root in 'cwd'";
  if (toolName === "batch_search") {
    return kind === "omitted" ? `${base} (or pass an absolute 'path' on every query).` : `${base} (or omit 'cwd' and pass an absolute 'path' on every query).`;
  }
  if (toolName === "run_checks") {
    return kind === "omitted" ? `${base} (or pass an absolute 'cwd' on every command).` : `${base} (or omit 'cwd' and pass an absolute 'cwd' on every command).`;
  }
  return `${base}.`;
}
var CWD_SCHEMA_DESCRIPTION = "Abs workspace root (required if no roots/list; omit if paths abs)";
function buildApplyEditsToolDefinition(compat) {
  const preferStringEdits = compat.editsFormat === "string";
  const editsSchema = preferStringEdits ? {
    type: "string",
    description: 'JSON array string (1-50 files): [{"path","hunks"?:[{"target","replacement","startLine"?,"endLine"?,"replaceAll"?}],"create"?,"overwrite"?}]. Exact target in 1-based window (all if replaceAll). Nonempty hunks XOR full-file create. overwrite allows replacing via create. Native arrays also work, but call_mcp_tool can turn long ones into [].'
  } : {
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
              replaceAll: { type: "boolean" }
            },
            required: ["target", "replacement"]
          }
        },
        create: { type: "string" },
        overwrite: { type: "boolean" }
      },
      required: ["path"]
    }
  };
  const baseDesc = `Batch >=2 files or >=2 hunks in 1 file (never serial/parallel edit_file/write_file). One edits entry per file; exact target. Omit line bounds for a unique target (1-based). bestEffort(>=3); dryRun; verify(60s/4k,${MCP_CALL_BUDGET_SEC}s); diff +-2L; 8800B; abs cwd for external dirs.`;
  return {
    name: "apply_edits",
    description: preferStringEdits ? baseDesc : `${baseDesc} create XOR hunks; overwrite/replaceAll.`,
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
          maximum: MCP_CALL_BUDGET_SEC
        },
        maxVerifyChars: {
          type: "integer",
          minimum: 300,
          maximum: 7500
        }
      },
      required: ["edits"]
    }
  };
}
function createAgyFastServer(options = {}) {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;
  const savedEditsFormat = options.configEditsFormat ?? readSavedEditsFormatSync(env);
  const selectedTools = options.tools !== void 0 ? normalizeProvidedTools(options.tools) : void 0;
  const shouldRegister = (name) => !selectedTools || selectedTools.has(name);
  const schemaCompat = options.schemaCompat ?? parseSchemaCompatMode(env.AGY_FAST_SCHEMA_COMPAT) ?? "standard";
  const applySchemaCompat = (def) => schemaCompat === "minimal" ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) } : def;
  let hostCompat = resolveHostCompat({
    env,
    configEditsFormat: savedEditsFormat
  });
  let defaultCwd;
  const resolveToolArgs = (toolName, args) => {
    if (args.cwd !== void 0 && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    const isHomePath = rawCwd === "~" || rawCwd.startsWith("~/") || rawCwd.startsWith("~\\");
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd }
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred }
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). ${formatCwdGuidance(toolName, "omitted")}`
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred }
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. ${formatCwdGuidance(toolName, "omitted")}`
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: void 0 }
      };
    }
    if (!path9.isAbsolute(rawCwd) && !isHomePath) {
      if (defaultCwd) {
        return {
          ok: true,
          value: {
            ...args,
            cwd: normalizeFileCwdToDirSync(path9.resolve(defaultCwd, rawCwd))
          }
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}. ${formatCwdGuidance(toolName, "relative")}`
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}. ${formatCwdGuidance(toolName, "relative")}`
        };
      }
      const resolvedRelative = path9.resolve(getProcessCwd(), rawCwd);
      const normalized = normalizeFileCwdToDirSync(resolvedRelative);
      return {
        ok: true,
        value: {
          ...args,
          cwd: normalized === resolvedRelative ? rawCwd : normalized
        }
      };
    }
    if (isHomePath) {
      const expandedHome = expandHomeForCwdCheck(rawCwd, env);
      if (expandedHome) {
        return {
          ok: true,
          value: { ...args, cwd: normalizeFileCwdToDirSync(expandedHome) }
        };
      }
      return { ok: true, value: { ...args, cwd: rawCwd } };
    }
    return {
      ok: true,
      value: { ...args, cwd: normalizeFileCwdToDirSync(rawCwd) }
    };
  };
  const server = new McpStdioServer({
    name: "agy-fast",
    version: SERVER_VERSION,
    onInitialize: ({ clientInfo }) => {
      hostCompat = resolveHostCompat({
        clientInfo,
        env,
        configEditsFormat: savedEditsFormat
      });
    },
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== void 0 && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      const trimmed = rawCwd.trim();
      const isHome = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
      return !path9.isAbsolute(trimmed) && !isHome;
    },
    onWorkspaceRoots: (paths) => {
      defaultCwd = void 0;
      for (const candidate of paths) {
        try {
          if (fs9.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
        }
      }
    }
  });
  const wrapTool = (_toolName, handler) => async (args) => {
    const resolved = resolveToolArgs(_toolName, args);
    if (!resolved.ok) {
      return { text: resolved.error, isError: true };
    }
    return handler(resolved.value);
  };
  if (shouldRegister("batch_search")) {
    server.registerTool(
      applySchemaCompat({
        name: "batch_search",
        description: "Pack queries (multi-repo/dir) via per-query abs path (never parallel batch_search); glob includeDirs/onlyDirs; exclude; noIgnore skips .git/node_modules.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
            queries: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["text", "regex", "glob", "fuzzy", "git"],
                    description: "git=read-only"
                  },
                  pattern: { type: "string", description: "Query/git args" },
                  path: { type: "string", description: "Dir/file" },
                  glob: { type: "string", description: "*/{a,b} no |" },
                  exclude: { type: "array", items: { type: "string" } },
                  multiline: { type: "boolean" },
                  outputMode: {
                    type: "string",
                    enum: ["content", "files_with_matches", "count"]
                  },
                  fileType: { type: "string" },
                  sortBy: { type: "string", enum: ["path", "mtime"] },
                  caseSensitive: { type: "boolean" },
                  contextLines: { type: "integer" },
                  maxResults: { type: "integer" },
                  maxDepth: { type: "integer", minimum: 1, maximum: 32 },
                  noIgnore: { type: "boolean" },
                  includeDirs: { type: "boolean" },
                  onlyDirs: { type: "boolean" }
                },
                required: ["type", "pattern"]
              }
            },
            maxChars: { type: "integer" }
          },
          required: ["queries"]
        }
      }),
      wrapTool("batch_search", runBatchSearch)
    );
  }
  if (shouldRegister("apply_edits")) {
    server.registerTool(
      () => applySchemaCompat(buildApplyEditsToolDefinition(hostCompat)),
      wrapTool("apply_edits", runApplyEdits)
    );
  }
  if (shouldRegister("read_slices")) {
    server.registerTool(
      applySchemaCompat({
        name: "read_slices",
        description: "Batch cross-dir outlines via abs paths (TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; max 40) + <=120-line slices (never parallel quick_outline / read_slices). For >150 known lines total, prefer parallel read_file(StartLine, EndLine). slices: 1-based [start,end]; lineRanges: 'path:start-end,s2-e2'. 8800B max.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
            outlines: {
              type: "array",
              maxItems: 40,
              items: { type: "string" }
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
                      items: { type: "integer", minimum: 1 }
                    }
                  }
                },
                required: ["path", "ranges"]
              }
            },
            lineRanges: {
              type: "array",
              maxItems: 30,
              items: { type: "string" }
            },
            maxChars: { type: "integer", minimum: 1e3, maximum: 8800 }
          }
        }
      }),
      wrapTool("read_slices", runReadSlices)
    );
  }
  if (shouldRegister("quick_outline")) {
    server.registerTool(
      applySchemaCompat({
        name: "quick_outline",
        description: "Batch cross-dir symbol/section line-range outlines via abs paths (TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML; prefer 10-20, max 40; never parallel quick_outline / read_slices) before parallel ranged read_file(StartLine, EndLine). maxChars default 8500; 8800B max.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", description: CWD_SCHEMA_DESCRIPTION },
            paths: {
              type: "array",
              minItems: 1,
              maxItems: 40,
              items: { type: "string" }
            },
            maxChars: { type: "integer", minimum: 1e3, maximum: 8800 }
          },
          required: ["paths"]
        }
      }),
      wrapTool("quick_outline", runQuickOutline)
    );
  }
  if (shouldRegister("run_checks")) {
    server.registerTool(
      applySchemaCompat({
        name: "run_checks",
        description: `Batch ANY >=2 independent commands (NEVER parallel run_command) OR 1 noisy command (>4 KB); keep 1 short low-output command (<=120s) and >120s/long jobs on run_command. Windows auto-routes .ps1/PowerShell; shell overrides. outputMode 'compact' (default): 1-line pass summary + failures; 'full': stdout. concurrency=4, timeoutSec=120, ${MCP_CALL_BUDGET_SEC}s shared budget. maxChars=8000 (8800B max).`,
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
                  shell: { type: "string", enum: ["auto", "powershell", "pwsh", "cmd"] }
                },
                required: ["command"]
              }
            },
            concurrency: { type: "integer", minimum: 1, maximum: 8 },
            timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
            outputMode: { type: "string", enum: ["compact", "full"] },
            shell: { type: "string", enum: ["auto", "powershell", "pwsh", "cmd"] },
            maxChars: { type: "integer", minimum: 500, maximum: 8800 }
          },
          required: ["commands"]
        }
      }),
      wrapTool("run_checks", runChecks)
    );
  }
  return server;
}

// src/mcp-server.ts
function isDirectEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = fileURLToPath3(import.meta.url);
    if (entry === selfPath) return true;
    const realEntry = typeof fs11.realpathSync.native === "function" ? fs11.realpathSync.native(entry) : fs11.realpathSync(entry);
    const realSelf = typeof fs11.realpathSync.native === "function" ? fs11.realpathSync.native(selfPath) : fs11.realpathSync(selfPath);
    return process.platform === "win32" ? realEntry.toLowerCase() === realSelf.toLowerCase() : realEntry === realSelf;
  } catch {
    return false;
  }
}
async function main() {
  if (process.argv[2] === "--cli") {
    try {
      const { runAgyFastCli: runAgyFastCli2 } = await Promise.resolve().then(() => (init_cli_runner(), cli_runner_exports));
      process.exitCode = await runAgyFastCli2(process.argv.slice(3));
    } catch (err) {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}
`
      );
      process.exitCode = 1;
    }
    return;
  }
  const cliParsed = parseMcpServerCliArgs(process.argv.slice(2), process.env);
  if (!cliParsed.ok) {
    process.stderr.write(`Error: ${cliParsed.error}
`);
    process.exitCode = 1;
    return;
  }
  if (cliParsed.help) {
    printMcpServerHelp();
    return;
  }
  const server = createAgyFastServer({
    schemaCompat: cliParsed.schemaCompat,
    tools: cliParsed.tools
  });
  let flushing = false;
  const exitImmediately = () => {
    process.exit(0);
  };
  const flushAndExit = async () => {
    if (flushing) return;
    flushing = true;
    const failsafe = setTimeout(() => {
      process.exit(0);
    }, 150);
    failsafe.unref();
    const drainStdout = new Promise((resolve) => {
      try {
        process.stdout.end(() => resolve());
      } catch {
        resolve();
      }
    });
    try {
      await drainStdout;
    } finally {
      process.exit(0);
    }
  };
  process.stdout.on("error", (err) => {
    if (flushing || err.code === "EPIPE" || err.code === "EOF" || err.code === "ECONNRESET" || err.code === "ERR_STREAM_DESTROYED" || err.code === "ERR_STREAM_WRITE_AFTER_END") {
      exitImmediately();
    }
  });
  process.on("SIGINT", exitImmediately);
  process.on("SIGTERM", exitImmediately);
  if (process.platform === "win32") {
    process.on("SIGBREAK", exitImmediately);
  }
  server.listen(process.stdin, process.stdout, () => {
    void flushAndExit();
  });
}
if (isDirectEntrypoint()) {
  void main();
}
