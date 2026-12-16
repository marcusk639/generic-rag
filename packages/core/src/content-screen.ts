/**
 * Contract for the deterministic content screen: identifier detection plus
 * protected-term (name) screening. The providers are built in `@rag/runtime`
 * (`buildContentScreen`, selected by SCREEN_PROVIDER) on top of
 * `@rag/term-screen`; they live behind this interface so ingestion and
 * generation depend on @rag/core only, as every other cross-package contract
 * does.
 *
 * A hit means "withhold": the screen found an identifier-shaped value or a
 * term from the deployment's protected-term list. A clean result means only
 * that no known pattern matched.
 */
export type ContentScreenCategory =
  | "ssn"
  | "ein"
  | "itin"
  | "bank"
  | "protected-term"
  | "image-unreadable"
  /**
   * The screen could not reach a verdict (a remote provider timed out,
   * answered non-2xx, or sent a malformed body). Fail closed: callers treat
   * it like any other hit, and ingest report mode never relaxes it.
   */
  | "screen-failed";

export interface ContentScreenHit {
  category: ContentScreenCategory;
  /** Where the hit is (`chars:<start>-<end>`). Never the matched text. */
  locator: string;
}

export interface ContentScreen {
  /** False when no protected-term list is configured: identifiers only. */
  readonly namesEnabled: boolean;
  /**
   * Screen one text. Async because a provider may be remote. A provider that
   * cannot reach a verdict resolves to a `screen-failed` hit rather than an
   * empty list; it may also reject, which every caller treats as fail-closed.
   */
  screen(text: string): Promise<ContentScreenHit[]>;
  /**
   * Optional batch form: one hit list per input text, same order. A remote
   * provider implements it to send one request for many passages.
   */
  screenMany?(texts: readonly string[]): Promise<ContentScreenHit[][]>;
}

/** Screen many texts through `screenMany` when the provider has it, else one by one. */
export async function screenTexts(
  screen: ContentScreen,
  texts: readonly string[],
): Promise<ContentScreenHit[][]> {
  if (texts.length === 0) return [];
  if (screen.screenMany) {
    const results = await screen.screenMany(texts);
    // A provider that answers for the wrong number of texts cannot be lined
    // up with them; refuse rather than guess which passage was clean.
    if (!Array.isArray(results) || results.length !== texts.length) {
      throw new Error("content screen returned a result count mismatch");
    }
    return results;
  }
  return Promise.all(texts.map((t) => screen.screen(t)));
}

/** Distinct categories of a hit list, sorted, for audit records and errors. */
export function contentScreenCategories(
  hits: readonly ContentScreenHit[],
): ContentScreenCategory[] {
  return [...new Set(hits.map((h) => h.category))].sort();
}

/** The hashed form of an imported term list: what is stored, never plaintext. */
export interface HashedTermImport {
  /** Distinct names read from the CSV columns. */
  entries: number;
  /** Names that produced no variant (e.g. too short). */
  dropped: number;
  /** One keyed-hash token sequence per name variant. */
  variants: string[][];
  /**
   * Requested columns the CSV header lacks, as requested (column titles,
   * never terms). Non-empty means nothing was hashed: the import must be
   * refused rather than store a partial list.
   */
  missingColumns: string[];
}

/**
 * Hashes protected terms with the deployment's key (SCREEN_LIST_KEY) for the
 * `protected-terms` provider's database lists. Built in `@rag/runtime` on top
 * of `@rag/term-screen`, so the service layer never sees the key. The
 * plaintext it is given is neither returned nor retained, and its errors
 * never quote it.
 */
export interface ProtectedTermHasher {
  /** Fingerprint of the key (never the key itself). */
  readonly keyId: string;
  /** Read `columns` of a CSV export (header row first) and hash every name; every requested column must be in the header. */
  hashCsv(csv: string, columns: readonly string[]): HashedTermImport;
}
