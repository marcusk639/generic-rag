import { Readable } from "node:stream";
import {
  ObjectNotFoundError,
  type ObjectStore,
  type SignedReadUrl,
  type SignedReadUrlOptions,
} from "@rag/core";

/** In-memory object store keyed by logical storage key. */
export class FakeObjectStore implements ObjectStore {
  readonly location = "fake://test";
  constructor(private readonly objects: Map<string, Buffer>) {}
  async put(key: string, body: Buffer): Promise<void> {
    this.objects.set(key, body);
  }
  async get(key: string) {
    const body = this.objects.get(key);
    if (!body) throw new ObjectNotFoundError();
    return { body: Readable.from(body), contentType: "application/pdf" };
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async createSignedReadUrl(
    key: string,
    opts: SignedReadUrlOptions,
  ): Promise<SignedReadUrl> {
    return {
      url: `https://fake.invalid/${key}?exp=${opts.expiresInSeconds}`,
      expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000),
    };
  }
}
