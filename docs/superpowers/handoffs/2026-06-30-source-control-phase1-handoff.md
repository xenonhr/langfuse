# Langfuse Source Control — Phase 1 Handoff (2026-06-30)

Hand-off for a fresh session whose job is to **write the Phase 2 plan** (release-version
identity + HMAC integrity). UI wiring is intentionally deferred until the backend is complete.

## TL;DR

Phase 1 backend slice **+ empty-repo onboarding + protected-write hardening** is implemented,
reviewed task-by-task, and validated three ways: **unit tests**, **live end-to-end against a
real GitHub repo**, and a **real running worker**. All on branch `docs/source-control-design`
(also pushed to the fork `xenonhr/langfuse`). No known product bugs. Several limitations are
documented in-code and below; they are the Phase 2 backlog.

## Repo / branch / remote state

- **Branch:** `docs/source-control-design` @ `35dfcbafd` (20 commits over the design-doc base `f9909529b`).
- **Remotes:** `origin` → `langfuse/langfuse` (upstream, not pushable by us); `fork` → `xenonhr/langfuse`
  (pushable; `criskurtin` owns it). The branch is pushed to `fork/docs/source-control-design`.
  GitHub shows it "diverged" from the fork's `main` only because it was cut from an older `main` — it's purely ~20 commits ahead.
- **gh auth gotcha:** the `GITHUB_TOKEN` env var is **invalid** and shadows a working keyring login
  (`criskurtin`, `repo` scope). Run gh as `env -u GITHUB_TOKEN gh ...`.

## Commits (oldest → newest)

```
aaca7a5f8 chore: enable *.servertest.ts in shared vitest config   (test-infra prerequisite)
e684de141 feat: schema (SourceControlConfig, ProtectedEntity, Change, Draft) + Project.projectKey
1b6bb35c6 feat: SSRF-safe git repo URL validation
034856b80 chore: add yaml@2.8.4 as direct dep of @langfuse/shared  (USER-APPROVED; version already vendored)
52d422d47 feat: canonical YAML + prompt serialization adapter (uuid8 paths, sourceControlId)
081161628 feat: GitProvider interface + GitHub REST provider
9f44d3878 fix:  keep SSRF validation on GitHub fetches, correct /git/refs/, blobs via Git Data API
e399abe2d feat: org config router (get/upsert/disconnect), sourceControl:CUD scope, masked auth
65f0a309a fix:  use InvalidRequestError + validated env object in config router
bcda03a77 feat: protected-write guard (assertEntityEditable) + sourceControl:protect scope
06c6e2b7f feat: protectPrompt service (bootstrap→branch→commit→PR) + entity.protect tRPC
8d3ac6c36 fix:  reuse stable sourceControlId on re-protect; track repoPath on update
872f52c32 feat: sync-reader queue + worker processor (materialize prompts from repo head)
f56e77c0e fix:  skip sync when repo head unchanged (idempotent poll)
f3b9be16c docs: document sync amplification + instanceMode deferral
0020e0ec3 feat: onboard empty repos — initialize default branch with bootstrap on first protect
e01e73bef fix:  initialize empty repos via the Contents API (Git Data 409s on empty repos)
f9a11a7af test: runtime regression — protected prompts reject create/update/delete via wired path
e608544e0 fix:  enforce guard on inlined prompt router mutations (delete/deleteVersion/setLabels/updateTags/duplicate)
35dfcbafd docs: spec §6.4.1 empty-repo onboarding + §12.4 guard-coverage precision
```

## What's implemented (Phase 1 of spec §19)

All cross-process logic lives in `@langfuse/shared`; `web` (Publisher) and `worker` (Sync reader)
import from it (dependency direction respected).

- **Schema** (`packages/shared/prisma/schema.prisma`): `SourceControlConfig`, `ProtectedEntity`
  (stable `sourceControlId` UUID, spec D10), `SourceControlChange`, `SourceControlDraft`; `Project.projectKey`.
- **SSRF** (`source-control/validateGitRepoUrl.ts`): https-only, reject credentials, host/IP via the existing `outbound-url` module.
- **Serialization** (`source-control/serialization/{yaml,promptAdapter}.ts`): canonical YAML; paths
  `<projectKey>/prompts/<urlEncode(name)>-<uuid8>.{yaml,prompt.txt}`; embeds/returns `sourceControlId`.
- **GitProvider** (`source-control/git/githubProvider.ts`): GitHub REST; all HTTP via SSRF-safe
  `fetchWithSecureRedirects`; Git Data API for commits; **`getHeadShaOrNull` + `initializeRepo` (Contents API)** for empty repos.
- **Org config** (`web/.../sourceControlRouter.ts` `config.{get,upsert,disconnect}`): `sourceControl:CUD` org scope, encrypted PAT, masked auth (`hasAuth`), audit resource, `LANGFUSE_SC_INSTANCE`/`_MODE` env.
- **Protected-write guard** (`source-control/protectedEntityService.ts` `assertEntityEditable` + `SourceControlProtectedError extends BaseError(403)`): `sourceControl:protect` project scope; wired into prompt create/update/delete actions **and** the inlined tRPC router mutations (delete/deleteVersion/setLabels/updateTags/duplicate).
- **Protect** (`source-control/protectService.ts` `protectPrompt` + `entity.protect` tRPC): three-case first-protect onboarding (spec §6.4.1); reuses stable `sourceControlId` on re-protect.
- **Sync** (`source-control/syncService.ts` `syncPromptsFromHead` + BullMQ queue + `worker/.../sourceControlSyncQueue.ts` processor, feature-flagged **default-OFF**): materializes prompts from repo head, preserves `sourceControlId` into a downstream `ProtectedEntity`, idempotent on unchanged HEAD.

Tests: `packages/shared/src/__tests__/sourceControlSchema.servertest.ts`,
`packages/shared/src/server/source-control/__tests__/{validateGitRepoUrl,promptAdapter}.test.ts` +
`{githubProvider}.test.ts` + `{protectedEntityService,protectService,syncService}.servertest.ts`,
`web/src/features/source-control/server/__tests__/{sourceControlRouter,protectedPromptMutations}.servertest.ts`.

## Validation evidence

- **Unit/server:** full `pnpm --filter=shared test src/server/source-control` green; web servertests green; full repo `lint` 8/8.
- **Live GitHub** (real repo `xenonhr/langfuse-git-tests`, fine-grained PAT): empty-repo onboarding **26/26 checks** (encrypt→protect→PR→merge→sync→idempotent-resync); non-empty first-protect (bootstrap in the feature commit). PRs #1/#2 merged as evidence.
- **Running worker:** real worker booted (`source-control-sync executor started: true`), polled, and within ~10s materialized v2 (`createdBy=SOURCE_CONTROL_SYNC`, moved `production` label off v1) and set `lastSyncedSha` = repo HEAD.

## Known limitations / deferred — the Phase 2 backlog

1. **Sync amplification** (the big one): an enabled poll re-materializes **every** prompt on **any** HEAD
   move — only an org-level `lastSyncedSha` guards it; no per-entity content comparison. The consumer ships
   **DEFAULT-OFF** for this reason. Proper fix = release-version identity (§6.5) + per-entity content hashing.
   Documented at the top of `syncService.ts`.
2. **Non-transactional protect** (git + DB): a DB write failing after the PR opens leaves an OPEN
   `SourceControlChange` with no `ProtectedEntity`. `TODO(phase-2)` in `protectService.ts`; reconciliation job is Phase 2.
3. **`instanceMode` (READ_ONLY) not enforced**: stored on `SourceControlConfig` but unread; the guard isn't mode-aware. Note in `protectedEntityService.ts`. Phase 3 (manifests).
4. **`duplicateFolder` unguarded**: its target prompt names are computed inside the action; guard them as a follow-up (spec §12.4 note).
5. **`lastSyncedSha` is per-org** (one repo/org Phase-1 assumption); revisit for a per-repo model.
6. **§16.1 org↔repo binding marker**: `.langfuse/source-control.yaml` is a minimal `schemaVersion`+`projects` marker now; the full binding-marker provisioning/validation is later.
7. **Branch-EDIT (draft) flow not built**: `protectPrompt` covers the **initial** protect only. Editing an
   already-protected prompt via branch+PR (writing `SourceControlDraft`, commit/open-PR for an edit) is unimplemented. `SourceControlDraft` table exists but has no writer yet.
8. **Manifests / release-version identity / HMAC `dist/`**: the sync uses an **interim** "append next local version"; spec §6.5 release identity + signed `dist/` snapshots are Phase 2.

## Phase 2 scope (for the plan to write)

Per spec §19 + the Phase-1 plan's "known follow-ups": **release-version identity (§6.5) + HMAC-signed `dist/`
snapshots**; `SourceControlSyncRun` + deployment history; per-org repeatable sync jobs; the **branch-edit/draft
flow** (edit a protected prompt → draft → commit → PR); `SourceControlConfig` error-status surfacing;
**sync idempotency via content hashing** (fixes amplification, item 1); plus the deferred guards (`duplicateFolder`).
Spec: `docs/superpowers/specs/2026-06-18-langfuse-source-control-design.md` (v3, §6.5/§19). Phase-1 plan:
`docs/superpowers/plans/2026-06-18-langfuse-source-control-phase1.md`.

## How to run

- Infra: `pnpm run infra:dev:up` (postgres/clickhouse/redis/minio). DB: `pnpm run db:migrate`; CH: `pnpm --filter=shared run ch:up`.
- Shared tests: `pnpm --filter=shared test src/server/source-control` (servertests hit the DB; vitest config now includes `*.servertest.ts`). Shared test files need an explicit `import { describe, it, expect } from "vitest"` (no globals).
- Web tests: `pnpm --filter=web test <path>` — run `pnpm --filter=@langfuse/shared build` first if web can't resolve new shared exports.
- Worker (manual): `QUEUE_CONSUMER_SOURCE_CONTROL_SYNC_QUEUE_IS_ENABLED=true pnpm --filter=worker run dev`.
- **Live-validation pattern** (how the GitHub round-trips above were proven): a throwaway `ts-node` script under
  `packages/shared/scripts/` importing the shared source-control modules + a real `createGitHubProvider`, run via
  `pnpm --filter=shared exec dotenv -e ../../.env -- ts-node -r dotenv/config --compiler-options '{"module":"CommonJS"}' <script>`.
  The PAT is read from `…/scratchpad/.sc_pat` via `$(cat)` and never printed. (tsx is NOT installed; use ts-node.) Harnesses were deleted post-run.

## Environment caveats

- **PAT** (kept live by the user for testing): fine-grained, scoped to **selected repos** (notably `langfuse-git-tests`).
  Re-stage to `…/scratchpad/.sc_pat` for live tests. It cannot create/access new repos outside its set.
- **Leftover empty test repos in `xenonhr` to delete manually:** `langfuse-sc-probe` and `langfuse-sc-nonempty`
  (created during validation; no `delete_repo` scope on available tokens). `langfuse-git-tests` is the active test repo (has merged PRs #1/#2).
- **Typecheck quirk (pre-existing, environmental):** web `src/ee/features/multi-tenant-sso/utils.ts` (next-auth
  duplicate-install OAuth typing), intermittent and unrelated to source control. Confirm with a clean `pnpm install` + `pnpm run typecheck`.
- **`yaml@2.8.4`** is a direct dep of `@langfuse/shared` (user-approved Phase-1 deviation from "no new deps"; the version was already vendored transitively).
