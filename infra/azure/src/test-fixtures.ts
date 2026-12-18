import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DeploySettingsSchema, type DeploySettings } from "./settings.js";

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

const examplePath = join(import.meta.dirname, "../environments/example.json");

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function merge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = v === undefined ? base[k] : merge(base[k], v);
  }
  return out;
}

/** `environments/example.json` with `overrides` deep-merged (arrays and null replace). */
export function exampleSettings(
  overrides: DeepPartial<DeploySettings> = {},
): DeploySettings {
  const base: unknown = JSON.parse(readFileSync(examplePath, "utf8"));
  return DeploySettingsSchema.parse(merge(base, overrides));
}
