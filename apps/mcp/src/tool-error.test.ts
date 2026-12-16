import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComplianceError,
  ECHOABLE_ERROR_CODES,
  EgressError,
  EmbeddingError,
  NotFoundError,
  ObjectStoreError,
  SignedUrlUnavailableError,
} from "@rag/core";
import {
  ErrorCode,
  McpError,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { z } from "zod";

const { captureExceptionMock } = vi.hoisted(() => ({
  captureExceptionMock: vi.fn(),
}));

vi.mock("@rag/runtime", () => ({ captureException: captureExceptionMock }));

import {
  CLIENT_FAULT_CODES,
  DEPLOYMENT_REFUSAL_CODES,
  guardResourceHandler,
  guardToolHandler,
} from "./tool-error.js";

function fakeLogger() {
  return {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  } as unknown as Logger & { error: ReturnType<typeof vi.fn> } & {
    warn: ReturnType<typeof vi.fn>;
  };
}

/** Shape the MCP SDK sends to the client for a failed tool call. */
type ToolError = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: { error: { code: string; message: string } };
};

/**
 * A message with the shape of a real internal failure: a Postgres connection
 * error naming the private host, port, user and password. This is exactly what
 * the SDK forwards verbatim today — `createToolError(error.message)` at
 * node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js:141 — for any
 * error a tool handler does not catch itself.
 */
const LEAKY =
  'connect ECONNREFUSED 10.0.0.5:5432 (user="rag_admin" password="hunter2")';

/** A well-formed URL elicitation, as the SDK's schema defines one. */
const ELICITATION = {
  mode: "url" as const,
  message: "Sign in to the source to continue.",
  elicitationId: "elicit-1",
  url: "https://example.com/connect",
};

beforeEach(() => {
  captureExceptionMock.mockClear();
});

describe("guardResourceHandler", () => {
  // The resource guard used to nest echoability inside the client-fault check,
  // which made the inner branch unreachable and left this path with a
  // different echo policy than the tool path. EGRESS_BLOCKED is the code that
  // exposes the difference: echoable, but not a client fault.
  it("echoes an echoable non-client-fault and still reports it", async () => {
    const logger = fakeLogger();
    const guarded = guardResourceHandler("documents", logger, () => {
      throw new EgressError(
        "host not in EGRESS_ALLOWED_HOSTS: ollama.corp.internal",
      );
    });

    const err = (await guarded().catch((e: unknown) => e)) as Error;

    expect(err.message).toContain("EGRESS_ALLOWED_HOSTS");
    // Not a client fault, so it is a server error and Sentry hears about it.
    expect(logger.error).toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  // Only the SDK's TOOL path has an elicitation contract (server/mcp.js
  // 176-179); its ReadResource handler has none. So a resource gets no
  // pass-through: the code is no exemption from sanitizing here.
  it("sanitizes an elicitation-coded McpError like any other error", async () => {
    const guarded = guardResourceHandler("documents", fakeLogger(), () => {
      throw new McpError(ErrorCode.UrlElicitationRequired, LEAKY);
    });

    const err = (await guarded().catch((e: unknown) => e)) as McpError;

    expect(err.code).toBe(ErrorCode.InternalError);
    expect(err.message).not.toContain("hunter2");
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it("does not echo a non-echoable message", async () => {
    const guarded = guardResourceHandler("documents", fakeLogger(), () => {
      throw new EmbeddingError("Gemini failed: quota for project 12345");
    });

    const err = (await guarded().catch((e: unknown) => e)) as Error;

    // McpError prefixes its message with the JSON-RPC code.
    expect(err.message).toContain("Internal server error");
    expect(err.message).not.toContain("12345");
  });
});

describe("guardToolHandler", () => {
  it("replaces an unknown error's message with a generic one", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler(
      "search_documents",
      logger,
      (_args: unknown) => {
        throw new Error(LEAKY);
      },
    );

    const result = (await guarded({})) as ToolError;

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Internal server error");
    expect(result.structuredContent?.error.code).toBe("INTERNAL_ERROR");
    // The whole payload, not just the text field — nothing may carry it.
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(result)).not.toContain("10.0.0.5");
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  // The SDK's tool path re-throws this one McpError instead of converting it
  // to an isError result (server/mcp.js:176-179, SDK 1.32.1), so the client
  // can run the URL-elicitation flow. Catching it here would turn that into
  // "Internal server error" and silently break any tool that uses elicitation.
  it("re-throws the elicitation signal so the SDK can start the flow", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler("ask", logger, (_args: unknown) => {
      throw new UrlElicitationRequiredError([ELICITATION]);
    });

    const err = (await guarded({}).catch((e: unknown) => e)) as McpError;

    expect(err).toBeInstanceOf(UrlElicitationRequiredError);
    expect(err.code).toBe(ErrorCode.UrlElicitationRequired);
    expect((err as UrlElicitationRequiredError).elicitations).toEqual([
      ELICITATION,
    ]);
    // Visible to operators, but not an error and not a Sentry event.
    expect(logger.info).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  // The caller picks an McpError's message and data, so passing the caught
  // error through would reopen the leak this guard exists to close. Only the
  // validated elicitations survive; the message is the SDK's fixed default.
  it("rebuilds the signal, dropping the thrower's message and extra data", async () => {
    const guarded = guardToolHandler("ask", fakeLogger(), (_args: unknown) => {
      throw new McpError(ErrorCode.UrlElicitationRequired, LEAKY, {
        elicitations: [ELICITATION],
        dbUrl: LEAKY,
      });
    });

    const err = (await guarded({}).catch((e: unknown) => e)) as McpError;

    expect(err.code).toBe(ErrorCode.UrlElicitationRequired);
    expect(JSON.stringify({ m: err.message, d: err.data })).not.toContain(
      "hunter2",
    );
    expect(err.data).toEqual({ elicitations: [ELICITATION] });
  });

  it("sanitizes an elicitation-coded error whose elicitations are malformed", async () => {
    const guarded = guardToolHandler("ask", fakeLogger(), (_args: unknown) => {
      throw new McpError(ErrorCode.UrlElicitationRequired, LEAKY, {
        elicitations: [{ mode: "url", url: "not a url" }],
      });
    });

    const result = (await guarded({})) as ToolError;

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("still sanitizes an McpError with any other code", async () => {
    const guarded = guardToolHandler("ask", fakeLogger(), (_args: unknown) => {
      throw new McpError(ErrorCode.InternalError, LEAKY);
    });

    const result = (await guarded({})) as ToolError;

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("still logs the real error server-side and reports it", async () => {
    const logger = fakeLogger();
    const err = new Error(LEAKY);
    const guarded = guardToolHandler(
      "search_documents",
      logger,
      (_args: unknown) => {
        throw err;
      },
    );

    await guarded({});

    // Sanitizing the client payload must not cost us the diagnosis.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err, tool: "search_documents" }),
      expect.any(String),
    );
    expect(captureExceptionMock).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ tool: "search_documents" }),
    );
  });

  it("sanitizes a thrown non-Error the same way", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler("ask", logger, (_args: unknown) => {
      throw `string throw carrying ${LEAKY}`;
    });

    const result = (await guarded({})) as ToolError;

    expect(result.content[0]?.text).toBe("Internal server error");
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("passes a client-facing RagError's own message and code through", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler(
      "get_document",
      logger,
      (_args: unknown) => {
        throw new NotFoundError("Document 123 not found.");
      },
    );

    const result = (await guarded({})) as ToolError;

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Document 123 not found.");
    expect(result.structuredContent?.error.code).toBe("NOT_FOUND");
    // A 404 is not a crash: warn, and do not page anyone.
    expect(logger.warn).toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("does not echo an EmbeddingError's message, only its code", async () => {
    // EmbeddingError's message interpolates the provider's own error text
    // (packages/rag/src/embeddings/gemini.ts), and search_documents/ask take
    // that path on every call. The repo's HTTP streaming path already refuses
    // to echo an unaudited RagError message for exactly this reason
    // (apps/api/src/routes/ask.ts); this is the agent-facing equivalent.
    const logger = fakeLogger();
    const guarded = guardToolHandler(
      "search_documents",
      logger,
      (_args: unknown) => {
        throw new EmbeddingError(
          'Gemini embedding failed: 429 {"error":{"message":"quota for project 12345 exceeded"}}',
        );
      },
    );

    const result = (await guarded({})) as ToolError;

    expect(result.structuredContent?.error.code).toBe("EMBEDDING_ERROR");
    expect(result.content[0]?.text).toBe("Internal server error");
    expect(JSON.stringify(result)).not.toContain("project 12345");
    // Still a server fault: logged at error and reported.
    expect(logger.error).toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it("echoes the codes the HTTP streaming path already audited", async () => {
    for (const err of [
      new ComplianceError("sensitive-data pre-flight refused: ssn, ein"),
      new EgressError("host not in EGRESS_ALLOWED_HOSTS: ollama.internal"),
    ]) {
      const guarded = guardToolHandler("ask", fakeLogger(), (_a: unknown) => {
        throw err;
      });
      const result = (await guarded({})) as ToolError;
      expect(result.content[0]?.text).toBe(err.message);
    }
  });

  it("reports a server-side RagError without echoing its message", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler(
      "search_documents",
      logger,
      (_args: unknown) => {
        throw new EmbeddingError("Gemini embedding request failed.");
      },
    );

    const result = (await guarded({})) as ToolError;

    // EMBEDDING_ERROR maps to 502 in apps/api/src/error-handler.ts: a server
    // fault worth reporting, and not an audited-echoable message.
    expect(result.structuredContent?.error.code).toBe("EMBEDDING_ERROR");
    expect(result.content[0]?.text).toBe("Internal server error");
    expect(logger.error).toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it("summarizes a ZodError as a validation failure", async () => {
    const logger = fakeLogger();
    const schema = z.object({ topK: z.number() });
    const guarded = guardToolHandler(
      "search_documents",
      logger,
      (_args: unknown) => {
        schema.parse({ topK: "not a number" });
        return Promise.resolve({ content: [] });
      },
    );

    const result = (await guarded({})) as ToolError;

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error.code).toBe("VALIDATION_ERROR");
    expect(result.content[0]?.text).toContain("topK");
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("returns a successful result untouched", async () => {
    const logger = fakeLogger();
    const payload = {
      content: [{ type: "text" as const, text: "ok" }],
      structuredContent: { total: 1 },
    };
    const guarded = guardToolHandler("list_sources", logger, (_args: unknown) =>
      Promise.resolve(payload),
    );

    await expect(guarded({})).resolves.toEqual(payload);
    expect(logger.error).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("passes the handler's arguments through", async () => {
    const logger = fakeLogger();
    const handler = vi.fn((_args: unknown) => Promise.resolve({ content: [] }));
    const guarded = guardToolHandler("get_document", logger, handler);

    await guarded({ documentId: "abc" });

    expect(handler).toHaveBeenCalledWith({ documentId: "abc" });
  });
});

describe("CLIENT_FAULT_CODES is a subset of ECHOABLE_ERROR_CODES", () => {
  /**
   * Both guards return a single generic string ("Internal server error") for
   * any non-echoable code. That is only correct while every client-fault code
   * is also echoable — otherwise an agent that sent a bad argument would be
   * told the server broke. The relation is load-bearing and was documented in
   * prose only; widening ECHOABLE_ERROR_CODES preserves it, but adding to
   * CLIENT_FAULT_CODES can break it silently.
   */
  it("every client-fault code may show its message", () => {
    const notEchoable = [...CLIENT_FAULT_CODES].filter(
      (c) => !ECHOABLE_ERROR_CODES.has(c),
    );
    expect(notEchoable).toEqual([]);
  });
});

describe("CLIENT_FAULT_CODES — object-store codes", () => {
  // Mirrors the sub-500 split of STATUS_BY_CODE: OBJECT_NOT_FOUND (404) and
  // ORIGINAL_TOO_LARGE (413) are the caller's; OBJECT_STORE_ERROR (502) is the
  // server's. SIGNED_URL_UNAVAILABLE (501) is neither: links are off by
  // deployment choice, so it is a quiet refusal, not a fault.
  it("treats a missing or oversized original as a client fault", () => {
    expect(CLIENT_FAULT_CODES.has("OBJECT_NOT_FOUND")).toBe(true);
    expect(CLIENT_FAULT_CODES.has("ORIGINAL_TOO_LARGE")).toBe(true);
  });

  it("treats a provider failure as a server fault and disabled signing as a deployment choice", () => {
    expect(CLIENT_FAULT_CODES.has("OBJECT_STORE_ERROR")).toBe(false);
    expect(DEPLOYMENT_REFUSAL_CODES.has("OBJECT_STORE_ERROR")).toBe(false);
    expect(CLIENT_FAULT_CODES.has("SIGNED_URL_UNAVAILABLE")).toBe(false);
    expect(DEPLOYMENT_REFUSAL_CODES.has("SIGNED_URL_UNAVAILABLE")).toBe(true);
  });

  it("every deployment-refusal code may show its message", () => {
    expect(
      [...DEPLOYMENT_REFUSAL_CODES].filter((c) => !ECHOABLE_ERROR_CODES.has(c)),
    ).toEqual([]);
  });

  it("a links-disabled refusal warns, skips Sentry and keeps the fixed text", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler("get_original_file", logger, () => {
      throw new SignedUrlUnavailableError();
    });

    const result = (await guarded()) as ToolError;

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error).toEqual({
      code: "SIGNED_URL_UNAVAILABLE",
      message: "signed download links are not enabled for this deployment",
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("a links-disabled refusal on a resource warns and skips Sentry too", async () => {
    const logger = fakeLogger();
    const guarded = guardResourceHandler("documents", logger, async () => {
      throw new SignedUrlUnavailableError();
    });

    const err = (await guarded().catch((e: unknown) => e)) as McpError;

    expect(err).toBeInstanceOf(McpError);
    expect(err.message).toContain(
      "signed download links are not enabled for this deployment",
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("a provider failure is still logged at error and sent to Sentry", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler("get_original_file", logger, () => {
      throw new ObjectStoreError(new Error("x"));
    });

    await guarded();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});

describe("a storage provider's error text never reaches a log, Sentry or the agent", () => {
  /** Provider text: account, request id and a signed URL, as a real error holds. */
  const PROVIDER_SENTINEL = "acct-secret-req-123";

  function storageFailure() {
    const cause = Object.assign(
      new Error(
        `${PROVIDER_SENTINEL} https://acct.blob.core.windows.net/c/k?sig=x`,
      ),
      {
        name: "RestError",
        statusCode: 503,
        request: {
          url: `https://acct.blob.core.windows.net/${PROVIDER_SENTINEL}`,
        },
      },
    );
    return new ObjectStoreError(cause);
  }

  /** Everything reachable from a value, Error messages, stacks and causes included. */
  function deepText(value: unknown, seen = new Set<unknown>()): string {
    if (value === null || typeof value !== "object") return String(value);
    if (seen.has(value)) return "";
    seen.add(value);
    const parts: string[] = [];
    if (value instanceof Error) {
      parts.push(value.name, value.message, value.stack ?? "");
      parts.push(deepText((value as { cause?: unknown }).cause, seen));
    }
    for (const [k, v] of Object.entries(value)) {
      parts.push(k, deepText(v, seen));
    }
    return parts.join("\n");
  }

  function everythingLogged(logger: ReturnType<typeof fakeLogger>) {
    const l = logger as unknown as Record<
      "error" | "warn" | "info",
      ReturnType<typeof vi.fn>
    >;
    return deepText([
      l.error.mock.calls,
      l.warn.mock.calls,
      l.info.mock.calls,
      captureExceptionMock.mock.calls,
    ]);
  }

  it("guardToolHandler logs only the code, the cause's name and HTTP status", async () => {
    const logger = fakeLogger();
    const guarded = guardToolHandler("get_original_file", logger, () => {
      throw storageFailure();
    });

    const result = (await guarded()) as ToolError;

    expect(deepText(result)).not.toContain(PROVIDER_SENTINEL);
    expect(result.structuredContent?.error.code).toBe("OBJECT_STORE_ERROR");
    expect(everythingLogged(logger)).not.toContain(PROVIDER_SENTINEL);
    expect(everythingLogged(logger)).not.toContain("blob.core.windows.net");
    expect(logger.error).toHaveBeenCalledWith(
      {
        tool: "get_original_file",
        code: "OBJECT_STORE_ERROR",
        causeName: "RestError",
        causeStatus: 503,
      },
      "mcp tool server error",
    );
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it("logs an identifier-shaped SDK error code, never a free-text one", async () => {
    const logger = fakeLogger();
    const rbac = Object.assign(new Error(PROVIDER_SENTINEL), {
      name: "RestError",
      code: "AuthorizationPermissionMismatch",
      statusCode: 403,
    });
    await guardToolHandler("get_original_file", logger, () => {
      throw new ObjectStoreError(rbac);
    })();
    expect(logger.error).toHaveBeenLastCalledWith(
      {
        tool: "get_original_file",
        code: "OBJECT_STORE_ERROR",
        causeName: "RestError",
        causeStatus: 403,
        causeCode: "AuthorizationPermissionMismatch",
      },
      "mcp tool server error",
    );

    const freeText = Object.assign(new Error("x"), {
      name: "RestError",
      code: `denied for ${PROVIDER_SENTINEL}`,
      statusCode: 403,
    });
    await guardToolHandler("get_original_file", logger, () => {
      throw new ObjectStoreError(freeText);
    })();
    expect(everythingLogged(logger)).not.toContain(PROVIDER_SENTINEL);
    expect(logger.error).toHaveBeenLastCalledWith(
      {
        tool: "get_original_file",
        code: "OBJECT_STORE_ERROR",
        causeName: "RestError",
        causeStatus: 403,
      },
      "mcp tool server error",
    );
  });

  it("guardResourceHandler logs only the code, the cause's name and HTTP status", async () => {
    const logger = fakeLogger();
    const guarded = guardResourceHandler("documents", logger, async () => {
      throw storageFailure();
    });

    const err = await guarded().catch((e: unknown) => e);

    expect(deepText(err)).not.toContain(PROVIDER_SENTINEL);
    expect(everythingLogged(logger)).not.toContain(PROVIDER_SENTINEL);
    expect(logger.error).toHaveBeenCalledWith(
      {
        resource: "documents",
        code: "OBJECT_STORE_ERROR",
        causeName: "RestError",
        causeStatus: 503,
      },
      "mcp resource server error",
    );
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});
