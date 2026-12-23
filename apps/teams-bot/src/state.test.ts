import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStorageV2 } from "@microsoft/agents-hosting";

const { credential, blobs } = vi.hoisted(() => ({
  credential: vi.fn(function (this: Record<string, unknown>, opts: unknown) {
    this.opts = opts;
  }),
  blobs: vi.fn(function (this: Record<string, unknown>, ...args: unknown[]) {
    this.args = args;
  }),
}));
vi.mock("@azure/identity", () => ({ ManagedIdentityCredential: credential }));
vi.mock("@microsoft/agents-hosting-storage-blob", () => ({
  BlobsStorageV2: blobs,
}));

const { createBotStorage } = await import("./state.js");
import type { Logger } from "./logger.js";

const EDGE = "00000000-0000-0000-0000-00000000000c";

function logger() {
  return { info: vi.fn(), warn: vi.fn() } as unknown as Logger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
}

describe("createBotStorage", () => {
  beforeEach(() => {
    credential.mockClear();
    blobs.mockClear();
  });

  it("uses BlobsStorageV2 on the container URL, signed by the managed identity with the cloud's storage audience", () => {
    const log = logger();
    const storage = createBotStorage(
      {
        containerUrl:
          "https://stragx.blob.core.usgovcloudapi.net/teams-bot-state",
        containerName: "teams-bot-state",
        managedIdentityClientId: EDGE,
        storageScope: "https://storage.usgovcloudapi.net/.default",
      },
      log,
    );

    expect(credential).toHaveBeenCalledWith({ clientId: EDGE });
    expect(blobs).toHaveBeenCalledTimes(1);
    const [name, connectionString, options, url, cred] = blobs.mock
      .calls[0] as unknown[];
    expect(name).toBe("teams-bot-state");
    expect(connectionString).toBeUndefined();
    expect(options).toEqual({
      storagePipelineOptions: {
        audience: "https://storage.usgovcloudapi.net/.default",
      },
    });
    expect(url).toBe(
      "https://stragx.blob.core.usgovcloudapi.net/teams-bot-state",
    );
    expect(cred).toBe(credential.mock.instances[0]);
    expect(storage).toBe(blobs.mock.instances[0]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("without settings uses in-process state and warns that only one replica may run", () => {
    const log = logger();
    const storage = createBotStorage(null, log);
    expect(storage).toBeInstanceOf(MemoryStorageV2);
    expect(blobs).not.toHaveBeenCalled();
    expect(credential).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/one replica/i),
    );
  });
});
