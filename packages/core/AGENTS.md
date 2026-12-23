# AGENTS.md - @rag/core

The contract package: shared types, provider interfaces, config, errors and the auth/authorization primitives every other workspace package builds on. Repo-wide rules are in [`../../AGENTS.md`](../../AGENTS.md).

- **Leaf package.** Its only dependencies are `jose`, `yaml` and `zod`; nothing here imports another `@rag/*` package. Keep it that way, or the graph gains a cycle.
- **Everything public goes through `src/index.ts`.** A new module is unusable by other packages until it is re-exported there. Consumers import `dist/`, so rebuild (`pnpm --filter @rag/core build`) before testing a dependent package.
- **Authorization contract is `src/access-control.ts`.** `AuthorizationScope.enforcedSourceIds`: `null` is admin, `[]` is deny-all, a list restricts. `DENY_ALL_SCOPE` is the fail-closed default; an unresolved principal must map to it, never to `ADMIN_SCOPE`. `aclPrincipals` (D-39) is the per-document boundary on top: `null` is admin (no document filter), `[]` serves only `source`-mode documents; read it through `enforcedAclPrincipals`, which turns a `null` on a source-scoped scope into `[]`. Request paths build the scope with `resolveAuthorizationScope` (`@rag/services`), which fills `aclPrincipals` from a `GroupResolver` for a principal's `subject` (the scope token's `sub`, or OIDC `oid`, never `sub`); `principalToScope` is the source-level-only form. In `API_PRINCIPALS` a scoped entry wins over the same token in `API_TOKENS`.
- **Auth providers fail closed and keep env out.** `authenticate` returns `null` for anything it cannot positively verify and never throws on a bad credential; env parsing lives in the config layer (`src/auth-env.ts`, `src/config.ts`), not in providers. New provider: [Adding a new auth provider](#adding-a-new-auth-provider) below (type in `src/auth-provider-factory.ts`, `createAuthProvider` case, wiring in `@rag/runtime`).
- **`ECHOABLE_ERROR_CODES` (`src/errors.ts`) is a security allow-list**, shared by the API error handler and the MCP guard. Adding a code means auditing every request-reachable throw site of that code; read the doc comment above it first. Don't put codes there whose messages carry upstream or provider text (`EMBEDDING_ERROR`, `PARSER_ERROR`, connector errors).
- **Config fails loud at startup.** `loadConfig` (`src/config.ts`, schema in `src/config-schema.ts`) throws on invalid or contradictory settings rather than degrading; helpers like `src/auth-env.ts` were split out to stay under the 800-line cap (`config.ts` is already ~620 lines). Only `loadConfig` and the egress allow-list (`src/egress-policy.ts`) read `process.env`.
- **Scope tokens are 60-second HS256 JWTs** (`src/internal-scope-auth.ts`): signed by the web BFF and Teams bot, verified in the API with no DB lookup. A `shared: true` claim (Teams channel or group chat) becomes `Principal.sharedScope`, which gets no per-document ACL principals; any other `shared` value rejects the token. The signer enforces a 64-hex-char secret because callers bypass config validation.
- **`src/parser-types.generated.ts` is generated** (`pnpm gen:parser-types` from the live parser's OpenAPI schema); don't hand-edit.
- **Tests:** `pnpm --filter @rag/core test -- <name>`; each module has a sibling `*.test.ts`, and config behaviour is split across `config.*.test.ts`.

## Adding a new auth provider

1. Implement `AuthProvider` (`authenticate(credential) → Promise<Principal | null>`) in `packages/core/src/`. Fail closed: return `null` for anything you can't positively authenticate; never throw for a bad credential.
2. Add its config shape to `AuthProviderConfig` and a `case` in `createAuthProvider` (`packages/core/src/auth-provider-factory.ts`). Keep env parsing OUT of core — it lives in the runtime/app config layer.
3. Wire env → config in `buildAuthProvider` (`packages/runtime/src/index.ts`).
4. Document the env vars in `env.example`.
