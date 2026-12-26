import { exampleOutputs } from "./test-fixtures.js";
import { describe, expect, it } from "vitest";
import { deployHarness, type DeployHarness } from "../test/fake-tf.js";
import { START } from "../test/access-deps.js";
import { encodeLeaseTag } from "./access/leases.js";
import { targetResource, type AccessTarget } from "./access/targets.js";
import { parseAccessArgs, runAccess } from "./access-cli.js";
import { exampleSettings } from "./test-fixtures.js";

const s = exampleSettings();

async function run(
  h: DeployHarness,
  argv: string[],
): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runAccess(
    parseAccessArgs(["--settings", "x.json", ...argv]),
    s,
    h.deps,
    (t) => lines.push(t),
  );
  return { code, out: lines.join("") };
}

function seedLease(
  h: DeployHarness,
  target: AccessTarget,
  id: string,
  openedBy = "ops@example.com",
  offsetMs = 30 * 60_000,
): string {
  const r = targetResource(target, s, h.outputs);
  const tag = encodeLeaseTag({
    id,
    target,
    resourceId: r.resourceId,
    ip: "203.0.113.9",
    openedBy,
    expiresAt: new Date(START.getTime() + offsetMs).toISOString(),
  });
  h.store.set(r.resourceId, {
    tags: { [tag.name]: tag.value },
    publicAccess: "Enabled",
    ipRules: [],
  });
  return r.resourceId;
}

function tagsOf(h: DeployHarness, target: AccessTarget): string[] {
  const r = targetResource(target, s, h.outputs);
  return Object.keys(h.store.get(r.resourceId)?.tags ?? {});
}

describe("access CLI", () => {
  it("status exits 1 on drift", async () => {
    const h = deployHarness();
    const kv = targetResource("keyvault", s, h.outputs).resourceId;
    h.store.set(kv, { tags: {}, publicAccess: "Enabled", ipRules: [] });
    const { code, out } = await run(h, ["status"]);
    expect(code).toBe(1);
    expect(out).toContain("DRIFT");
    expect(out).toContain("keyvault");
  });

  it("status exits 0 when nothing is open, and closes its own state lease before reading", async () => {
    const h = deployHarness();
    const { code, out } = await run(h, ["status"]);
    expect(code).toBe(0);
    expect(out).not.toContain("DRIFT");
    expect(out).not.toContain("jit-");
    const output = h.events.findIndex((e) => e.startsWith("tf:infra output"));
    const stateClosed = h.events.findIndex(
      (e, i) =>
        i > output && e.startsWith("az:tag update") && e.includes("Delete"),
    );
    const kvRead = h.events.findIndex(
      (e) => e.startsWith("az:resource show") && e.includes("vaults"),
    );
    expect(stateClosed).toBeGreaterThan(output);
    expect(kvRead).toBeGreaterThan(stateClosed);
    expect(tagsOf(h, "state")).toEqual([]);
  });

  it("status lists leases with owner and expiry", async () => {
    const h = deployHarness();
    seedLease(h, "keyvault", "jit-0000abcd", "other@example.com", -60_000);
    const { code, out } = await run(h, ["status"]);
    expect(code).toBe(1); // expired lease keeps access on: drift
    expect(out).toContain("jit-0000abcd");
    expect(out).toContain("other@example.com");
    expect(out).toContain("203.0.113.9");
    expect(out).toContain("expired");
  });

  it("open postgres prints the verify-full psql recipe without the password", async () => {
    const h = deployHarness();
    h.secrets.set("postgres-admin-password", "Aa1-very-secret");
    const { code, out } = await run(h, ["open", "postgres", "--minutes", "30"]);
    expect(code).toBe(0);
    expect(out).toContain(
      `psql "host=${h.outputs.postgresFqdn} port=5432 dbname=rag user=ragadmin sslmode=verify-full"`,
    );
    expect(out).toContain(
      `az keyvault secret show --vault-name ${h.outputs.keyVaultName} --name postgres-admin-password --query value -o tsv`,
    );
    expect(out).toMatch(/jit-[0-9a-f]{8}/);
    expect(out).not.toContain("Aa1-very-secret");
    expect(h.fake.callsTo("keyvault", "secret", "show")).toHaveLength(0);
    expect(tagsOf(h, "postgres")).toHaveLength(1);
  });

  it("open postgres on an Entra-only server prints an Entra token recipe, not a password one", async () => {
    const h = deployHarness({ ...exampleOutputs(), postgresAdminUser: "" });
    const { code, out } = await run(h, ["open", "postgres", "--minutes", "30"]);
    expect(code).toBe(0);
    expect(out).not.toContain("user= ");
    expect(out).not.toContain("postgres-admin-password");
    expect(out).toContain(
      "az account get-access-token --resource-type oss-rdbms",
    );
  });

  it("open rejects unknown targets", async () => {
    const h = deployHarness();
    await expect(run(h, ["open", "nope"])).rejects.toThrow("nope");
  });

  it("close <target> closes only this caller's leases on that target", async () => {
    const h = deployHarness();
    const id = seedLease(h, "keyvault", "jit-00000001");
    const tag = encodeLeaseTag({
      id: "jit-00000002",
      target: "keyvault",
      resourceId: id,
      ip: "203.0.113.10",
      openedBy: "someone@else.com",
      expiresAt: new Date(START.getTime() + 600_000).toISOString(),
    });
    const entry = h.store.get(id);
    if (entry) entry.tags[tag.name] = tag.value;
    await run(h, ["close", "keyvault"]);
    expect(tagsOf(h, "keyvault")).toEqual(["rag-jit-jit-00000002"]);
  });

  it("close --all closes every lease on every target", async () => {
    const h = deployHarness();
    seedLease(h, "keyvault", "jit-00000001", "someone@else.com");
    seedLease(h, "acr", "jit-00000002");
    const { code } = await run(h, ["close", "--all"]);
    expect(code).toBe(0);
    expect(tagsOf(h, "keyvault")).toEqual([]);
    expect(tagsOf(h, "acr")).toEqual([]);
  });

  it("close --lease closes that lease whoever owns it", async () => {
    const h = deployHarness();
    seedLease(h, "keyvault", "jit-0000beef", "someone@else.com");
    const { code } = await run(h, ["close", "--lease", "jit-0000beef"]);
    expect(code).toBe(0);
    expect(tagsOf(h, "keyvault")).toEqual([]);
  });

  it("close --lease says 'not found' for an unknown lease", async () => {
    const h = deployHarness();
    await expect(run(h, ["close", "--lease", "jit-0000dead"])).rejects.toThrow(
      /not found/,
    );
  });

  it("close --lease says 'target unreadable' when a target could not be read", async () => {
    const h = deployHarness();
    h.fake.on(["resource", "show"], (args) => {
      const id = args[args.indexOf("--ids") + 1] ?? "";
      if (id.includes("/vaults/")) throw new Error("Forbidden");
      const e = h.store.get(id);
      return JSON.stringify({
        tags: e?.tags ?? {},
        publicNetworkAccess: e?.publicAccess ?? "Disabled",
      });
    });
    const err = await run(h, ["close", "--lease", "jit-0000dead"]).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain("target unreadable");
    expect((err as Error).message).not.toMatch(/^lease \S+ not found$/);
  });

  it("close-expired closes expired leases and leaves live ones", async () => {
    const h = deployHarness();
    seedLease(h, "keyvault", "jit-00000001", "ops@example.com", -60_000);
    seedLease(h, "acr", "jit-00000002", "ops@example.com", 30 * 60_000);
    const { code } = await run(h, ["close-expired"]);
    expect(code).toBe(0);
    expect(tagsOf(h, "keyvault")).toEqual([]);
    expect(tagsOf(h, "acr")).toEqual(["rag-jit-jit-00000002"]);
    expect(tagsOf(h, "state")).toEqual([]);
  });
});

describe("access CLI without readable infra outputs", () => {
  function noOutputs(h: DeployHarness): void {
    h.tfx.on("infra", ["output", "-json"], new Error("no state yet"));
  }

  it("status exits 1 and reports every non-state target as unreadable", async () => {
    const h = deployHarness();
    noOutputs(h);
    const { code, out } = await run(h, ["status"]);
    expect(code).toBe(1);
    for (const t of ["keyvault", "acr", "postgres", "blob", "openai"]) {
      expect(out).toContain(`UNREADABLE ${t}: infra outputs unreadable`);
    }
  });

  it("close <target> does not claim success", async () => {
    const h = deployHarness();
    noOutputs(h);
    await expect(run(h, ["close", "keyvault"])).rejects.toThrow(
      "target unreadable",
    );
  });

  it("close --all does not claim success", async () => {
    const h = deployHarness();
    noOutputs(h);
    await expect(run(h, ["close", "--all"])).rejects.toThrow(
      "target unreadable",
    );
  });

  it("close --lease for a lease that is not on state says 'target unreadable'", async () => {
    const h = deployHarness();
    noOutputs(h);
    await expect(run(h, ["close", "--lease", "jit-0000dead"])).rejects.toThrow(
      "target unreadable",
    );
  });

  it("close-expired still sweeps state, then fails naming every unswept target", async () => {
    const h = deployHarness();
    seedLease(h, "state", "jit-00000003", "ops@example.com", -60_000);
    noOutputs(h);
    const err = await run(h, ["close-expired"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("infra outputs unreadable");
    for (const t of ["keyvault", "acr", "postgres", "blob", "openai"]) {
      expect(msg).toContain(t);
    }
    expect(/not swept: ([^;]*)/.exec(msg)?.[1]).not.toContain("state");
    expect(tagsOf(h, "state")).toEqual([]);
    // The expired lease was swept, not merely read: its tag is gone and the
    // last state update turned public access off.
    const updates = h.fake
      .callsTo("storage", "account", "update")
      .map((c) => c.join(" "));
    expect(updates.at(-1)).toContain("--public-network-access Disabled");
  });
});
