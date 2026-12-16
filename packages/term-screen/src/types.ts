/**
 * Item-screen result shapes. A `protected-term` hit is a match against the
 * loaded term list; the identifier categories come from `identifiers.ts`.
 */

export type HitCategory =
  "ssn" | "ein" | "itin" | "bank" | "protected-term" | "image-unreadable";

/** A finding. `locator` says where; it never carries the matched text. */
export interface Hit {
  category: HitCategory;
  locator: string;
}

export type Verdict = "clean" | "hit" | "error-treated-as-hit";

export interface ItemResult {
  item_id: string;
  verdict: Verdict;
  hits?: Hit[];
}

export interface ScreenItem {
  item_id: string;
  /** Pointer to content held by the calling tool. Content never passes through a model. */
  content_ref: string;
}

export interface ScreenInput {
  items: ScreenItem[];
}

export interface ScreenOutput {
  results: ItemResult[];
}

export type ResolvedContent =
  { kind: "text"; text: string } | { kind: "image"; bytes: Uint8Array };

export type ContentResolver = (contentRef: string) => Promise<ResolvedContent>;

export interface OcrResult {
  text: string;
  /** Mean word confidence, 0–100. 0 when no words were recognized. */
  confidence: number;
}

export interface OcrEngine {
  /** Must run locally. Throws when the image cannot be read. */
  recognize(image: Uint8Array): Promise<OcrResult>;
}

export interface Span {
  start: number;
  end: number;
}
