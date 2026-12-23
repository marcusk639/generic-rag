import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSettings, type DeploySettings } from "./settings.js";

const examplePath = join(import.meta.dirname, "../environments/example.json");
/** Untyped view of the settings JSON so tests can break individual fields. */
type RawSettings = {
  name: string;
  nameSalt: string;
  location: string;
  complianceMode: string;
  openai: { deploymentType: string; generation?: Record<string, unknown> };
  features: Record<string, boolean>;
  auth: Record<string, unknown>;
  terraformState?: Record<string, unknown>;
  deployerPrincipalId?: unknown;
  operatorPrincipalIds?: unknown;
  secretEnv?: Record<string, Record<string, string>>;
  cloud?: Record<string, string>;
  ci?: Record<string, unknown>;
};
const example: RawSettings = JSON.parse(readFileSync(examplePath, "utf8"));

describe("loadSettings — Azure Government", () => {
  const gov = (s: RawSettings) => {
    s.cloud = { azure: "usgovernment", m365: "gcchigh" };
    s.location = "usgovvirginia";
    s.features.teamsBot = false;
  };
  /** A GCC High bot the operator has acknowledged (E3). */
  const govBot = (s: RawSettings) => {
    gov(s);
    s.features.teamsBot = true;
    s.auth.bot = {
      ...(s.auth.bot as Record<string, unknown>),
      authType: "ClientSecret",
      govAcceptance: true,
    };
  };
  const bot = (s: RawSettings) => s.auth.bot as Record<string, unknown>;

  it("accepts an acknowledged GCC High bot under ClientSecret", () => {
    expect(load(govBot).auth.bot?.govAcceptance).toBe(true);
  });

  it("usgovernment refuses features.teamsBot unless auth.bot.govAcceptance is true", () => {
    expect(() =>
      load((s) => {
        govBot(s);
        delete bot(s).govAcceptance;
      }),
    ).toThrow(/auth\.bot\.govAcceptance.*unverified in GCC High/);
    expect(() =>
      load((s) => {
        govBot(s);
        bot(s).govAcceptance = false;
      }),
    ).toThrow(/auth\.bot\.govAcceptance/);
  });

  it("usgovernment refuses the bot under FederatedCredentials", () => {
    expect(() =>
      load((s) => {
        govBot(s);
        bot(s).authType = "FederatedCredentials";
      }),
    ).toThrow(/auth\.bot\.authType.*FederatedCredentials/);
  });

  it("usgovernment runs the bot only for a GCC High tenant", () => {
    expect(() =>
      load((s) => {
        govBot(s);
        s.cloud = { azure: "usgovernment", m365: "dod" };
      }),
    ).toThrow(/cloud\.m365.*gcchigh/);
  });

  it("a commercial bot refuses a GCC High or DoD tenant", () => {
    for (const m365 of ["gcchigh", "dod"]) {
      expect(() =>
        load((s) => {
          s.cloud = { azure: "public", m365 };
        }),
      ).toThrow(/cloud\.m365.*usgovernment/);
    }
  });

  it("govAcceptance is refused outside usgovernment and defaults to false", () => {
    expect(loadSettings(examplePath).auth.bot?.govAcceptance).toBe(false);
    expect(() =>
      load((s) => {
        bot(s).govAcceptance = true;
      }),
    ).toThrow(/auth\.bot\.govAcceptance.*usgovernment/);
  });

  it("defaults the cloud to public/commercial", () => {
    expect(loadSettings(examplePath).cloud).toEqual({
      azure: "public",
      m365: "commercial",
    });
  });

  it("accepts a Government environment", () => {
    expect(load(gov).cloud).toEqual({ azure: "usgovernment", m365: "gcchigh" });
  });

  it("usgovernment refuses openai.deploymentType global", () => {
    expect(() =>
      load((s) => {
        gov(s);
        s.openai.deploymentType = "global";
      }),
    ).toThrow(/openai\.deploymentType.*Azure Government/);
  });

  it("usgovernment refuses a global generation override", () => {
    expect(() =>
      load((s) => {
        gov(s);
        s.openai.generation = {
          ...(s.openai.generation ?? {}),
          deploymentType: "global",
        };
      }),
    ).toThrow(/openai\.generation\.deploymentType.*Azure Government/);
  });

  it("usgovernment requires location in US_GOV_AZURE_REGIONS", () => {
    expect(() =>
      load((s) => {
        gov(s);
        s.location = "eastus2";
      }),
    ).toThrow(/location.*Azure Government/);
  });

  it("strict accepts a Government region in the Government cloud", () => {
    const s = load((raw) => {
      gov(raw);
      raw.complianceMode = "strict";
      raw.features.contentScanner = true;
    });
    expect(s.location).toBe("usgovvirginia");
  });
});

describe("loadSettings — CI runner (D-43)", () => {
  const vnet = (s: RawSettings) => {
    s.ci = {
      runner: "vnet",
      repo: "example-org/rag-system",
      githubAppId: 123456,
      githubInstallationId: "7890123",
      imageTag: "2026-12-23",
    };
  };

  it("the example keeps the GitHub-hosted runner", () => {
    expect(loadSettings(examplePath).ci).toEqual({
      runner: "github-hosted",
      repo: "example-org/rag-system",
    });
  });

  it("ci is optional and runner defaults to github-hosted", () => {
    expect(load((s) => delete s.ci).ci).toBeUndefined();
    expect(load((s) => (s.ci = { repo: "o/r" })).ci?.runner).toBe(
      "github-hosted",
    );
  });

  it("accepts a vnet runner and normalises the GitHub App ids to strings", () => {
    expect(load(vnet).ci).toEqual({
      runner: "vnet",
      repo: "example-org/rag-system",
      githubAppId: "123456",
      githubInstallationId: "7890123",
      imageTag: "2026-12-23",
    });
  });

  it("vnet runner requires githubAppId and githubInstallationId", () => {
    expect(() =>
      load((s) => {
        vnet(s);
        delete s.ci?.githubAppId;
      }),
    ).toThrow(/ci\.githubAppId: is required when ci\.runner is vnet/);
    expect(() =>
      load((s) => {
        vnet(s);
        delete s.ci?.githubInstallationId;
      }),
    ).toThrow(/ci\.githubInstallationId: is required when ci\.runner is vnet/);
  });

  it("vnet runner requires the runner image tag", () => {
    expect(() =>
      load((s) => {
        vnet(s);
        delete s.ci?.imageTag;
      }),
    ).toThrow(/ci\.imageTag: is required when ci\.runner is vnet/);
  });

  it.each(["rag-system", "o/r/x", "-o/r", "o/", "o r/x"])(
    "rejects the repo %j (must be <owner>/<name>)",
    (repo) => {
      expect(() => load((s) => (s.ci = { repo }))).toThrow(/ci/);
    },
  );

  it.each([0, -1, 1.5, "12a", ""])("rejects the GitHub App id %j", (id) => {
    expect(() =>
      load((s) => {
        vnet(s);
        s.ci = { ...s.ci, githubAppId: id };
      }),
    ).toThrow(/githubAppId/);
  });
});

/** Writes `mutate(example)` to a temp file and loads it. */
function load(mutate: (s: RawSettings) => void): DeploySettings {
  const s = structuredClone(example);
  mutate(s);
  const file = join(mkdtempSync(join(tmpdir(), "infra-azure-")), "env.json");
  writeFileSync(file, JSON.stringify(s));
  return loadSettings(file);
}

describe("loadSettings", () => {
  it("accepts the example environment", () => {
    const s = loadSettings(examplePath);
    expect(s.name).toBe("example");
    expect(s.openai.deploymentType).toBe("datazone-us");
  });

  it("rejects global deployments under strict", () => {
    expect(() =>
      load((s) => {
        s.complianceMode = "strict";
        s.openai.deploymentType = "global";
      }),
    ).toThrow(/deploymentType/);
  });

  it("rejects a global generation override under strict", () => {
    expect(() =>
      load((s) => {
        s.complianceMode = "strict";
        s.openai.generation = {
          ...s.openai.generation,
          deploymentType: "global",
        };
      }),
    ).toThrow(/generation\.deploymentType/);
  });

  it("rejects a location outside US_AZURE_REGIONS under strict", () => {
    expect(() =>
      load((s) => {
        s.complianceMode = "strict";
        s.location = "westeurope";
      }),
    ).toThrow(/location/);
  });

  it("requires the content scanner under strict", () => {
    expect(() =>
      load((s) => {
        s.complianceMode = "strict";
        s.features.contentScanner = false;
      }),
    ).toThrow(/contentScanner/);
  });

  it("requires bot settings when teamsBot is on", () => {
    expect(() =>
      load((s) => {
        s.features.teamsBot = true;
        delete s.auth.bot;
      }),
    ).toThrow(/auth\.bot/);
  });

  it("bot auth defaults to FederatedCredentials and accepts only the two bot auth types", () => {
    expect(load(() => {}).auth.bot?.authType).toBe("FederatedCredentials");
    expect(
      load((s) => {
        (s.auth.bot as Record<string, unknown>).authType = "ClientSecret";
      }).auth.bot?.authType,
    ).toBe("ClientSecret");
    expect(() =>
      load((s) => {
        (s.auth.bot as Record<string, unknown>).authType = "Certificate";
      }),
    ).toThrow(/authType/);
  });

  it("requires graphClientId when msGraph is on", () => {
    expect(() =>
      load((s) => {
        s.features.msGraph = true;
        delete s.auth.graphClientId;
      }),
    ).toThrow(/graphClientId/);
  });

  it("rejects a name that is not 2-8 lowercase alphanumerics", () => {
    expect(() =>
      load((s) => {
        s.name = "Prod-1";
      }),
    ).toThrow(/name/);
  });

  it("rejects a nameSalt longer than 4 lowercase alphanumerics", () => {
    expect(() =>
      load((s) => {
        s.nameSalt = "abcde";
      }),
    ).toThrow(/nameSalt/);
  });

  it("requires terraformState with a valid storage account name", () => {
    expect(() =>
      load((s) => {
        s.terraformState = {
          resourceGroup: "rg-tfstate",
          storageAccount: "Bad-Name",
        };
      }),
    ).toThrow(/terraformState\.storageAccount/);
    expect(() =>
      load((s) => {
        delete s.terraformState;
      }),
    ).toThrow(/terraformState/);
  });

  it("defaults the terraformState container to tfstate", () => {
    expect(loadSettings(examplePath).terraformState.container).toBe("tfstate");
  });

  it("defaults operatorPrincipalIds to an empty list", () => {
    expect(
      load((s) => {
        delete s.operatorPrincipalIds;
      }).operatorPrincipalIds,
    ).toEqual([]);
  });

  it("accepts operatorPrincipalIds as a list of object ids", () => {
    const ids = [
      "00000000-0000-0000-0000-0000000000a1",
      "00000000-0000-0000-0000-0000000000a2",
    ];
    expect(
      load((s) => {
        s.operatorPrincipalIds = ids;
      }).operatorPrincipalIds,
    ).toEqual(ids);
  });

  it("rejects an operatorPrincipalIds entry that is not a uuid", () => {
    expect(() =>
      load((s) => {
        s.operatorPrincipalIds = ["alice@example.com"];
      }),
    ).toThrow(/operatorPrincipalIds/);
  });

  it("rejects an operator who is also the deployer or listed twice, ignoring case", () => {
    const a = "00000000-0000-0000-0000-0000000000a1";
    expect(() =>
      load((s) => {
        s.deployerPrincipalId = a;
        s.operatorPrincipalIds = [a.toUpperCase()];
      }),
    ).toThrow(/operatorPrincipalIds.*listed twice/s);
    expect(() =>
      load((s) => {
        s.operatorPrincipalIds = [a, a];
      }),
    ).toThrow(/listed twice/);
  });

  it("accepts secretEnv values that are valid Key Vault and Container Apps secret names", () => {
    const s = load((s) => {
      s.secretEnv = {
        worker: { GOOGLE_CLIENT_SECRET: "google-client-secret" },
      };
    });
    expect(s.secretEnv.worker).toEqual({
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    });
  });

  it.each([
    "Google-Secret",
    "google_secret",
    "-google",
    "google-",
    "google.secret",
    "",
    "a".repeat(128),
  ])("rejects the secretEnv secret name %j", (bad) => {
    expect(() =>
      load((s) => {
        s.secretEnv = { shared: { SOME_SECRET: bad } };
      }),
    ).toThrow(/secretEnv/);
  });
});
