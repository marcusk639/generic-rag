/**
 * SharePoint ACL probe — Task B0 live-tenant spike
 * (docs/architecture/spikes/2026-12-sharepoint-acl.md).
 *
 * READ-ONLY. Every request is an HTTP GET (see `createGetOnlyHttp`); it never
 * writes to Graph or SharePoint, and it never sends the
 * `Prefer: deltashowsharingchanges` headers. Tokens are held only in the
 * Authorization header: no output line, error or report field contains one.
 * Output is redacted by default (GUIDs, emails, names, site paths, delta
 * cursors); `--raw` prints it unredacted for comparison on your own machine
 * only — never paste raw output anywhere.
 *
 * Prerequisites
 *   1. `pnpm install && pnpm -r build` (the probe imports @rag/core and
 *      @rag/connectors from dist/).
 *   2. A test site prepared with the six items of the spike doc, and the app
 *      registration granted `Sites.Selected` (role `read`) on that site only,
 *      plus `GroupMember.Read.All` and `User.Read.All` (application) for Q5
 *      and the Q3 UPN lookup. Nothing tenant-wide such as Sites.Read.All.
 *   3. Credentials in the environment, exactly as the worker reads them
 *      (`loadMicrosoftConfig`): MS_TENANT_ID, MS_CLIENT_ID and MS_AUTH, with
 *        MS_AUTH=certificate       MS_CLIENT_CERT_PATH=<PEM with key + cert>
 *        MS_AUTH=managed-identity  MS_MANAGED_IDENTITY_CLIENT_ID (or
 *                                  AZURE_CLIENT_ID); only works inside the
 *                                  Azure workload (a Container Apps job), not
 *                                  from a laptop.
 *      plus M365_CLOUD / AZURE_CLOUD when not commercial / public.
 *
 * Run (from the repo root)
 *   npx tsx scripts/spikes/sharepoint-acl-probe.ts --site <graph-site-id> \
 *     [--item <itemId>]... [--drive <driveId>] [--limit 20] \
 *     [--site-group <id>]... [--user <oid>] \
 *     [--delta-link <url> --changed-item <itemId>] [--raw] > probe.json
 *
 *   <graph-site-id> is `host,siteGuid,webGuid` (GET /sites/{host}:/sites/{path}
 *   returns it). Without --item it probes the first --limit items in the
 *   library root.
 *
 * Which run answers what (the spike doc says how to record each)
 *   Q1  run 1, MS_AUTH=certificate: verdicts.q1 (permissionsReadable), and
 *       q1.items[].permissions compared item by item with "Manage access".
 *   Q2  verdicts.q2.restAccepted: (a) from run 1 (certificate), (b) from run 2
 *       with MS_AUTH=managed-identity inside the Azure workload.
 *   Q3  q3.members[] (claimKind, fields, guidFields, principal, basis) and
 *       verdicts.q3.userObjectIdFields — empty means REST has no Entra object
 *       id for users and B4 must resolve UPNs through Graph (q3.upnLookups).
 *   Q4  two runs: first without --delta-link (baseline; the next-step line on
 *       stderr gives the cursor), then change ONE item's permissions only,
 *       wait a minute, and run with --delta-link <that> --changed-item <id>:
 *       verdicts.q4.permissionChangeInDelta.
 *   Q5  --user <oid of a user in more than one group>: verdicts.q5.
 *
 * Exit codes: 0 report printed (whatever the answers), 1 unexpected failure,
 * 2 usage or configuration error.
 */
import {
  AZURE_CLOUDS,
  M365_CLOUDS,
  azureEndpoints,
  graphEndpoints,
  loadMicrosoftConfig,
  type AzureCloud,
  type M365Cloud,
} from "@rag/core";
import { createTokenProvider } from "@rag/connectors/microsoft";
import { redactReport } from "./acl-probe-mapping.js";
import {
  createGetOnlyHttp,
  parseArgs,
  ProbeUsageError,
  runProbe,
} from "./acl-probe-run.js";

const USAGE =
  "usage: npx tsx scripts/spikes/sharepoint-acl-probe.ts --site <graph-site-id> " +
  "[--item <id>]... [--drive <id>] [--limit <n>] [--site-group <id>]... " +
  "[--user <oid>] [--delta-link <url> --changed-item <id>] [--raw]\n" +
  "See the header of this file and docs/architecture/spikes/2026-12-sharepoint-acl.md.\n";

function fail(code: number, message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function cloudFromEnv<T extends string>(
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = process.env[name] || fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    fail(2, `${name} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ProbeUsageError) fail(2, `${err.message}\n${USAGE}`);
    throw err;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const azure = cloudFromEnv<AzureCloud>("AZURE_CLOUD", AZURE_CLOUDS, "public");
  const m365 = cloudFromEnv<M365Cloud>("M365_CLOUD", M365_CLOUDS, "commercial");
  let ms;
  try {
    ms = loadMicrosoftConfig(process.env);
  } catch (err) {
    fail(2, (err as Error).message);
  }
  if (!ms) fail(2, "set MS_TENANT_ID, MS_CLIENT_ID and MS_AUTH (see header)");

  const graph = graphEndpoints(m365);
  const tokens = createTokenProvider({
    ...ms,
    endpoints: graph,
    tokenExchangeAudience: azureEndpoints(azure).tokenExchangeAudience,
  });
  const http = createGetOnlyHttp({
    tokens,
    allowedHosts: [new URL(graph.graphBaseUrl).hostname],
  });
  const report = await runProbe(args, {
    http,
    graph,
    tenantId: ms.tenantId,
    authKind: ms.auth.kind,
  });
  const out = args.raw ? report : redactReport(report);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (report.q4.mode === "baseline" && report.q4.nextDeltaLink) {
    // The cursor is needed verbatim for the second Q4 run, so it goes to
    // stderr, never into the (redacted) report.
    process.stderr.write(
      "Q4 next step: change one item's permissions only, wait a minute, then re-run with\n" +
        `  --delta-link '${report.q4.nextDeltaLink}' --changed-item <itemId>\n`,
    );
  }
}

main().catch((err: unknown) => {
  // The message only: a cause can quote request details.
  fail(1, `probe failed: ${(err as Error).message}`);
});
