import { describe, expect, it } from "vitest";
import type { AppSpec } from "../app-spec.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { buildAppSpecs } from "./index.js";
import { SECRET_ENV_KEYS } from "./shared.js";

const BOT_SETTINGS = "connections__serviceConnection__settings__";

const TAG = "abc1234";
const DOMAIN = "example.eastus2.azurecontainerapps.io";

function specs(
  overrides: Parameters<typeof exampleSettings>[0] = {},
): AppSpec[] {
  return buildAppSpecs(exampleSettings(overrides), exampleOutputs(), TAG);
}

function find(list: AppSpec[], name: string): AppSpec | undefined {
  return list.find((s) => s.name === name);
}

function get(list: AppSpec[], name: string): AppSpec {
  const found = find(list, name);
  if (!found) throw new Error(`no spec ${name}`);
  return found;
}

function envOf(spec: AppSpec): Record<string, string | undefined> {
  return Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
}

function refOf(spec: AppSpec, name: string): string | undefined {
  return spec.env.find((e) => e.name === name)?.secretRef;
}

describe("edge app specs", () => {
  it("web is external on 3000 with AUTH_URL at its own FQDN", () => {
    const web = get(specs(), "rag-web");
    expect(web.ingress).toEqual({
      external: true,
      targetPort: 3000,
      allowInsecure: false,
    });
    expect(web.probePath).toBe("/api/health");
    expect([web.cpu, web.memory, web.minReplicas, web.maxReplicas]).toEqual([
      "0.5",
      "1Gi",
      1,
      3,
    ]);
    expect(web.image).toBe(`acrragexample.azurecr.io/rag-web:${TAG}`);
    const env = envOf(web);
    expect(env.AUTH_URL).toBe(`https://rag-web.${DOMAIN}`);
    expect(env.NODE_ENV).toBe("production");
    expect(env.DATABASE_SSL).toBe("require");
    expect(env.WEB_AUTH_MODE).toBe("entra");
    expect(env.AUTH_ENTRA_CLIENT_ID).toBe(
      "00000000-0000-0000-0000-000000000003",
    );
    expect(env.AUTH_ENTRA_TENANT_ID).toBe(
      "00000000-0000-0000-0000-000000000002",
    );
    expect(env.RAG_ADMINS_GROUP_ID).toBe(
      "00000000-0000-0000-0000-000000000004",
    );
    expect(refOf(web, "DATABASE_URL")).toBe("database-url");
    expect(refOf(web, "AUTH_SECRET")).toBe("auth-secret");
    expect(refOf(web, "AUTH_ENTRA_CLIENT_SECRET")).toBe(
      "auth-entra-client-secret",
    );
  });

  it("web carries the Graph connector only with features.msGraph", () => {
    const on = get(specs(), "rag-web");
    expect(envOf(on).MS_TENANT_ID).toBe("00000000-0000-0000-0000-000000000002");
    expect(envOf(on).MS_CLIENT_ID).toBe("00000000-0000-0000-0000-000000000005");
    expect(refOf(on, "MS_CLIENT_SECRET")).toBe("ms-client-secret");
    const off = get(specs({ features: { msGraph: false } }), "rag-web");
    expect(off.env.map((e) => e.name)).not.toContain("MS_TENANT_ID");
    expect(off.env.map((e) => e.name)).not.toContain("MS_CLIENT_SECRET");
    expect(off.secrets.map((s) => s.name)).not.toContain("ms-client-secret");
  });

  it("web uses the edge identity for Graph when graphAuth is managed-identity, with no secret", () => {
    const web = get(
      specs({ auth: { graphAuth: "managed-identity" } }),
      "rag-web",
    );
    expect(envOf(web).MS_AUTH).toBe("managed-identity");
    expect(envOf(web).MS_MANAGED_IDENTITY_CLIENT_ID).toBe(
      exampleOutputs().edgeIdentityClientId,
    );
    expect(web.env.map((e) => e.name)).not.toContain("MS_CLIENT_SECRET");
    expect(web.secrets.map((s) => s.name)).not.toContain("ms-client-secret");
  });

  it("edge apps carry AZURE_CLIENT_ID", () => {
    for (const app of ["rag-web", "rag-teams-bot"]) {
      expect(envOf(get(specs(), app)).AZURE_CLIENT_ID, app).toBe(
        exampleOutputs().edgeIdentityClientId,
      );
    }
  });

  it("with postgres.auth entra, web and teams-bot connect as the edge role with a token", () => {
    const list = specs({ postgres: { auth: "entra" } });
    for (const app of ["rag-web", "rag-teams-bot"]) {
      const spec = get(list, app);
      expect(envOf(spec).DATABASE_AUTH, app).toBe("entra");
      expect(refOf(spec, "DATABASE_URL"), app).toBe("database-url-edge");
    }
    expect(refOf(get(specs(), "rag-web"), "DATABASE_URL")).toBe("database-url");
  });

  it("web and teams-bot reach the api by internal name unless the api is external", () => {
    for (const app of ["rag-web", "rag-teams-bot"]) {
      expect(envOf(get(specs(), app)).RAG_API_URL).toBe("http://rag-api");
      expect(envOf(get(specs({ apiExternal: true }), app)).RAG_API_URL).toBe(
        `https://rag-api.${DOMAIN}`,
      );
    }
  });

  it("teams-bot is external on 3978", () => {
    const bot = get(specs(), "rag-teams-bot");
    expect(bot.ingress).toEqual({
      external: true,
      targetPort: 3978,
      allowInsecure: false,
    });
    expect(bot.probePath).toBe("/health");
    expect([bot.cpu, bot.memory]).toEqual(["0.5", "1Gi"]);
    const env = envOf(bot);
    expect(env[`${BOT_SETTINGS}clientId`]).toBe(
      "00000000-0000-0000-0000-000000000006",
    );
    expect(env[`${BOT_SETTINGS}tenantId`]).toBe(
      "00000000-0000-0000-0000-000000000002",
    );
    expect(env.BOT_ENTRA_SSO_SCOPE).toBe(
      "api://example.invalid/00000000-0000-0000-0000-000000000006/access_as_user",
    );
    expect(env.BOT_OAUTH_CONNECTION_NAME).toBe("sso");
    expect(env.DATABASE_SSL).toBe("require");
    expect(env.MICROSOFT_APP_ID).toBeUndefined();
    expect(env.MICROSOFT_APP_TENANT_ID).toBeUndefined();
  });

  it("teams bot runs minReplicas 1, maxReplicas 3", () => {
    const bot = get(specs(), "rag-teams-bot");
    expect([bot.minReplicas, bot.maxReplicas]).toEqual([1, 3]);
  });

  it("teams-bot keeps its state in the teams-bot-state container, signed by the edge identity", () => {
    const bot = get(specs(), "rag-teams-bot");
    const env = envOf(bot);
    expect(env.BOT_STATE_CONTAINER_URL).toBe(
      `${exampleOutputs().blobAccountUrl}/teams-bot-state`,
    );
    expect(env.AZURE_CLIENT_ID).toBe(exampleOutputs().edgeIdentityClientId);
    expect(bot.identity).toBe("edge");
    expect(envOf(get(specs(), "rag-web")).BOT_STATE_CONTAINER_URL).toBe(
      undefined,
    );
  });

  it("teams-bot signs to Bot Framework with FederatedCredentials through the edge identity by default", () => {
    const bot = get(specs(), "rag-teams-bot");
    const env = envOf(bot);
    expect(env[`${BOT_SETTINGS}authType`]).toBe("FederatedCredentials");
    expect(env[`${BOT_SETTINGS}federatedClientId`]).toBe(
      exampleOutputs().edgeIdentityClientId,
    );
    expect(env.AZURE_CLIENT_ID).toBe(exampleOutputs().edgeIdentityClientId);
    expect(bot.identity).toBe("edge");
  });

  it("no microsoft-app-password secret under FederatedCredentials", () => {
    const list = specs();
    const bot = get(list, "rag-teams-bot");
    expect(bot.env.map((e) => e.name)).not.toContain(
      `${BOT_SETTINGS}clientSecret`,
    );
    expect(bot.env.map((e) => e.name)).not.toContain("MICROSOFT_APP_PASSWORD");
    expect(list.flatMap((s) => s.secrets.map((x) => x.name))).not.toContain(
      "microsoft-app-password",
    );
  });

  it("a GCC High bot gets the Government cloud and BOT_GOV_ACCEPTANCE=true; a commercial bot gets no acknowledgement", () => {
    const gov = envOf(
      get(
        specs({
          location: "usgovvirginia",
          cloud: { azure: "usgovernment", m365: "gcchigh" },
          auth: { bot: { authType: "ClientSecret", govAcceptance: true } },
        }),
        "rag-teams-bot",
      ),
    );
    expect(gov).toMatchObject({
      AZURE_CLOUD: "usgovernment",
      M365_CLOUD: "gcchigh",
      BOT_GOV_ACCEPTANCE: "true",
      [`${BOT_SETTINGS}authType`]: "ClientSecret",
    });
    expect(gov.TOKEN_SERVICE_ENDPOINT).toBeUndefined();
    const pub = envOf(get(specs(), "rag-teams-bot"));
    expect(pub.BOT_GOV_ACCEPTANCE).toBeUndefined();
    expect(pub.AZURE_CLOUD).toBe("public");
  });

  it("ClientSecret puts the app password on the bot from Key Vault, and no federated id", () => {
    const bot = get(
      specs({ auth: { bot: { authType: "ClientSecret" } } }),
      "rag-teams-bot",
    );
    const env = envOf(bot);
    expect(env[`${BOT_SETTINGS}authType`]).toBe("ClientSecret");
    expect(refOf(bot, `${BOT_SETTINGS}clientSecret`)).toBe(
      "microsoft-app-password",
    );
    expect(env[`${BOT_SETTINGS}federatedClientId`]).toBeUndefined();
  });

  it("teams-bot is absent when features.teamsBot is off", () => {
    const list = specs({ features: { teamsBot: false } });
    expect(find(list, "rag-teams-bot")).toBeUndefined();
    expect(find(list, "rag-web")).toBeDefined();
    expect(list.flatMap((s) => s.secrets.map((x) => x.name))).not.toContain(
      "microsoft-app-password",
    );
  });

  it("web and teams-bot sign with different scope secrets", () => {
    const list = specs();
    expect(refOf(get(list, "rag-web"), "INTERNAL_SCOPE_JWT_SECRET")).toBe(
      "scope-secret-web",
    );
    expect(refOf(get(list, "rag-teams-bot"), "INTERNAL_SCOPE_JWT_SECRET")).toBe(
      "scope-secret-teams-bot",
    );
  });

  it("the scanner exists only with features.contentScanner and is internal on 11434", () => {
    expect(
      find(
        specs({ features: { contentScanner: false } }),
        "rag-ollama-scanner",
      ),
    ).toBeUndefined();
    const scanner = get(specs(), "rag-ollama-scanner");
    expect(scanner.ingress).toEqual({
      external: false,
      targetPort: 11434,
      allowInsecure: true,
    });
    expect(scanner.probePath).toBe("/");
    expect([
      scanner.cpu,
      scanner.memory,
      scanner.minReplicas,
      scanner.maxReplicas,
    ]).toEqual(["4", "8Gi", 1, 1]);
    expect(scanner.image).toBe(
      `acrragexample.azurecr.io/rag-ollama-scanner:${TAG}`,
    );
    expect(scanner.env).toEqual([]);
    expect(scanner.secrets).toEqual([]);
  });

  it("edge apps use the edge identity", () => {
    const list = specs();
    for (const name of ["rag-web", "rag-teams-bot", "rag-ollama-scanner"]) {
      expect(get(list, name).identity, name).toBe("edge");
    }
  });

  it("internal ingress allows insecure and external never does", () => {
    for (const apiExternal of [false, true]) {
      for (const spec of specs({ apiExternal })) {
        if (!spec.ingress) continue;
        expect(spec.ingress.allowInsecure, spec.name).toBe(
          !spec.ingress.external,
        );
      }
    }
  });

  it("operator env reaches web and teams-bot only under their own keys", () => {
    const list = specs({
      env: { web: { FOO: "1" }, teamsBot: { BAR: "2" }, shared: { BAZ: "3" } },
      secretEnv: { web: { WEB_TOKEN: "web-token" } },
    });
    expect(envOf(get(list, "rag-web")).FOO).toBe("1");
    expect(refOf(get(list, "rag-web"), "WEB_TOKEN")).toBe("web-token");
    expect(get(list, "rag-web").secrets.map((s) => s.name)).toContain(
      "web-token",
    );
    expect(envOf(get(list, "rag-teams-bot")).BAR).toBe("2");
    expect(envOf(get(list, "rag-web")).BAR).toBeUndefined();
    expect(envOf(get(list, "rag-web")).BAZ).toBeUndefined();
    expect(envOf(get(list, "rag-teams-bot")).BAZ).toBeUndefined();
  });

  it("rejects a secret key as a plain operator value and a collision", () => {
    expect(() => specs({ env: { web: { AUTH_SECRET: "x" } } })).toThrow(
      /secret/,
    );
    expect(() => specs({ env: { teamsBot: { NODE_ENV: "dev" } } })).toThrow(
      /collides/,
    );
  });

  it("no edge env value is empty and secret keys are never plain", () => {
    for (const spec of specs()) {
      for (const e of spec.env) {
        expect(e.value === "" || e.secretRef === "", spec.name).toBe(false);
        if ((SECRET_ENV_KEYS as readonly string[]).includes(e.name)) {
          expect(e.secretRef, `${spec.name}.${e.name}`).toBeDefined();
        }
      }
    }
  });
});
