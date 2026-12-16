import type { TermDictionary } from "./dictionary.js";
import { detectIdentifiers, MAX_HITS_PER_ITEM } from "./identifiers.js";
import type {
  ContentResolver,
  Hit,
  ItemResult,
  OcrEngine,
  ScreenInput,
  ScreenOutput,
} from "./types.js";

export interface ItemScreenDeps {
  dictionary: TermDictionary;
  ocr: OcrEngine;
  resolve: ContentResolver;
  /** Per-item limit for resolve + OCR + screening. Default 60 s. */
  itemTimeoutMs?: number;
  /** Below this mean OCR word confidence (0–100) an image is unreadable. Default 60. */
  minOcrConfidence?: number;
}

export interface ItemScreen {
  screen(input: ScreenInput): Promise<ScreenOutput>;
}

const MAX_CONCURRENCY = 4;
const UNREADABLE: Hit = { category: "image-unreadable", locator: "image" };
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

class ItemTimeout extends Error {}

function screenText(
  text: string,
  dictionary: TermDictionary,
  prefix: string,
): Hit[] {
  const names: Hit[] = dictionary.find(text).map(({ start, end }) => ({
    category: "protected-term",
    locator: `chars:${start}-${end}`,
  }));
  return [...detectIdentifiers(text), ...names]
    .slice(0, MAX_HITS_PER_ITEM)
    .map((h) => ({ category: h.category, locator: prefix + h.locator }));
}

function verdictFor(item_id: string, hits: Hit[]): ItemResult {
  return hits.length === 0
    ? { item_id, verdict: "clean" }
    : { item_id, verdict: "hit", hits };
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ItemTimeout()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface TextScreen {
  /** True when a term list is loaded; false means identifiers only. */
  readonly namesEnabled: boolean;
  /** Synchronous, in-process screen of one text. Locators only, never matched text. */
  screen(text: string): Hit[];
}

/**
 * The text half of the screen, for callers that already hold the text (the
 * ingest pipeline, the generation pre-flight). Without a dictionary it screens
 * identifiers only and says so through `namesEnabled`.
 */
export function createTextScreen(opts: {
  dictionary?: TermDictionary;
}): TextScreen {
  const { dictionary } = opts;
  return {
    namesEnabled: dictionary !== undefined,
    screen: (text) =>
      dictionary
        ? screenText(text, dictionary, "")
        : detectIdentifiers(text).slice(0, MAX_HITS_PER_ITEM),
  };
}

/**
 * The deterministic item screen: identifiers plus protected terms, over text
 * items and (through local OCR) images.
 *
 * It never calls a model: asking a model whether a passage holds a protected
 * term means sending it the passage. A clean result means only that no known
 * pattern matched. Every failure is fail-closed: an item that cannot be
 * resolved, read or screened in time comes back as `error-treated-as-hit`
 * (or, for an image, an `image-unreadable` hit), and the caller withholds it.
 */
export function createItemScreen(deps: ItemScreenDeps): ItemScreen {
  if (!deps?.dictionary || !(deps.dictionary.size > 0)) {
    throw new Error("term-screen requires a non-empty term list");
  }
  if (!deps.ocr || !deps.resolve) {
    throw new Error(
      "term-screen requires an OCR engine and a content resolver",
    );
  }
  const { dictionary, ocr, resolve } = deps;
  const itemTimeoutMs = deps.itemTimeoutMs ?? 60_000;
  const minOcrConfidence = deps.minOcrConfidence ?? 60;

  async function screenContent(
    item_id: string,
    contentRef: string,
  ): Promise<ItemResult> {
    const content = await resolve(contentRef);
    if (content.kind === "text" && typeof content.text === "string") {
      // Empty or symbol-only text is what a failed extraction looks like.
      if (!HAS_WORD_CHAR.test(content.text)) {
        return { item_id, verdict: "error-treated-as-hit" };
      }
      return verdictFor(item_id, screenText(content.text, dictionary, ""));
    }
    if (content.kind === "image" && content.bytes instanceof Uint8Array) {
      let text: string;
      let confidence: number;
      try {
        ({ text, confidence } = await ocr.recognize(content.bytes));
      } catch {
        return verdictFor(item_id, [UNREADABLE]);
      }
      if (
        typeof text !== "string" ||
        !HAS_WORD_CHAR.test(text) ||
        !(confidence >= minOcrConfidence)
      ) {
        return verdictFor(item_id, [UNREADABLE]);
      }
      return verdictFor(item_id, screenText(text, dictionary, "ocr:"));
    }
    return { item_id, verdict: "error-treated-as-hit" };
  }

  async function screenOne(item: unknown): Promise<ItemResult> {
    const rec = (item ?? {}) as Record<string, unknown>;
    const item_id = typeof rec.item_id === "string" ? rec.item_id : "";
    if (!item_id || typeof rec.content_ref !== "string") {
      return { item_id, verdict: "error-treated-as-hit" };
    }
    try {
      return await withTimeout(
        screenContent(item_id, rec.content_ref),
        itemTimeoutMs,
      );
    } catch {
      return { item_id, verdict: "error-treated-as-hit" };
    }
  }

  return {
    async screen(input) {
      if (!input || !Array.isArray(input.items)) {
        throw new Error("term-screen input must be { items: [...] }");
      }
      const items: unknown[] = input.items;
      const ids = items.map((it) =>
        typeof (it as { item_id?: unknown })?.item_id === "string"
          ? (it as { item_id: string }).item_id
          : undefined,
      );
      const seen = new Set<string>();
      for (const id of ids) {
        if (id === undefined) continue;
        // A caller keying results by id could let a clean duplicate overwrite a hit.
        if (seen.has(id))
          throw new Error("term-screen input has duplicate item_id values");
        seen.add(id);
      }

      const results: ItemResult[] = new Array(items.length);
      let next = 0;
      // Bounded, because each image item spawns a local OCR process.
      const worker = async (): Promise<void> => {
        while (next < items.length) {
          const i = next++;
          results[i] = await screenOne(items[i]);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, worker),
      );
      return { results };
    },
  };
}
