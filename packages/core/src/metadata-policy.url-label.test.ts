import { describe, expect, it } from "vitest";
import {
  EXPOSABLE_METADATA_FIELDS,
  sanitizeMetadata,
  sanitizeRetrievalResult,
} from "./metadata-policy.js";
import type {
  DocumentMetadata,
  RetrievalResult,
  RetrievedLabel,
} from "./types.js";

/**
 * The source URL is label-gated.
 *
 * `metadata.url` is the connector's own link to the document — for SharePoint,
 * the `webUrl`, which embeds the folder path. Those folders are often named
 * for customers ("Clients/Smith Family/2024"), which is exactly why
 * `metadata.path` is already stripped as PII. The URL carries the same path in
 * a different field, is never scanned by Layer 1.5 and never redacted by
 * Layer 1, and reaches every citation.
 *
 * Whether a link back is safe is the label's `expose_source_url`. An ABSENT
 * label is treated as the strictest case: an unlabelled row is not evidence
 * that its location is safe to show.
 */
const SHAREPOINT_WEBURL =
  "https://example.sharepoint.com/sites/Ops/Shared%20Documents/Clients/Smith%20Family/2024/return.pdf";

const OPEN: RetrievedLabel = { id: "l1", name: "Open", exposeSourceUrl: true };
const INTERNAL: RetrievedLabel = {
  id: "l2",
  name: "Internal",
  exposeSourceUrl: false,
};

const META: DocumentMetadata = {
  title: "2024 Return",
  url: SHAREPOINT_WEBURL,
  mimeType: "application/pdf",
};

const resultWith = (label: RetrievedLabel | undefined): RetrievalResult =>
  ({
    text: "chunk",
    score: 1,
    denseScore: 1,
    sparseScore: 1,
    document: {
      id: "d1",
      title: "2024 Return",
      sourceId: "s1",
      sourceKind: "sharepoint",
      // Populated at `packages/db/src/hybrid-search.ts` straight from
      // `metadata.url`, and a SEPARATE field from the metadata copy.
      url: SHAREPOINT_WEBURL,
      metadata: META,
      ...(label ? { label } : {}),
    },
    chunk: { id: "c1", ordinal: 0, headingPath: [] },
  }) as unknown as RetrievalResult;

describe("sanitizeMetadata — url is label-gated", () => {
  it("exposes the url for a label that allows it", () => {
    expect(sanitizeMetadata(META, OPEN).url).toBe(SHAREPOINT_WEBURL);
  });

  it("withholds the url for a label that does not", () => {
    expect(sanitizeMetadata(META, INTERNAL).url).toBeUndefined();
  });

  it("withholds the url when no label is known", () => {
    expect(sanitizeMetadata(META).url).toBeUndefined();
    expect(sanitizeMetadata(META, null).url).toBeUndefined();
  });

  it("still exposes the other allowlisted fields when the url is withheld", () => {
    const safe = sanitizeMetadata(META, INTERNAL);
    expect(safe.title).toBe("2024 Return");
    expect(safe.mimeType).toBe("application/pdf");
  });

  it("no longer exposes a legacy stored docClass", () => {
    expect(EXPOSABLE_METADATA_FIELDS).not.toContain("docClass");
    const legacy = { ...META, docClass: "A" } as DocumentMetadata;
    expect(sanitizeMetadata(legacy, OPEN)).not.toHaveProperty("docClass");
  });
});

describe("sanitizeRetrievalResult — document.url is label-gated too", () => {
  it("clears document.url for a non-exposing label, not just metadata.url", () => {
    // `document.url` is a second carrier of the same value and is NOT part of
    // EXPOSABLE_METADATA_FIELDS, so gating the metadata copy alone leaves the
    // one that actually reaches citations fully exposed.
    const safe = sanitizeRetrievalResult(resultWith(INTERNAL));
    expect(safe.document.metadata.url).toBeUndefined();
    expect(safe.document.url).toBeUndefined();
  });

  it("clears document.url when no label is known", () => {
    expect(sanitizeRetrievalResult(resultWith(undefined)).document.url).toBe(
      undefined,
    );
  });

  it("keeps document.url for an exposing label", () => {
    const safe = sanitizeRetrievalResult(resultWith(OPEN));
    expect(safe.document.url).toBe(SHAREPOINT_WEBURL);
    expect(safe.document.metadata.url).toBe(SHAREPOINT_WEBURL);
  });

  it("returns the label NAME only, never its id or flag", () => {
    const safe = sanitizeRetrievalResult(resultWith(INTERNAL));
    expect(safe.document.sensitivityLabel).toBe("Internal");
    expect(safe.document).not.toHaveProperty("label");
    expect(JSON.stringify(safe)).not.toContain("exposeSourceUrl");
  });

  it("omits the label name when none is known", () => {
    const safe = sanitizeRetrievalResult(resultWith(undefined));
    expect(safe.document).not.toHaveProperty("sensitivityLabel");
  });

  it("does not leak the folder path through any field", () => {
    const safe = sanitizeRetrievalResult(resultWith(INTERNAL));
    expect(JSON.stringify(safe)).not.toContain("Smith%20Family");
    expect(JSON.stringify(safe)).not.toContain("Smith Family");
  });
});
