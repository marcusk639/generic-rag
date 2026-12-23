import { afterEach, describe, expect, it } from "vitest";
import {
  createLeaseSignalHandler,
  resetOpenLeases,
  ShutdownError,
} from "./access/open-leases.js";
import { exampleSettings } from "./test-fixtures.js";
import {
  backendConfigArgs,
  createTf,
  execTerraform,
  terraformRunning,
  TfError,
  type Exec,
} from "./tf.js";

afterEach(() => {
  resetOpenLeases();
});

describe("terraform process tracking", () => {
  it("is running while the child lives and not after it exits", async () => {
    const p = execTerraform(
      process.execPath,
      ["-e", "setTimeout(() => {}, 50)"],
      process.env,
    );
    expect(terraformRunning()).toBe(true);
    await p;
    expect(terraformRunning()).toBe(false);
  });

  it("does not stay running when the child cannot even start", async () => {
    // A NUL byte makes execFile throw synchronously, before any callback.
    await expect(
      execTerraform(process.execPath, ["bad\0arg"], process.env),
    ).rejects.toThrow();
    expect(terraformRunning()).toBe(false);
  });

  it("starts no terraform run after a signal", async () => {
    await createLeaseSignalHandler({ write: () => {}, exit: () => {} })(
      "SIGINT",
    );
    const calls: string[][] = [];
    const tf = createTf(
      { pkgDir: "/pkg", subscriptionId: "sub" },
      async (_file, args) => {
        calls.push([...args]);
        return "";
      },
    );
    await expect(tf("infra", ["plan"])).rejects.toBeInstanceOf(ShutdownError);
    expect(calls).toEqual([]);
  });
});

const s = exampleSettings();

function recorder(answer: string | Error = "") {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const exec: Exec = async (file, args, env) => {
    calls.push({ file, args: [...args], env });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, exec };
}

const opts = { pkgDir: "/pkg", subscriptionId: s.subscriptionId };

describe("tf", () => {
  it("backend config names the state account, container, key and Entra auth", () => {
    expect(backendConfigArgs(s, "example/infra.tfstate")).toEqual([
      "-backend-config=resource_group_name=rg-rag-tfstate",
      "-backend-config=storage_account_name=stragtfstateexample",
      "-backend-config=container_name=tfstate",
      "-backend-config=key=example/infra.tfstate",
      `-backend-config=subscription_id=${s.subscriptionId}`,
      "-backend-config=use_azuread_auth=true",
      "-backend-config=environment=public",
    ]);
  });

  it("backend config names the Government environment for usgovernment", () => {
    const gov = exampleSettings({
      cloud: { azure: "usgovernment", m365: "gcchigh" },
      location: "usgovvirginia",
      features: { teamsBot: false },
    });
    expect(backendConfigArgs(gov, "k")).toContain(
      "-backend-config=environment=usgovernment",
    );
  });

  it("every init reconfigures", async () => {
    const r = recorder();
    const tf = createTf(opts, r.exec);
    await tf("infra", ["init", ...backendConfigArgs(s, "a/infra.tfstate")]);
    await tf("apps", [
      "init",
      ...backendConfigArgs(s, "a/apps-worker.tfstate"),
    ]);
    for (const c of r.calls) {
      expect(c.file).toBe("terraform");
      expect(c.args).toContain("-reconfigure");
      expect(c.args).toContain("-input=false");
      expect(c.args).toContain("-no-color");
    }
    expect(r.calls[0]?.args[0]).toBe("-chdir=/pkg/terraform/infra");
    expect(r.calls[1]?.args[0]).toBe("-chdir=/pkg/terraform/apps");
  });

  it("adds automation env, and input/color flags to plan and apply only", async () => {
    const r = recorder();
    const tf = createTf(opts, r.exec);
    await tf("infra", ["apply", "-auto-approve", "-var-file=/x"]);
    await tf("infra", ["output", "-json"]);
    expect(r.calls[0]?.args).toEqual([
      "-chdir=/pkg/terraform/infra",
      "apply",
      "-input=false",
      "-no-color",
      "-auto-approve",
      "-var-file=/x",
    ]);
    expect(r.calls[1]?.args).toEqual([
      "-chdir=/pkg/terraform/infra",
      "output",
      "-no-color",
      "-json",
    ]);
    expect(r.calls[0]?.env.TF_IN_AUTOMATION).toBe("1");
    expect(r.calls[0]?.env.ARM_SUBSCRIPTION_ID).toBe(s.subscriptionId);
  });

  it("authEnv overrides the inherited Azure auth variables (in-VNet managed identity)", async () => {
    const r = recorder();
    const before = process.env.ARM_USE_OIDC;
    process.env.ARM_USE_OIDC = "true";
    try {
      const tf = createTf(
        {
          ...opts,
          authEnv: { ARM_USE_OIDC: "false", ARM_USE_MSI: "true" },
        },
        r.exec,
      );
      await tf("infra", ["init"]);
    } finally {
      if (before === undefined) delete process.env.ARM_USE_OIDC;
      else process.env.ARM_USE_OIDC = before;
    }
    expect(r.calls[0]?.env.ARM_USE_OIDC).toBe("false");
    expect(r.calls[0]?.env.ARM_USE_MSI).toBe("true");
    expect(r.calls[0]?.env.ARM_SUBSCRIPTION_ID).toBe(s.subscriptionId);
  });

  it("errors carry the command words and stderr, never the arguments", async () => {
    const r = recorder(new Error("Error: boom"));
    const tf = createTf(opts, r.exec);
    const err = await tf("infra", ["apply", "-var-file=/secret/file"]).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TfError);
    expect((err as Error).message).toContain("terraform apply failed");
    expect((err as Error).message).toContain("boom");
    expect((err as Error).message).not.toContain("/secret/file");
  });
});
