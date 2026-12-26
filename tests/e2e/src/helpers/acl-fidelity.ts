import pino from "pino";
import {
  azureEndpoints,
  graphEndpoints,
  type Connector,
  type GroupResolver,
} from "@rag/core";
import {
  createGraphGroupResolver,
  createSiteGroupExpander,
  SharePointConnector,
} from "@rag/connectors";
import {
  FAKE_DRIVE_ID,
  FAKE_SITE_ID,
  FakeM365Tenant,
  type FakeItem,
} from "../fakes/fake-m365-tenant.js";

/**
 * The access-list fidelity suite's contract (Task B7, the Phase 2 gate): six
 * SharePoint permission patterns, four identities, and who may read what.
 * `document-acl.spec.ts` asserts it through every read path against a
 * `AclFidelityTarget`: the in-memory tenant below by default, or a real
 * SharePoint site (`acl-fidelity-live.ts`, `E2E_ACL_TARGET=live`) set up to
 * match the same contract.
 */

/** The six permission patterns the plan's acceptance step names. */
export const ACL_PATTERNS = [
  "directUser",
  "entraGroup",
  "siteGroup",
  "peopleLink",
  "organizationLink",
  "everyoneExceptExternal",
] as const;
export type AclPattern = (typeof ACL_PATTERNS)[number];

/**
 * Patterns plus one the fake target alone can produce: an item whose
 * permissions endpoint fails (fail closed: nobody reads it).
 */
export type AclCase = AclPattern | "unreadablePermissions";

export const IDENTITIES = ["alice", "bob", "carol", "outsider"] as const;
export type Identity = (typeof IDENTITIES)[number];

/**
 * Who reads each case before any change. A live site must be set up so this
 * holds:
 *   - directUser: shared with Alice directly (a user grant).
 *   - entraGroup: granted to an Entra security group whose members are Alice
 *     and Carol.
 *   - siteGroup: granted to a SharePoint site group whose members are Carol
 *     (as a user) and an Entra group containing only Bob.
 *   - peopleLink: a "specific people" sharing link for Bob only.
 *   - organizationLink: only an "people in your organization" link (it never
 *     widens access, so nobody reads it).
 *   - everyoneExceptExternal: "Everyone except external users".
 * Alice, Bob and Carol are members of the tenant; the outsider is a guest with
 * no grants and no groups. Site owners and admins are not identities here.
 */
export const INITIAL_READERS: Record<AclCase, readonly Identity[]> = {
  directUser: ["alice"],
  entraGroup: ["alice", "carol"],
  siteGroup: ["bob", "carol"],
  peopleLink: ["bob"],
  organizationLink: [],
  everyoneExceptExternal: ["alice", "bob", "carol"],
  unreadablePermissions: [],
};

export interface AclFidelityTarget {
  readonly mode: "fake" | "live";
  /** Entra tenant id (GUID). */
  readonly tenantId: string;
  /** The SharePoint source config (`siteId`, `driveId`). */
  readonly sourceConfig: Record<string, unknown>;
  readonly oids: Record<Identity, string>;
  /** Connector external id (`<driveId>:<itemId>`) per case this target has. */
  readonly externalIds: Partial<Record<AclCase, string>>;
  /** A query every case's document matches. */
  readonly query: string;
  /** The resolver's ACL_GROUP_CACHE_SECONDS. */
  readonly groupCacheSeconds: number;
  /** True when `elapse` moves a clock instead of waiting in real time. */
  readonly controlsClock: boolean;
  readonly groupResolver: GroupResolver;
  /** A fresh connector per job, as the worker builds one per sync/refresh. */
  connector(config: Record<string, unknown>): Connector;
  /** Remove Alice's direct grant on the directUser item. */
  revokeDirectGrant(): Promise<void>;
  /** Remove Carol from the site group that grants siteGroup. */
  removeCarolFromSiteGroup(): Promise<void>;
  /** Remove Alice from the Entra group that grants entraGroup. */
  removeAliceFromEntraGroup(): Promise<void>;
  /** Let `seconds` pass for the group resolver. */
  elapse(seconds: number): Promise<void>;
}

// ----------------------------------------------------------------------------
// The in-memory target
// ----------------------------------------------------------------------------

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const OIDS: Record<Identity, string> = {
  alice: "0f8fad5b-d9cb-469f-a165-70867728950e",
  bob: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  carol: "16fd2706-8baf-433b-82eb-8c7fada847da",
  outsider: "886313e1-3b8a-5372-9b90-0c9aee199e5d",
};
const FINANCE = "1a2b3c4d-0000-4000-8000-00000000f1a0";
const ENGINEERING = "1a2b3c4d-0000-4000-8000-00000000e4a0";
const MEMBERS_SITE_GROUP = 7;

/** Shared vocabulary so one query reaches every case's document. */
const COMMON =
  "The access fidelity ledger records the quarterly reconciliation";

const item = (
  id: string,
  word: string,
  permissions: Record<string, unknown>[],
  extra: Partial<FakeItem> = {},
): FakeItem => ({
  id,
  name: `${id}.txt`,
  text: `${COMMON} for the ${word} workstream. ${word} totals are final.`,
  permissions,
  ...extra,
});

const ITEM_IDS: Record<AclCase, string> = {
  directUser: "01DIRECTUSER",
  entraGroup: "01ENTRAGROUP",
  siteGroup: "01SITEGROUP",
  peopleLink: "01PEOPLELINK",
  organizationLink: "01ORGLINK",
  everyoneExceptExternal: "01EVERYONE",
  unreadablePermissions: "01UNREADABLE",
};

/** Graph `permission` resources, in the documented v1.0 shapes. */
function fakeItems(): FakeItem[] {
  return [
    item(ITEM_IDS.directUser, "harbour", [
      {
        id: "perm-direct-alice",
        roles: ["read"],
        grantedToV2: { user: { id: OIDS.alice, displayName: "Alice" } },
      },
    ]),
    item(ITEM_IDS.entraGroup, "lighthouse", [
      {
        id: "perm-finance",
        roles: ["read"],
        grantedToV2: { group: { id: FINANCE, displayName: "Finance" } },
      },
    ]),
    item(ITEM_IDS.siteGroup, "orchard", [
      {
        id: "perm-members",
        roles: ["write"],
        grantedToV2: {
          siteGroup: {
            id: String(MEMBERS_SITE_GROUP),
            displayName: "ACL Fidelity Members",
            loginName: "ACL Fidelity Members",
          },
        },
      },
    ]),
    item(ITEM_IDS.peopleLink, "meadow", [
      {
        id: "perm-link-bob",
        roles: ["read"],
        link: { scope: "users", type: "view" },
        grantedToIdentitiesV2: [{ user: { id: OIDS.bob, displayName: "Bob" } }],
      },
    ]),
    item(ITEM_IDS.organizationLink, "quarry", [
      {
        id: "perm-org-link",
        roles: ["read"],
        link: { scope: "organization", type: "view" },
      },
    ]),
    item(ITEM_IDS.everyoneExceptExternal, "glacier", [
      {
        id: "perm-everyone",
        roles: ["read"],
        grantedToV2: {
          siteUser: {
            id: "12",
            displayName: "Everyone except external users",
            loginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`,
          },
        },
      },
    ]),
    item(ITEM_IDS.unreadablePermissions, "canyon", [], {
      permissionsStatus: 403,
    }),
  ];
}

const fakeToken = async (): Promise<string> => "fake-token";

export function createFakeAclTarget(
  opts: { groupCacheSeconds?: number } = {},
): AclFidelityTarget & { tenant: FakeM365Tenant } {
  const tenant = new FakeM365Tenant({
    tenantId: TENANT,
    users: [
      {
        oid: OIDS.alice,
        upn: "alice@contoso.com",
        userType: "Member",
        siteUserId: 11,
      },
      {
        oid: OIDS.bob,
        upn: "bob@contoso.com",
        userType: "Member",
        siteUserId: 12,
      },
      {
        oid: OIDS.carol,
        upn: "carol@contoso.com",
        userType: "Member",
        siteUserId: 13,
      },
      {
        oid: OIDS.outsider,
        upn: "dana_fabrikam.com#ext#@contoso.onmicrosoft.com",
        userType: "Guest",
        siteUserId: 14,
      },
    ],
    groups: { [FINANCE]: [OIDS.alice, OIDS.carol], [ENGINEERING]: [OIDS.bob] },
    siteGroups: {
      [MEMBERS_SITE_GROUP]: [
        { kind: "user", oid: OIDS.carol },
        { kind: "entraGroup", groupId: ENGINEERING },
      ],
    },
    items: fakeItems(),
  });
  const groupCacheSeconds = opts.groupCacheSeconds ?? 300;
  let clockMs = Date.parse("2026-12-23T12:00:00Z");
  const endpoints = graphEndpoints("commercial");
  const logger = pino({ level: "silent" });
  const credentials = {
    tenantId: TENANT,
    clientId: "00000000-0000-4000-8000-00000000a11c",
    auth: { kind: "secret" as const, clientSecret: "unused-by-the-fake" },
    endpoints,
    tokenExchangeAudience: azureEndpoints("public").tokenExchangeAudience,
  };

  return {
    mode: "fake",
    tenant,
    tenantId: TENANT,
    sourceConfig: { siteId: FAKE_SITE_ID, driveId: FAKE_DRIVE_ID },
    oids: OIDS,
    externalIds: Object.fromEntries(
      Object.entries(ITEM_IDS).map(([c, id]) => [c, `${FAKE_DRIVE_ID}:${id}`]),
    ) as Record<AclCase, string>,
    query: "access fidelity ledger quarterly reconciliation",
    groupCacheSeconds,
    controlsClock: true,
    groupResolver: createGraphGroupResolver(fakeToken, endpoints, {
      cacheSeconds: groupCacheSeconds,
      tenantId: TENANT,
      fetch: tenant.directoryFetch,
      now: () => clockMs,
    }),
    // As the production factory builds it (`createConnector`), with the two
    // network seams pointed at the fake tenant.
    connector: (config) =>
      new SharePointConnector(config, credentials, logger, tenant.graph, {
        readPermissions: config.enforcePermissions === true,
        siteGroups: createSiteGroupExpander(fakeToken, {
          tenantId: TENANT,
          fetch: tenant.sharePointFetch,
        }),
      }),
    revokeDirectGrant: async () =>
      tenant.revokePermission(ITEM_IDS.directUser, "perm-direct-alice"),
    removeCarolFromSiteGroup: async () =>
      tenant.removeSiteGroupMember(MEMBERS_SITE_GROUP, OIDS.carol),
    removeAliceFromEntraGroup: async () =>
      tenant.removeGroupMember(FINANCE, OIDS.alice),
    elapse: async (seconds) => {
      clockMs += seconds * 1000;
    },
  };
}
