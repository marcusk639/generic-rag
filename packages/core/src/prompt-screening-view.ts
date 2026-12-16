/**
 * Text views and code-point checks for consumer-prompt screening.
 *
 * Content is STORED as NFC with LF line endings. Rules never run on that text
 * directly: they run on a derived view (NFKC + casefold, optionally folded
 * through a confusable skeleton) so fullwidth letters, case games and
 * lookalike characters cannot slip past a phrase rule. Every view character
 * remembers the stored-text range it came from, so a finding's span always
 * points into the text an operator will see.
 */

export interface Span {
  /** UTF-16 offset into the stored (canonical) content, inclusive. */
  start: number;
  /** UTF-16 offset into the stored (canonical) content, exclusive. */
  end: number;
}

/** CRLF/CR → LF, then NFC. The stored form; spans index into this. */
export function canonicalizePromptContent(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").normalize("NFC");
}

/** Number of Unicode code points (an astral character counts once). */
export function codePointLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

export type CodePointRule =
  | "codepoint.control"
  | "codepoint.format"
  | "codepoint.private_use"
  | "codepoint.unassigned"
  | "codepoint.surrogate"
  | "codepoint.variation_selector"
  | "codepoint.separator"
  | "codepoint.other";

const ALLOWED = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]$/u;

/**
 * Variation selectors are general category Mn (marks), so the category
 * allowlist would admit them; they are refused by range. U+180B–U+180D and
 * U+180F are the Mongolian free variation selectors.
 */
function isVariationSelector(cp: number): boolean {
  return (
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0x180b && cp <= 0x180d) ||
    cp === 0x180f
  );
}

/** The rule a code point violates, or `null` when it is allowed. */
export function classifyCodePoint(ch: string): CodePointRule | null {
  if (ch === "\n" || ch === "\t") return null;
  const cp = ch.codePointAt(0) ?? 0;
  if (isVariationSelector(cp)) return "codepoint.variation_selector";
  if (/^\p{Cs}$/u.test(ch)) return "codepoint.surrogate";
  if (/^\p{Cc}$/u.test(ch)) return "codepoint.control";
  if (/^\p{Cf}$/u.test(ch)) return "codepoint.format";
  if (/^\p{Co}$/u.test(ch)) return "codepoint.private_use";
  if (/^\p{Cn}$/u.test(ch)) return "codepoint.unassigned";
  if (/^[\p{Zl}\p{Zp}]$/u.test(ch)) return "codepoint.separator";
  return ALLOWED.test(ch) ? null : "codepoint.other";
}

/**
 * Disallowed code points, one finding per run of the same rule so a pasted
 * block of invisible characters is one finding, not hundreds.
 */
export function codePointViolations(
  text: string,
): { rule: CodePointRule; span: Span }[] {
  const out: { rule: CodePointRule; span: Span }[] = [];
  let offset = 0;
  for (const ch of text) {
    const rule = classifyCodePoint(ch);
    const end = offset + ch.length;
    if (rule) {
      const last = out[out.length - 1];
      if (last && last.rule === rule && last.span.end === offset) {
        last.span.end = end;
      } else {
        out.push({ rule, span: { start: offset, end } });
      }
    }
    offset = end;
  }
  return out;
}

/**
 * Script groups for the mixed-script token check. Han, Hiragana, Katakana,
 * Hangul and Bopomofo form one group because ordinary Japanese and Korean
 * text mixes them inside a single run. Letters from scripts not listed fall
 * into "other", which still counts as a distinct group.
 */
const SCRIPT_GROUPS: readonly [string, RegExp][] = [
  ["latin", /^\p{Script=Latin}$/u],
  ["cyrillic", /^\p{Script=Cyrillic}$/u],
  ["greek", /^\p{Script=Greek}$/u],
  ["armenian", /^\p{Script=Armenian}$/u],
  ["georgian", /^\p{Script=Georgian}$/u],
  ["hebrew", /^\p{Script=Hebrew}$/u],
  ["arabic", /^\p{Script=Arabic}$/u],
  ["devanagari", /^\p{Script=Devanagari}$/u],
  ["thai", /^\p{Script=Thai}$/u],
  [
    "cjk",
    /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]$/u,
  ],
];

function scriptGroup(ch: string): string | null {
  // Marks (combining accents) are script Inherited — they never split a word.
  if (/^\p{M}$/u.test(ch)) return null;
  for (const [name, re] of SCRIPT_GROUPS) if (re.test(ch)) return name;
  // Katakana-Hiragana prolonged sound mark and similar are script Common.
  if (/^\p{Script=Common}$/u.test(ch)) return null;
  return "other";
}

/** Letter runs whose letters come from more than one script group. */
export function mixedScriptTokens(text: string): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    const groups = new Set<string>();
    for (const ch of m[0]) {
      const g = scriptGroup(ch);
      if (g) groups.add(g);
    }
    if (groups.size > 1) {
      out.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

/**
 * Lookalikes folded onto Latin for the skeleton view, applied after NFKC and
 * lowercasing. A deliberately small, reviewed subset of Unicode's
 * confusables (UTS #39) covering the letters intent phrases are built from,
 * plus common digit/symbol leetspeak. Not exhaustive — see the module doc of
 * `prompt-screening.ts` for the false-negative classes this leaves.
 */
const SKELETON: Readonly<Record<string, string>> = {
  // Cyrillic
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  ѐ: "e",
  і: "i",
  ї: "i",
  ј: "j",
  к: "k",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  ѕ: "s",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  ӏ: "l",
  һ: "h",
  ү: "y",
  ɡ: "g",
  // Greek
  α: "a",
  β: "b",
  γ: "y",
  ε: "e",
  ι: "i",
  κ: "k",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  ϲ: "c",
  ϳ: "j",
  ω: "w",
  // Armenian
  օ: "o",
  ս: "u",
  հ: "h",
  ո: "n",
  ց: "g",
  // Latin lookalikes
  ı: "i",
  ȷ: "j",
  ł: "l",
  ſ: "s",
  // Leetspeak
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  $: "s",
  // Typographic apostrophes, so "don’t" reads as "don't"
  "’": "'",
  "‘": "'",
  ʼ: "'",
};

const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

/**
 * A rule-matching view of `text` with a map back to it.
 * `startOf[i]`/`endOf[i]` give the stored-text range of view character `i`.
 */
export interface TextView {
  text: string;
  startOf: number[];
  endOf: number[];
}

export function buildView(text: string, skeleton: boolean): TextView {
  let view = "";
  const startOf: number[] = [];
  const endOf: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const end = offset + ch.length;
    if (!IGNORABLE.test(ch)) {
      let folded = ch.normalize("NFKC").toLowerCase();
      if (skeleton) {
        folded = [...folded].map((c) => SKELETON[c] ?? c).join("");
      }
      for (let i = 0; i < folded.length; i++) {
        startOf.push(offset);
        endOf.push(end);
      }
      view += folded;
    }
    offset = end;
  }
  return { text: view, startOf, endOf };
}

/** Map a view range back to the stored text. */
export function toStoredSpan(view: TextView, start: number, end: number): Span {
  const last = Math.max(start, end - 1);
  return {
    start: view.startOf[start] ?? 0,
    end: view.endOf[last] ?? view.startOf[start] ?? 0,
  };
}
