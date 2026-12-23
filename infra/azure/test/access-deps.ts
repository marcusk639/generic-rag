import type { AccessDeps } from "../src/access/jit.js";
import { fakeAz, type FakeAz } from "./fake-az.js";

export const START = new Date("2026-12-18T12:00:00.000Z");

export interface Harness {
  fake: FakeAz;
  deps: AccessDeps;
  logs: string[];
  sleeps: number[];
  /** Advance the fake clock. */
  advance: (ms: number) => void;
  /** Resource state the simulated management plane answers with, by resource id. */
  store: Map<
    string,
    {
      tags: Record<string, string>;
      publicAccess: string;
      ipRules: string[];
    }
  >;
  /** Names of the Postgres firewall rules the fake server reports. */
  pgRules: { value: string[] };
  /** Configure the data-plane probe answers. */
  probesFail: { value: boolean };
}

/**
 * Fake `az` with a tiny management plane: `tag update` and `resource show`
 * are stateful per resource id; everything else is recorded and answers "".
 * The clock only moves when `sleep` or `advance` is called.
 */
export function harness(ip = "203.0.113.7"): Harness {
  const fake = fakeAz();
  const store: Harness["store"] = new Map();
  const logs: string[] = [];
  const sleeps: number[] = [];
  const probesFail = { value: false };
  const pgRules = { value: [] as string[] };
  let t = START.getTime();

  const entry = (id: string) => {
    let e = store.get(id);
    if (!e) {
      e = { tags: {}, publicAccess: "Disabled", ipRules: [] };
      store.set(id, e);
    }
    return e;
  };
  const flag = (args: readonly string[], name: string): string => {
    const i = args.indexOf(name);
    return i >= 0 ? (args[i + 1] ?? "") : "";
  };

  fake.on(["account", "show"], "ops@example.com\n");
  fake.on(["tag", "update"], (args) => {
    const e = entry(flag(args, "--resource-id"));
    const op = flag(args, "--operation");
    const tags = args.slice(args.indexOf("--tags") + 1);
    for (const tag of tags) {
      if (tag.startsWith("-")) break;
      const eq = tag.indexOf("=");
      const name = eq < 0 ? tag : tag.slice(0, eq);
      if (op === "Delete") delete e.tags[name];
      else e.tags[name] = tag.slice(eq + 1);
    }
    return "";
  });
  fake.on(["resource", "show"], (args) => {
    const e = entry(flag(args, "--ids"));
    if (flag(args, "--query").includes("ipRules")) {
      return JSON.stringify(e.ipRules);
    }
    return JSON.stringify({
      tags: e.tags,
      publicNetworkAccess: e.publicAccess,
    });
  });
  fake.on(["postgres", "flexible-server", "firewall-rule", "list"], () =>
    JSON.stringify(pgRules.value),
  );
  const probe = (args: readonly string[]) => {
    if (probesFail.value) throw new Error(`probe failed: ${args[0]}`);
    return "[]";
  };
  fake.on(["keyvault", "secret", "list"], probe);
  fake.on(["acr", "repository", "list"], probe);
  fake.on(["storage", "container", "list"], probe);

  const deps: AccessDeps = {
    az: fake.az,
    log: (line) => logs.push(line),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => new Date(t),
    publicIp: async () => ip,
    inVnet: false,
  };

  return {
    fake,
    deps,
    logs,
    sleeps,
    advance: (ms) => {
      t += ms;
    },
    store,
    probesFail,
    pgRules,
  };
}
