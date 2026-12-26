import { describe, expect, it } from "vitest";
import pino from "pino";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthorizationScope } from "@rag/core";
import type { CoreDeps } from "@rag/runtime";
import { buildServer } from "./server.js";

/*
 * Pins the JSON Schemas MCP clients receive from tools/list. They are
 * generated from the zod input schemas, so a zod or SDK upgrade can silently
 * change (or fail to render) them. The handlers never run here, so deps can
 * be an empty stub.
 */
const ADMIN_SCOPE: AuthorizationScope = {
  enforcedSourceIds: null,
  aclPrincipals: null,
};

type JsonSchema = {
  type?: string;
  enum?: string[];
  default?: unknown;
  format?: string;
  exclusiveMinimum?: number;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  maxItems?: number;
  required?: string[];
};

async function listToolSchemas(): Promise<Map<string, JsonSchema>> {
  const logger = pino({ level: "silent" });
  const server = buildServer({
    deps: { logger } as unknown as CoreDeps,
    logger,
    scope: ADMIN_SCOPE,
    consumerId: null,
    principal: { kind: "admin" },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  await client.close();
  return new Map(tools.map((t) => [t.name, t.inputSchema as JsonSchema]));
}

describe("MCP tool input schemas (tools/list)", () => {
  it("lists every tool with an object input schema", async () => {
    const schemas = await listToolSchemas();
    expect([...schemas.keys()].sort()).toEqual([
      "ask",
      "get_document",
      "get_original_file",
      "list_sources",
      "purge_source",
      "search_documents",
      "trigger_sync",
    ]);
    for (const schema of schemas.values()) expect(schema.type).toBe("object");
  });

  it("keeps the DoS bounds on search_documents", async () => {
    const props = (await listToolSchemas()).get(
      "search_documents",
    )!.properties!;
    expect(props.query?.type).toBe("string");
    expect(props.sourceIds).toMatchObject({
      type: "array",
      maxItems: 100,
      items: { type: "string" },
    });
    expect(props.filter?.type).toBe("object");
  });

  it("keeps the DoS bounds on ask", async () => {
    const props = (await listToolSchemas()).get("ask")!.properties!;
    expect(props.sourceIds).toMatchObject({ type: "array", maxItems: 100 });
    expect(props.history).toMatchObject({ type: "array", maxItems: 12 });
  });

  it("requires a string id on the id-addressed tools", async () => {
    const schemas = await listToolSchemas();
    const idField: Record<string, string> = {
      get_document: "documentId",
      get_original_file: "documentId",
      purge_source: "sourceId",
      trigger_sync: "sourceId",
    };
    for (const [name, field] of Object.entries(idField)) {
      const schema = schemas.get(name)!;
      expect(schema.required).toContain(field);
      expect(schema.properties?.[field]?.type).toBe("string");
    }
  });

  it("pins get_original_file's delivery and link-lifetime inputs", async () => {
    const schema = (await listToolSchemas()).get("get_original_file")!;
    expect(schema.required).toEqual(["documentId"]);
    expect(schema.properties?.documentId).toMatchObject({
      type: "string",
      format: "uuid",
    });
    expect(schema.properties?.delivery).toMatchObject({
      type: "string",
      enum: ["inline", "link"],
      default: "inline",
    });
    // A zero or negative lifetime must be refusable by the client already.
    expect(schema.properties?.expiresInSeconds).toMatchObject({
      type: "integer",
      exclusiveMinimum: 0,
    });
  });
});
