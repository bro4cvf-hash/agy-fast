import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createAgyFastServer,
  parseMcpServerCliArgs,
  printMcpServerHelp,
} from "./mcp-server-core.js";

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    if (entry === selfPath) return true;
    const realEntry =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(entry)
        : fs.realpathSync(entry);
    const realSelf =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(selfPath)
        : fs.realpathSync(selfPath);
    return process.platform === "win32"
      ? realEntry.toLowerCase() === realSelf.toLowerCase()
      : realEntry === realSelf;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "--cli") {
    try {
      const { runAgyFastCli } = await import("./cli-runner.js");
      process.exitCode = await runAgyFastCli(process.argv.slice(3));
    } catch (err) {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    }
    return;
  }

  const cliParsed = parseMcpServerCliArgs(process.argv.slice(2), process.env);
  if (!cliParsed.ok) {
    process.stderr.write(`Error: ${cliParsed.error}\n`);
    process.exitCode = 1;
    return;
  }
  if (cliParsed.help) {
    printMcpServerHelp();
    return;
  }

  const server = createAgyFastServer({
    schemaCompat: cliParsed.schemaCompat,
    tools: cliParsed.tools,
  });
  let flushing = false;
  const exitImmediately = () => {
    process.exit(0);
  };
  const flushAndExit = async () => {
    if (flushing) return;
    flushing = true;
    // Failsafe timer prevents broken Windows named pipes from stalling stdout.end()
    // and provoking forced CTRL_C/CTRL_BREAK termination (0xc000013a).
    const failsafe = setTimeout(() => {
      process.exit(0);
    }, 150);
    failsafe.unref();
    const drainStdout = new Promise<void>((resolve) => {
      try {
        // Wait for buffered stdout pipe writes (>64KB) to drain before exiting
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
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (
      flushing ||
      err.code === "EPIPE" ||
      err.code === "EOF" ||
      err.code === "ECONNRESET" ||
      err.code === "ERR_STREAM_DESTROYED" ||
      err.code === "ERR_STREAM_WRITE_AFTER_END"
    ) {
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
