import type { Logger } from "pino";
import type {
  Config,
  ContentScreen,
  ContentScreenCategory,
  EgressPolicy,
} from "@rag/core";
import {
  CANARY_ENTRY,
  createTextScreen,
  loadHashedTermDictionary,
  parseDictionaryKey,
} from "@rag/term-screen";
import { createHttpScreen } from "./http-screen.js";
import {
  createProtectedTermsScreen,
  type ProtectedTermStore,
} from "./protected-terms-screen.js";

/** Synthetic: the hashed list's built-in canary, plus the SSA-voided specimen SSN. */
const STARTUP_CANARY = `Prepared for ${CANARY_ENTRY.first} ${CANARY_ENTRY.last}, SSN 078-05-1120.`;

type ScreenConfig = Config["contentScreen"];

export interface BuildContentScreenOptions {
  /** Under `strict` a screen without protected-term screening is refused. */
  complianceMode?: Config["complianceMode"];
  /** Egress allow-list for the `http` provider. Defaults to EGRESS_ALLOWED_HOSTS. */
  egressPolicy?: EgressPolicy;
  /** The database lists, for the `protected-terms` provider (required by it). */
  protectedTerms?: ProtectedTermStore;
}

/** Wrap the synchronous in-process text screen in the async contract. */
function inProcess(text: ReturnType<typeof createTextScreen>): ContentScreen {
  return {
    namesEnabled: text.namesEnabled,
    screen: async (t) => text.screen(t),
  };
}

function hashedList(cfg: NonNullable<ScreenConfig>, logger: Logger) {
  if (!cfg.listPath || !cfg.listKey) {
    throw new Error(
      "SCREEN_PROVIDER=hashed-list requires SCREEN_LIST_PATH and SCREEN_LIST_KEY",
    );
  }
  const dictionary = loadHashedTermDictionary(
    cfg.listPath,
    parseDictionaryKey(cfg.listKey),
  );
  logger.info(
    {
      provider: "hashed-list",
      variants: dictionary.size,
      dropped: dictionary.dropped,
      namesEnabled: true,
      marker: "content_screen.loaded",
    },
    "protected-term list loaded",
  );
  return inProcess(createTextScreen({ dictionary }));
}

async function http(
  cfg: NonNullable<ScreenConfig>,
  logger: Logger,
  egressPolicy: EgressPolicy | undefined,
): Promise<ContentScreen> {
  if (!cfg.url) throw new Error("SCREEN_PROVIDER=http requires SCREEN_URL");
  const screen = createHttpScreen(
    { url: cfg.url, token: cfg.token, timeoutMs: cfg.timeoutMs, egressPolicy },
    logger,
  );
  const { namesEnabled } = await screen.health();
  logger.info(
    { provider: "http", namesEnabled, marker: "content_screen.loaded" },
    "screening service is healthy",
  );
  return screen;
}

async function protectedTerms(
  cfg: NonNullable<ScreenConfig>,
  logger: Logger,
  opts: BuildContentScreenOptions,
): Promise<ContentScreen> {
  if (!cfg.listKey) {
    throw new Error("SCREEN_PROVIDER=protected-terms requires SCREEN_LIST_KEY");
  }
  if (!opts.protectedTerms) {
    throw new Error(
      "SCREEN_PROVIDER=protected-terms needs the database store (buildCoreDeps passes it)",
    );
  }
  return createProtectedTermsScreen({
    store: opts.protectedTerms,
    key: parseDictionaryKey(cfg.listKey),
    logger,
    complianceMode: opts.complianceMode,
  });
}

/**
 * Build the deterministic content screen once per process, from config.
 * Identifier detection is always on; SCREEN_PROVIDER picks the
 * protected-term screening:
 *
 * - `hashed-list`: load the keyed-hash list with its key. Any failure
 *   (missing file, wrong key, malformed) throws, so the process stops at
 *   startup rather than run with terms silently unscreened.
 * - `http`: an external service. Its host must be in EGRESS_ALLOWED_HOSTS,
 *   and `/v1/health` must answer ok at startup.
 * - `protected-terms`: keyed-hash lists in the database, managed through the
 *   admin API (./protected-terms-screen.ts). A list that cannot load or was
 *   hashed with another key stops startup; an empty catalogue is refused
 *   under strict mode and otherwise screens identifiers only, with a warning.
 *   After startup a change is picked up on the next screen, and any failure
 *   to pick it up is a `screen-failed` hit.
 * - `none` (or unset): identifiers only, with a loud warning. `loadConfig`
 *   already refuses this under COMPLIANCE_MODE=strict; so does this.
 *
 * Whichever provider, the screen must catch a synthetic canary, and must not
 * report `screen-failed` on it, before it is returned. Errors and logs carry
 * counts and markers, never terms, text or the key.
 */
export async function buildContentScreen(
  cfg: ScreenConfig,
  logger: Logger,
  opts: BuildContentScreenOptions = {},
): Promise<ContentScreen> {
  const provider = cfg?.provider ?? "none";
  let screen: ContentScreen;
  if (cfg && provider === "hashed-list") screen = hashedList(cfg, logger);
  else if (cfg && provider === "http")
    screen = await http(cfg, logger, opts.egressPolicy);
  else if (cfg && provider === "protected-terms")
    screen = await protectedTerms(cfg, logger, opts);
  else screen = inProcess(createTextScreen({}));

  if (!screen.namesEnabled) {
    if (opts.complianceMode === "strict") {
      throw new Error(
        "COMPLIANCE_MODE=strict requires protected-term screening; " +
          `SCREEN_PROVIDER=${provider} screens identifiers only`,
      );
    }
    logger.warn(
      { provider, marker: "content_screen.names_disabled" },
      `SCREEN_PROVIDER=${provider}: protected-term screening is OFF; ` +
        "the content screen checks identifiers only",
    );
  }

  await selfTest(screen, provider);
  return screen;
}

async function selfTest(screen: ContentScreen, provider: string) {
  const caught = new Set<ContentScreenCategory>(
    (await screen.screen(STARTUP_CANARY)).map((h) => h.category),
  );
  // A remote service cannot know the hashed list's canary, so only a local
  // list (a file, or database lists that hold entries) must catch the name.
  const local =
    provider === "hashed-list" ||
    (provider === "protected-terms" && screen.namesEnabled);
  const want: ContentScreenCategory[] = [
    "ssn",
    ...(local ? (["protected-term"] as const) : []),
  ];
  const missed: string[] = want.filter((c) => !caught.has(c));
  if (caught.has("screen-failed")) missed.push("screen-failed");
  if (missed.length > 0) {
    throw new Error(
      `content screen failed its startup self-test (missed: ${missed.join(", ")})`,
    );
  }
}
