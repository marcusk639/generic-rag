import type { DeployDeps } from "../src/deploy-infra.js";
import type { InfraOutputs } from "../src/infra-outputs.js";
import { exampleOutputs } from "../src/test-fixtures.js";
import type { Tf } from "../src/tf.js";
import { azFailure } from "./fake-az.js";
import { harness, type Harness } from "./access-deps.js";

type TfAnswer =
  string | Error | ((args: readonly string[]) => string | Promise<string>);

/** `terraform output -json` for `o` (snake_case keys, `{ sensitive, type, value }` entries). */
export function terraformOutputJson(o: InfraOutputs): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(o)) {
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    out[snake] = { sensitive: false, type: "string", value };
  }
  return JSON.stringify(out);
}

export interface FakeTf {
  tf: Tf;
  /** Every call, in order. */
  calls: { root: "infra" | "apps"; args: string[] }[];
  /** Answer calls of `root` whose arguments start with `prefix`; the longest prefix wins, then the latest. */
  on: (
    root: "infra" | "apps",
    prefix: readonly string[],
    answer: TfAnswer,
  ) => void;
  /** Calls as `<root> <args...>` strings. */
  lines: () => string[];
}

export function fakeTf(outputs: InfraOutputs = exampleOutputs()): FakeTf {
  const calls: FakeTf["calls"] = [];
  const handlers: {
    root: string;
    prefix: readonly string[];
    answer: TfAnswer;
  }[] = [
    {
      root: "infra",
      prefix: ["output", "-json"],
      answer: terraformOutputJson(outputs),
    },
  ];
  const tf: Tf = async (root, args) => {
    calls.push({ root, args: [...args] });
    let best: (typeof handlers)[number] | undefined;
    for (const h of handlers) {
      const hit = h.root === root && h.prefix.every((w, i) => args[i] === w);
      if (hit && (!best || h.prefix.length >= best.prefix.length)) best = h;
    }
    if (!best) return "";
    if (best.answer instanceof Error) throw best.answer;
    return typeof best.answer === "function" ? best.answer(args) : best.answer;
  };
  return {
    tf,
    calls,
    on: (root, prefix, answer) => {
      handlers.push({ root, prefix, answer });
    },
    lines: () => calls.map((c) => `${c.root} ${c.args.join(" ")}`),
  };
}

export interface DeployHarness extends Harness {
  deps: DeployDeps;
  tfx: FakeTf;
  outputs: InfraOutputs;
  /** `az:`, `tf:` and `sleep:` entries in the order they happened. */
  events: string[];
  /** Temp files written through `deps.tempFile`. */
  files: Map<string, { content: string; mode: number; removed: boolean }>;
  /** Key Vault secrets as the fake vault holds them. */
  secrets: Map<string, string>;
  /** Tags the fake vault holds per secret. */
  secretTags: Map<string, Record<string, string>>;
  /** Names `az keyvault list` answers. */
  vaults: { value: string[] };
  /** Status `httpStatus` answers per URL (default 200). */
  httpStatuses: Map<string, number>;
  /** Every URL `httpStatus` was asked for. */
  httpCalls: string[];
}

/** Access harness plus a fake Terraform, vault, temp files and HTTP. */
export function deployHarness(
  outputs: InfraOutputs = exampleOutputs(),
): DeployHarness {
  const h = harness();
  const tfx = fakeTf(outputs);
  const events: string[] = [];
  const files: DeployHarness["files"] = new Map();
  const secrets: DeployHarness["secrets"] = new Map();
  const secretTags: DeployHarness["secretTags"] = new Map();
  const vaults = { value: [] as string[] };
  const httpStatuses: DeployHarness["httpStatuses"] = new Map();
  const httpCalls: string[] = [];
  let fileCount = 0;
  let byteCount = 0;

  const flag = (args: readonly string[], name: string): string => {
    const i = args.indexOf(name);
    return i >= 0 ? (args[i + 1] ?? "") : "";
  };

  h.fake.on(["keyvault", "list"], () => vaults.value.join("\n"));
  h.fake.on(["keyvault", "secret", "list"], (args) =>
    args.includes("--maxresults") ? "[]" : [...secrets.keys()].join("\n"),
  );
  h.fake.on(["keyvault", "secret", "show"], (args) => {
    const name = flag(args, "--name") || flag(args, "-n");
    const value = secrets.get(name);
    if (value === undefined) {
      throw azFailure(
        args,
        "(SecretNotFound) A secret with that name was not found",
      );
    }
    if (flag(args, "--query").includes("tags.pwver")) {
      return JSON.stringify({
        value,
        version: secretTags.get(name)?.pwver ?? null,
      });
    }
    return `${value}\n`;
  });
  h.fake.on(["keyvault", "secret", "set"], (args) => {
    const file = files.get(flag(args, "--file"));
    if (!file || file.removed)
      throw new Error("secret file missing or removed");
    const name = flag(args, "--name");
    secrets.set(name, file.content);
    const tags: Record<string, string> = {};
    const at = args.indexOf("--tags");
    for (const pair of at < 0 ? [] : args.slice(at + 1)) {
      if (pair.startsWith("-")) break;
      const eq = pair.indexOf("=");
      tags[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    secretTags.set(name, tags);
    return "";
  });
  h.fake.on(["containerapp", "show"], (args) => {
    const app = flag(args, "-n");
    return `${app}--r1\t${app}--r1\n`;
  });
  h.fake.on(["containerapp", "job", "start"], "exec-1\n");
  h.fake.on(["containerapp", "job", "execution", "show"], "Succeeded\n");

  const az: DeployDeps["az"] = async (args) => {
    events.push(`az:${args.join(" ")}`);
    return h.deps.az(args);
  };
  const tf: Tf = async (root, args) => {
    events.push(`tf:${root} ${args.join(" ")}`);
    return tfx.tf(root, args);
  };
  const deps: DeployDeps = {
    ...h.deps,
    az,
    sleep: async (ms) => {
      events.push(`sleep:${ms}`);
      await h.deps.sleep(ms);
    },
    tf,
    httpStatus: async (url) => {
      httpCalls.push(url);
      return httpStatuses.get(url) ?? 200;
    },
    randomBytes: (n) => Buffer.alloc(n, ++byteCount),
    tempFile: async (content, suffix = "") => {
      const path = `/fake-tmp/file-${++fileCount}${suffix}`;
      files.set(path, { content, mode: 0o600, removed: false });
      return {
        path,
        remove: async () => {
          const f = files.get(path);
          if (f) f.removed = true;
        },
      };
    },
  };

  return {
    ...h,
    deps,
    tfx,
    outputs,
    events,
    files,
    secrets,
    secretTags,
    vaults,
    httpStatuses,
    httpCalls,
  };
}
