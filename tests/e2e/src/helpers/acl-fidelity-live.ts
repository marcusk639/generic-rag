import { readFileSync } from "node:fs";
import pino from "pino";
import { z } from "zod";
import {
  azureEndpoints,
  graphEndpoints,
  loadMicrosoftConfig,
  type M365Cloud,
} from "@rag/core";
import {
  createConnector,
  createGraphGroupResolver,
  createTokenProvider,
  type GraphCredentials,
} from "@rag/connectors";
import {
  ACL_PATTERNS,
  IDENTITIES,
  type AclFidelityTarget,
} from "./acl-fidelity.js";

/**
 * The fidelity suite pointed at a REAL SharePoint site (`E2E_ACL_TARGET=live`),
 * for the plan's Acceptance step. UNVERIFIED: this file has never run against
 * a tenant. It needs:
 *
 *   - `E2E_ACL_LIVE_PLAN`: a JSON file (schema `LivePlan` below) naming the
 *     site, the library, one item id per pattern, the identities' object ids,
 *     the Entra group and site group the mutations act on, and the query. The
 *     site must be set up exactly as `INITIAL_READERS` describes, and the
 *     library must hold only those six items.
 *   - `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_AUTH` (+ its secret or certificate)
 *     and `M365_CLOUD`: the READ-ONLY app the deployment uses (the connector
 *     and the group resolver read through it, as in production). Use
 *     `MS_AUTH=certificate`: SharePoint REST refuses client-secret tokens.
 *   - `E2E_ACL_ADMIN_CLIENT_ID` and `E2E_ACL_ADMIN_CERT_PATH`: a SEPARATE app
 *     the suite uses only to revoke grants (Graph `Sites.FullControl.All` or
 *     `Files.ReadWrite.All`, `GroupMember.ReadWrite.All`, and SharePoint
 *     `Sites.FullControl.All` for site-group membership), so the read app
 *     keeps no write permission.
 *
 * The run REVOKES Alice's direct grant, removes Carol from the site group and
 * Alice from the Entra group. Restore them before the next run.
 */

const Guid = z
  .string()
  .uuid()
  .transform((s) => s.toLowerCase());
const LivePlan = z.strictObject({
  siteId: z.string().min(1),
  siteWebUrl: z.string().url(),
  driveId: z.string().min(1),
  query: z.string().min(1),
  items: z.strictObject(
    Object.fromEntries(ACL_PATTERNS.map((p) => [p, z.string().min(1)])) as {
      [K in (typeof ACL_PATTERNS)[number]]: z.ZodString;
    },
  ),
  oids: z.strictObject(
    Object.fromEntries(IDENTITIES.map((i) => [i, Guid])) as {
      [K in (typeof IDENTITIES)[number]]: typeof Guid;
    },
  ),
  /** The Entra group granted on the entraGroup item (Alice and Carol). */
  entraGroupId: Guid,
  /** The SharePoint site group granted on the siteGroup item. */
  siteGroupId: z.number().int().nonnegative(),
});
type LivePlan = z.infer<typeof LivePlan>;

/** The group cache window used live: the minimum loadConfig accepts. */
const LIVE_GROUP_CACHE_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 30_000;

export function createLiveAclTarget(
  env: NodeJS.ProcessEnv = process.env,
): AclFidelityTarget {
  const planPath = env.E2E_ACL_LIVE_PLAN;
  if (!planPath) throw new Error("E2E_ACL_TARGET=live needs E2E_ACL_LIVE_PLAN");
  const plan: LivePlan = LivePlan.parse(
    JSON.parse(readFileSync(planPath, "utf8")),
  );
  const microsoft = loadMicrosoftConfig(env);
  if (!microsoft) throw new Error("E2E_ACL_TARGET=live needs MS_* credentials");
  const adminClientId = env.E2E_ACL_ADMIN_CLIENT_ID;
  const adminCert = env.E2E_ACL_ADMIN_CERT_PATH;
  if (!adminClientId || !adminCert) {
    throw new Error(
      "E2E_ACL_TARGET=live needs E2E_ACL_ADMIN_CLIENT_ID and E2E_ACL_ADMIN_CERT_PATH",
    );
  }
  const endpoints = graphEndpoints(
    (env.M365_CLOUD ?? "commercial") as M365Cloud,
  );
  const audience = azureEndpoints(
    env.AZURE_CLOUD === "usgovernment" ? "usgovernment" : "public",
  ).tokenExchangeAudience;
  const readCreds: GraphCredentials = {
    ...microsoft,
    endpoints,
    tokenExchangeAudience: audience,
  };
  const admin = createTokenProvider({
    tenantId: microsoft.tenantId,
    clientId: adminClientId,
    auth: { kind: "certificate", certificatePemPath: adminCert },
    endpoints,
    tokenExchangeAudience: audience,
  });
  const logger = pino({ level: "silent" });

  async function adminCall(
    url: string,
    scope: string,
    method: "GET" | "POST" | "DELETE",
  ): Promise<unknown> {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${await admin(scope)}`,
        accept: url.includes("/_api/")
          ? "application/json;odata=nometadata"
          : "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Status only: never echo a body that may carry tenant data.
      throw new Error(`live ACL target: ${method} returned HTTP ${res.status}`);
    }
    return res.status === 204 ? undefined : res.json();
  }
  const graph = (path: string, method: "GET" | "DELETE" = "GET") =>
    adminCall(`${endpoints.graphBaseUrl}${path}`, endpoints.graphScope, method);
  const sharePoint = (path: string, method: "GET" | "POST" = "GET") =>
    adminCall(
      `${plan.siteWebUrl.replace(/\/+$/, "")}${path}`,
      `https://${new URL(plan.siteWebUrl).hostname}/.default`,
      method,
    );

  return {
    mode: "live",
    tenantId: microsoft.tenantId,
    sourceConfig: { siteId: plan.siteId, driveId: plan.driveId },
    oids: plan.oids,
    externalIds: Object.fromEntries(
      ACL_PATTERNS.map((p) => [p, `${plan.driveId}:${plan.items[p]}`]),
    ),
    query: plan.query,
    groupCacheSeconds: LIVE_GROUP_CACHE_SECONDS,
    controlsClock: false,
    groupResolver: createGraphGroupResolver(
      createTokenProvider(readCreds),
      endpoints,
      { cacheSeconds: LIVE_GROUP_CACHE_SECONDS, tenantId: microsoft.tenantId },
    ),
    connector: (config) =>
      createConnector(
        {
          id: "acl-fidelity-live",
          kind: "sharepoint",
          config,
          labelSource: "declared",
        },
        { microsoft: readCreds },
        logger,
      ),
    revokeDirectGrant: async () => {
      const base = `/drives/${encodeURIComponent(plan.driveId)}/items/${encodeURIComponent(plan.items.directUser)}/permissions`;
      const body = z
        .object({
          value: z.array(
            z.object({
              id: z.string(),
              grantedToV2: z
                .object({ user: z.object({ id: z.string() }).optional() })
                .optional(),
            }),
          ),
        })
        .parse(await graph(base));
      const grant = body.value.find(
        (p) => p.grantedToV2?.user?.id?.toLowerCase() === plan.oids.alice,
      );
      if (!grant) throw new Error("live ACL target: Alice's grant not found");
      await graph(`${base}/${encodeURIComponent(grant.id)}`, "DELETE");
    },
    removeCarolFromSiteGroup: async () => {
      const users = z
        .object({
          value: z.array(
            z.object({
              Id: z.number(),
              AadObjectId: z.object({ NameId: z.string() }).nullish(),
            }),
          ),
        })
        .parse(
          await sharePoint(
            `/_api/web/sitegroups/getbyid(${plan.siteGroupId})/users`,
          ),
        );
      const carol = users.value.find(
        (u) => u.AadObjectId?.NameId?.toLowerCase() === plan.oids.carol,
      );
      if (!carol) throw new Error("live ACL target: Carol is not in the group");
      await sharePoint(
        `/_api/web/sitegroups/getbyid(${plan.siteGroupId})/users/removebyid(${carol.Id})`,
        "POST",
      );
    },
    removeAliceFromEntraGroup: async () => {
      await graph(
        `/groups/${plan.entraGroupId}/members/${plan.oids.alice}/$ref`,
        "DELETE",
      );
    },
    elapse: (seconds) =>
      new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  };
}
