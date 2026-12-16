#!/usr/bin/env node
/**
 * Build a hashed term list from CSV exports (a CRM, HR or
 * practice-management system's name list).
 *
 *   SCREEN_LIST_KEY=<hex|base64, >=32 bytes> \
 *   node dist/cli/build-hashed-list.js --out <file>.term-list.json \
 *     --columns NAME[,ALIAS...] [--force] export1.csv [export2.csv ...]
 *
 * `--columns` is required. Refuses to overwrite an existing file without
 * --force, and always leaves the output readable by its owner only. The input
 * CSVs are plaintext protected names: delete them once the file is built.
 *
 * Prints counts only. Never prints a name.
 */
/* eslint-disable no-console -- a CLI: stdout/stderr are its interface. Counts only, never names. */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  buildHashedDictionaryFile,
  parseDictionaryKey,
} from "../hashed-dictionary.js";
import { columnValues, entriesFromNames } from "../name-list.js";
import { parseBuildArgs } from "./args.js";

function main(argv: string[]): void {
  const { out, columns, force, inputs } = parseBuildArgs(argv);
  const key = parseDictionaryKey(process.env.SCREEN_LIST_KEY);
  const names = inputs.flatMap((f) =>
    columnValues(readFileSync(f, "utf8"), columns),
  );
  const entries = entriesFromNames(names);
  const file = buildHashedDictionaryFile(entries, key);
  if (existsSync(out) && !force) {
    throw new Error(`${out} exists; pass --force to replace it`);
  }
  writeFileSync(out, JSON.stringify(file), { mode: 0o600 });
  // `mode` applies only when the file is created; an overwritten file keeps
  // whatever permissions it had.
  chmodSync(out, 0o600);
  console.log(
    `wrote ${out}: ${file.entries} entries, ${file.variants.length} variants (incl. canary), ${file.dropped} dropped`,
  );
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(
    `build-hashed-list: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
