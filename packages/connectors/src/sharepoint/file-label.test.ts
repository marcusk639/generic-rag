import { describe, expect, it, vi } from "vitest";
import type { GraphReader } from "./client.js";
import {
  FILE_LABEL_TIMEOUT_MS,
  labelTenantIdFrom,
  parseExtractedLabels,
  readFileLabel,
} from "./file-label.js";

const TENANT = "fed495cb-8c27-41ea-8749-00b0a084bc3d";
const OPTS = { tenantId: TENANT };

/**
 * Stubbed Graph only: no live calls. Shapes follow the v1.0
 * extractSensitivityLabels reference (see file-label.ts).
 */
function graphReturning(
  result: { status: number; body: unknown } | Error,
): GraphReader & { postAction: ReturnType<typeof vi.fn> } {
  return {
    getJson: vi.fn(),
    getBytes: vi.fn(),
    postAction: vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    }),
  };
}

const LABEL_A = "5feba255-812e-446a-ac59-a7044ef827b5";
const LABEL_B = "fa781fdf-68c8-43ec-ae08-c4813deb2144";

describe("readFileLabel", () => {
  it("POSTs extractSensitivityLabels for the item, with a timeout", async () => {
    const graph = graphReturning({
      status: 200,
      body: { value: { labels: [] } },
    });
    await readFileLabel(graph, "b!drive", "item-1", OPTS);
    expect(graph.postAction).toHaveBeenCalledWith(
      "/drives/b!drive/items/item-1/extractSensitivityLabels",
      { timeoutMs: FILE_LABEL_TIMEOUT_MS },
    );
  });

  it("maps the documented 200 body to the file's label ids", async () => {
    const reading = await readFileLabel(
      graphReturning({
        status: 200,
        body: {
          value: {
            "@odata.type": "microsoft.graph.extractSensitivityLabelsResult",
            labels: [
              {
                sensitivityLabelId: LABEL_A,
                assignmentMethod: "standard",
                tenantId: TENANT,
              },
              {
                sensitivityLabelId: LABEL_B,
                assignmentMethod: "auto",
                tenantId: TENANT.toUpperCase(),
              },
            ],
          },
        },
      }),
      "d",
      "i",
      OPTS,
    );
    expect(reading).toEqual({
      status: "labelled",
      externalIds: [LABEL_A, LABEL_B],
      protection: "unknown",
    });
  });

  it("an empty labels array is a file KNOWN to carry no label", async () => {
    expect(
      await readFileLabel(
        graphReturning({ status: 200, body: { value: { labels: [] } } }),
        "d",
        "i",
        OPTS,
      ),
    ).toEqual({ status: "unlabelled" });
  });

  it("423 Locked (an encrypted file SharePoint cannot open) is protected", async () => {
    expect(
      await readFileLabel(
        graphReturning({
          status: 423,
          body: { error: { code: "fileDoubleKeyEncrypted", message: "x" } },
        }),
        "d",
        "i",
        OPTS,
      ),
    ).toEqual({ status: "protected", reason: "fileDoubleKeyEncrypted" });
  });

  it.each([400, 401, 403, 404, 429, 500, 503])(
    "HTTP %i is unreadable, never unlabelled",
    async (status) => {
      expect(
        await readFileLabel(
          graphReturning({ status, body: {} }),
          "d",
          "i",
          OPTS,
        ),
      ).toEqual({ status: "unreadable", reason: `http${status}` });
    },
  );

  it("a network error or timeout is unreadable, recording only the error name", async () => {
    const timeout = new DOMException("The operation timed out", "TimeoutError");
    const reading = await readFileLabel(
      graphReturning(timeout as never),
      "d",
      "i",
      OPTS,
    );
    expect(reading).toEqual({ status: "unreadable", reason: "TimeoutError" });
    const reading2 = await readFileLabel(
      graphReturning(new TypeError("fetch failed: https://secret.example/x")),
      "d",
      "i",
      OPTS,
    );
    expect(reading2).toEqual({ status: "unreadable", reason: "TypeError" });
  });
});

describe("parseExtractedLabels — malformed bodies are unreadable", () => {
  it.each([
    ["no body", undefined],
    ["a string", "labels"],
    ["no labels key", { value: {} }],
    ["labels not an array", { value: { labels: "x" } }],
    ["a label without an id", { value: { labels: [{ tenantId: "t" }] } }],
    ["a blank id", { value: { labels: [{ sensitivityLabelId: " " }] } }],
    ["a non-string id", { value: { labels: [{ sensitivityLabelId: 7 }] } }],
  ])("%s", (_name, body) => {
    expect(parseExtractedLabels(body, OPTS)).toMatchObject({
      status: "unreadable",
    });
  });

  it("accepts a bare { labels } result too", () => {
    expect(
      parseExtractedLabels(
        { labels: [{ sensitivityLabelId: LABEL_A, tenantId: TENANT }] },
        OPTS,
      ),
    ).toMatchObject({ status: "labelled", externalIds: [LABEL_A] });
  });

  it("one malformed label makes the whole reading unreadable", () => {
    expect(
      parseExtractedLabels(
        {
          value: {
            labels: [
              { sensitivityLabelId: LABEL_A, tenantId: TENANT },
              { sensitivityLabelId: "", tenantId: TENANT },
            ],
          },
        },
        OPTS,
      ),
    ).toMatchObject({ status: "unreadable" });
  });
});

describe("parseExtractedLabels — tenants and assignment methods", () => {
  const label = (over: Record<string, unknown>) => ({
    value: {
      labels: [{ sensitivityLabelId: LABEL_A, tenantId: TENANT, ...over }],
    },
  });

  it("refuses a label from another tenant, even alongside this tenant's", () => {
    expect(
      parseExtractedLabels(
        {
          value: {
            labels: [
              { sensitivityLabelId: LABEL_A, tenantId: TENANT },
              {
                sensitivityLabelId: LABEL_B,
                tenantId: "277601b1-6094-456c-a358-95bfc99539d7",
              },
            ],
          },
        },
        OPTS,
      ),
    ).toEqual({ status: "unreadable", reason: "foreignTenantLabel" });
  });

  it("refuses a label with no tenant id", () => {
    expect(parseExtractedLabels(label({ tenantId: undefined }), OPTS)).toEqual({
      status: "unreadable",
      reason: "foreignTenantLabel",
    });
  });

  it("with no tenant configured, refuses every labelled file but still reads an unlabelled one", () => {
    expect(parseExtractedLabels(label({}), { tenantId: null })).toEqual({
      status: "unreadable",
      reason: "tenantNotConfigured",
    });
    expect(
      parseExtractedLabels({ value: { labels: [] } }, { tenantId: null }),
    ).toEqual({ status: "unlabelled" });
  });

  it("accepts an undocumented assignment method as metadata, and logs it", () => {
    const warn = vi.fn();
    expect(
      parseExtractedLabels(label({ assignmentMethod: "futureMode" }), {
        tenantId: TENANT,
        log: { warn } as never,
      }),
    ).toMatchObject({ status: "labelled", externalIds: [LABEL_A] });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        assignmentMethod: "futureMode",
        marker: "sharepoint.unknown_label_assignment_method",
      }),
      expect.any(String),
    );
  });

  it("does not log a documented assignment method", () => {
    const warn = vi.fn();
    parseExtractedLabels(label({ assignmentMethod: "privileged" }), {
      tenantId: TENANT,
      log: { warn } as never,
    });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("audit tokens", () => {
  it("never carries free text from Graph or an error message into the reason", async () => {
    const reading = await readFileLabel(
      graphReturning({
        status: 423,
        body: { error: { code: "file locked: see https://x" } },
      }),
      "d",
      "i",
      OPTS,
    );
    expect(reading).toEqual({ status: "protected", reason: "locked" });
  });
});

describe("labelTenantIdFrom", () => {
  it("prefers an explicit tenant, else a GUID MS_TENANT_ID, else none", () => {
    expect(labelTenantIdFrom(TENANT, "contoso.onmicrosoft.com")).toBe(TENANT);
    expect(labelTenantIdFrom(undefined, TENANT)).toBe(TENANT);
    expect(labelTenantIdFrom(undefined, "contoso.onmicrosoft.com")).toBeNull();
  });
});
