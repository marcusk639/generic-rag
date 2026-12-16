import { describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "@rag/core";
import { ComplianceError } from "@rag/core";
import { withQuerySensitiveScreen } from "./query-sensitive-screen.js";

const SSN = "123-45-6789";

function fakeInner(withQuery: boolean) {
  const calls = { embed: 0, embedBatch: 0, embedQuery: 0 };
  const inner: EmbeddingProvider = {
    name: "fake",
    model: "fake-model",
    dimensions: 3,
    async embed() {
      calls.embed++;
      return [1, 2, 3];
    },
    async embedBatch(texts) {
      calls.embedBatch++;
      return texts.map(() => [1, 2, 3]);
    },
    ...(withQuery
      ? {
          async embedQuery() {
            calls.embedQuery++;
            return [4, 5, 6];
          },
        }
      : {}),
  };
  return { inner, calls };
}

describe("withQuerySensitiveScreen", () => {
  it("mirrors name, model and dimensions", () => {
    const { inner } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner);
    expect([w.name, w.model, w.dimensions]).toEqual(["fake", "fake-model", 3]);
  });

  it("blocks a query containing an SSN and never calls the inner provider", async () => {
    const { inner, calls } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner);
    await expect(w.embedQuery!(`refund for ${SSN}`)).rejects.toThrow(
      /Sensitive data detected in the question/,
    );
    await expect(w.embedQuery!(`refund for ${SSN}`)).rejects.toBeInstanceOf(
      ComplianceError,
    );
    expect(calls).toEqual({ embed: 0, embedBatch: 0, embedQuery: 0 });
  });

  it("blocks an identifier carried into a rewritten follow-up", async () => {
    const { inner, calls } = fakeInner(false);
    const w = withQuerySensitiveScreen(inner);
    await expect(w.embedQuery!(`and the refund for ${SSN}?`)).rejects.toThrow(
      /Sensitive data detected in the question/,
    );
    expect(calls.embed).toBe(0);
  });

  it("passes clean queries to inner.embedQuery", async () => {
    const { inner, calls } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner);
    expect(await w.embedQuery!("how do I file an extension?")).toEqual([
      4, 5, 6,
    ]);
    expect(calls.embedQuery).toBe(1);
    expect(calls.embed).toBe(0);
  });

  it("falls back to inner.embed when inner has no embedQuery", async () => {
    const { inner, calls } = fakeInner(false);
    const w = withQuerySensitiveScreen(inner);
    expect(await w.embedQuery!("how do I file an extension?")).toEqual([
      1, 2, 3,
    ]);
    expect(calls.embed).toBe(1);
  });

  it("leaves embed and embedBatch unscreened", async () => {
    const { inner, calls } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner);
    await w.embed(`doc text ${SSN}`);
    await w.embedBatch([`doc ${SSN}`, "other"]);
    expect(calls.embed).toBe(1);
    expect(calls.embedBatch).toBe(1);
  });

  it("message lists labels but never the matched text", async () => {
    const { inner } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner);
    const err = await w.embedQuery!(`refund for ${SSN}`).catch((e) => e);
    expect(err).toBeInstanceOf(ComplianceError);
    expect(err.message).not.toContain(SSN);
    expect(err.message).toMatch(
      /^Sensitive data detected in the question \(patterns: [^)]+\)\. Remove personal identifiers from the question and ask again\.$/,
    );
  });
  // A contextual us-tax pattern, with no identifier in it.
  const TAX_ONLY = "what was the Form 1040 refund of $5,000 about?";

  it("blocks a contextual us-tax question when the deployment enables us-tax", async () => {
    const { inner, calls } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner, ["us-identifiers", "us-tax"]);
    await expect(w.embedQuery!(TAX_ONLY)).rejects.toBeInstanceOf(
      ComplianceError,
    );
    expect(calls.embedQuery).toBe(0);
  });

  it("passes the same question when only identifiers are enabled", async () => {
    const { inner, calls } = fakeInner(true);
    const w = withQuerySensitiveScreen(inner, ["us-identifiers"]);
    expect(await w.embedQuery!(TAX_ONLY)).toEqual([4, 5, 6]);
    expect(calls.embedQuery).toBe(1);
  });
});
