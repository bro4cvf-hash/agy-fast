import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildPowerShellArgs,
  buildPowerShellUtf8Command,
  decodeProcessOutput,
  execBinaryAsync,
  extractExplicitWindowsPowerShellInvocation,
  extractStandaloneInlineScriptCommand,
  isRipgrepAvailable,
  needsPowerShellOnWindows,
  parseWindowsCodePage,
  resetRipgrepCache,
  resetWindowsShellCache,
  resolveExplicitWindowsPowerShellExecPath,
  resolveRipgrepPath,
  rewriteWindowsPs51InlineScripts,
  runShellCommandAsync,
  unwrapTrivialWindowsPowerShellCommand,
} from "../src/utils/exec-utils.js";

describe("exec-utils", () => {
  const nodeBin = process.execPath;

  it("places PS_UTF8_PREFIX after leading using and param(...) blocks", () => {
    const plain = buildPowerShellUtf8Command('Write-Output "ok"');
    assert.match(plain, /^try \{ \[Console\]::OutputEncoding/);

    const withParam = buildPowerShellUtf8Command(
      'param([string]$Name = "world")\nWrite-Output $Name',
    );
    assert.ok(
      withParam.startsWith('param([string]$Name = "world")\ntry { [Console]::OutputEncoding'),
      withParam,
    );

    const withParamCommentsAndAttr = buildPowerShellUtf8Command(
      [
        "#requires -Version 5.1",
        "<# header #>",
        "[CmdletBinding()]",
        "param(",
        '  [string]$Msg = "a (b)" # inline comment',
        ")",
        "Write-Output $Msg",
      ].join("\n"),
    );
    const paramCloseIdx = withParamCommentsAndAttr.indexOf(")\ntry { [Console]::OutputEncoding");
    assert.ok(paramCloseIdx !== -1, withParamCommentsAndAttr);
    assert.ok(
      withParamCommentsAndAttr.indexOf("Write-Output $Msg") > paramCloseIdx,
      withParamCommentsAndAttr,
    );

    const withUsing = buildPowerShellUtf8Command(
      [
        "# lead",
        "using namespace System.Text",
        "using module MyMod",
        "[StringBuilder]::new()",
      ].join("\n"),
    );
    const usingEndIdx = withUsing.indexOf("using module MyMod\ntry { [Console]::OutputEncoding");
    assert.ok(usingEndIdx !== -1, withUsing);
    assert.ok(withUsing.indexOf("[StringBuilder]::new()") > usingEndIdx, withUsing);

    const withUsingAndParam = buildPowerShellUtf8Command(
      "using namespace System.IO; param($Path = '.')\nWrite-Output $Path",
    );
    assert.match(
      withUsingAndParam,
      /^using namespace System\.IO; param\(\$Path = '\.'\)\ntry \{ \[Console\]::OutputEncoding/,
    );

    // Non-preamble brackets or inner function param must still prepend at start
    const staticCall = buildPowerShellUtf8Command('[System.Console]::WriteLine("hi")');
    assert.match(staticCall, /^try \{ \[Console\]::OutputEncoding/);

    const fnWithParam = buildPowerShellUtf8Command("function f { param($x) $x }; f 1");
    assert.match(fnWithParam, /^try \{ \[Console\]::OutputEncoding/);
  });

  if (process.platform === "win32") {
    it("executes PowerShell scripts starting with param(...) and using namespace cleanly on Windows", async () => {
      const paramRes = await runShellCommandAsync(
        'param([string]$Greeting = "param-ok")\nWrite-Output $Greeting',
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "powershell" },
      );
      assert.equal(paramRes.error, undefined);
      assert.equal(paramRes.exitCode, 0, paramRes.stderr);
      assert.match(paramRes.stdout, /param-ok/);

      const usingRes = await runShellCommandAsync(
        'using namespace System.Text\n[StringBuilder]::new("using-ok").ToString()',
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "powershell" },
      );
      assert.equal(usingRes.error, undefined);
      assert.equal(usingRes.exitCode, 0, usingRes.stderr);
      assert.match(usingRes.stdout, /using-ok/);
    });
  }

  it("passes -ExecutionPolicy Bypass on Windows for both -EncodedCommand and -File", () => {
    const winEncoded = buildPowerShellArgs(["-EncodedCommand", "ZABhAHQAYQA="], "win32");
    assert.deepEqual(winEncoded, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      "ZABhAHQAYQA=",
    ]);

    const winFile = buildPowerShellArgs(["-File", "C:\\tmp\\script.ps1"], "win32");
    assert.deepEqual(winFile, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\tmp\\script.ps1",
    ]);

    const linuxEncoded = buildPowerShellArgs(["-EncodedCommand", "ZABhAHQAYQA="], "linux");
    assert.equal(linuxEncoded.includes("-ExecutionPolicy"), false);
    assert.deepEqual(linuxEncoded, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      "ZABhAHQAYQA=",
    ]);
  });

  it("retains 25% head + 75% tail with truncation marker when spawnAndCollect exceeds maxOutputBytes", async () => {
    const smallRes = await execBinaryAsync(
      nodeBin,
      ["-e", "process.stdout.write('SMALL_OK')"],
      { cwd: os.tmpdir(), timeoutMs: 5000, maxOutputBytes: 1024 },
    );
    assert.equal(smallRes.truncated, false);
    assert.equal(smallRes.stdout, "SMALL_OK");

    const script = [
      "process.stdout.write('HEAD_START_' + 'H'.repeat(500) + '\\n');",
      "for (let i = 0; i < 120; i++) process.stdout.write('MIDDLE_LINE_' + i + '_' + 'M'.repeat(40) + '\\n');",
      "process.stdout.write('FINAL_TAIL_' + 'T'.repeat(300) + '_SUMMARY_END\\n');",
      "process.stderr.write('ERR_HEAD_' + 'E'.repeat(400) + '\\n');",
      "for (let i = 0; i < 80; i++) process.stderr.write('ERR_MID_' + i + '_' + 'X'.repeat(40) + '\\n');",
      "process.stderr.write('ERR_TAIL_CAUSE_END\\n');",
    ].join("");
    const res = await execBinaryAsync(nodeBin, ["-e", script], {
      cwd: os.tmpdir(),
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.truncated, true);
    assert.match(res.stdout, /^HEAD_START_/);
    assert.match(res.stdout, /\.\.\. \[truncated: omitted \d+ bytes from middle; total \d+ bytes\] \.\.\./);
    assert.match(res.stdout, /_SUMMARY_END\r?\n?$/);
    assert.doesNotMatch(res.stdout, /MIDDLE_LINE_50_/);

    assert.match(res.stderr, /^ERR_HEAD_/);
    assert.match(res.stderr, /\.\.\. \[truncated: omitted \d+ bytes from middle; total \d+ bytes\] \.\.\./);
    assert.match(res.stderr, /ERR_TAIL_CAUSE_END/);

    // Multi-byte UTF-8 boundary safety across head/tail cut
    const emojiRes = await execBinaryAsync(
      nodeBin,
      ["-e", "process.stdout.write('🚀'.repeat(1500))"],
      { cwd: os.tmpdir(), timeoutMs: 5000, maxOutputBytes: 512 },
    );
    assert.equal(emojiRes.truncated, true);
    assert.doesNotMatch(emojiRes.stdout, /\uFFFD/);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiRes.stdout), false);
  });

  it("supports OEM codepages 437, 850, and 852 in parseWindowsCodePage and decodeProcessOutput", () => {
    assert.equal(parseWindowsCodePage("Active code page: 437\r\n"), "ibm437");
    assert.equal(parseWindowsCodePage("Active code page: 850\r\n"), "ibm850");
    assert.equal(parseWindowsCodePage("Active code page: 852\r\n"), "ibm852");

    // 0x82 = é (all three), 0xC4 = ─ (all three), 0x9C = £ (437/850) vs ť (852), 0x9D = ¥ (437) vs Ø (850) vs Ł (852)
    assert.equal(decodeProcessOutput(Buffer.from([0x82, 0xc4, 0x9c, 0x9d]), false, "ibm437"), "é─£¥");
    assert.equal(decodeProcessOutput(Buffer.from([0x82, 0xc4, 0x9c, 0x9d]), false, "ibm850"), "é─£Ø");
    assert.equal(decodeProcessOutput(Buffer.from([0x82, 0xc4, 0x9c, 0x9d]), false, "ibm852"), "é─ťŁ");

    // Mixed UTF-8 and OEM line preserves UTF-8 line without mojibake
    const mixed = Buffer.concat([
      Buffer.from("utf8: ✔\n", "utf8"),
      Buffer.from([0x82, 0x8f, 0x0a]),
    ]);
    assert.equal(decodeProcessOutput(mixed, false, "ibm852"), "utf8: ✔\néĆ\n");
  });

  it("fails clearly for cmd and routes powershell to pwsh on non-Windows", async () => {
    const cmdRes = await runShellCommandAsync(
      "echo hello",
      { cwd: os.tmpdir(), timeoutMs: 2000, shell: "cmd" },
      "linux",
    );
    assert.notEqual(cmdRes.exitCode, 0);
    assert.ok(cmdRes.error);
    assert.match(cmdRes.error, /cmd.*only supported on Windows/i);

    // Strip PATH so pwsh cannot be found regardless of host environment
    const noPathEnv = { ...process.env };
    for (const k of Object.keys(noPathEnv)) {
      if (k.toLowerCase() === "path") delete noPathEnv[k];
    }
    noPathEnv.PATH = "";

    const psMissingRes = await runShellCommandAsync(
      "Write-Output ok",
      { cwd: os.tmpdir(), timeoutMs: 2000, shell: "powershell", env: noPathEnv },
      "linux",
    );
    assert.equal(psMissingRes.exitCode, null);
    assert.ok(psMissingRes.error);
    assert.match(psMissingRes.error, /pwsh is not available on PATH/);
  });

  it("unifies wrapper parsing and skips pwsh probe when powershell.exe is explicitly requested", async () => {
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -NoProfile -Command "git status --short"'),
      "git status --short",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "Get-Date"'),
      'powershell -Command "Get-Date"',
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation('pwsh -NoLogo -c "Get-Date | Out-String"'),
      { requestedBin: "pwsh", script: "Get-Date | Out-String" },
    );

    resetWindowsShellCache();
    try {
      const probedBins: string[] = [];
      const resolved = await resolveExplicitWindowsPowerShellExecPath(
        "powershell.exe",
        async (bin) => {
          probedBins.push(bin);
          return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
        },
      );
      assert.equal(
        resolved,
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      assert.deepEqual(probedBins, ["powershell.exe"]);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("resolves ripgrep on PATH or standard install locations and caches cleanly", async () => {
    resetRipgrepCache();
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rg-resolve-"));
    try {
      // 1. Resolves "rg" from PATH when available, and caches result
      let pathProbeCount = 0;
      const onPath = await resolveRipgrepPath({
        probe: async (bin) => {
          pathProbeCount++;
          return { ok: bin === "rg", timedOut: false };
        },
      });
      assert.equal(onPath, "rg");
      assert.equal(await isRipgrepAvailable(), true);
      assert.equal(pathProbeCount, 1);

      // 2. Falls back to WinGet Packages / standard locations when "rg" is missing on PATH
      resetRipgrepCache();
      const localAppData = path.join(tmpRoot, "LocalAppData");
      const wingetRg = path.join(
        localAppData,
        "Microsoft",
        "WinGet",
        "Packages",
        "BurntSushi.ripgrep.MSVC_8wekyb3d8bbwe",
        "ripgrep-14.1.0-x86_64-pc-windows-msvc",
        "rg.exe",
      );
      await fs.mkdir(path.dirname(wingetRg), { recursive: true });
      await fs.writeFile(wingetRg, "", "utf8");

      const probed: string[] = [];
      const [found1, found2] = await Promise.all([
        resolveRipgrepPath({
          platform: "win32",
          homeDir: tmpRoot,
          env: {
            ChocolateyInstall: path.join(tmpRoot, "choco-empty"),
            LOCALAPPDATA: localAppData,
          },
          probe: async (bin) => {
            probed.push(bin);
            await new Promise((r) => setTimeout(r, 10));
            return { ok: bin === wingetRg, timedOut: false };
          },
        }),
        resolveRipgrepPath({
          platform: "win32",
          homeDir: tmpRoot,
          env: {
            ChocolateyInstall: path.join(tmpRoot, "choco-empty"),
            LOCALAPPDATA: localAppData,
          },
          probe: async (bin) => {
            probed.push(bin);
            return { ok: bin === wingetRg, timedOut: false };
          },
        }),
      ]);
      assert.equal(found1, wingetRg);
      assert.equal(found2, wingetRg);
      assert.deepEqual(probed, ["rg", wingetRg]);

      // 3. Resolves Chocolatey and bundled Antigravity @vscode/ripgrep paths on Windows
      resetRipgrepCache();
      const chocoRoot = path.join(tmpRoot, "choco");
      const chocoRg = path.join(chocoRoot, "bin", "rg.exe");
      await fs.mkdir(path.dirname(chocoRg), { recursive: true });
      await fs.writeFile(chocoRg, "", "utf8");
      const foundChoco = await resolveRipgrepPath({
        platform: "win32",
        homeDir: tmpRoot,
        env: { ChocolateyInstall: chocoRoot },
        probe: async (bin) => ({ ok: bin === chocoRg, timedOut: false }),
      });
      assert.equal(foundChoco, chocoRg);

      resetRipgrepCache();
      const localAppData2 = path.join(tmpRoot, "LocalAppData2");
      const bundledRg = path.join(
        localAppData2,
        "Programs",
        "Antigravity",
        "resources",
        "app",
        "node_modules.asar.unpacked",
        "@vscode",
        "ripgrep",
        "bin",
        "rg.exe",
      );
      await fs.mkdir(path.dirname(bundledRg), { recursive: true });
      await fs.writeFile(bundledRg, "", "utf8");
      const foundBundled = await resolveRipgrepPath({
        platform: "win32",
        homeDir: tmpRoot,
        env: {
          ChocolateyInstall: path.join(tmpRoot, "choco-empty"),
          LOCALAPPDATA: localAppData2,
        },
        probe: async (bin) => ({ ok: bin === bundledRg, timedOut: false }),
      });
      assert.equal(foundBundled, bundledRg);

      // 4. Resolves Cargo ~/.cargo/bin/rg on Linux
      resetRipgrepCache();
      const linuxHome = path.join(tmpRoot, "linuxHome");
      const cargoRg = path.join(linuxHome, ".cargo", "bin", "rg");
      await fs.mkdir(path.dirname(cargoRg), { recursive: true });
      await fs.writeFile(cargoRg, "", "utf8");
      const foundCargo = await resolveRipgrepPath({
        platform: "linux",
        homeDir: linuxHome,
        env: {},
        probe: async (bin) => ({ ok: bin === cargoRg, timedOut: false }),
      });
      assert.equal(foundCargo, cargoRg);

      // 5. Does not cache null when a probe times out
      resetRipgrepCache();
      let timeoutCalls = 0;
      const timedOutResult = await resolveRipgrepPath({
        platform: "linux",
        homeDir: path.join(tmpRoot, "emptyHome"),
        env: {},
        probe: async () => {
          timeoutCalls++;
          return { ok: false, timedOut: true };
        },
      });
      assert.equal(timedOutResult, null);
      const retryResult = await resolveRipgrepPath({
        platform: "linux",
        homeDir: path.join(tmpRoot, "emptyHome"),
        env: {},
        probe: async (bin) => {
          timeoutCalls++;
          return { ok: bin === "rg", timedOut: false };
        },
      });
      assert.equal(retryResult, "rg");
      assert.ok(timeoutCalls >= 2);
    } finally {
      resetRipgrepCache();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("extracts standalone single-quoted inline scripts and rewrites PS 5.1 inline quotes cleanly (fb-02abdc, fb-4ecac6)", async () => {
    const plain = buildPowerShellUtf8Command('Write-Output "ok"');
    assert.match(plain, /\$ProgressPreference = 'SilentlyContinue';/);

    // Standalone python / node single-quoted payloads are extracted cleanly without shell stripping
    const pyStandalone = extractStandaloneInlineScriptCommand(
      'python -B -c \'import json\nprint(json.dumps({"a": "x\\"y", "b": 1}))\'',
    );
    assert.deepEqual(pyStandalone, {
      bin: "python",
      args: ["-B", "-c", 'import json\nprint(json.dumps({"a": "x\\"y", "b": 1}))'],
    });

    const nodeStandalone = extractStandaloneInlineScriptCommand(
      'node --no-warnings -e \'console.log(JSON.stringify({"ok": true}))\'',
    );
    assert.deepEqual(nodeStandalone, {
      bin: "node",
      args: ["--no-warnings", "-e", 'console.log(JSON.stringify({"ok": true}))'],
    });

    // Piped/chained commands are not unwrapped as standalone, and single-line single-quoted payloads route away from cmd.exe
    assert.equal(
      extractStandaloneInlineScriptCommand('python -B -c \'print("hi")\' 2>&1'),
      null,
    );
    assert.equal(needsPowerShellOnWindows('python -B -c \'print("hello world")\''), true);
    assert.equal(needsPowerShellOnWindows('cd sub && echo "plain cmd"'), false);

    // Non-standalone PS 5.1 script rewriting encodes single-quoted payloads containing double quotes without spaces/quotes
    const rewritten = rewriteWindowsPs51InlineScripts(
      '$env:TAG="ok"; python -B -c \'import os,json\nprint(json.dumps({"tag": os.environ["TAG"]}))\' 2>&1',
    );
    assert.match(rewritten, /python -B -c 'exec\(compile\(bytes\.fromhex\(''[0-9a-f]+''\)\.decode\(\),''<string>'',''exec''\)\)' 2>&1/);

    // PowerShell single-quoted here-strings (@'...'@) are also extracted standalone and rewritten for PS 5.1
    const herePy = 'python -B -c @\'\np = r"e:\\Shorts Clipping\\demo"\nprint(p)\n\'@';
    assert.deepEqual(extractStandaloneInlineScriptCommand(herePy), {
      bin: "python",
      args: ["-B", "-c", 'p = r"e:\\Shorts Clipping\\demo"\nprint(p)'],
    });
    assert.equal(
      extractStandaloneInlineScriptCommand(`${herePy} 2>&1`),
      null,
    );

    const hereRewritten = rewriteWindowsPs51InlineScripts(
      `$banner = @'\nit's; ok\n'@\npython -B -c @'\r\np = r"e:\\Shorts Clipping\\demo"\r\nprint(p)\r\n'@ 2>&1`,
    );
    assert.match(hereRewritten, /^\$banner = @'\nit's; ok\n'@\npython -B -c 'exec\(compile\(bytes\.fromhex\(''[0-9a-f]+''\)\.decode\(\),''<string>'',''exec''\)\)' 2>&1$/);
    const hexMatch = hereRewritten.match(/bytes\.fromhex\(''([0-9a-f]+)''\)/);
    assert.ok(hexMatch);
    assert.equal(
      Buffer.from(hexMatch[1]!, "hex").toString("utf8"),
      'p = r"e:\\Shorts Clipping\\demo"\r\nprint(p)',
    );

    // Double-quoted here-strings with PowerShell $var expansion stay untouched; literal @"..."@ without $/backtick is safely rewritten
    const psVarHere = 'python -c @"\nprint("$env:HOME")\n"@';
    assert.equal(rewriteWindowsPs51InlineScripts(psVarHere), psVarHere);
    const literalDqHere = 'node -p @"\nJSON.stringify({"k": "v"})\n"@';
    assert.match(rewriteWindowsPs51InlineScripts(literalDqHere), /node -p 'console\.log\(eval\(Buffer\.from\(''[0-9a-f]+''/);

    if (process.platform === "win32") {
      // End-to-end auto shell and explicit powershell both preserve inner double quotes + newlines
      const multilineAuto = await runShellCommandAsync(
        `"${nodeBin}" -e 'const d = {"msg": "hello world", "q": "a\\"b"};\nconsole.log(JSON.stringify(d))'`,
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "auto" },
      );
      assert.equal(multilineAuto.error, undefined);
      assert.equal(multilineAuto.exitCode, 0, multilineAuto.stderr);
      assert.equal(multilineAuto.stdout.trim(), '{"msg":"hello world","q":"a\\"b"}');

      const nonStandalonePs = await runShellCommandAsync(
        `$env:AGY_QTEST="ps_ok"; & "${nodeBin}" -e 'const d = {"env": process.env.AGY_QTEST, "s": "x y"};\nconsole.log(JSON.stringify(d))' 2>&1`,
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "powershell" },
      );
      assert.equal(nonStandalonePs.error, undefined);
      assert.equal(nonStandalonePs.exitCode, 0, nonStandalonePs.stderr);
      assert.match(nonStandalonePs.stdout, /\{"env":"ps_ok","s":"x y"\}/);

      const hereStringPs = await runShellCommandAsync(
        `& "${nodeBin}" -e @'\nconst p = String.raw\`e:\\Shorts Clipping\\demo\`;\nconsole.log(JSON.stringify({"path": p, "ok": true}));\n'@ 2>&1`,
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "powershell" },
      );
      assert.equal(hereStringPs.error, undefined);
      assert.equal(hereStringPs.exitCode, 0, hereStringPs.stderr);
      assert.match(hereStringPs.stdout, /\{"path":"e:\\\\Shorts Clipping\\\\demo","ok":true\}/);

      const hereStringAuto = await runShellCommandAsync(
        `"${nodeBin}" -e @'\nconsole.log(JSON.stringify({"mode": "auto-here", "raw": "a b"}));\n'@`,
        { cwd: os.tmpdir(), timeoutMs: 10_000, shell: "auto" },
      );
      assert.equal(hereStringAuto.error, undefined);
      assert.equal(hereStringAuto.exitCode, 0, hereStringAuto.stderr);
      assert.equal(hereStringAuto.stdout.trim(), '{"mode":"auto-here","raw":"a b"}');
    }
  });
});
