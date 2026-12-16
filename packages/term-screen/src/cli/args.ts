/**
 * Output suffixes `.gitignore` excludes. A hashed term list is sensitive even
 * without its key, so the builder only writes names that can never be
 * committed. `.client-dictionary.json` is the suffix earlier builds used.
 */
export const LIST_FILE_SUFFIXES = [
  ".term-list.json",
  ".client-dictionary.json",
] as const;

export interface BuildArgs {
  out: string;
  /** CSV header names whose values are the protected names. Required. */
  columns: string[];
  force: boolean;
  inputs: string[];
}

const USAGE =
  "usage: --out <file>.term-list.json --columns NAME[,ALIAS...] [--force] <csv...>";

/** Parse the build CLI's arguments. Throws with a usage message on any problem. */
export function parseBuildArgs(argv: readonly string[]): BuildArgs {
  let out: string | undefined;
  let columns: string[] | undefined;
  let force = false;
  const inputs: string[] = [];
  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--"))
      throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out") out = value(++i, "--out");
    else if (a === "--columns")
      columns = value(++i, "--columns")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    else if (a === "--force") force = true;
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else inputs.push(a);
  }
  if (!out || inputs.length === 0) throw new Error(USAGE);
  // No default: the name column differs per source system, and a wrong guess
  // silently builds a list that screens nothing it should.
  if (!columns || columns.length === 0) {
    throw new Error(`--columns is required (the CSV name columns). ${USAGE}`);
  }
  if (!LIST_FILE_SUFFIXES.some((s) => out.endsWith(s))) {
    // The suffix is what .gitignore excludes; any other name could be committed.
    throw new Error(`--out must end in ${LIST_FILE_SUFFIXES.join(" or ")}`);
  }
  return { out, columns, force, inputs };
}
