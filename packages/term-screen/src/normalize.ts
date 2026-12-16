/**
 * Length-tracking text folding.
 *
 * Detectors run on a folded copy of the text so that typographic variants
 * cannot slip past them: every dash variant becomes "-", every apostrophe
 * variant becomes "'", format characters (soft hyphen, zero-width space/joiner,
 * BOM) are dropped, compatibility forms (fullwidth digits, NBSP) are unified,
 * diacritics are stripped, and everything is lowercased.
 *
 * Folding can change length, so each folded UTF-16 unit records the span of the
 * original code point it came from. Locators are always reported against the
 * original text.
 */
export interface Folded {
  text: string;
  /** Original start offset for each folded unit. */
  starts: number[];
  /** Original end offset for each folded unit. */
  ends: number[];
}

const FORMAT = /^\p{Cf}$/u;
const DASH = /^[\p{Pd}−]$/u;
const APOSTROPHE = /^[‘’‛ʼʹ`´′]$/u;
const COMBINING = /\p{M}/gu;

export function fold(text: string): Folded {
  let out = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const start = offset;
    offset += ch.length;
    if (FORMAT.test(ch)) continue;
    let f: string;
    if (DASH.test(ch)) f = "-";
    else if (APOSTROPHE.test(ch)) f = "'";
    else f = ch.normalize("NFKD").replace(COMBINING, "").toLowerCase();
    for (let k = 0; k < f.length; k++) {
      out += f[k];
      starts.push(start);
      ends.push(offset);
    }
  }
  return { text: out, starts, ends };
}

/** Map a folded span [s, e) back to the original text. */
export function originalSpan(
  folded: Folded,
  s: number,
  e: number,
): { start: number; end: number } {
  return { start: folded.starts[s]!, end: folded.ends[e - 1]! };
}

const CONFUSABLE: Record<string, string> = {
  o: "0",
  l: "1",
  i: "1",
  s: "5",
  b: "8",
  z: "2",
};
const isDigit = (c: string | undefined): boolean =>
  c !== undefined && c >= "0" && c <= "9";

/**
 * Same-length copy of folded text with OCR letter/digit confusions repaired
 * where a confusable letter touches a digit ("l23-45-67B9" → "123-45-6789").
 */
export function repairOcrDigits(folded: string): string {
  // Repeat so adjacent confusables resolve ("lO3" → "l03" → "103"). Bounded: each pass only turns letters into digits.
  let cur = folded;
  for (let pass = 0; pass < 4; pass++) {
    const next = repairOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function repairOnce(folded: string): string {
  let out = "";
  for (let i = 0; i < folded.length; i++) {
    const c = folded[i]!;
    const d = CONFUSABLE[c];
    out +=
      d !== undefined && (isDigit(folded[i - 1]) || isDigit(folded[i + 1]))
        ? d
        : c;
  }
  return out;
}
