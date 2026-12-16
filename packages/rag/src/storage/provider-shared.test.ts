import { describe, expect, it } from "vitest";
import {
  EgressError,
  ObjectStoreError,
  RagError,
  SignedUrlUnavailableError,
} from "@rag/core";
import { attachmentDisposition, storeFailure } from "./provider-shared.js";

describe("storeFailure", () => {
  it("wraps a provider error as ObjectStoreError, kept only as cause", () => {
    const original = new Error("secret-account RequestId:abc");
    const err = storeFailure(original);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect(err.message).not.toMatch(/secret-account|RequestId/);
    expect((err as ObjectStoreError).cause).toBe(original);
  });

  it.each([
    ["EgressError", () => new EgressError("evil.example")],
    ["SignedUrlUnavailableError", () => new SignedUrlUnavailableError()],
    [
      "a guard's ObjectStoreError",
      () => new ObjectStoreError(new Error("would outlive its key")),
    ],
  ])("passes %s through unchanged, never double-wrapped", (_name, make) => {
    const ours: RagError = make();
    expect(storeFailure(ours)).toBe(ours);
  });
});

describe("attachmentDisposition", () => {
  it("keeps an ASCII name as a plain quoted filename", () => {
    expect(attachmentDisposition("a.pdf")).toBe('attachment; filename="a.pdf"');
  });

  it("strips quotes, backslashes and line breaks instead of encoding them", () => {
    expect(attachmentDisposition('a"\r\nX-Evil: 1\.pdf')).toBe(
      'attachment; filename="aX-Evil: 1.pdf"',
    );
  });

  it("gives a non-ASCII title an ASCII fallback plus RFC 8187 filename*", () => {
    expect(attachmentDisposition("日本.pdf")).toBe(
      "attachment; filename=\"__.pdf\"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.pdf",
    );
  });
});
