import { spawn } from "node:child_process";
import type { OcrEngine, OcrResult } from "./types.js";

export interface ProcessResult {
  code: number | null;
  stdout: string;
}

export type ProcessRunner = (
  binary: string,
  args: readonly string[],
  input: Uint8Array,
  timeoutMs: number,
) => Promise<ProcessResult>;

export interface TesseractOptions {
  /** Prefer an absolute path in production so PATH cannot substitute another binary. */
  binary?: string;
  language?: string;
  timeoutMs?: number;
  /** Injected in tests. */
  run?: ProcessRunner;
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

export const spawnRunner: ProcessRunner = (binary, args, input, timeoutMs) =>
  new Promise((resolve, reject) => {
    // No shell: arguments are passed as an array, never interpolated.
    const child = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const out: Buffer[] = [];
    let size = 0;
    let stderrSize = 0;
    let overflow = false;
    child.stdout.on("data", (b: Buffer) => {
      if (overflow) return;
      size += b.length;
      if (size > MAX_OUTPUT_BYTES) {
        // Truncated text must never be screened as if it were complete.
        overflow = true;
        child.kill("SIGKILL");
      } else out.push(b);
    });
    // stderr is drained (so the child cannot block on it) but never kept beyond a cap,
    // and never echoed: decoder messages can quote image metadata.
    child.stderr.on("data", (b: Buffer) => {
      stderrSize += b.length;
      if (stderrSize > MAX_STDERR_BYTES) child.kill("SIGKILL");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (overflow) reject(new Error("ocr: output exceeded cap"));
      else if (signal) reject(new Error(`ocr: killed by ${signal}`));
      else resolve({ code, stdout: Buffer.concat(out).toString("utf8") });
    });
    child.stdin.on("error", () => {
      // EPIPE when tesseract exits early on a bad image; the exit code reports it.
    });
    child.stdin.end(input);
  });

/**
 * Parse tesseract TSV output (level, page, block, par, line, word, left, top,
 * width, height, conf, text). Words are rejoined with a space, and lines with
 * a newline, and the mean word confidence is returned with the text.
 */
export function parseTesseractTsv(tsv: string): OcrResult {
  let text = "";
  let lineKey = "";
  let confSum = 0;
  let words = 0;
  for (const row of tsv.split("\n").slice(1)) {
    const cols = row.split("\t");
    if (cols.length < 12 || cols[0] !== "5") continue;
    const word = cols.slice(11).join("\t").trim();
    const conf = Number(cols[10]);
    if (!word || !Number.isFinite(conf) || conf < 0) continue;
    const key = `${cols[1]}/${cols[2]}/${cols[3]}/${cols[4]}`;
    if (text) text += key === lineKey ? " " : "\n";
    lineKey = key;
    text += word;
    confSum += conf;
    words++;
  }
  return { text, confidence: words === 0 ? 0 : confSum / words };
}

/**
 * Local OCR through the `tesseract` CLI. Image bytes go in on stdin, so
 * screened images are never written to disk, and nothing leaves the machine.
 * Any failure throws; the screen turns that into an `image-unreadable` hit.
 */
export function createTesseractOcr(opts: TesseractOptions = {}): OcrEngine {
  const binary = opts.binary ?? "tesseract";
  const language = opts.language ?? "eng";
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const run = opts.run ?? spawnRunner;
  return {
    async recognize(image) {
      if (image.length === 0) throw new Error("ocr: empty image");
      if (image.length > MAX_IMAGE_BYTES)
        throw new Error("ocr: image too large");
      const res = await run(
        binary,
        ["stdin", "stdout", "-l", language, "tsv"],
        image,
        timeoutMs,
      );
      if (res.code !== 0) throw new Error(`ocr: tesseract exit ${res.code}`);
      return parseTesseractTsv(res.stdout);
    },
  };
}
