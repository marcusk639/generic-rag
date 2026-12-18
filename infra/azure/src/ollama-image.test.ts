import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exampleSettings } from "./test-fixtures.js";

const dockerfile = readFileSync(
  join(import.meta.dirname, "../../../docker/ollama-scanner/Dockerfile"),
  "utf8",
);

describe("docker/ollama-scanner/Dockerfile", () => {
  it("pins the base image by digest", () => {
    const from = dockerfile.split("\n").find((l) => l.startsWith("FROM "));
    expect(from).toMatch(
      /^FROM ollama\/ollama:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
    );
  });

  it("bakes the default scan model", () => {
    const arg = /^ARG SCAN_MODEL=(.+)$/m.exec(dockerfile);
    expect(arg?.[1]).toBe(exampleSettings().contentScanner.model);
  });

  it("listens on all interfaces on the scanner port", () => {
    expect(dockerfile).toMatch(/^ENV OLLAMA_HOST=0\.0\.0\.0:11434$/m);
  });
});
