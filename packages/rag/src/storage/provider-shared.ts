import {
  attachmentContentDisposition,
  ObjectStoreError,
  RagError,
} from "@rag/core";

/**
 * Helpers every `ObjectStore` provider shares, so the providers cannot drift
 * apart on what a caller or a log line may see.
 */

/**
 * The `Content-Disposition` a signed link asks the store to send back.
 * Quotes, backslashes and line breaks are dropped first, so a hostile title
 * can never break out of the value; the rest goes through the same RFC 6266
 * encoder as the API route, so a non-ASCII title gets an ASCII `filename`
 * plus an exact `filename*` instead of raw bytes the store echoes as a header.
 */
export function attachmentDisposition(filename: string): string {
  return attachmentContentDisposition(filename.replace(/["\\\r\n]/g, ""));
}

/**
 * One of our own errors (an egress refusal, a guard's `ObjectStoreError`,
 * `SignedUrlUnavailableError`) stays as it is: re-wrapping would hide its
 * reason behind a second `ObjectStoreError`. Anything else is a provider error
 * and becomes `ObjectStoreError`, which keeps it only as `cause` and never
 * copies its text.
 */
export function storeFailure(err: unknown): Error {
  return err instanceof RagError ? err : new ObjectStoreError(err);
}
