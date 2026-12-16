import { BlobServiceClient } from "@azure/storage-blob";
import { beforeAll, describe, expect, it } from "vitest";
import { EgressPolicy, ObjectNotFoundError } from "@rag/core";
import { AzureBlobObjectStore } from "./azure-blob-object-store.js";

/**
 * Opt-in: runs only when AZURITE_BLOB_URL points at a running Azurite, e.g.
 *   docker run -d -p 10000:10000 mcr.microsoft.com/azure-storage/azurite \
 *     azurite-blob --blobHost 0.0.0.0
 * or, without Docker:
 *   npx -p azurite azurite-blob --blobHost 127.0.0.1 --blobPort 10000 \
 *     --location <tmpdir> --skipApiVersionCheck
 *   AZURITE_BLOB_URL=http://127.0.0.1:10000/devstoreaccount1 \
 *     pnpm --filter @rag/rag test -- azure-blob-object-store.integration
 */
const AZURITE_BLOB_URL = process.env["AZURITE_BLOB_URL"];

// Azurite's published development account key (not a secret).
const AZURITE_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

describe.skipIf(!AZURITE_BLOB_URL)(
  "AzureBlobObjectStore against Azurite",
  () => {
    const blobUrl =
      AZURITE_BLOB_URL ?? "http://127.0.0.1:10000/devstoreaccount1";
    const account =
      new URL(blobUrl).pathname.split("/")[1] ?? "devstoreaccount1";
    const connectionString =
      `DefaultEndpointsProtocol=http;AccountName=${account};` +
      `AccountKey=${AZURITE_KEY};BlobEndpoint=${blobUrl};`;
    const container = `it-${Date.now()}`;

    beforeAll(async () => {
      // The app never creates its container; the test stands in for Terraform.
      await BlobServiceClient.fromConnectionString(connectionString)
        .getContainerClient(container)
        .createIfNotExists();
    });

    it("put, get, signed link, delete, then get is not found", async () => {
      const store = new AzureBlobObjectStore({
        accountUrl: blobUrl,
        container,
        auth: "connection-string",
        connectionString,
        keyPrefix: "originals/",
        egressPolicy: new EgressPolicy([new URL(blobUrl).hostname]),
      });
      const bytes = Buffer.from("%PDF-1.4 integration bytes");

      await store.put("doc-1", bytes, "application/pdf");

      const got = await store.get("doc-1");
      const parts: Buffer[] = [];
      for await (const chunk of got.body)
        parts.push(Buffer.from(chunk as Buffer));
      expect(Buffer.concat(parts).equals(bytes)).toBe(true);
      expect(got.contentType).toBe("application/pdf");

      const link = await store.createSignedReadUrl("doc-1", {
        expiresInSeconds: 60,
        downloadFilename: "doc.pdf",
        contentType: "application/pdf",
      });
      const res = await fetch(link.url);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="doc.pdf"',
      );

      await store.delete("doc-1");
      await expect(store.get("doc-1")).rejects.toBeInstanceOf(
        ObjectNotFoundError,
      );
    });

    describe("a read link grants nothing else", () => {
      const HOUR = 60 * 60_000;
      const bytes = Buffer.from("%PDF-1.4 scope bytes");

      function storeAt(now?: () => Date): AzureBlobObjectStore {
        return new AzureBlobObjectStore({
          accountUrl: blobUrl,
          container,
          auth: "connection-string",
          connectionString,
          keyPrefix: "scope/",
          egressPolicy: new EgressPolicy([new URL(blobUrl).hostname]),
          ...(now ? { now } : {}),
        });
      }

      beforeAll(async () => {
        await storeAt().put("a", bytes, "application/pdf");
        await storeAt().put("b", Buffer.from("other blob"), "text/plain");
      });

      it("PUT and DELETE with the read link's query string are refused", async () => {
        const store = storeAt();
        const link = await store.createSignedReadUrl("a", {
          expiresInSeconds: 60,
        });
        const put = await fetch(link.url, {
          method: "PUT",
          headers: { "x-ms-blob-type": "BlockBlob" },
          body: "overwritten",
        });
        expect(put.status).toBe(403);
        const del = await fetch(link.url, { method: "DELETE" });
        expect(del.status).toBe(403);
        // The blob is untouched.
        const got = await store.get("a");
        const parts: Buffer[] = [];
        for await (const chunk of got.body)
          parts.push(Buffer.from(chunk as Buffer));
        expect(Buffer.concat(parts).equals(bytes)).toBe(true);
      });

      it("the same query string on another blob's path is refused", async () => {
        const link = await storeAt().createSignedReadUrl("a", {
          expiresInSeconds: 60,
        });
        const other = new URL(link.url);
        other.pathname = other.pathname.replace(/\/scope\/a$/, "/scope/b");
        expect(other.pathname).toMatch(/\/scope\/b$/);
        const res = await fetch(other);
        expect(res.status).toBe(403);
      });

      it("a link past its se is refused", async () => {
        // Signed two hours ago with a one-minute TTL: se has long passed.
        const link = await storeAt(
          () => new Date(Date.now() - 2 * HOUR),
        ).createSignedReadUrl("a", { expiresInSeconds: 60 });
        expect(link.expiresAt.getTime()).toBeLessThan(Date.now());
        const res = await fetch(link.url);
        expect(res.status).toBe(403);
      });
    });
  },
);
