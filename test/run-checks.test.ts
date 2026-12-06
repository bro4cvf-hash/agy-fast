import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runChecks } from "../src/tools/run-checks.js";
import {
  buildPowerShellUtf8Command,
  decodeProcessOutput,
  encodePowerShellCommand,
  execBinaryAsync,
  extractExplicitWindowsPowerShellInvocation,
  formatPowerShellCommand,
  MAX_PS_ENCODED_COMMAND_ARG_LEN,
  needsPowerShellOnWindows,
  parseWindowsCodePage,
  resetWindowsShellCache,
  resolveExplicitWindowsPowerShellExecPath,
  resolveWindowsPowerShell,
  unwrapTrivialWindowsPowerShellCommand,
  withNonInteractiveGitEnv,
} from "../src/utils/exec-utils.js";
import {
  fitSectionsToByteBudget,
  sliceSafeCharsTail,
  sliceUtf8BytesTail,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
  truncateWithNotice,
} from "../src/utils/output-filter.js";

describe("run_checks", () => {
  const nodeBin = JSON.stringify(process.execPath);

  it("executes multiple commands concurrently and compacts passing output", async () => {
    const start = Date.now();
    const res = await runChecks({
      concurrency: 3,
      outputMode: "compact",
      commands: [
        {
          name: "c1",
          command: `${nodeBin} -e "setTimeout(() => console.log('line1\\nline2\\nAll 10 tests passed'), 180)"`,
        },
        {
          name: "c2",
          command: `${nodeBin} -e "setTimeout(() => console.log('Build done in 0.2s'), 180)"`,
        },
        {
          name: "c3",
          command: `${nodeBin} -e "setTimeout(() => console.log('0 errors'), 180)"`,
        },
      ],
    });
    const elapsed = Date.now() - start;

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 3\/3 passed/);
    assert.match(res.text, /\[PASS \d+ms\] c1/);
    assert.match(res.text, /All 10 tests passed/);
    // Should clearly execute concurrently rather than 3 * 180ms = 540ms+ serially
    assert.ok(elapsed < 480, `Expected concurrent execution <480ms, got ${elapsed}ms`);
  });

  it("extracts error lines on failure and strips ANSI escape codes", async () => {
    const script = [
      "for (let i = 0; i < 40; i++) console.log('info step ' + i);",
      "console.error('\\x1b[31mError: TS2322 type mismatch at src/a.ts:12\\x1b[0m');",
      "console.log('progress 10%\\rprogress 100%');",
      "process.exitCode = 2;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      commands: [{ name: "typecheck", command: `${nodeBin} -e "${script}"` }],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 0\/1 passed, 1 failed/);
    assert.match(res.text, /FAIL \(exit 2\)/);
    assert.match(res.text, /Error: TS2322 type mismatch/);
    assert.doesNotMatch(res.text, /\x1b\[31m/);
    assert.match(res.text, /progress 100%/);
  });

  it("enforces command timeouts cleanly", async () => {
    const res = await runChecks({
      timeoutSec: 1,
      commands: [
        {
          name: "hang",
          command: `${nodeBin} -e "setTimeout(() => console.log('never'), 10000)"`,
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /TIMEOUT/);
  });

  it("finishes within the shared call budget and reports commands that never started", async () => {
    const budgetMs = 2_000;
    const start = Date.now();
    const res = await runChecks(
      {
        concurrency: 1,
        timeoutSec: 5,
        commands: [
          { name: "quick", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 300)"` },
          { name: "hang", command: `${nodeBin} -e "setTimeout(() => {}, 10000)"` },
          { name: "late", command: `${nodeBin} -e "console.log('late')"` },
        ],
      },
      budgetMs,
    );
    const elapsed = Date.now() - start;

    assert.ok(elapsed < budgetMs + 1_000, `call took ${elapsed}ms`);
    assert.match(res.text, /^Checks: 1\/3 passed, 1 failed, 1 not run \(call time budget of 2s used up/);
    assert.match(res.text, /\[PASS \d+ms\] quick/);
    assert.match(res.text, /## \[TIMEOUT \d+ms\] hang/);
    assert.match(res.text, /## \[NOT RUN\] late/);
  });

  it("supports full output mode and rejects invalid inputs", async () => {
    const full = await runChecks({
      outputMode: "full",
      commands: [`${nodeBin} -e "console.log('alpha\\nbeta\\ngamma')"`],
    });
    assert.equal(full.isError, false);
    assert.match(full.text, /alpha\nbeta\ngamma/);

    const empty = await runChecks({ commands: [] });
    assert.equal(empty.isError, true);

    const badSubCwd = await runChecks({
      commands: [{ name: "badcwd", command: "echo hi", cwd: "/nonexistent-agy-fast-dir-12345" }],
    });
    assert.equal(badSubCwd.isError, true);
    assert.match(badSubCwd.text, /does not exist/);

    // Non-string commands[i].cwd returns a clean validation error; boolean timeoutSec falls back
    const nonStrSubCwd = await runChecks({
      commands: [{ name: "bad-type", command: `${nodeBin} -e "0"`, cwd: 123 as unknown as string }],
    });
    assert.equal(nonStrSubCwd.isError, true);
    assert.match(nonStrSubCwd.text, /commands\[0\]\.cwd must be a string/);

    const boolTimeout = await runChecks({
      timeoutSec: false as unknown as number,
      commands: [{ name: "bool-timeout", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 1150)"` }],
    });
    assert.equal(boolTimeout.isError, false);
    assert.match(boolTimeout.text, /1\/1 passed/);
  });

  it("captures npm ERR! lines and respects tight maxChars across multiple failures", async () => {
    const npmErrScript = [
      "for (let i = 0; i < 80; i++) console.log('verbose build step number ' + i + ' padding padding');",
      "console.error('npm ERR! code ELIFECYCLE');",
      "console.error('npm ERR! errno 1');",
      "for (let i = 0; i < 40; i++) console.log('trailing line ' + i + ' padding padding');",
      "process.exitCode = 1;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      maxChars: 1200,
      commands: [
        { name: "npm-fail-1", command: `${nodeBin} -e "${npmErrScript}"` },
        { name: "npm-fail-2", command: `${nodeBin} -e "console.error('FAIL_TWO_MARKER'); process.exit(1)"` },
      ],
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 1200, `Exceeded maxChars: ${res.text.length}`);
    assert.match(res.text, /npm ERR! code ELIFECYCLE/);
    assert.match(res.text, /FAIL_TWO_MARKER/);
  });

  it("circuit-breaks corrupted commands (boolean/null) and accepts stringified JSON arrays", async () => {
    const bad = await runChecks({
      commands: [true, null] as unknown as never[],
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /nested argument serialization corruption/i);
    assert.match(bad.text, /commands\[0\]: received boolean \(true\)/);
    assert.match(bad.text, /commands\[1\]: received null/);

    const ok = await runChecks({
      commands: JSON.stringify([{ name: "json-ok", command: `${nodeBin} -e "console.log('ok')"` }]) as unknown as never[],
    });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /\[PASS/);
  });

  it("detects PowerShell syntax vs cross-platform commands and formats quoted executables", () => {
    assert.equal(
      needsPowerShellOnWindows('node "$env:USERPROFILE\\.gemini\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows('node "$Env:USERPROFILE\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("echo $ENV:PATH; echo $LastExitCode"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("Get-ChildItem src | Select-Object -First 5"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("if (Test-Path dist) { Write-Output $LASTEXITCODE }"),
      true,
    );
    assert.equal(needsPowerShellOnWindows("$x = 1; echo $x"), true);
    assert.equal(needsPowerShellOnWindows("echo $(Get-Date)"), true);
    assert.equal(needsPowerShellOnWindows('@("a", "b") -join ","'), true);

    // Cross-platform CLI tools and quoted patterns must NOT false-positive as PowerShell
    assert.equal(needsPowerShellOnWindows("npm test"), false);
    assert.equal(needsPowerShellOnWindows("npm run test-unit"), false);
    assert.equal(needsPowerShellOnWindows("start-server-and-test dev 3000 test"), false);
    assert.equal(needsPowerShellOnWindows("copy-webpack-plugin --version"), false);
    assert.equal(needsPowerShellOnWindows("wait-on http://localhost:3000 && npm test"), false);
    assert.equal(needsPowerShellOnWindows("start-storybook -p 6006"), false);
    assert.equal(needsPowerShellOnWindows("copy-files src dist"), false);
    assert.equal(needsPowerShellOnWindows("npm run build && test-runner"), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(set-cookie)"'), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(Get-Item)"'), false);
    assert.equal(needsPowerShellOnWindows('rg "(get-user|set-user)" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('node -e "console.log(JSON.stringify({ msg: \\"(get-id)\\" }))"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo '$env:PATH'"), false);
    assert.equal(needsPowerShellOnWindows('rg "\\$env:FOO" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('"D:\\Program Files\\nodejs\\node.exe" -e "console.log(1)"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo %USERPROFILE%"), false);
    assert.equal(
      needsPowerShellOnWindows('pwsh -NoProfile -Command "Write-Output ok"'),
      false,
    );

    // Quoted executable invocation vs PowerShell string expressions
    assert.equal(
      formatPowerShellCommand('"$Env:USERPROFILE\\bin\\tool.exe" --version'),
      '& "$Env:USERPROFILE\\bin\\tool.exe" --version',
    );
    assert.equal(
      formatPowerShellCommand("'C:\\Tools\\my`tool.exe' --help"),
      "& 'C:\\Tools\\my`tool.exe' --help",
    );
    assert.equal(formatPowerShellCommand('"hello" | Out-Null'), '"hello" | Out-Null');
    assert.equal(formatPowerShellCommand('"$Env:FOO" -eq "bar"'), '"$Env:FOO" -eq "bar"');
    assert.equal(formatPowerShellCommand('"{0}" -f $Env:USERNAME'), '"{0}" -f $Env:USERNAME');
    assert.equal(formatPowerShellCommand('"$Env:PATH".Split(\';\')'), '"$Env:PATH".Split(\';\')');
    assert.equal(formatPowerShellCommand('"$Env:USERPROFILE"[0]'), '"$Env:USERPROFILE"[0]');
    assert.equal(formatPowerShellCommand('"$Env:FOO" > out.txt'), '"$Env:FOO" > out.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" 2> err.txt'), '"$Env:FOO" 2> err.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" * 3'), '"$Env:FOO" * 3');
    assert.equal(formatPowerShellCommand('"$Env:A", "$Env:B"'), '"$Env:A", "$Env:B"');
    assert.equal(formatPowerShellCommand("'it''s' + $Env:FOO"), "'it''s' + $Env:FOO");
    assert.equal(formatPowerShellCommand('"a""b" -eq $Env:FOO'), '"a""b" -eq $Env:FOO');
    assert.equal(
      formatPowerShellCommand('node "$env:USERPROFILE\\a.js"'),
      'node "$env:USERPROFILE\\a.js"',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"\nGet-Date'),
      '"$env:FOO"\nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO" \nGet-Date'),
      '"$env:FOO" \nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"  \t\r\nGet-Date'),
      '"$env:FOO"  \t\r\nGet-Date',
    );
    assert.equal(needsPowerShellOnWindows('echo "C:\\\\" && Get-ChildItem'), true);
    assert.equal(needsPowerShellOnWindows('echo "foo``" && Get-ChildItem'), true);

    // UTF-8 prefix guards non-console hosts and avoids BOM
    const wrapped = buildPowerShellUtf8Command('Write-Output "ok"');
    assert.match(wrapped, /try \{ \[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\) \} catch \{\}/);
    assert.match(wrapped, /\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.ok(wrapped.endsWith('Write-Output "ok"'));
  });

  it("resolves pwsh -> powershell.exe -> null fallback chain and caches probe results", async () => {
    try {
      resetWindowsShellCache();
      const probed: string[] = [];
      const first = await resolveWindowsPowerShell(async (bin) => {
        probed.push(bin);
        return bin === "pwsh";
      });
      const cached = await resolveWindowsPowerShell(async (bin) => {
        probed.push(`unexpected-${bin}`);
        return false;
      });
      assert.equal(first, "pwsh");
      assert.equal(cached, "pwsh");
      assert.deepEqual(probed, ["pwsh"]);

      resetWindowsShellCache();
      const fallbackProbed: string[] = [];
      const second = await resolveWindowsPowerShell(async (bin) => {
        fallbackProbed.push(bin);
        return bin === "powershell.exe";
      });
      assert.equal(second, "powershell.exe");
      assert.deepEqual(fallbackProbed, ["pwsh", "powershell.exe"]);

      resetWindowsShellCache();
      const noneProbed: string[] = [];
      const third = await resolveWindowsPowerShell(async (bin) => {
        noneProbed.push(bin);
        return false;
      });
      assert.equal(third, null);
      assert.deepEqual(noneProbed, ["pwsh", "powershell.exe"]);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("routes unquoted Windows ';' chaining to PowerShell while keeping cmd.exe and PS 5.1-incompatible chains intact", () => {
    const mustRouteToPowerShell = [
      "agent-reach --version 2>&1; agent-reach --help 2>&1",
      "git status; git diff --stat",
      "node -v ; npm -v ; python --version",
      'echo "a && b"; echo "c || d"',
      "echo 'a && b'; echo 'c || d'",
      'echo "a; b"; echo "c; d"',
      'echo "C:\\\\"; echo ok',
      "echo a | findstr a; echo b",
      "dir C:\\; dir D:\\",
      '& "C:\\bin\\a.exe" -v; & "C:\\bin\\b.exe" -v',
      'echo a | & "C:\\bin\\b.exe"; echo c',
      'git log -n 5 --format="%h %s"; git status',
      'echo "set FOO=bar"; echo baz',
      'echo "if errorlevel 1"; echo baz',
      'echo "2>nul"; echo baz',
      "npm run build && echo $LASTEXITCODE; echo done",
      "call-api --check; echo done",
      "rem-tool --version; rem-tool --help",
      "goto-def --check; echo done",
    ];
    for (const cmd of mustRouteToPowerShell) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        true,
        `Expected PowerShell routing for: ${cmd}`,
      );
    }

    const mustStayOnCmd = [
      // Quoted semicolons only
      `node -e "console.log('a; b')"`,
      "echo 'foo; bar'",
      // Compact non-whitespace semicolon parameters
      "java -cp a.jar;b.jar Main",
      'java -cp a.jar;"C:\\Program Files\\b.jar" Main',
      'java -cp "C:\\a.jar";b.jar Main',
      'java -cp "C:\\a.jar";"C:\\b.jar" Main',
      "msbuild /p:Configuration=Release;Platform=x64",
      "cmake -DCMAKE_PREFIX_PATH=C:\\a;C:\\b .",
      "foo --opt=a;b",
      // Explicit cmd.exe env vars and syntax
      "echo %USERPROFILE%; echo done",
      'echo "%USERPROFILE%"; echo done',
      "echo %ProgramFiles(x86)%; echo done",
      "set FOO=bar; echo baz",
      "@set FOO=bar; echo baz",
      'set "FOO=bar"; echo baz',
      '@set "FOO=bar"; echo baz',
      'echo ok; set "FOO=bar"',
      "set /a x=1; echo done",
      "setlocal; echo done",
      "if errorlevel 1 echo fail; echo done",
      "if not exist dist mkdir dist; echo done",
      "if defined NODE_ENV echo ok; echo done",
      'if /i "a"=="A" echo eq; echo done',
      'if "a"=="b" echo eq; echo done',
      'for /f "tokens=1" %i in (a.txt) do echo %i; echo done',
      "cd /d D:\\project; dir",
      "rem note; see docs",
      ":: note; see docs",
      "echo a 2>nul; echo b 2>nul",
      // Mixed unquoted ';' with PowerShell 5.1-incompatible chain operators
      "npm run build && npm test; echo done",
      "npm test || echo fail; echo done",
      "echo a & echo b; echo c",
      '"C:\\bin\\a.exe" & echo b; echo c',
      "echo a&echo b; echo c",
      // Escaped, trailing, or leading semicolons
      "find . -exec echo {} \\; -print",
      "echo foo^; bar",
      "echo foo`; bar",
      "git status;",
      "git status;   ",
      "git status;   \n",
      "; echo leading",
    ];
    for (const cmd of mustStayOnCmd) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        false,
        `Expected cmd.exe routing for: ${cmd}`,
      );
    }
  });

  it("routes multiline commands and statement-start '&' call operators to PowerShell while preserving cmd.exe '&'", () => {
    const mustRouteToPowerShell = [
      // Multiline commands (cmd.exe /c drops everything after the first newline)
      "echo line1\necho line2",
      "git status\r\ngit diff --stat",
      "git status;   \ngit diff",
      'node -e "console.log(1)"\nnode -e "console.log(2)"',
      // Leading & statement-start PowerShell call operator '&'
      '& "C:\\Program Files\\nodejs\\node.exe" -v',
      "  & 'C:\\Tools\\my tool.exe' --help",
      "& $nodeExe --version",
      "& $env:NODE_EXE --version",
      "echo hi; & \"C:\\bin\\b.exe\" -v",
      "echo hi;&\"C:\\bin\\b.exe\" -v",
      "echo hi | & \"C:\\bin\\b.exe\"",
      "(& \"C:\\bin\\a.exe\")",
      // $env:... and $var = alongside cmd '&' remain routed to PowerShell
      'node "$env:FOO" & echo done',
      "echo a & $env:FOO",
      "$x = 1 & echo $x",
    ];
    for (const cmd of mustRouteToPowerShell) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        true,
        `Expected PowerShell routing for: ${JSON.stringify(cmd)}`,
      );
    }

    const mustStayOnCmd = [
      // Single-line commands with trailing newline only
      "npm test\n",
      "  echo ok  \r\n",
      // Binary cmd.exe '&' command separators, redirections, and quoted '&'
      "echo a & echo b",
      "echo a&echo b",
      '"C:\\bin\\a.exe" & echo b',
      'echo a & "C:\\bin\\b.exe"',
      "echo a 2>&1",
      'echo "& foo"',
      "echo '& foo'",
      "echo a && echo b",
      "echo a &",
    ];
    for (const cmd of mustStayOnCmd) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        false,
        `Expected cmd.exe routing for: ${JSON.stringify(cmd)}`,
      );
    }

    // UTF-16LE Base64 encoding used by -EncodedCommand round-trips braces, quotes, newlines, and Unicode
    const sampleScript = 'Write-Output "✔ {a}"\nWrite-Output \'b\'';
    const b64 = encodePowerShellCommand(sampleScript);
    assert.equal(Buffer.from(b64, "base64").toString("utf16le"), sampleScript);
  });

  it("decodes UTF-8, truncated UTF-8 tails, and legacy codepage buffers cleanly", () => {
    assert.equal(parseWindowsCodePage("Active code page: 936\r\n"), "gb18030");
    assert.equal(parseWindowsCodePage("Active code page: 866\r\n"), "ibm866");
    assert.equal(parseWindowsCodePage("Active code page: 874\r\n"), "windows-874");
    assert.equal(parseWindowsCodePage("Active code page: 1253\r\n"), "windows-1253");
    assert.equal(parseWindowsCodePage("Active code page: 1255\r\n"), "windows-1255");
    assert.equal(parseWindowsCodePage("Active code page: 1257\r\n"), "windows-1257");
    assert.equal(parseWindowsCodePage("Active code page: 1258\r\n"), "windows-1258");
    assert.equal(parseWindowsCodePage("Active code page: 65001\r\n"), null);
    assert.equal(parseWindowsCodePage("no digits here"), null);

    const utf8 = Buffer.from("中文 UTF-8 输出 OK", "utf8");
    assert.equal(decodeProcessOutput(utf8, false, "gb18030"), "中文 UTF-8 输出 OK");

    // Simulate maxOutputBytes cutting a 3-byte UTF-8 character mid-sequence
    const midCut = Buffer.concat([Buffer.from("中文", "utf8"), Buffer.from([0xe8, 0xbe])]);
    assert.equal(decodeProcessOutput(midCut, true, "gb18030"), "中文");

    // GBK bytes for "'x' 不是"
    const gbk = Buffer.from("27782720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(gbk, false, "gb18030"), "'x' 不是");

    // Multi-line pure GBK preserves line endings and decodes every line
    const multiGbk = Buffer.from("27782720b2bbcac70d0a27792720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(multiGbk, false, "gb18030"), "'x' 不是\r\n'y' 不是");

    // Mixed UTF-8 + GBK lines (e.g. chained `python && node` on Windows CP936)
    // must keep valid UTF-8 lines intact instead of turning the whole buffer into mojibake
    const mixed = Buffer.concat([
      Buffer.from("ℹ pass 11\r\n", "utf8"),
      Buffer.from("构建产物校验通过 → 404\n", "utf8"),
      Buffer.from("27782720b2bbcac70d0a", "hex"),
      Buffer.from("尾部 UTF-8 保留", "utf8"),
    ]);
    assert.equal(
      decodeProcessOutput(mixed, false, "gb18030"),
      "ℹ pass 11\r\n构建产物校验通过 → 404\n'x' 不是\r\n尾部 UTF-8 保留",
    );

    // Mixed GBK line followed by a UTF-8 final line truncated mid-character
    const mixedTrunc = Buffer.concat([
      Buffer.from("27782720b2bbcac70a", "hex"),
      Buffer.from("中文", "utf8"),
      Buffer.from([0xe8, 0xbe]),
    ]);
    assert.equal(decodeProcessOutput(mixedTrunc, true, "gb18030"), "'x' 不是\n中文");
  });

  it("folds oversized command output with Head-Tail preservation and UTF-8/surrogate safety", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    // Direct unit checks on Head-Tail helpers (ASCII, CJK, 4-byte emoji)
    const lines = [
      "HEAD_ROOT_CAUSE: TypeError at src/app.ts:12",
      ...Array.from({ length: 80 }, (_, i) => `middle noise line ${i}: ${"x".repeat(40)}`),
      "TAIL_FINAL_SUMMARY: 1 failed, 42 passed (1.2s)",
    ];
    const bigText = lines.join("\n");
    const folded = truncateHeadTailWithNotice(bigText, 420);
    assert.ok(folded.length <= 420, `expected <=420 chars, got ${folded.length}`);
    assert.match(folded, /HEAD_ROOT_CAUSE/);
    assert.match(folded, /\[truncated: folded \d+ middle chars; total \d+ chars\]/);
    assert.match(folded, /TAIL_FINAL_SUMMARY/);

    const emojiText = "头部日志🚀\n" + "中间数据🔥测试".repeat(200) + "\n尾部汇总✅完成";
    const foldedBytes = truncateHeadTailWithByteNotice(emojiText, 260);
    assert.ok(
      Buffer.byteLength(foldedBytes, "utf8") <= 260,
      `expected <=260 UTF-8 bytes, got ${Buffer.byteLength(foldedBytes, "utf8")}`,
    );
    assert.match(foldedBytes, /头部日志/);
    assert.match(foldedBytes, /\[truncated: folded \d+ middle bytes; total \d+ bytes\]/);
    assert.match(foldedBytes, /尾部汇总✅完成/);
    assert.equal(loneSurrogateRe.test(foldedBytes), false);

    // Tail slicers never create lone UTF-16 surrogates
    assert.equal(loneSurrogateRe.test(sliceSafeCharsTail("a" + "🚀".repeat(20), 5)), false);
    assert.equal(loneSurrogateRe.test(sliceUtf8BytesTail("a" + "🚀".repeat(20), 6)), false);
    assert.ok(Buffer.byteLength(sliceUtf8BytesTail("中文🚀测试", 7), "utf8") <= 7);

    // fitSectionsToByteBudget in head-tail mode preserves head + tail under tight byte cap
    const fitted = fitSectionsToByteBudget([emojiText], 500, 260, "\n\n", "head-tail");
    assert.ok(Buffer.byteLength(fitted, "utf8") <= 260);
    assert.match(fitted, /头部日志/);
    assert.match(fitted, /尾部汇总✅完成/);

    // Multi-section fitSectionsToByteBudget where BOTH maxChars and maxBytes bind must preserve all section headers
    const multiMixed = fitSectionsToByteBudget(
      [
        "## [FAIL] check-1\n" + "a".repeat(4500),
        "## [FAIL] check-2\n" + "b".repeat(4500),
        "## [FAIL] check-3\n" + "中".repeat(450) + "c".repeat(6000),
      ],
      8000,
      8800,
      "\n\n",
      "head-tail",
    );
    assert.ok(multiMixed.length <= 8000);
    assert.ok(Buffer.byteLength(multiMixed, "utf8") <= 8800);
    assert.match(multiMixed, /## \[FAIL\] check-1/);
    assert.match(multiMixed, /## \[FAIL\] check-2/);
    assert.match(multiMixed, /## \[FAIL\] check-3/);

    // Tight budgets on huge inputs never produce 0-content notices
    const tinyCharTrunc = truncateWithNotice("a".repeat(1_000_000), 49);
    assert.ok(tinyCharTrunc.length <= 49);
    assert.ok(!tinyCharTrunc.startsWith("\n... [truncated: showed 0"));
    const tinyByteTrunc = truncateWithByteNotice("a".repeat(1_000_000), 56);
    assert.ok(Buffer.byteLength(tinyByteTrunc, "utf8") <= 56);
    assert.ok(!tinyByteTrunc.startsWith("\n... [truncated: showed 0"));

    // End-to-end run_checks compact + full modes preserve actual stdout/stderr head AND tail
    // (dynamic token construction ensures tokens never appear in the echoed `$ node -e ...` line)
    const script = [
      "const h = String.fromCharCode(70,73,82,83,84) + '_OUT_HEAD';",
      "const t = String.fromCharCode(84,65,73,76) + '_OUT_END';",
      "console.error(h + ': Error in module A');",
      "for (let i = 0; i < 60; i++) console.error('Error: duplicate noisy failure line ' + i + ' ' + 'z'.repeat(60));",
      "console.error(t + ': 61 errors found in suite');",
      "process.exitCode = 1;",
    ].join(" ");
    const compactRes = await runChecks({
      outputMode: "compact",
      maxChars: 900,
      commands: [{ name: "head-tail-compact", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(compactRes.isError, false);
    assert.ok(compactRes.text.length <= 900);
    assert.match(compactRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(compactRes.text, /\[truncated: \d+ lines omitted\]/);
    assert.match(compactRes.text, /TAIL_OUT_END: 61 errors found in suite/);

    const fullRes = await runChecks({
      outputMode: "full",
      maxChars: 900,
      commands: [{ name: "head-tail-full", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(fullRes.isError, false);
    assert.ok(fullRes.text.length <= 900);
    assert.match(fullRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(fullRes.text, /\[truncated: folded \d+ middle chars; total [3-9]\d{3,} chars\]/);
    assert.match(fullRes.text, /TAIL_OUT_END: 61 errors found in suite/);
  });

  it("water-fills unused budget in full mode (with head-tail) and uses 2-pass tiered PASS+FAIL pooling in compact mode", async () => {
    const richCmd = (tag: string) =>
      `${nodeBin} -e "for (let i = 0; i < 60; i++) console.log('${tag}_LINE_' + String(i).padStart(2, '0') + '_' + 'x'.repeat(30)); console.log('${tag}' + '_END_TAIL');"`;

    const fullWf = await runChecks({
      outputMode: "full",
      maxChars: 8000,
      concurrency: 4,
      commands: [
        { name: "empty-1", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-2", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-3", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-4", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "rich-1", command: richCmd("RICH1") },
        { name: "rich-2", command: richCmd("RICH2") },
        { name: "rich-3", command: richCmd("RICH3") },
        { name: "rich-4", command: richCmd("RICH4") },
      ],
    });
    assert.equal(fullWf.isError, false);
    assert.ok(fullWf.text.length <= 8000);
    assert.ok(Buffer.byteLength(fullWf.text, "utf8") <= 8_800);
    for (const tag of ["RICH1", "RICH2", "RICH3", "RICH4"]) {
      const matches = fullWf.text.match(new RegExp(`${tag}_LINE_\\d{2}_`, "g")) ?? [];
      assert.ok(matches.length >= 30, `Expected >=30 lines for ${tag}, got ${matches.length}`);
      assert.match(fullWf.text, new RegExp(`${tag}_END_TAIL`));
    }

    // Compact mode: PASS + short FAIL donate unused space to long FAIL; dynamic tokens avoid command-echo false positives
    const longFailScript = [
      "console.log('> @app/web@1.0.0 build');",
      "console.log('> vite build');",
      "console.log('vite v5.4.0 building for production...');",
      "console.log('transforming...');",
      "console.log('✓ 40 modules transformed.');",
      "console.log('rendering chunks...');",
      "console.log('computing gzip size...');",
      "for (let i = 0; i < 15; i++) console.log('dist/assets/chunk-' + i + '.js   12.34 kB │ gzip: 4.12 kB');",
      "console.log('✓ built in 1.10s');",
      "console.error('src/root.ts(1,1): error TS2304: FIRST_' + 'LONG_FAIL_ROOT');",
      "for (let i = 0; i < 45; i++) console.error('src/mid-' + i + '.ts(10,2): error TS2322: cascade line ' + i + ' ' + 'a'.repeat(30));",
      "console.error('src/end.ts(99,5): error TS2345: FINAL_' + 'LONG_FAIL_TAIL');",
      "process.exitCode = 1;",
    ].join(" ");

    const compactWf = await runChecks({
      outputMode: "compact",
      maxChars: 2400,
      commands: [
        { name: "pass-verbose", command: `${nodeBin} -e "console.log('PASS_SUMMARY: ' + 'p'.repeat(420) + ' passed')"` },
        { name: "fail-short", command: `${nodeBin} -e "console.error('Error: SHORT_' + 'FAIL_ONLY'); process.exit(1)"` },
        { name: "fail-long", command: `${nodeBin} -e ${JSON.stringify(longFailScript)}` },
      ],
    });
    assert.equal(compactWf.isError, false);
    assert.ok(compactWf.text.length <= 2400);
    assert.match(compactWf.text, /Error: SHORT_FAIL_ONLY/);
    assert.match(compactWf.text, /FIRST_LONG_FAIL_ROOT/);
    assert.match(compactWf.text, /FINAL_LONG_FAIL_TAIL/);
    const longFailSection = compactWf.text.split("## [FAIL")[2] ?? "";
    assert.ok(longFailSection.length > 1400, `Expected water-filled fail-long > 1400 chars, got ${longFailSection.length}`);

    // Mixed ASCII neutral lines + dense CJK failure lines must converge and preserve CJK tail <= 8800 UTF-8 bytes
    const mixedCjkScript = [
      "for (let i = 0; i < 400; i++) console.log('ascii neutral build log ' + i + ' ' + 'a'.repeat(30));",
      "console.error('Error: 首个中文根因_' + 'CJK_ROOT');",
      "for (let i = 0; i < 120; i++) console.error('Error: 中文编译报错详情行_' + i + '_类型不匹配需要检查字段定义和接口约束');",
      "console.error('Error: 最终中文尾部_' + 'CJK_TAIL_FINAL');",
      "process.exitCode = 1;",
    ].join(" ");
    const cjkRes = await runChecks({
      outputMode: "compact",
      maxChars: 8000,
      commands: [{ name: "cjk-mixed", command: `${nodeBin} -e ${JSON.stringify(mixedCjkScript)}` }],
    });
    assert.equal(cjkRes.isError, false);
    assert.ok(Buffer.byteLength(cjkRes.text, "utf8") <= 8_800);
    assert.match(cjkRes.text, /首个中文根因_CJK_ROOT/);
    assert.match(cjkRes.text, /最终中文尾部_CJK_TAIL_FINAL/);
    assert.doesNotMatch(cjkRes.text, /\uFFFD/);

    // Long-named PASS-heavy batch at tight maxChars: 550 must NEVER starve the sole FAIL command
    const longNamePasses = Array.from({ length: 10 }, (_, i) => ({
      name: `very-long-workspace-package-check-name-${String(i).padStart(2, "0")}`,
      command: `${nodeBin} -e "console.log('ok')"`,
    }));
    const starveRes = await runChecks({
      outputMode: "compact",
      maxChars: 550,
      concurrency: 4,
      commands: [
        ...longNamePasses,
        {
          name: "sole-fail",
          command: `${nodeBin} -e "console.error('Error: MUST_SEE_' + 'FAIL_CAUSE'); process.exit(1)"`,
        },
      ],
    });
    assert.equal(starveRes.isError, false);
    assert.ok(starveRes.text.length <= 550);
    assert.match(starveRes.text, /MUST_SEE_FAIL_CAUSE/);

    // Multiple long [NOT RUN] commands must share capped budget so timed-out command still keeps its output
    const notRunStarve = await runChecks({
      outputMode: "compact",
      concurrency: 1,
      maxChars: 800,
      commands: [
        {
          name: "timeout-cmd",
          timeoutSec: 1,
          command: `${nodeBin} -e "console.error('HANG_' + 'ROOT_CAUSE'); setTimeout(() => {}, 5000)"`,
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          name: `not-run-${i}`,
          command: `${nodeBin} -e "const huge = '${"x".repeat(300)}'; console.log(huge)"`,
        })),
      ],
    }, 1050);
    assert.equal(notRunStarve.isError, false);
    assert.ok(notRunStarve.text.length <= 800);
    assert.match(notRunStarve.text, /TIMED OUT/);
    assert.match(notRunStarve.text, /HANG_ROOT_CAUSE/);
    assert.match(notRunStarve.text, /\[NOT RUN\] not-run-0/);
  });

  it("transparently unwraps only safe Windows powershell -Command wrappers around allowlisted CLI binaries", () => {
    // Safe allowlisted single-command wrappers -> unwrapped
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "git status --short"'),
      "git status --short",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell.exe -NoProfile -NonInteractive -NoLogo -c "npm test"'),
      "npm test",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("pwsh -NoP -Command 'rg \"foo bar\" src'"),
      'rg "foo bar" src',
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("powershell -NoProfile -Command git log -n 5 --oneline"),
      "git log -n 5 --oneline",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('pwsh.exe -c "pytest -q tests/test_auth.py"'),
      "pytest -q tests/test_auth.py",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "go test ./..."'),
      "go test ./...",
    );

    // Unsafe aliases, cmdlets, pipes, env vars, quoting edge cases, or extra flags -> NEVER unwrapped
    const mustKeepOriginal = [
      'powershell -Command "del temp.txt"',
      'powershell -Command "rm -Recurse -Force build"',
      'powershell -Command "ls -la"',
      'powershell -Command "dir"',
      'powershell -Command "echo hello"',
      'powershell -Command "curl https://example.com"',
      'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      'powershell -Command "git status | findstr M"',
      'powershell -Command "git status && npm test"',
      'powershell -Command "git status; npm test"',
      'powershell -Command "git status > out.txt"',
      'powershell -Command "git log -n 5 --format=%H"',
      `powershell -Command "git log -n 5 --format='%h %s'"`,
      'powershell -Command "node -e $env:FOO"',
      'powershell -Command "git status" && echo done',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      'powershell -File build.ps1',
      'powershell -EncodedCommand Z2l0IHN0YXR1cw==',
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "git.ps1 status"',
      'powershell -Command "./git status"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      "powershell -Command 'rg \"foo\\\\\" src'",
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "rg foo\\\\\\\\"',
      'powershell -Command "rg \u2018foo bar\u2019 src"',
      'powershell -Command "git log \u2013oneline"',
      'powershell -Command "git\u00a0status"',
      "git status --short",
    ];
    for (const cmd of mustKeepOriginal) {
      assert.equal(
        unwrapTrivialWindowsPowerShellCommand(cmd),
        cmd,
        `Must NOT unwrap: ${cmd}`,
      );
    }
  });

  if (process.platform === "win32") {
    it("executes PowerShell $env: variables, UTF-8 Unicode output, and cmdlets cleanly on Windows", async () => {
      const prev = process.env.AGY_FAST_PWSH_TEST;
      process.env.AGY_FAST_PWSH_TEST = "pwsh_env_expanded_ok";
      try {
        const res = await runChecks({
          outputMode: "full",
          commands: [
            {
              name: "win-ps-env",
              command: `${nodeBin} -e "console.log(process.argv[1])" "$Env:AGY_FAST_PWSH_TEST"`,
            },
            {
              name: "win-ps-unicode",
              command: 'Write-Output "✔ 🚀 $Env:AGY_FAST_PWSH_TEST"',
            },
            {
              name: "win-missing-cmd-encoding",
              command: "agy_fast_nonexistent_cmd_xyz --version",
            },
          ],
        });
        assert.equal(res.isError, false);
        assert.match(res.text, /Checks: 2\/3 passed, 1 failed/);
        assert.match(res.text, /✔ 🚀 pwsh_env_expanded_ok/);
        assert.doesNotMatch(res.text, /\uFFFD/);
      } finally {
        if (prev === undefined) {
          delete process.env.AGY_FAST_PWSH_TEST;
        } else {
          process.env.AGY_FAST_PWSH_TEST = prev;
        }
      }
    });

    it("executes unquoted ';'-chained commands end-to-end on Windows without cmd.exe swallowing trailing commands", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-semicolon-chain",
            command: `node -e "console.log('SEMI_' + 'FIRST')" 2>&1; node -e "console.log('SEMI_' + 'SECOND')" 2>&1`,
          },
          {
            name: "win-semicolon-call-op",
            command: `& ${nodeBin} -e "console.log('CALL_' + 'ONE')" 2>&1; & ${nodeBin} -e "console.log('CALL_' + 'TWO')" 2>&1`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /SEMI_FIRST[\r\n]+SEMI_SECOND/);
      assert.match(res.text, /CALL_ONE[\r\n]+CALL_TWO/);
    });

    it("executes explicit powershell -Command scripts directly with -NoProfile and UTF-8 OutputEncoding on Windows", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "explicit-ps-double-quoted",
            command:
              'powershell -Command "Write-Output \'✔ 🚀 中文\'; Get-Item package.json | Select-Object -ExpandProperty Name"',
          },
          {
            name: "explicit-ps-single-quoted-pipe",
            command:
              "powershell -Command 'Write-Output \"single-pipe-ok\" | ForEach-Object { $_ }'",
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /✔ 🚀 中文/);
      assert.match(res.text, /package\.json/);
      assert.match(res.text, /single-pipe-ok/);
      assert.doesNotMatch(res.text, /\uFFFD/);
      assert.doesNotMatch(res.text, /Set-PSReadLineOption/);
    });

    it("executes multiline commands, leading '&' call operators, braces/quotes, exit codes, and >24KB temp-file fallback on Windows", async () => {
      const singleQuotedNodeBin = `'${process.execPath.replace(/'/g, "''")}'`;
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-multiline-auto",
            command: [
              `node -e "console.log('ML_LINE_' + '1')"`,
              `node -e "console.log('ML_LINE_' + '2')"`,
            ].join("\n"),
          },
          {
            name: "win-leading-call-dq",
            command: `& ${nodeBin} -e "console.log('CALL_DQ_' + 'OK')"`,
          },
          {
            name: "win-leading-call-sq",
            command: `& ${singleQuotedNodeBin} -e "console.log('CALL_SQ_' + 'OK')"`,
          },
          {
            name: "win-leading-call-var",
            command: `$n = ${singleQuotedNodeBin}; & $n -e "console.log('CALL_VAR_' + 'OK')"`,
          },
          {
            name: "win-ps-braces-and-quotes",
            shell: "powershell",
            command: [
              '$items = @("a `"b`" c")',
              `$items | ForEach-Object { "BRACE_OK:[$_]" }`,
              `if ($true) { & ${nodeBin} -e 'console.log(JSON.stringify({ ok: true, count: 42 }))' }`,
            ].join("\n"),
          },
          {
            name: "win-ps-nonzero-native",
            shell: "powershell",
            command: `${nodeBin} -e "process.exit(2)"`,
          },
          {
            name: "win-ps-nonzero-exit",
            shell: "powershell",
            command: 'Write-Output "BEFORE_EXIT_3"\nexit 3',
          },
          {
            name: "win-ps-nonzero-throw",
            shell: "powershell",
            command: 'throw "PS_BOOM_ERR"',
          },
        ],
      });

      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 5\/8 passed, 3 failed/);
      assert.match(res.text, /ML_LINE_1[\r\n]+ML_LINE_2/);
      assert.match(res.text, /CALL_DQ_OK/);
      assert.match(res.text, /CALL_SQ_OK/);
      assert.match(res.text, /CALL_VAR_OK/);
      assert.match(res.text, /BRACE_OK:\[a "b" c\]/);
      assert.match(res.text, /\{"ok":true,"count":42\}/);
      assert.match(res.text, /## \[FAIL \(exit \d+\)\] win-ps-nonzero-native/);
      assert.match(res.text, /## \[FAIL \(exit 3\)\] win-ps-nonzero-exit/);
      assert.match(res.text, /BEFORE_EXIT_3/);
      assert.match(res.text, /## \[FAIL \(exit 1\)\] win-ps-nonzero-throw/);
      assert.match(res.text, /PS_BOOM_ERR/);

      // Oversized PowerShell script (>24KB base64) falls back to UTF-8 BOM temp .ps1 file,
      // propagates exit codes, and cleans up its temp directory afterward.
      const padLen = Math.ceil(MAX_PS_ENCODED_COMMAND_ARG_LEN / 2);
      const largePassCmd = `$pad = '${"x".repeat(padLen)}'\nWrite-Output "LARGE_OK:$($pad.Length):✔"`;
      const largeFailCmd = `$pad = '${"y".repeat(padLen)}'\n& ${nodeBin} -e "process.exit(4)"`;
      assert.ok(encodePowerShellCommand(buildPowerShellUtf8Command(largePassCmd)).length > MAX_PS_ENCODED_COMMAND_ARG_LEN);

      const beforeEntries = new Set(await fs.readdir(os.tmpdir()));
      const largeRes = await runChecks({
        outputMode: "full",
        shell: "powershell",
        commands: [
          { name: "large-pass", command: largePassCmd },
          { name: "large-fail", command: largeFailCmd },
        ],
      });
      const afterEntries = await fs.readdir(os.tmpdir());
      const leakedPsDirs = afterEntries.filter(
        (entry) => entry.startsWith("agy-fast-ps-") && !beforeEntries.has(entry),
      );
      assert.deepEqual(leakedPsDirs, []);
      assert.equal(largeRes.isError, false);
      assert.match(largeRes.text, /Checks: 1\/2 passed, 1 failed/);
      assert.match(largeRes.text, new RegExp(`LARGE_OK:${padLen}:✔`));
      assert.match(largeRes.text, /## \[FAIL \(exit 4\)\] large-fail/);
    });

    it("falls back cleanly without crashing when taskkill is unavailable on command timeout", async () => {
      const savedEnv = { ...process.env };
      const savedPath = process.env.PATH;
      const savedSystemRoot = process.env.SystemRoot;
      const savedWindir = process.env.WINDIR;
      try {
        // 1. Empty PATH with intact SystemRoot resolves System32\taskkill.exe directly
        process.env.PATH = "";
        const resWithSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resWithSysRoot.timedOut, true);
        assert.notEqual(resWithSysRoot.signal, "SIGKILL");
        assert.ok(resWithSysRoot.durationMs < 1400, `expected prompt termination, got ${resWithSysRoot.durationMs}ms`);

        // 2. Empty PATH + missing SystemRoot/WINDIR emits async spawn ENOENT, handled by error listener + fallbackKill
        delete process.env.SystemRoot;
        delete process.env.WINDIR;
        const resNoTaskkill = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resNoTaskkill.timedOut, true);
        assert.notEqual(resNoTaskkill.signal, "SIGKILL");
        assert.ok(resNoTaskkill.durationMs < 1400, `expected fallbackKill before settle timer, got ${resNoTaskkill.durationMs}ms`);

        // 3. Invalid SystemRoot (nonexistent bin + invalid cwd) also emits async ENOENT handled by fallbackKill
        process.env.SystemRoot = path.join(os.tmpdir(), "agy-fast-nonexistent-sysroot");
        const resBadSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resBadSysRoot.timedOut, true);
        assert.notEqual(resBadSysRoot.signal, "SIGKILL");
        assert.ok(resBadSysRoot.durationMs < 1400, `expected fallbackKill before settle timer, got ${resBadSysRoot.durationMs}ms`);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        if (savedSystemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = savedSystemRoot;
        if (savedWindir === undefined) delete process.env.WINDIR;
        else process.env.WINDIR = savedWindir;
      }
    });
  }

  it("injects non-interactive git env defaults without overriding caller values", async () => {
    const base: NodeJS.ProcessEnv = { CUSTOM_VAR: "keep" };
    const defaulted = withNonInteractiveGitEnv(base);
    assert.equal(defaulted.CUSTOM_VAR, "keep");
    assert.equal(defaulted.GIT_TERMINAL_PROMPT, "0");
    assert.equal(defaulted.GCM_INTERACTIVE, "never");
    assert.equal(base.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(base.GCM_INTERACTIVE, undefined);

    const overridden = withNonInteractiveGitEnv({
      GIT_TERMINAL_PROMPT: "1",
      GCM_INTERACTIVE: "always",
    });
    assert.equal(overridden.GIT_TERMINAL_PROMPT, "1");
    assert.equal(overridden.GCM_INTERACTIVE, "always");

    // Plain shallow-cloned env objects on Windows must respect case-insensitive caller keys
    const winLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "win32",
    );
    assert.equal(winLower.git_terminal_prompt, "1");
    assert.equal(winLower.gcm_interactive, "auto");
    assert.equal(winLower.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(winLower.GCM_INTERACTIVE, undefined);

    const posixLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "linux",
    );
    assert.equal(posixLower.GIT_TERMINAL_PROMPT, "0");
    assert.equal(posixLower.GCM_INTERACTIVE, "never");

    const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
    const prevGcm = process.env.GCM_INTERACTIVE;
    try {
      delete process.env.GIT_TERMINAL_PROMPT;
      delete process.env.GCM_INTERACTIVE;
      const defaultRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-default",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /\b0 never\b/);

      process.env.GIT_TERMINAL_PROMPT = "1";
      process.env.GCM_INTERACTIVE = "auto";
      const overrideRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-override",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(overrideRes.isError, false);
      assert.match(overrideRes.text, /\b1 auto\b/);
    } finally {
      if (prevPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = prevPrompt;
      if (prevGcm === undefined) delete process.env.GCM_INTERACTIVE;
      else process.env.GCM_INTERACTIVE = prevGcm;
    }
  });

  it("surfaces OOM/fatal exit codes and POSIX signal names in run_checks output", async () => {
    const compactRes = await runChecks({
      outputMode: "compact",
      commands: [
        {
          name: "oom-exit-137",
          command: `${nodeBin} -e "process.exit(137)"`,
        },
      ],
    });
    assert.equal(compactRes.isError, false);
    assert.match(compactRes.text, /FAIL \(exit 137 \/ SIGKILL - possible OOM\)/);
    assert.match(compactRes.text, /Terminated \(exit 137 \/ SIGKILL - possible OOM\)/);

    const fullRes = await runChecks({
      outputMode: "full",
      commands: [
        {
          name: "segv-exit-139",
          command: `${nodeBin} -e "process.exit(139)"`,
        },
      ],
    });
    assert.equal(fullRes.isError, false);
    assert.match(fullRes.text, /\[FAIL \(exit 139 \/ SIGSEGV - segmentation fault\)\]/);

    if (process.platform !== "win32") {
      const sigRes = await runChecks({
        outputMode: "compact",
        commands: [
          {
            name: "direct-sigkill",
            command: `exec ${nodeBin} -e "process.kill(process.pid, 'SIGKILL')"`,
          },
        ],
      });
      assert.equal(sigRes.isError, false);
      assert.match(sigRes.text, /FAIL \(SIGKILL - possible OOM\)/);
      assert.match(sigRes.text, /Terminated by SIGKILL - possible OOM/);
    }
  });

  it("appends a parseable 1-line Example JSON on validation errors", async () => {
    const emptyRes = await runChecks({ commands: [] });
    assert.equal(emptyRes.isError, true);
    const match = emptyRes.text.match(/\nExample: (\{.*\})$/);
    assert.ok(match, emptyRes.text);
    assert.ok(Array.isArray(JSON.parse(match[1]!).commands));

    const missingCmd = await runChecks({ commands: [{ command: "   " }] });
    assert.equal(missingCmd.isError, true);
    assert.match(missingCmd.text, /\nExample: \{"commands":/);
  });

  it("extracts standalone explicit Windows powershell/pwsh -Command wrappers while preserving outer chains and custom flags", () => {
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      ),
      {
        requestedBin: "powershell.exe",
        script: "Get-ChildItem | Select-Object -First 5",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        "pwsh.exe -NoLogo -NoP -c 'git status; npm test'",
      ),
      {
        requestedBin: "pwsh",
        script: "git status; npm test",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation("powershell.exe -Command Get-Date"),
      {
        requestedBin: "powershell.exe",
        script: "Get-Date",
      },
    );

    const mustReturnNull = [
      'powershell -Command "git status" && echo done',
      'powershell -Command "Get-Date" | findstr 2026',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      "powershell -File build.ps1",
      "powershell -EncodedCommand Z2l0IHN0YXR1cw==",
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "echo %USERPROFILE%"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "echo a\necho b"',
      'powershell -NoProfile\n-Command "Get-Date"',
      'powershell\r\n -Command "Get-Date"',
      "git status --short",
    ];
    for (const cmd of mustReturnNull) {
      assert.equal(
        extractExplicitWindowsPowerShellInvocation(cmd),
        null,
        `Expected null for: ${cmd}`,
      );
    }
  });

  it("deduplicates concurrent legacy powershell.exe path probes and caches null when absent", async () => {
    resetWindowsShellCache();
    try {
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let legacyProbes = 0;
      const mockLegacyProbe = async (bin: "pwsh" | "powershell.exe") => {
        legacyProbes++;
        await new Promise((r) => setTimeout(r, 20));
        return bin === "powershell.exe"
          ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
          : null;
      };
      const [first, second] = await Promise.all([
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
      ]);
      assert.equal(
        first,
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      assert.equal(second, first);
      assert.equal(legacyProbes, 1);

      const cached = await resolveExplicitWindowsPowerShellExecPath(
        "powershell.exe",
        mockLegacyProbe,
      );
      assert.equal(cached, first);
      assert.equal(legacyProbes, 1);

      resetWindowsShellCache();
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let absentProbes = 0;
      const mockAbsentProbe = async () => {
        absentProbes++;
        return null;
      };
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(absentProbes, 1);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("appends a compact-mode tip when outputMode='full' truncates while passing commands emit stdout", async () => {
    const nodeBin = JSON.stringify(process.execPath);
    const prevSpill = process.env.AGY_FAST_SPILL;
    process.env.AGY_FAST_SPILL = "off";
    try {
      const res = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "verbose-pass",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.log('PASS_LOG_LINE_' + i + '_' + 'x'.repeat(20))"`,
          },
          {
            name: "short-fail",
            command: `${nodeBin} -e "console.error('REAL_FAILURE_CAUSE'); process.exit(1)"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.length <= 900, `Expected <= 900 chars, got ${res.text.length}`);
      assert.match(res.text, /Tip: omit outputMode \(defaults to "compact"\)/);

      // Passing command emitting only ANSI escape codes (normalized to "(no output)") must NOT trigger fullModeTip
      const ansiOnlyRes = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "ansi-only-pass",
            command: `${nodeBin} -e "process.stdout.write('\\x1b[2K\\r\\x1b[0m')"`,
          },
          {
            name: "verbose-fail",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.error('FAIL_LOG_LINE_' + i + '_' + 'y'.repeat(20)); process.exit(1)"`,
          },
        ],
      });
      assert.equal(ansiOnlyRes.isError, false);
      assert.doesNotMatch(ansiOnlyRes.text, /Tip: omit outputMode/);
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
    }
  });

  it("routes command-position .ps1 scripts to PowerShell while ignoring argument-position .ps1", () => {
    const commandPositionPs1 = [
      ".\\scripts\\visk-reload.ps1 input-state",
      "./foo.ps1",
      '"C:\\my scripts\\foo.ps1" arg',
      '& ".\\foo.ps1"',
      "echo hi; .\\foo.ps1",
      "echo hi && ./bar.PS1",
      "(./nested.ps1)",
    ];
    for (const cmd of commandPositionPs1) {
      assert.equal(needsPowerShellOnWindows(cmd), true, `Expected true for: ${cmd}`);
    }

    const argumentPositionPs1 = [
      "git status scripts/foo.ps1",
      "rg bar foo.ps1",
      "node check.js foo.js foo.ps1",
      'echo "x; foo.ps1"',
      "echo 'x; foo.ps1'",
      "powershell -File .\\foo.ps1",
      ".ps1",
    ];
    for (const cmd of argumentPositionPs1) {
      assert.equal(needsPowerShellOnWindows(cmd), false, `Expected false for: ${cmd}`);
    }

    // Quoted .ps1 formatting with no trailing args, pipelines, semicolons, redirections
    assert.equal(
      formatPowerShellCommand('"C:\\my dir\\run.ps1"'),
      '& "C:\\my dir\\run.ps1"',
    );
    assert.equal(
      formatPowerShellCommand("'C:\\my dir\\run.ps1' | Out-Null"),
      "& 'C:\\my dir\\run.ps1' | Out-Null",
    );
    assert.equal(
      formatPowerShellCommand('"C:\\my dir\\run.ps1"; echo done'),
      '& "C:\\my dir\\run.ps1"; echo done',
    );
    assert.equal(
      formatPowerShellCommand('"C:\\my dir\\run.ps1" > out.txt'),
      '& "C:\\my dir\\run.ps1" > out.txt',
    );
    assert.equal(
      formatPowerShellCommand('"$Env:PATH".Split(\';\')'),
      '"$Env:PATH".Split(\';\')',
    );
    assert.equal(
      formatPowerShellCommand('"foo.ps1".Split(\'.\')'),
      '"foo.ps1".Split(\'.\')',
    );
  });

  it("validates shell preference and executes .ps1 scripts via runChecks", async () => {
    const badTop = await runChecks({
      shell: "bash" as unknown as "auto",
      commands: [`${nodeBin} -e "console.log('ok')"`],
    });
    assert.equal(badTop.isError, true);
    assert.match(badTop.text, /'shell' must be one of: auto, powershell, pwsh, cmd/);

    const badTopType = await runChecks({
      shell: 123 as unknown as "auto",
      commands: [`${nodeBin} -e "console.log('ok')"`],
    });
    assert.equal(badTopType.isError, true);
    assert.match(badTopType.text, /'shell' must be one of: auto, powershell, pwsh, cmd/);

    const badPerCmd = await runChecks({
      commands: [
        {
          name: "bad-shell",
          command: `${nodeBin} -e "console.log('ok')"`,
          shell: "zsh" as unknown as "auto",
        },
      ],
    });
    assert.equal(badPerCmd.isError, true);
    assert.match(badPerCmd.text, /'commands\[0\]\.shell' must be one of: auto, powershell, pwsh, cmd/);

    const validOverride = await runChecks({
      shell: " AUTO " as unknown as "auto",
      outputMode: "full",
      commands: [
        {
          name: "cmd-override",
          command: `${nodeBin} -e "console.log('shell-ok')"`,
          shell: "cmd",
        },
      ],
    });
    assert.equal(validOverride.isError, false);
    assert.match(validOverride.text, /Checks: 1\/1 passed/);
    assert.match(validOverride.text, /shell-ok/);

    if (process.platform === "win32") {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast ps1-"));
      const scriptPath = path.join(tmpDir, "hello check.ps1");
      try {
        await fs.writeFile(
          scriptPath,
          'param([string]$Tag = "default")\r\nWrite-Output "PS1_OK:$Tag"\r\n',
          "utf8",
        );

        const autoRes = await runChecks({
          outputMode: "full",
          commands: [
            {
              name: "ps1-auto-no-args",
              command: `"${scriptPath}"`,
            },
            {
              name: "ps1-auto-with-arg",
              command: `"${scriptPath}" auto-arg`,
            },
          ],
        });
        assert.equal(autoRes.isError, false);
        assert.match(autoRes.text, /Checks: 2\/2 passed/);
        assert.match(autoRes.text, /PS1_OK:default/);
        assert.match(autoRes.text, /PS1_OK:auto-arg/);

        const explicitPsRes = await runChecks({
          shell: "powershell",
          outputMode: "full",
          commands: [
            {
              name: "ps1-explicit-shell",
              command: `& "${scriptPath}" explicit-arg`,
            },
          ],
        });
        assert.equal(explicitPsRes.isError, false);
        assert.match(explicitPsRes.text, /Checks: 1\/1 passed/);
        assert.match(explicitPsRes.text, /PS1_OK:explicit-arg/);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("extracts compact pass summaries, shrinks all-PASS overflow with spill footer, and enforces <= 8800B multibyte clamp", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const spillFooterRe =
      /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-run-checks-"));
    const cacheDir = path.join(tmpDir, "cache");
    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SPILL;
    delete process.env.GEMINI_HOME;
    try {
      // 1. End-to-end node --test + SGR spinner + npm banner in compact mode (non-truncated -> no spill)
      // Use temp .mjs fixtures so Windows cmd.exe never alters backslash escapes or non-ASCII argv literals.
      const nodeTestScriptPath = path.join(tmpDir, "node-test-sim.mjs");
      await fs.writeFile(
        nodeTestScriptPath,
        [
          "process.stdout.write('> my-pkg@1.0.0 test\\n> node --test\\n');",
          "process.stdout.write('⠋ Running...\\r\\x1B[0m\\x1B[K\\n');",
          "process.stdout.write('✔ handles 0 errors (1.1ms)\\n');",
          "process.stdout.write('ℹ tests 48\\nℹ suites 0\\nℹ pass 48\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 95.4\\n');",
        ].join("\n"),
        "utf8",
      );
      const passSummaryRes = await runChecks({
        outputMode: "compact",
        commands: [{ name: "unit-tests", command: `${nodeBin} ${JSON.stringify(nodeTestScriptPath)}` }],
      });
      assert.equal(passSummaryRes.isError, false);
      assert.match(passSummaryRes.text, /\[PASS \d+ms\] unit-tests.*tests 48 \| pass 48 \| fail 0/);
      assert.doesNotMatch(passSummaryRes.text, /suites 0|my-pkg@1\.0\.0|Running\.\.\./);
      assert.doesNotMatch(passSummaryRes.text, /Full output saved:/);

      // 2. All-PASS short-summary overflow: individual summaries fit (< 300 chars), ONLY shrinkPassBlocks shrinks them -> MUST still trigger spill footer
      const shortPassScriptPath = path.join(tmpDir, "short-pass.mjs");
      await fs.writeFile(
        shortPassScriptPath,
        [
          "console.log('RAW_PASS_DETAIL_' + process.argv[2]);",
          "console.log('42 passed in 0.5s');",
        ].join("\n"),
        "utf8",
      );
      const longArgPad = "arg_".repeat(180);
      const allPassSpillRes = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `suite-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(shortPassScriptPath)} id_${i + 1} ${longArgPad}`,
        })),
      });
      assert.equal(allPassSpillRes.isError, false);
      assert.ok(allPassSpillRes.text.length <= 8000, `got ${allPassSpillRes.text.length} chars`);
      assert.ok(
        Buffer.byteLength(allPassSpillRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassSpillRes.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassSpillRes.text, /\[truncated: folded \d+ middle/);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassSpillRes.text,
          new RegExp(`^- \\[PASS \\d+ms\\] suite-${String(i).padStart(2, "0")}: 42 passed in 0\\.5s$`, "m"),
        );
      }
      const allPassSpillMatch = spillFooterRe.exec(allPassSpillRes.text);
      assert.ok(
        allPassSpillMatch,
        `Expected Full output saved spill footer on all-PASS shrink overflow:\n${allPassSpillRes.text}`,
      );
      const allPassSpillContent = await fs.readFile(allPassSpillMatch[1]!, "utf8");
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_1/);
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_12/);

      // 3. All-PASS batch exceeding 8800 UTF-8 bytes with CJK/emoji + long commands shrinks cleanly to 1-line summaries + spill footer
      const cjkPassScriptPath = path.join(tmpDir, "cjk-pass.mjs");
      await fs.writeFile(
        cjkPassScriptPath,
        "console.log('构建校验通过: ' + '中文测试🚀'.repeat(40) + ' passed');\n",
        "utf8",
      );
      const cmdPad = "pad_".repeat(120);
      const allPassOverflow = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `套件-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(cjkPassScriptPath)} ${cmdPad}`,
        })),
      });
      assert.equal(allPassOverflow.isError, false);
      assert.ok(allPassOverflow.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(allPassOverflow.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassOverflow.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassOverflow.text, /\[truncated: folded \d+ middle/);
      assert.equal(loneSurrogateRe.test(allPassOverflow.text), false);
      assert.doesNotMatch(allPassOverflow.text, /\uFFFD/);
      assert.match(allPassOverflow.text, spillFooterRe);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassOverflow.text,
          new RegExp(`^- \\[PASS \\d+ms\\] 套件-${String(i).padStart(2, "0")}`, "m"),
        );
      }

      // 4. Adversarial failure with dense 4-byte emoji tail respects hard <= 8800B UTF-8 clamp AND preserves spill footer
      const emojiFailScriptPath = path.join(tmpDir, "emoji-fail.mjs");
      await fs.writeFile(
        emojiFailScriptPath,
        [
          "for (let i = 0; i < 60; i++) console.log('ascii neutral log ' + i + ' ' + 'a'.repeat(40));",
          "console.error('Error: ' + '🚀'.repeat(4000) + ' TAIL_END');",
          "process.exitCode = 1;",
        ].join("\n"),
        "utf8",
      );
      const emojiFailRes = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        commands: [{ name: "emoji-fail", command: `${nodeBin} ${JSON.stringify(emojiFailScriptPath)}` }],
      });
      assert.equal(emojiFailRes.isError, false);
      assert.ok(emojiFailRes.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(emojiFailRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(emojiFailRes.text, "utf8")}B`,
      );
      assert.equal(loneSurrogateRe.test(emojiFailRes.text), false);
      assert.doesNotMatch(emojiFailRes.text, /\uFFFD/);
      const emojiSpillMatch = spillFooterRe.exec(emojiFailRes.text);
      assert.ok(
        emojiSpillMatch,
        `Expected Full output saved spill footer on dense emoji failure:\n${emojiFailRes.text.slice(-300)}`,
      );
      const emojiSpillContent = await fs.readFile(emojiSpillMatch[1]!, "utf8");
      assert.match(emojiSpillContent, /TAIL_END/);
    } finally {
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("surfaces actionable timeout guidance for default 120s and shared-budget timeouts without bloating short explicit probes", async () => {
    // 1. Command hitting default timeoutSec -> shows timeoutSec / run_command tip (compact & full)
    const defaultCompact = await runChecks(
      {
        commands: [
          {
            name: "slow-build",
            command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
          },
        ],
      },
      150_000,
      { defaultTimeoutMs: 250 },
    );
    assert.equal(defaultCompact.isError, false);
    assert.match(defaultCompact.text, /## \[TIMEOUT \d+ms\] slow-build/);
    assert.match(
      defaultCompact.text,
      /Tip: command hit default 120s timeoutSec; set timeoutSec \(up to 150s shared MCP call budget\) or defer >120s builds\/suites to run_command\./,
    );

    const defaultFull = await runChecks(
      {
        outputMode: "full",
        commands: [
          {
            name: "slow-build",
            command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
          },
        ],
      },
      150_000,
      { defaultTimeoutMs: 250 },
    );
    assert.equal(defaultFull.isError, false);
    assert.match(defaultFull.text, /## \[TIMEOUT\] slow-build/);
    assert.match(defaultFull.text, /Tip: command hit default 120s timeoutSec/);

    // 2. Command capped by shared MCP call budget -> shows shared budget tip
    const budgetCapped = await runChecks(
      {
        commands: [
          {
            name: "slow-suite",
            command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
          },
        ],
      },
      250,
    );
    assert.equal(budgetCapped.isError, false);
    assert.match(budgetCapped.text, /## \[TIMEOUT \d+ms\] slow-suite/);
    assert.match(
      budgetCapped.text,
      /Tip: command hit remaining shared \d+s MCP call budget; run fewer slow commands per call or defer slow builds\/suites to run_command\./,
    );

    // 3. Explicit short timeoutSec: 1 -> does NOT emit the default-60s tip
    const explicitShort = await runChecks({
      timeoutSec: 1,
      commands: [
        {
          name: "probe",
          command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
        },
      ],
    });
    assert.equal(explicitShort.isError, false);
    assert.match(explicitShort.text, /## \[TIMEOUT \d+ms\] probe/);
    assert.doesNotMatch(explicitShort.text, /Tip: command hit/);
  });

  it("does not spill in compact mode when all commands pass with >300-char single-line stdout well under 8.8 KB (fb-18d62a)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fb18d62a-"));
    const cacheDir = path.join(tmpDir, "cache");
    const subDir = path.join(tmpDir, "sub");
    await fs.mkdir(subDir, { recursive: true });
    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SPILL;
    delete process.env.GEMINI_HOME;
    try {
      const payload809 = `PASS_LINE_${"x".repeat(799)}`;
      assert.equal(Buffer.byteLength(payload809, "utf8"), 809);
      const scriptPath = path.join(subDir, "long-pass.mjs");
      await fs.writeFile(
        scriptPath,
        `process.stdout.write(${JSON.stringify(payload809)});\n`,
        "utf8",
      );
      const res = await runChecks({
        outputMode: "compact",
        cwd: tmpDir,
        commands: [
          {
            name: "single-long-pass",
            cwd: "sub",
            command: `${nodeBin} ${JSON.stringify(scriptPath)}`,
          },
          {
            name: "second-pass-same-cwd",
            cwd: "sub",
            command: `${nodeBin} -e "console.log('ok')"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /\[PASS \d+ms\] single-long-pass/);
      assert.match(res.text, /\[PASS \d+ms\] second-pass-same-cwd/);
      assert.doesNotMatch(res.text, /Full output saved:/);
      assert.ok(Buffer.byteLength(res.text, "utf8") < 1024);
      const spillExists = await fs
        .stat(path.join(cacheDir, "spills"))
        .then(() => true)
        .catch(() => false);
      assert.equal(spillExists, false, "Expected no spill directory or file to be created");
    } finally {
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("caps echoed multiline/long command headers so inline scripts never starve stdout (fb-402ba6)", async () => {
    const longCommentLines = Array.from({ length: 85 }, (_, i) => `/* padding line ${i}: ${"x".repeat(25)} */`).join("\n");
    const longInlineCmd = `${nodeBin} -e '${longCommentLines}\nconsole.log("UNIQUE_STDOUT_HEAD");\nfor (let i = 0; i < 40; i++) console.log("LINE_" + String(i).padStart(2, "0") + "_" + "y".repeat(35));\nconsole.log("UNIQUE_STDOUT_TAIL");'`;
    assert.ok(longInlineCmd.length > 2400);

    const fullRes = await runChecks({
      outputMode: "full",
      maxChars: 3200,
      commands: [{ name: "inline-full", command: longInlineCmd }],
    });
    assert.equal(fullRes.isError, false);
    assert.ok(fullRes.text.length <= 3200);
    assert.match(fullRes.text, /UNIQUE_STDOUT_HEAD/);
    assert.match(fullRes.text, /UNIQUE_STDOUT_TAIL/);
    assert.doesNotMatch(fullRes.text, /\[truncated: folded/);
    const cmdLine = fullRes.text.split("\n").find((l) => l.startsWith("$ ")) ?? "";
    assert.ok(cmdLine.length > 10 && cmdLine.length <= 210, `Expected capped $ command line <= 210 chars, got ${cmdLine.length}`);

    const failInlineCmd = `${nodeBin} -e '${longCommentLines}\nconsole.error("Error: INLINE_FAIL_CAUSE"); process.exit(1);'`;
    const compactFailRes = await runChecks({
      outputMode: "compact",
      maxChars: 1200,
      commands: [{ name: "inline-fail", command: failInlineCmd }],
    });
    assert.equal(compactFailRes.isError, false);
    assert.match(compactFailRes.text, /INLINE_FAIL_CAUSE/);
    const failCmdLine = compactFailRes.text.split("\n").find((l) => l.startsWith("$ ")) ?? "";
    assert.ok(failCmdLine.length > 10 && failCmdLine.length <= 210);
  });
});
