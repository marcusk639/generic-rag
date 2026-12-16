import type { TermEntry } from "./dictionary.js";

/** A part after the comma that marks a business name, not a first name. */
const ENTITY_AFTER_COMMA =
  /^(?:llc|l\.l\.c\.?|inc\.?|incorporated|corp\.?|corporation|co\.?|company|ltd\.?|limited|lp|l\.p\.?|llp|lllp|pllc|pc|p\.c\.?|pa|p\.a\.?|trust|the|partnership|foundation|estate|dba\b.*)$/i;

/**
 * Parse display names from a name-list export (e.g. a CRM or
 * practice-management CSV) into dictionary entries. Individuals are written
 * "Last, First" or "Last, First & Spouse"; anything without a comma is an
 * entity.
 */
export function entriesFromNames(names: Iterable<string>): TermEntry[] {
  const out: TermEntry[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const v = raw.trim().replace(/\s+/g, " ");
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    const comma = v.indexOf(",");
    // "Quillfeather & Sons, LLC" and "Family Trust, The" are businesses, not "Last, First".
    if (comma < 0 || ENTITY_AFTER_COMMA.test(v.slice(comma + 1).trim())) {
      out.push({ entity: v });
      continue;
    }
    const last = v.slice(0, comma).trim();
    const [first, spouseFirst] = v
      .slice(comma + 1)
      .split(/\s*(?:&|\band\b)\s*/i)
      .map((s) => s.trim());
    out.push({
      last,
      ...(first ? { first } : {}),
      ...(spouseFirst ? { spouseFirst } : {}),
    });
  }
  return out;
}

/** Minimal RFC 4180 CSV parser: quoted fields, doubled quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Values of the named columns across a CSV's data rows. Missing columns are skipped. */
export function columnValues(
  csv: string,
  columns: readonly string[],
): string[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) return [];
  const wanted = new Set(columns.map((c) => c.toUpperCase()));
  const idx = header
    .map((h, i) => (wanted.has(h.trim().toUpperCase()) ? i : -1))
    .filter((i) => i >= 0);
  return rows
    .flatMap((r) => idx.map((i) => r[i] ?? ""))
    .filter((v) => v.trim());
}

/**
 * The requested columns the CSV header does not have (matched like
 * `columnValues`: trimmed, case-insensitive), as the caller spelled them.
 * `columnValues` skips a missing column silently, so an importer that must
 * not lose a column (a replace would drop every term it held) checks this
 * first. Header names are column titles, not terms.
 */
export function missingColumns(
  csv: string,
  columns: readonly string[],
): string[] {
  const [header] = parseCsv(csv);
  const present = new Set((header ?? []).map((h) => h.trim().toUpperCase()));
  return columns.filter((c) => !present.has(c.trim().toUpperCase()));
}
