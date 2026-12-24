# CQUT-Auth

CQUT-Auth is an OpenID Connect provider for approved clients. It verifies university accounts through CQUT UIS / CAS and links verified identities to local subjects. `src/app.ts` assembles Express 5 and `oidc-provider`. `src/identity/` owns identity verification, `src/oidc/` configures the provider and its adapter, and `src/routes/` handles login, consent, management and Agent API requests. The React 19 management UI lives in `web/` and the VitePress site in `docs/`.

## Authentication, authorization and storage

- Preserve the authorization code flow, registered redirect URI checks and client scope restrictions. Public clients (`token_endpoint_auth_method=none`) always require PKCE. Only confidential clients may opt out through `requirePkce`. Keep scope and claim definitions in `src/shared/oidc-contracts.ts`.
- Keep management cookie sessions and CSRF validation in the management routes. Authenticate protected Agent API requests with Bearer tokens through `src/agent/agent-auth.ts`. Enforce project membership, client permissions and admin checks on the server through the shared services in `src/projects/`, `src/clients/` and `src/management/`.
- Read server environment variables only in `src/config.ts` (enforced by `scripts/check-single-env-source.mjs`). Keep runtime policy resolution in `src/runtime-policy.ts` and trusted proxy IP handling in `src/request-ip.ts`.
- Follow `src/persistence/contracts.ts` across storage implementations. Preserve artifact expiry, single-use code consumption and grant revocation. Keep database failures distinct from missing records. Document migration steps for changes to persisted data or deployment configuration.
- Never persist university passwords. Keep real credentials, tokens, cookies and personal data out of source, fixtures, logs and review materials. Use synthetic accounts and secrets in tests and examples.

## TypeScript and management UI

- Use strict TypeScript and ESM with explicit `.js` extensions on relative server imports. Follow `vite.config.ts` formatting (two spaces, double quotes, semicolons, trailing commas, 80-column print width). Import Vitest APIs from `vite-plus/test`.
- Follow the existing Refine and Ant Design patterns in `web/src/`. Keep HTTP and error handling in `web/src/api/`. Update the UI types and tests alongside management API changes.
- Keep `openapi/agent.json`, `openapi/agent-instructions.md` and relevant guides in `docs/` aligned with Agent API behavior. Preserve external contracts unless a breaking change is authorized.

## Code discipline and testing

- Reuse existing services and repositories. Keep route handlers focused on HTTP concerns. Avoid pass-through wrappers and speculative abstractions. Remove obsolete code when refactoring.
- Validate untrusted requests, configuration and upstream responses at their boundaries. Propagate unexpected failures and return sanitized errors to callers.
- Read the implementation and adjacent tests before changing authentication, authorization, persistence, security or configuration. Add regression tests for observable outcomes, including denied access and state after failure. Reuse `test/oidc-op.helpers.ts` and `test/management-api.helpers.ts` where applicable. Avoid test-only production exports and assertions that merely mirror implementation calls.

## Validation

Run commands from the repository root through Vite+ (`vp`). Check Node `24.24.0` and pnpm `12.30.1` with `vp env current`. Use `vp install` after cloning or dependency changes and `vp run dev` to start the server and UI together.

For a fresh test environment, `vp run init-env -- --profile test` writes `deploy/.env` and `deploy/oidc-clients.json` and prints a demo client secret. Use `--force` only for an intentional overwrite. Manage the local Compose stack with `vp run docker:up` and `vp run docker:down`.

Run focused tests with `vp test --project server` or `vp test --project web`. Set `TEST_DATABASE_URL` to an isolated PostgreSQL test database for repository and authorization integration cases. These cases skip when it is unset.

```bash
vp run check   # vp check plus vp run check:env-source
vp test
```

For build changes, also run `vp run build` (UI and server). Use `vp run verify` to run checks, tests and the build together. Run `vp run docs:build` for VitePress changes. For standalone Markdown edits, `vp fmt --check <files>` and `git diff --check` suffice. Report commands run, skipped checks and remaining failures.

## Workflow and Git

- Make reversible decisions independently and validate changes without waiting for plan approval. Ask when ambiguity affects acceptance or a change risks unauthorized data loss or a protocol break.
- Commit or push only on request. Keep each commit focused and use a Gitmoji followed by a concise Chinese summary, e.g. `🐛 修复 CAS 票据验证异常`. Keep local secrets and generated `dist/` and `docs/.vitepress/dist/` out of commits.
- Target `master` for independent PRs. For dependent changes, target each subsequent PR at the preceding branch. Follow `.github/pull_request_template.md` and describe compatibility, migration, security and verification results.
