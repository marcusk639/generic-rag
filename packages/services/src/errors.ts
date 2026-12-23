import { RagError } from "@rag/core";

/**
 * `askQuestion` was called but no generation provider is configured on the
 * server. Adapters map this to HTTP 503 / MCP isError. Kept as a typed error
 * (rather than a null-return) so every transport reacts identically.
 */
export class GenerationNotConfiguredError extends RagError {
  constructor() {
    super(
      "Generation is not configured. Set GENERATION_PROVIDER and GENERATION_MODEL to enable ask.",
      "GENERATION_NOT_CONFIGURED",
    );
  }
}

/**
 * A non-admin principal called an access-group operation. Access groups decide
 * who may read which sources, so only an admin (unrestricted) scope may read or
 * change them. Same `FORBIDDEN` code as source creation; the API maps it to 403.
 */
export class AccessGroupForbiddenError extends RagError {
  constructor() {
    super("managing access groups requires an admin principal", "FORBIDDEN");
  }
}

/**
 * A principal without the label-admin capability called a sensitivity-label
 * operation (reads need an admin principal; writes need `canManageLabels`).
 * Same `FORBIDDEN` code as the other admin refusals; the API maps it to 403.
 */
export class LabelAdminForbiddenError extends RagError {
  constructor() {
    super(
      "managing sensitivity labels requires the label-admin capability",
      "FORBIDDEN",
    );
  }
}

/**
 * A non-admin principal tried to turn per-document permission enforcement
 * (D-39) on or off for a source. Enforcement decides which documents every
 * caller of the source can read, so only an admin (unrestricted) scope may
 * change it. Same `FORBIDDEN` code as the other admin refusals; the API maps it
 * to 403. Fixed text: `FORBIDDEN` is echoable.
 */
export class PermissionEnforcementForbiddenError extends RagError {
  constructor() {
    super(
      "changing permission enforcement requires an admin principal",
      "FORBIDDEN",
    );
  }
}

/**
 * A principal without the protected-terms capability called a protected-term
 * list operation (reads need an admin principal; writes need
 * `canManageProtectedTerms`). Same `FORBIDDEN` code as the other admin
 * refusals; the API maps it to 403.
 */
export class ProtectedTermsForbiddenError extends RagError {
  constructor() {
    super(
      "managing protected-term lists requires the protected-terms capability",
      "FORBIDDEN",
    );
  }
}
