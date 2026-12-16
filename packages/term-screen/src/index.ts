export * from "./types.js";
export { detectIdentifiers } from "./identifiers.js";
export {
  buildTermDictionary,
  loadTermDictionary,
  type TermDictionary,
  type TermEntry,
} from "./dictionary.js";
export {
  createTesseractOcr,
  parseTesseractTsv,
  type ProcessResult,
  type ProcessRunner,
  type TesseractOptions,
} from "./ocr.js";
export {
  createItemScreen,
  createTextScreen,
  type ItemScreen,
  type ItemScreenDeps,
  type TextScreen,
} from "./screen.js";
export {
  buildHashedDictionaryFile,
  CANARY_ENTRY,
  HASHED_DICTIONARY_FORMAT,
  hashedDictionaryFrom,
  LEGACY_HASHED_DICTIONARY_FORMATS,
  keyIdOf,
  loadHashedTermDictionary,
  parseDictionaryKey,
  type HashedDictionaryFile,
} from "./hashed-dictionary.js";
export {
  columnValues,
  entriesFromNames,
  missingColumns,
  parseCsv,
} from "./name-list.js";
export {
  assertSelfTest,
  runSelfTest,
  type SelfTestReport,
} from "./self-test.js";
export { LIST_FILE_SUFFIXES } from "./cli/args.js";
export {
  dictionaryFromHashedVariants,
  hashEntryVariants,
  HASHED_TOKEN_PATTERN,
  MAX_VARIANT_TOKENS,
  type HashedVariantSet,
} from "./hashed-variants.js";
