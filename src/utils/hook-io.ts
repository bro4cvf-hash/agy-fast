export const DEFAULT_MAX_STDIN_BYTES = 256 * 1024;
export const DEFAULT_EXIT_FAILSAFE_MS = 150;

export type HookStdinStream = NodeJS.ReadableStream & {
  unref?: () => void;
};

export interface ReadStdinOptions {
  maxBytes?: number;
  stream?: HookStdinStream;
}

export async function readStdin(
  timeoutMs = 1500,
  options: ReadStdinOptions = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const stream = options.stream ?? process.stdin;

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const endsWithCloseBrace = (buf: Buffer): boolean => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i]!;
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
        return b === 0x7d;
      }
      return false;
    };

    const hasCompleteJsonObject = (): boolean => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text) as unknown;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };

    const onData = (chunk: Buffer | string) => {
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
        // Return immediately once a complete JSON object arrives instead of waiting
        // the full readStdin timeout when a host keeps stdin open without EOF.
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
      // Keep a no-op error listener so late pipe resets never crash fail-open exit
      stream.on("error", ignoreLateError);
      // Release stdin handle so a parent that omits EOF never hangs the hook process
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

export function writeAndExit(
  payload: unknown = {},
  failsafeMs = DEFAULT_EXIT_FAILSAFE_MS,
): void {
  // Explicitly exit after stdout flushes so any abandoned libuv fs.readdir/fs.readFile
  // threadpool call after scanTimeoutMs cannot keep the hook subprocess alive.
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
    const text =
      typeof payload === "string" ? payload : `${JSON.stringify(payload)}\n`;
    process.stdout.write(text, done);
  } catch {
    done();
  }
}
