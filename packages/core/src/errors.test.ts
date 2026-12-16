import { describe, expect, it } from "vitest";
import {
  ECHOABLE_ERROR_CODES,
  ObjectNotFoundError,
  ObjectStoreError,
  objectStoreFailureLogFields,
  OriginalTooLargeError,
  RagError,
  SignedUrlUnavailableError,
} from "./errors.js";

describe("object-store errors", () => {
  it("ObjectStoreError keeps the cause but never its message", () => {
    const e = new ObjectStoreError(
      new Error("AccountName=secretacct;AccountKey=abc"),
    );
    expect(e).toBeInstanceOf(RagError);
    expect(e.code).toBe("OBJECT_STORE_ERROR");
    expect(e.message).toBe("object store request failed");
    expect(String(e.cause)).toContain("secretacct");
  });

  it("ObjectNotFoundError carries a fixed message", () => {
    const e = new ObjectNotFoundError();
    expect(e).toBeInstanceOf(RagError);
    expect(e.code).toBe("OBJECT_NOT_FOUND");
    expect(e.message).toBe("object not found");
  });

  it("SignedUrlUnavailableError carries a fixed message", () => {
    const e = new SignedUrlUnavailableError();
    expect(e).toBeInstanceOf(RagError);
    expect(e.code).toBe("SIGNED_URL_UNAVAILABLE");
    expect(e.message).toBe(
      "signed download links are not enabled for this deployment",
    );
  });

  it("OriginalTooLargeError names only the configured byte limit", () => {
    const e = new OriginalTooLargeError(26214400);
    expect(e).toBeInstanceOf(RagError);
    expect(e.code).toBe("ORIGINAL_TOO_LARGE");
    expect(e.message).toBe(
      "original file exceeds the 26214400-byte inline limit",
    );
  });

  it("echoable set includes the fixed-text storage codes and excludes OBJECT_STORE_ERROR", () => {
    for (const c of [
      "OBJECT_NOT_FOUND",
      "SIGNED_URL_UNAVAILABLE",
      "ORIGINAL_TOO_LARGE",
    ])
      expect(ECHOABLE_ERROR_CODES.has(c)).toBe(true);
    expect(ECHOABLE_ERROR_CODES.has("OBJECT_STORE_ERROR")).toBe(false);
  });
});

describe("objectStoreFailureLogFields", () => {
  it("keeps the code, an identifier-shaped cause name and a numeric status", () => {
    const azure = Object.assign(new Error("acct-secret-req-123"), {
      name: "RestError",
      statusCode: 403,
    });
    expect(objectStoreFailureLogFields(new ObjectStoreError(azure))).toEqual({
      code: "OBJECT_STORE_ERROR",
      causeName: "RestError",
      causeStatus: 403,
    });
    const aws = Object.assign(new Error("x"), {
      name: "NoSuchBucket",
      $metadata: { httpStatusCode: 404 },
    });
    expect(objectStoreFailureLogFields(new ObjectStoreError(aws))).toEqual({
      code: "OBJECT_STORE_ERROR",
      causeName: "NoSuchBucket",
      causeStatus: 404,
    });
  });

  it("keeps an identifier-shaped SDK error code, so an RBAC 403 is told apart from a firewall 403", () => {
    const rbac = Object.assign(new Error("acct-secret-req-123"), {
      name: "RestError",
      code: "AuthorizationPermissionMismatch",
      statusCode: 403,
    });
    expect(objectStoreFailureLogFields(new ObjectStoreError(rbac))).toEqual({
      code: "OBJECT_STORE_ERROR",
      causeName: "RestError",
      causeStatus: 403,
      causeCode: "AuthorizationPermissionMismatch",
    });
    const errno = Object.assign(new Error("connect ECONNRESET 10.0.0.1:443"), {
      code: "ECONNRESET",
    });
    expect(
      objectStoreFailureLogFields(new ObjectStoreError(errno)).causeCode,
    ).toBe("ECONNRESET");
  });

  it("drops an error code that is free text, punctuated, too long or not a string", () => {
    for (const code of [
      "Authorization failed for acct-secret-req-123",
      "AuthorizationFailure.",
      "acct-secret-req-123",
      "https://acct.blob.core.windows.net",
      "A".repeat(65),
      "",
      403,
      { inner: "AuthorizationFailure" },
    ]) {
      const cause = Object.assign(new Error("x"), {
        name: "RestError",
        code,
        statusCode: 403,
      });
      expect(objectStoreFailureLogFields(new ObjectStoreError(cause))).toEqual({
        code: "OBJECT_STORE_ERROR",
        causeName: "RestError",
        causeStatus: 403,
      });
    }
  });

  it("drops a name that is not an identifier and a status that is not a number", () => {
    const odd = Object.assign(new Error("x"), {
      name: "acct-secret-req-123 at https://acct.blob.core.windows.net",
      statusCode: "503",
    });
    expect(objectStoreFailureLogFields(new ObjectStoreError(odd))).toEqual({
      code: "OBJECT_STORE_ERROR",
    });
    expect(
      objectStoreFailureLogFields(new ObjectStoreError("raw string cause")),
    ).toEqual({ code: "OBJECT_STORE_ERROR" });
    expect(
      objectStoreFailureLogFields(new ObjectStoreError(undefined)),
    ).toEqual({ code: "OBJECT_STORE_ERROR" });
  });
});
