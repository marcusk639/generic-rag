import { describe, expect, it } from "vitest";
import { attachmentContentDisposition } from "./content-disposition.js";

describe("attachmentContentDisposition", () => {
  it("leaves a printable-ASCII name as a single quoted filename", () => {
    expect(attachmentContentDisposition("Report Q1_2026.pdf")).toBe(
      'attachment; filename="Report Q1_2026.pdf"',
    );
  });

  it("adds filename* with the exact UTF-8 name and an ASCII fallback", () => {
    expect(attachmentContentDisposition("日本.pdf")).toBe(
      "attachment; filename=\"__.pdf\"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.pdf",
    );
  });

  it("replaces one astral code point with one underscore", () => {
    expect(attachmentContentDisposition("a😀b.txt")).toBe(
      "attachment; filename=\"a_b.txt\"; filename*=UTF-8''a%F0%9F%98%80b.txt",
    );
  });

  it("percent-encodes the characters RFC 8187 does not allow bare", () => {
    expect(attachmentContentDisposition("é (draft) 'v2'*.pdf")).toBe(
      "attachment; filename=\"_ (draft) 'v2'*.pdf\"; filename*=UTF-8''%C3%A9%20%28draft%29%20%27v2%27%2A.pdf",
    );
  });

  it("never lets a quote, backslash or control character into the quoted name", () => {
    const value = attachmentContentDisposition('a"b\\c\u0001d');
    expect(value.startsWith('attachment; filename="a_b_c_d"; filename*=')).toBe(
      true,
    );
  });

  it("produces a value Node accepts as a header", async () => {
    const { validateHeaderValue } = await import("node:http");
    for (const name of ["日本.pdf", "Prix €.pdf", "Café.pdf", "a😀b"]) {
      expect(() =>
        validateHeaderValue(
          "content-disposition",
          attachmentContentDisposition(name),
        ),
      ).not.toThrow();
    }
  });

  it("never throws on a lone surrogate, and still gives a valid header", async () => {
    const { validateHeaderValue } = await import("node:http");
    for (const name of ["a\uD83D.pdf", "\uDE00b.pdf", "x\uD83D"]) {
      const value = attachmentContentDisposition(name);
      expect(value).toContain("filename*=UTF-8''");
      expect(value).toContain("%EF%BF%BD");
      expect(() =>
        validateHeaderValue("content-disposition", value),
      ).not.toThrow();
    }
  });
});
