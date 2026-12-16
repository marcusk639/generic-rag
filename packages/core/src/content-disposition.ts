/**
 * Build an RFC 6266 `Content-Disposition: attachment` value.
 *
 * Node rejects a header value containing any character above U+00FF
 * (`ERR_INVALID_CHAR`), and sends U+0080..U+00FF as Latin-1, which clients
 * read as mojibake. So the quoted `filename` is always printable ASCII: every
 * other code point, and `"` or `\`, becomes `_`. When that changed the name,
 * the exact name follows as `filename*=UTF-8''<percent-encoded>` (RFC 8187),
 * which every current browser prefers over `filename`.
 *
 * The input is expected to be already sanitised for CR/LF and path separators
 * (`sanitizeDownloadFilename` in `@rag/services`, or `attachmentDisposition` in
 * `@rag/rag` for signed-link overrides); this only makes it a valid
 * header value.
 */
export function attachmentContentDisposition(filename: string): string {
  let fallback = "";
  for (const ch of filename) {
    fallback +=
      /^[\x20-\x7e]$/.test(ch) && ch !== '"' && ch !== "\\" ? ch : "_";
  }
  const plain = `attachment; filename="${fallback}"`;
  if (fallback === filename) return plain;
  return `${plain}; filename*=UTF-8''${encodeRfc8187(filename)}`;
}

/** An unpaired UTF-16 surrogate, which `encodeURIComponent` refuses. */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Percent-encode everything outside RFC 8187's `attr-char`. A lone surrogate
 * (a title cut mid-pair somewhere upstream) becomes U+FFFD rather than making
 * `encodeURIComponent` throw a `URIError` for that one document forever.
 */
function encodeRfc8187(value: string): string {
  return encodeURIComponent(value.replace(LONE_SURROGATE, "\uFFFD")).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
