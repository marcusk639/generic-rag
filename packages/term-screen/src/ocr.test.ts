import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  createTesseractOcr,
  parseTesseractTsv,
  spawnRunner,
  type ProcessRunner,
} from "./ocr.js";

function hasTesseract(): boolean {
  try {
    execFileSync("tesseract", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const H =
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const row = (line: number, conf: number, text: string): string =>
  `5\t1\t1\t1\t${line}\t1\t0\t0\t1\t1\t${conf}\t${text}`;
const TSV = [
  H,
  "1\t1\t0\t0\t0\t0\t0\t0\t9\t9\t-1\t",
  row(1, 95, "Client:"),
  row(1, 85, "Avery"),
  row(2, 90, "SSN"),
].join("\n");

describe("parseTesseractTsv", () => {
  it("rejoins words and lines and averages word confidence", () => {
    expect(parseTesseractTsv(TSV)).toEqual({
      text: "Client: Avery\nSSN",
      confidence: 90,
    });
  });

  it("returns zero confidence when there are no words", () => {
    expect(parseTesseractTsv(H)).toEqual({ text: "", confidence: 0 });
  });
});

describe("spawnRunner", () => {
  const node = process.execPath;
  it("rejects when output exceeds the cap instead of returning a truncated read", async () => {
    await expect(
      spawnRunner(
        node,
        ["-e", "process.stdout.write('x'.repeat(9*1024*1024))"],
        new Uint8Array(),
        20_000,
      ),
    ).rejects.toThrow(/cap/);
  });

  it("rejects when the process outlives its timeout", async () => {
    await expect(
      spawnRunner(
        node,
        ["-e", "setTimeout(() => {}, 10_000)"],
        new Uint8Array(),
        200,
      ),
    ).rejects.toThrow(/killed/);
  });

  it("rejects when the binary does not exist", async () => {
    await expect(
      spawnRunner("/nonexistent/tesseract", [], new Uint8Array([1]), 1_000),
    ).rejects.toThrow();
  });
});

describe("createTesseractOcr", () => {
  it("passes image bytes on stdin, never as a file path", async () => {
    const calls: { args: readonly string[]; input: Uint8Array }[] = [];
    const run: ProcessRunner = async (_bin, args, input) => {
      calls.push({ args, input });
      return { code: 0, stdout: TSV };
    };
    const ocr = createTesseractOcr({ run });
    const bytes = new Uint8Array([7, 7, 7]);
    await expect(ocr.recognize(bytes)).resolves.toEqual({
      text: "Client: Avery\nSSN",
      confidence: 90,
    });
    expect(calls[0]!.args[0]).toBe("stdin");
    expect(calls[0]!.args[1]).toBe("stdout");
    expect(calls[0]!.input).toBe(bytes);
    expect(calls[0]!.args).toContain("tsv");
  });

  it("throws on a non-zero exit so the screen can fail closed", async () => {
    const ocr = createTesseractOcr({
      run: async () => ({ code: 1, stdout: "" }),
    });
    await expect(ocr.recognize(new Uint8Array([1]))).rejects.toThrow(/exit 1/);
  });

  it("throws on an empty image", async () => {
    const ocr = createTesseractOcr({
      run: async () => ({ code: 0, stdout: TSV }),
    });
    await expect(ocr.recognize(new Uint8Array())).rejects.toThrow(/empty/);
  });

  it.skipIf(!hasTesseract())(
    "real tesseract rejects bytes that are not an image",
    async () => {
      const ocr = createTesseractOcr();
      await expect(
        ocr.recognize(new TextEncoder().encode("not an image")),
      ).rejects.toThrow();
    },
  );
});
