# Langfuse Source Control — Design Spec

**Date:** 2026-06-18
**Status:** Draft **v3** (post adversarial review + live-repo validation; ready for human review)
**Research basis:** `docs/superpowers/research/2026-06-18-retool-source-control-research.md`
**Working name:** "Langfuse Source Control" (LSC)

> **v3 changelog:** Validated against a live Retool repo (CialDNB/retool-apps, §1.4). Adopted Retool's **stable-UUID identity** (D10): each protected entity carries a `sourceControlId` UUID identical across instances; cross-references use it; repo path = `<url-encoded-name>-<uuid8>`; **renames are allowed** (identity survives) — this replaces the prior logical-name reference-rewriting in §5.4. Added **repo conventions** (D11): `.gitattributes` with generated-file marking + first-protect bootstrap scaffolding.
>
> **v2 changelog:** Rewritten after a 5-lens adversarial review (consistency, repo-feasibility, research-fidelity, security, completeness) whose repo claims were verified against the schema. Major additions: a canonical **released-version identity** model (§6.5); a named **Publisher** component and "only the authoring instance writes the repo" rule (§3, §6.4); server-side **org↔repo binding** + locked tenant-isolation constraints (§16.1); **integrity + safe-parsing + data-export/PII** model (§16.2–16.4); **full-transport SSRF** validation (§16.5); a **protected-write enforcement** helper (§12.4); **bootstrap, reconciliation, and deletion** lifecycles (§10.1–10.3); **cross-instance reference rewriting** (§5.4); dataset-item identity and JobConfiguration materialization corrections (§5.5, §4.5).

---

## 1. Summary

Add a Git-backed source-control, entity-protection, and cross-instance promotion capability to **Langfuse OSS**, modeled on Retool's source control and adapted to Langfuse's domain. Teams can:

- **Protect** entities so they change only through a reviewed branch → commit → pull-request → merge flow.
- **Promote** entity versions across **separate Langfuse deployments** (dev → staging → prod) via per-instance manifests, with **selective** (per-entity) promotion and one-click rollback.
- **Diff** any two versions of an entity in-app, and review changes as readable diffs in the Git provider.

v1 covers four promotable entity types — **prompts, datasets, evaluators (`EvalTemplate`), eval-jobs (`JobConfiguration`)** — on an entity-agnostic contract (`EntitySourceAdapter`, §5.3) so further entities slot in without rework.

### 1.1 Goals
- A shared **BYO Git repository** is the source of truth for protected entities; multiple Langfuse deployments connect to it.
- **Deep in-app UI controls** (Protect, Create branch, Commit, Open PR, manifest/promotion editor, diff, rollback).
- **Approval/review delegated to the SCM provider** (GitHub/GitLab/…) via PR + branch-protection rules.
- **Authoring stays DB-native** per instance; Git is the protection/version/promotion substrate, not a Postgres replacement.
- Ships **OSS-core**.

### 1.2 Non-goals (v1)
- No in-app approval/reviewer role (governance lives in the SCM, by decision D1).
- No automatic **atomic cross-entity** promotion (Retool does not do this either — §9.4); dependencies are surfaced as warnings.
- No promotion of telemetry/data (traces, scores) — configuration entities only.
- No in-app Git conflict-resolution editor; no automatic "catch-up"/rebase of stale branches (author re-bases manually in v1 — §17.3).
- Dashboards, model definitions, and LLM connections are designed-for but **not built** in v1.

### 1.3 Locked decisions
| # | Decision | Choice | Rationale |
|---|---|---|---|
| D1 | Core mechanism | **Git-backed, review in SCM** | Cross-instance promotion needs a shared substrate + transport; Git is proven, OSS-friendly (BYO host), reuses review/audit/history. |
| D2 | v1 entity scope | **Prompts, datasets, evaluators, eval-jobs** | Highest-value config entities; exercise the entity-agnostic contract. |
| D3 | Per-instance divergence | **Per-instance manifests** (selective) | Staging/prod run different versions simultaneously; partial promotion. |
| D4 | OSS/EE boundary | **All OSS-core**; reconcile protected-labels into it | Matches the OSS-equivalent goal. |
| D5 | Config scope | **Org-wide** (one repo connection; projects namespaced by path) | Central governance; org admin configures once. |
| D6 | Authoring source of truth | **DB-native authoring + Git substrate** | Avoids Retool's Git fragilities for editing; SDKs keep reading Postgres. |
| **D7** | **Repo ↔ org binding** | **Exactly one org per repo; bound server-side (§16.1)** | Closes a cross-org write path; a shared repo with no binding is a tenant-isolation hole. |
| **D8** | **Project provisioning** | **Projects must be pre-created and mapped before sync (no auto-create)** | A repo entry must never conjure a project; required for tenant isolation. |
| **D9** | **Repo writer** | **Only the authoring (READ_WRITE) instance's Publisher writes the repo** | Deterministic dist/manifest authorship; READ_ONLY instances only read. |
| **D10** | **Entity identity** | **Stable `sourceControlId` UUID per protected entity, identical across instances** (Retool-faithful) | Cross-refs use the UUID; path = `<url-encoded-name>-<uuid8>`; renames survive; no name-rewrite graph. Supersedes prior logical-name rewriting. |
| **D11** | **Repo conventions** | **`.gitattributes` (generated-file marking) + first-protect bootstrap scaffolding** | Keeps PR diffs readable; matches Retool's observed repo layout. |

### 1.4 Live-repo validation (CialDNB/retool-apps)

The model was checked against a real Retool source-control repo (~5,600 files). **Confirmed:** Toolscript `.rsx` + `metadata.json` + `src/` components + `lib/` extracted bodies; resources tracked production-env-only with **true secrets omitted** (e.g. `s3_secret_access_key_id` serialized as `""`, while the non-secret `s3_access_key_id` is present); a single shared repo; branch-per-change named `<user>/<op>-commit-<shorthash>`; and `.retool/protected-apps.yaml` is literally just `version: 2.0.0` — a format marker, so **protection membership = repo presence**, not a registry list (validates using a DB `ProtectedEntity` table for membership).

**Refinements adopted into this spec:**
- **Identity = stable UUID (D10).** Retool stores cross-references as UUIDs (a query's `metadata.json` → `resourceName: "<uuid>"`) and names entity folders `<human-name>-<uuid8>`. Langfuse adopts a `sourceControlId` UUID per protected entity (§6.2), kept identical across instances by sync — replacing §5.4's logical-name rewriting.
- **`.gitattributes` + bootstrap (D11).** Retool marks positional/machine files (`.positions.json`, `.mobile_positions.json`, `.defaults.json`) `linguist-generated=true` so GitHub collapses them in PR diffs, and bootstraps `.gitattributes`/`README`/the format-marker on first protect. Langfuse does the same (§5.2, §6.4).
- **Name encoding.** Names with spaces/special chars (`[demo] s3`, `count per week`) appear in paths; Langfuse URL-encodes the name segment and suffixes `-<uuid8>` for uniqueness/readability (§5.2).
- **Multi-instance is the minority case.** The inspected org uses no `manifests/`/`dist/` — only the protect/branch/PR base. Reinforces phasing: ship the base first; manifests (§9) are a later layer.

> **Security finding (the inspected repo, not Langfuse):** app/query *logic* contained hardcoded secrets — a bearer token inlined in a query's REST `Authorization` header, plus ~3 files with `Bearer <token>` values. This is exactly the leak §16.3 warns about and validates §16.4's mandatory pre-commit secret scan + consented data-export. (Flagged to the repo owner for rotation.)

---

## 2. Terminology (and the `environment` collision)

| Term | Meaning |
|---|---|
| **Instance** | A separate Langfuse **deployment** (own Postgres + ClickHouse + web/worker). **Not** the telemetry `environment`. |
| **`environment` (existing)** | Langfuse's telemetry/data-filtering axis (`environment String @default("default")`, schema.prisma:390). Untouched. We never call deployment targets "environments." |
| **Protected entity** | An entity whose definition is owned by the Git repo; editable only via branch → PR. |
| **`sourceControlId`** | **A stable UUID assigned to a protected entity, identical on every instance** (Retool-faithful, §6.2). The cross-instance identity and the key for cross-references and `dist/` paths. |
| **Logical id** | Human-facing locator `(projectKey, entityType, name)` used for repo paths/UX. Identity is `sourceControlId`, **not** the name — so renames are allowed. |
| **Release version** | **The canonical, repo-authoritative monotonic integer** for an entity (§6.5). What the manifest pins, the `dist/` path uses, and diffs/rollback enumerate. Distinct from per-instance DB sequences (`Prompt.version`, `EvalTemplate.version`). |
| **Manifest** | Per-instance file pinning each logical id → a **release version** (+ label assignments). |
| **Release (artifact)** | An immutable, signed serialized snapshot of a release version, under `dist/`, written by the Publisher on merge. |
| **Publisher** | The component on the **authoring (READ_WRITE) instance** that, on observing its own merged PR, allocates the next release version, writes+signs the `dist/` artifact, and (for promotion) writes manifests. The **only** repo writer (D9). |
| **Sync reader** | The per-deployment worker that materializes the repo state (per *this* instance's manifest) into the local DB. Runs on every instance, including READ_ONLY. |

---

## 3. Architecture overview

```
                         ┌──────────────────────────────────┐
                         │       Shared Git repository         │  ← source of truth (one org, D7)
                         │  <projectKey>/prompts/<n>.yaml      │  working defs (edit-in-place on branches)
                         │  dist/.../<n>/<release>.yaml (signed)│ immutable releases (Publisher writes on merge)
                         │  manifests/<instance>.yaml          │  per-instance release pins (+ labels)
                         │  .langfuse/source-control.yaml      │  org binding marker + projectKey registry
                         └───▲──────────▲───────────────▲──────┘
   push/PR/merge + dist write │  read    │ read           │ read
   + manifest write (Publisher)│ (Sync)   │ (Sync)         │ (Sync)
   ┌────────────────────────┐ │  ┌────────┴─────────┐  ┌───┴──────────────────┐
   │  DEV  (READ_WRITE)      │─┘  │ STAGING (READ_ONLY)│  │  PROD (READ_ONLY)     │
   │  web + worker           │    │ web + worker       │  │  web + worker         │
   │  • Publisher (writer)   │    │ • Sync reader only │  │  • Sync reader only   │
   │  • Sync reader          │    │   (never writes)   │  │   (never writes)      │
   └─────────────────────────┘    └────────────────────┘  └───────────────────────┘
```

**Components**
- **Publisher** (authoring instance only): allocates release versions, writes+signs `dist/`, opens/observes PRs, writes manifests for promotion. Sole repo writer (D9).
- **Sync reader** (all instances): polls the tracked ref; on change, verifies + materializes pinned releases into the local DB. READ_ONLY instances run this and nothing that writes the repo.
- **Protected-write guard** (web + public API, every instance): blocks direct mutation of protected entities (§12.4).

**Data flow (happy path):** author edits a protected prompt on **dev** → *Create branch* → *Commit* → *Open PR* → reviewer merges in GitHub/GitLab → dev's **Publisher** allocates release `N`, writes signed `dist/.../N`, updates dev's manifest → dev's **Sync reader** materializes `N`. To promote: an operator uses the promotion editor (on dev/READ_WRITE) to edit `manifests/staging.yaml` → PR → merge → staging's **Sync reader** materializes `N`. Prod unchanged until separately promoted.

---

## 4. Domain & data model

All new tables are **org-scoped**. Each deployment has its own Postgres, hence its own config row pointing at the **same** repo.

### 4.1 `SourceControlConfig` (one per org, per deployment)
| Field | Type | Notes |
|---|---|---|
| `id`, `orgId` (unique) | | |
| `provider` | enum | v1: `GITHUB \| GITLAB` (others added when implemented — §19) |
| `repoUrl` | string | validated on save **and** every use (§16.5) |
| `defaultBranch` | string | e.g. `main` |
| `auth` | encrypted blob | PAT or GitHub App creds; encrypted via `packages/shared/src/encryption/encryption.ts`. **Never returned by `config.get`** (masked indicator only); decrypted only inside the worker at use time. |
| `signingSecret` | encrypted blob | HMAC key for `dist/` artifacts (§16.2); **same value across the org's instances**, set by the operator. |
| `instanceName` | string (read-only mirror) | **env-authoritative** (`LANGFUSE_SC_INSTANCE`); DB column is a cached mirror. Identifies `manifests/<instanceName>.yaml`. |
| `instanceMode` | enum (read-only mirror) | **env-authoritative** (`LANGFUSE_SC_INSTANCE_MODE`): `READ_WRITE \| READ_ONLY`. The `VERSION_CONTROL_LOCKED` analog (§12.3). |
| `projectMappings` | jsonb / join table | **`projectKey → local projectId` map** (D8). Source for resolving repo paths to local projects; unknown projectKeys are refused (§16.1). |
| `orgBindingMarker` | string | fingerprint provisioned at connect time; must match `.langfuse/source-control.yaml` before any sync (§16.1). |
| `connectionStatus` | enum | `OK \| AUTH_INVALID \| REPO_UNREACHABLE \| BINDING_MISMATCH` — surfaced in org settings (§13). |
| `syncEnabled` | bool | pause without losing config |
| `pollIntervalSeconds` | int | default 30 |

### 4.2 `ProtectedEntity`
| Field | Type | Notes |
|---|---|---|
| `id`, `projectId` (FK) | | |
| `sourceControlId` | string (UUID) **unique, stable across instances** | the cross-instance identity (D10); embedded in serialization; sync preserves it (never mints a new one) |
| `projectKey` | string **NOT NULL** | stable cross-instance path segment (§6.2) |
| `entityType` | enum | `PROMPT \| DATASET \| EVALUATOR \| EVAL_JOB` |
| `entityName` | string | |
| `status` | enum | `PROTECTING \| PROTECTED \| UNPROTECTING` (absence ⇒ unprotected). "Open change" is **derived** from `SourceControlChange`, not a stored status. |
| `repoPath` | string | working-file path |
| `latestReleasedVersion` | int? | **read-through cached mirror** of the repo's max release (§6.5); not the source of truth |
| `lastSyncedVersion` | int? | release version this instance currently materializes |
| `lastSyncedSha` | string? | last applied commit SHA |
| | | `@@unique([sourceControlId])` and `@@unique([projectId, entityType, entityName])` (name uniqueness within a type) |

### 4.3 `SourceControlChange` (in-app branch/PR tracking)
`id, orgId, branchName, status (OPEN|MERGED|CLOSED|CONFLICT), prUrl, prNumber, createdBy, baseSha, entities (jsonb: denormalized logical-id list, audit snapshot only), createdAt, mergedAt`.

### 4.4 `SourceControlDraft` (branch working copy)
Edits to a protected entity on a branch write **here**, not to the canonical entity tables (which only change via sync — §6.5):
`id, changeId (FK), projectKey, entityType, entityName, draftContent (jsonb, the serialized form), updatedAt`. On *Commit*, the draft is serialized to the branch; on merge it is discarded (canonical state arrives via sync).

### 4.5 `SourceControlSyncRun` (deployment history → §13)
`id, orgId, instanceName, fromSha, toSha, status (PENDING|SUCCESS|PARTIAL|FAILED), trigger (POLL|MANUAL|API|ROLLBACK), attempt, changedEntities (jsonb per-entity results), error (text?, sanitized — §16.6), startedAt, finishedAt`.

### 4.6 Entity-versioning model per type
- **Prompts:** keep full DB version rows (`Prompt.version`); SDK fetch-by-label depends on them. On a given instance, the DB sequence is **local** and decoupled from the release integer (§6.5).
- **Evaluators (`EvalTemplate`):** already has `version Int` + `@@unique([projectId, name, version])` (schema.prisma:996,1010). Downstream **retains all materialized version rows** (enables DB-native diff/rollback like prompts).
- **Datasets:** materialized via temporal `DatasetItem` rows (§5.5); no separate version table.
- **Eval-jobs (`JobConfiguration`):** has **no** `version` field and **no** name-uniqueness (schema.prisma:1046). Materialized **current-only** (the single live config is overwritten by logical id); historical release snapshots live only in `dist/`. v1 adds `@@unique([projectId, jobType, scoreName])`-style logical identity via the adapter rather than a schema `version` column. Eval-jobs are sequenced **last** in v1 (§19) because of cross-instance reference resolution (§5.4).

### 4.7 RBAC scopes (`web/src/features/rbac/constants/projectAccessRights.ts`)
- `sourceControl:CUD` — **org-level**: connect/disconnect repo, project mappings (admin/owner). Does **not** set `instanceMode` (env-authoritative, §12.3).
- `sourceControl:protect` — protect/unprotect, branch/commit/open-PR, manifest/promote/rollback.
- Editing a protected entity on a branch reuses the entity's existing scope (e.g. `prompts:CUD`).
- No in-app `approve` scope (approval is in the SCM).
- `promptProtectedLabels:CUD` is **permanent** for projects that never enable source control (§18.1) — not deprecated.

---

## 5. Serialization (the "Toolscript" role)

### 5.1 Principles & the data-export reality
- **Canonical, default-omitting, deterministically-ordered** YAML (keys sorted, defaults omitted, stable formatting) so diffs are minimal and readable.
- **Bodies extracted** to sibling files for readable diffs (prompt text, eval template text, dataset items).
- **No per-instance cuids** in serialized output — cross-references use the stable `sourceControlId` UUID (§5.4, §6.2), identical on every instance. (The manifest pin is the **release version** integer, §6.5.)
- **Secrets are never serialized**, but the honest framing is broader: **protecting an entity exports tenant content to an external Git repo, immutably (`dist/` history).** This is surfaced as a **consented data-export at protect time**, not a silent mirror. See §16.3–16.4 for the leak surface (`DatasetItem.input/expectedOutput/metadata`, `JobConfiguration.filter`, prompt/eval bodies) and controls (metadata-only default for dataset items, pre-commit secret scan, region gating).

### 5.2 File layout
```
<projectKey>/
  prompts/<url-enc-name>-<uuid8>.yaml          # type, config, label intent, metadata, sourceControlId
  prompts/<url-enc-name>-<uuid8>.prompt.txt | .chat.yaml   # extracted body
  datasets/<url-enc-name>-<uuid8>.yaml + .items.jsonl      # metadata + items (ordered by stable key — §5.5)
  evaluators/<url-enc-name>-<uuid8>.yaml + .eval.txt       # EvalTemplate + body
  eval-jobs/<url-enc-name>-<uuid8>.yaml        # JobConfiguration (refs by sourceControlId — §5.4)
dist/<projectKey>/<type>/<uuid8>/<release>.<ext...>   # immutable, signed releases (keyed by sourceControlId)
manifests/<instanceName>.yaml
.langfuse/source-control.yaml    # schemaVersion, orgBindingMarker, projects registry
.gitattributes                   # positional/generated files marked linguist-generated; bootstrapped on first protect
README.md                        # bootstrapped on first protect
```

### 5.3 Per-entity adapter interface
```
interface EntitySourceAdapter<T> {
  entityType: EntityType
  listProtectable(projectId): LogicalId[]
  serialize(entity): SerializedFiles            // default-omitting; refs → target sourceControlId (§5.4)
  deserialize(files): EntityDraft               // validate with Zod; refs resolved by sourceControlId (§5.4)
  applyToDb(draft, ctx): ApplyResult            // idempotent upsert keyed on sourceControlId; assigns LOCAL version
  listReleases(logicalId): int[]                // reads dist/ tree (§6.1)
  readRelease(logicalId, release): SerializedFiles
  diff(a, b): StructuredDiff                     // §11
}
```
v1 implements `prompt`, `dataset`, `evaluator`, `eval-job`. `applyToDb` **must be idempotent** and keyed on `sourceControlId` (never local cuid).

### 5.4 Cross-instance reference resolution (by stable UUID)
References between entities serialize as the target's **`sourceControlId` UUID** (Retool-faithful — a query references its resource by UUID), never a local cuid or a name. Because `sourceControlId` is identical on every instance (sync preserves it), references resolve without a name-rewriting graph:
- `JobConfiguration.evalTemplateId` → the evaluator's `sourceControlId`; `filter`/`targetObject` dataset refs → the dataset's `sourceControlId`.
- Prompt/evaluator **model connections** → a **logical connection key** (provider + stable connection **name**), never the `LlmApiKeys` cuid or secret (connections are not source-controlled in v1).
- On `applyToDb`, resolve each referenced `sourceControlId` to the local row. **Unresolved reference ⇒ fail that entity's apply** (no silent fallback). For a missing LLM connection, materialize **blocked** reusing `EvaluatorBlockReason.LLM_CONNECTION_MISSING` + a `SyncRun` warning.
- Consequence: an eval-job depends on its evaluator + dataset already being present at the pinned versions; this interacts with the no-atomic-promotion non-goal (§9.4) — surfaced as a dependency warning at promote time.

### 5.5 Dataset item identity & temporal versioning
`DatasetItem` has a cuid `id`, composite PK `[id, projectId, validFrom]`, and temporal cols `validFrom/validTo/isDeleted` (schema.prisma:680). Therefore:
- Define a **stable logical item key** (a user-supplied stable key if present, else a content hash of `input/expectedOutput/metadata`); **order `items.jsonl` by this key** so diffs are deterministic across instances (ordering by cuid would create spurious diffs).
- `applyToDb` for datasets: upsert-in-place by logical item key, creating a **new temporal version** (`validFrom`) rather than delete+add, preserving `DatasetItem.id` so `DatasetRunItems` references survive; repo-removed items are marked `isDeleted = true` (soft delete), never hard-deleted.

---

## 6. Git integration

### 6.1 Providers, auth, operations
- v1: **GitHub + GitLab**; both behind a provider interface; others added when implemented.
- Auth: **fine-grained / single-repo-scoped PAT** (ship first) and **GitHub App** (org-grade). Encrypted at rest; never logged; never returned by `config.get`.
- Operation set (transport details — `isomorphic-git` vs provider SDK — are an implementation-plan choice): fetch/read-tree-at-ref, create branch, commit files, push, **open PR**, read PR/merge status, **list releases** (read `dist/` tree for a logical id), **read release snapshot**. Every outbound call is SSRF-validated (§16.5).

### 6.2 Identity & path mapping (stable UUID)
- Each protected entity carries a **`sourceControlId` UUID** (D10), assigned at first protect and **identical across instances** — sync creates/updates the local `ProtectedEntity` with the *same* `sourceControlId` from the repo (never a fresh one). It is the cross-instance identity and the key for cross-references (§5.4) and `dist/` paths.
- `projectKey` is a **stable, org-unique slug**, identical across instances for "the same" project, recorded in `.langfuse/source-control.yaml` and bound to a local project via `SourceControlConfig.projectMappings` (D8). **`Project` gains a `projectKey` column** (none today).
- Repo paths use `<projectKey>/<type>/<url-encoded-name>-<uuid8>…` (human-readable name + UUID prefix, Retool-style). **Renames are allowed** — the path moves but identity (`sourceControlId`) is unchanged, so references and history survive (replaces the prior rename-lock).
- Never serialize per-instance cuids.

### 6.3 Branch model
- **Single tracked branch** (`main`); no long-lived per-instance branches (D3 uses manifests). Short-lived feature branches per change, created/owned in-app, auto-cleaned after merge.

### 6.4 Merge = release (intentional simplification of Retool)
Working files are edited in place on feature branches (readable PR diffs). **On observing its own merged PR, the authoring instance's Publisher** (D9): allocates the next **release version** (§6.5), writes the signed `dist/.../<release>` snapshot, and updates the authoring instance's manifest. No separate "create release" ceremony. (Documented divergence from Retool; revisit if teams want to batch commits per release.) READ_ONLY instances never perform this step. On the **first protect** in a fresh repo, the Publisher also bootstraps `.gitattributes` (marking positional/generated files `linguist-generated` so PR diffs collapse them), `README.md`, and `.langfuse/source-control.yaml` — mirroring Retool's repo scaffolding (§1.4).

### 6.4.1 First-protect onboarding (three cases) — *Phase-1 implemented & live-validated*
A user connects a repo (often **empty**) and hands it to Langfuse. The first protect must onboard it. The Publisher branches on repo state (detected via `getHeadShaOrNull(defaultBranch)`, which returns `null` when the default-branch ref is absent):

1. **Empty repo (no default-branch ref).** Initialize the default branch with **bootstrap scaffolding only** (`.gitattributes`, `README.md`, `.langfuse/source-control.yaml`), then run the normal branch → commit → PR for the prompt off that new base. This preserves the invariant that *every entity change is a reviewable PR* (the scaffolding init is the one exception — there is no base to PR against yet).
2. **Non-empty repo, first protect for the org** (no prior `ProtectedEntity`). The default branch exists, so no init; the bootstrap files are included **in the feature/PR commit** alongside the prompt.
3. **Non-empty repo, subsequent protect.** Feature/PR commit carries the prompt files only.

> **GitHub API constraint (learned via live validation):** the Git Data API (blobs/trees/commits) returns **`409 "Git Repository is empty"`** on a repo with zero commits — you **cannot** create the first commit through it. The empty-repo initialization (case 1) therefore uses the **Contents API** (`PUT /repos/{owner}/{repo}/contents/{path}`), which creates the initial commit and the default branch; all later commits use the Git Data API. The whole protect → PR → merge → sync → idempotent-resync loop has been validated end-to-end against a real GitHub repo for both the empty and non-empty paths.

### 6.5 Released-version identity (canonical)
**One integer governs everything cross-instance.** The repo is the sole authority:
- **`release version` = `max(dist/<projectKey>/<type>/<name>/*) + 1`**, allocated **transactionally by the Publisher** at merge time. Because only one instance publishes (D9), there is no cross-instance race.
- The **manifest `version` field is always the release version** — never a per-instance DB version.
- `ProtectedEntity.latestReleasedVersion` is a **read-through cached mirror** of the repo max, not the source of truth.
- **Branch authoring does not advance the release counter:** edits live in `SourceControlDraft`/the Git branch; canonical state is produced only by merge → publish → sync.
- **Per-instance DB sequences are decoupled:** when the Sync reader materializes release `N`, it assigns the entity's **local** `Prompt.version` / `EvalTemplate.version` (which may differ numerically across instances). The mapping `release N ↔ local version` is recorded on `ProtectedEntity`/sync results. Datasets materialize temporally (§5.5); eval-jobs materialize current-only (§4.6).

---

## 7. Protection model & state machine

```
            Protect (branch + initial commit + PR)
 UNPROTECTED ───────────────────────────────► PROTECTING ──merge──► PROTECTED
     ▲                                                                  │
     │  Unprotect (branch removing files + PR)                          │ edit → branch+PR (open change,
     └──── merge ◄──── UNPROTECTING ◄──────────────────────────────────┘  derived from SourceControlChange)
```
- **Protected ⇒ direct DB writes blocked** (§12.4). Reads and runtime fetch-by-label unaffected. **Label moves on protected prompts are also blocked** locally — the manifest is the sole label writer (§9.3).
- **Unprotected entities are unchanged** — zero behavior change unless a project opts in.
- Protection is per entity; sub-entity granularity (Retool's workflow triggers) is a noted future option.
- States `PROTECTING`/`PROTECTED`/`UNPROTECTING` are stored; "open change" is derived from `SourceControlChange` rows.

---

## 8. Authoring workflows (in-app)

1. **Protect**: entity `…` → *Protect*. Publisher serializes current state (with the §16.4 export consent + secret scan), creates branch + commit + PR. UI: "Protecting (PR open)" → merge → "Protected".
2. **Edit a protected entity**: *Create branch* → edit in the normal editor (writing to `SourceControlDraft`, not canonical tables) → *Commit* (message reuses/extends `Prompt.commitMessage`; generalized per adapter) → *Open PR* → reviewer merges in SCM → Publisher publishes → Sync materializes.
3. **Multi-entity branch**: one branch may carry commits for several entities (one entity per commit), enabling dependent changes in one PR.
4. **Unprotect**: *Remove protection* → branch removing files → PR → merge. Does **not** delete data downstream where the manifest still pins it (§10.3).

UI control map: §15.

---

## 9. Promotion & manifests

### 9.1 Manifest schema (`manifests/<instanceName>.yaml`)
```yaml
instance: prod
entities:
  - { type: prompt,    project: my-app, name: summarizer, version: 5, labels: [production] }
  - { type: dataset,   project: my-app, name: golden-set, version: 3 }
  - { type: evaluator, project: my-app, name: toxicity,   version: 2 }
  - { type: eval-job,  project: my-app, name: nightly-tox, version: 4 }
```
`version` is the **release version** (§6.5). A manifest carries a `baseEtag` for staleness detection (§9.6).

### 9.2 Promote flow (selective)
The **promotion editor** runs on a READ_WRITE instance only (§14.2): a table of logical ids × pinned release version with a per-row version picker (versions enumerated via `listReleases`, §6.1). Operator changes rows → Publisher writes the target manifest to a branch → PR → merge → the **target** instance's Sync reader materializes only the changed entities; others stay pinned (selective/partial promotion, D3).

### 9.3 Label ownership (prompts) — single writer
For a manifest-controlled prompt, **the manifest is the sole writer of that prompt's protected labels on that instance.** On sync, the Sync reader performs an **authoritative reassignment** (removes the label from its prior holder, sets it on the pinned version), **bypassing `PromptProtectedLabels` by design**. Local label moves on protected prompts are **blocked** (§7). There is no "last-write-wins" for protected entities. If a synced label move changes a `PromptDependency` target (`childLabel`/`childVersion`), the affected dependents are re-evaluated and an audit event is emitted.

### 9.4 Dependencies (warn, don't enforce — matches Retool)
At promote/PR time, surface dependencies (`PromptDependency` children; an eval-job's evaluator/dataset/connection refs, §5.4). **Warn** if a dependency is unprotected, unmapped, or pinned to a missing release. **No** atomic multi-entity promotion in v1.

### 9.5 Rollback
One-click **Rollback** = Publisher writes a manifest change pinning the previous release → PR → merge → sync, recorded with `SyncRun.trigger = ROLLBACK` and a distinct `.rollback` audit event. Explicit pinning avoids Retool's "unpublish restores latest" footgun.

### 9.6 Manifest concurrency
Promotion PRs carry the manifest's `baseEtag`/base SHA; a promotion opened off a **stale** manifest is rejected at open time, forcing a refresh (prevents lost promotions).

---

## 10. Sync engine

A **BullMQ queue** (`SourceControlSyncQueue`, contract in `packages/shared/src/server/queues.ts`; consumer in `worker/`). One **repeatable poll job per deployment** (job id `sync:<orgId>`, so a deployment never fans out across orgs) at `pollIntervalSeconds`; plus on-demand (manual/API). Public sync trigger and the poll loop **share one per-org lock** so triggers coalesce.

### 10.1 Bootstrap / first sync
On `config.upsert`: operators **map each repo `projectKey` to a local `Project` id** (persisted in `projectMappings`, D8) and the **org binding marker** is verified (§16.1). First run is a **full reconcile**: create `ProtectedEntity` rows from *this instance's* manifest, then materialize. A manifest `projectKey` with **no local mapping ⇒ the `SyncRun` fails** with a typed error (no auto-create, D8).

### 10.2 Apply algorithm & reconciliation
Per changed logical id pinned by this manifest:
1. `listReleases`/`readRelease` the pinned snapshot from `dist/`; **verify HMAC signature** (§16.2); **safe-parse + Zod-validate** (§16.2); reject on failure.
2. `deserialize` (resolve refs by `sourceControlId`, §5.4) → `applyToDb` (idempotent upsert by `sourceControlId`; assign local version, §6.5) in its own DB transaction.
3. Update `ProtectedEntity.lastSyncedVersion`/`lastSyncedSha`; record per-entity result.

**Reconciliation matrix** over {exists local / not} × {in manifest / not} × {content matches / diverges}: on first protect-sync where a same-named local entity diverges, **repo wins**, but the pre-existing local definition is captured in the `SyncRun`/`AuditLog` for recoverability. Materialize is an idempotent upsert keyed on `sourceControlId`, never on local cuid.

### 10.3 Deletion & cross-instance unprotect
- Repo-side deletion is a **tombstone** (entry removed from `dist`/manifest).
- Dropping a manifest entry **does not delete user data** by default: keep the last materialized version and flip `ProtectedEntity` to removed/unprotected.
- **Unprotect on the authoring instance does not delete** downstream where the manifest still pins the entity.
- **Local deletion of a PROTECTED entity is blocked** (added to §17 alongside the direct-edit block) — Retool's "unprotect before delete" rule.

### 10.4 Reliability & observability
- Per-entity **retry with backoff + max-attempts**; a poison (un-deserializable/failed-signature) entry stops re-failing forever by moving to a **quarantined** state after max attempts, alertable rather than silently looping.
- **`connectionStatus`** on `SourceControlConfig` (`AUTH_INVALID`/`REPO_UNREACHABLE`/`BINDING_MISMATCH`) surfaced in org settings, mirroring the `EvaluatorBlockReason` actionable-error pattern.
- **Force-push / unreachable-SHA detection** ⇒ fall back to **"Deploy latest"** full re-materialize (§17.2).
- At least one **metric**: sync lag / age of last-successful SHA; an alertable signal on `FAILED` runs.
- **Prompt cache invalidation** reuses `PromptService` in `packages/shared` (importable by the worker — verified), preserving the dependency direction (`worker → shared`).

---

## 11. Diffing (first-class)

Generalize the existing prompt compare view into an **entity-agnostic diff** (unified/split) rendered against the default-omitting serialization, backed by `EntitySourceAdapter.diff`. Two versions are enumerated via `listReleases`/`readRelease` (§6.1) so non-prompt entities (datasets, eval-jobs) have a defined version source even when materialized current-only. PR diffs in the SCM provider get the same readable serialization. Diffing works on plain DB versions too (standalone value).

---

## 12. RBAC, configuration & read-only instances

### 12.1 Configuration (org-wide, D5)
One `SourceControlConfig` **per org per deployment**; configured by `sourceControl:CUD` holders. Projects namespaced by `projectKey` under the one repo.

### 12.2 Scopes
`sourceControl:CUD` (org): connect/disconnect, project mappings, pause sync. `sourceControl:protect` (project): protect/unprotect, branch/commit/PR, promote/rollback. Entity edits reuse existing `*:CUD`.

### 12.3 Read-only instances (`instanceMode = READ_ONLY`)
The `VERSION_CONTROL_LOCKED` analog, **env-authoritative** (`LANGFUSE_SC_INSTANCE_MODE`; DB column is a read-only mirror, display-only in §15). A READ_ONLY instance: never writes the repo (no Publisher), only runs the Sync reader; protected entities cannot be created/edited/protected; admins may still delete **unprotected** entities (Retool carve-out).

### 12.4 Protected-write enforcement (new)
A shared helper `ProtectedEntityService.assertEditable(logicalId, instanceMode)` is called at the top of each protected entity's **create/update/delete** tRPC procedure **and** public-API handler, throwing a typed `SourceControlProtectedError` carrying a "create a branch" affordance. Worked example: `promptRouter` create/update/delete. Routers that must adopt it: prompts, datasets, dataset-items, evaluators (`EvalTemplate`), eval-jobs (`JobConfiguration`), plus the prompt-label mutation path. **`applyToDb` (sync) bypasses this guard by design** (the repo is the authority).

> **Phase-1 precision (learned via runtime validation):** "create/update/delete" is not literally three procedures — the guard must be enforced at **every mutating entry point**, including ones that don't route through the shared action functions. For prompts the full set is `create`, `delete`, `deleteVersion`, `setLabels`, `updateTags`, and `duplicate*` (and the public REST handlers). A first cut that guarded only the `createPrompt`/`updatePrompts`/`deletePrompt` action files left the **inlined** tRPC router mutations (`deleteVersion`, `setLabels`, `updateTags`, `delete`, `duplicate`) unguarded — so a protected prompt was still mutable via the existing prompt UI. This is now closed for prompts and runtime-tested; **datasets/evaluators/eval-jobs must audit their router surfaces the same way** when they adopt the guard. Known remaining gap: `duplicateFolder` (target names computed inside the action) is not yet guarded — guard the computed target names there as a follow-up.

---

## 13. Audit & observability

- Semantic events to `AuditLog` (schema.prisma:961): `sourceControl.{protect,unprotect,commit,pr_opened,merged,promote,rollback,sync}` with from/to SHA + entity list, **payloads sanitized** (§16.6).
- **Deployment history** view (per project / per instance): `SourceControlSyncRun` rows — SHA, trigger, timing, per-entity success/failure, rollback link (rollback derived via `SyncRun.trigger = ROLLBACK` joined to `.rollback` audit events). OSS-core.
- Adding **resourceType/action filtering** to the audit UI is tracked as its **own §19 deliverable** (it is a pre-existing gap, not free here).

> Note: per-entity `SUCCESS/PARTIAL/FAILED` granularity is *richer than what Retool documents* (Retool's per-element failure granularity is undocumented, not confirmed binary) — phrased as a design choice, not a proven Retool limitation.

---

## 14. API surface

### 14.1 tRPC (`web/src/features/source-control/server/`)
`config.{get(mask auth),upsert,test,disconnect}`, `entity.{protect,unprotect,status}`, `branch.{create,list,commit,openPr,status}`, `manifest.{get,promote,rollback}`, `diff.versions` (via `listReleases`), `deployments.{list,deployLatest}`.

### 14.2 Public REST (Fern-defined; contract changes regenerate Fern per repo `CLAUDE.md`)
- `POST /api/public/source-control/sync` — trigger this deployment's sync (idempotent; shares the per-org lock). Allowed on any instance (read action).
- `GET /api/public/source-control/deployments` — status/history.
- `POST /api/public/source-control/manifests/{instance}/promote` — **repo-mutating**: gated by `sourceControl:protect`; **only permitted on a READ_WRITE instance** (READ_ONLY instances may not author promotes — promotion is centralized on the authoring instance); `{instance}` is the manifest target and may differ from the serving deployment.
- v1 is **poll + manual/CI trigger only**; no inbound webhook receiver (deferred — if added later, it requires signature verification + replay protection + SSRF review). Each public endpoint ships with explicit request/response/error schemas to guide Fern.

---

## 15. UI surfaces (control map)

| Surface | Controls |
|---|---|
| **Org settings → Source Control** | Connect repo (provider/url/auth/signingSecret/test), project mappings, **instance name + mode (display-only, env-authoritative)**, poll interval, pause sync, **connectionStatus** banner |
| **Entity page** (prompt/dataset/evaluator/eval-job) | Protect / Remove protection; branch indicator + **"branch behind main"** state (§17.3); Create branch; Commit; Open PR; version dropdown; **Compare** (diff); protection badge; data-export consent at protect (§16.4) |
| **Project → Source Control / Deployments** | Per-instance **manifest/promotion editor** (READ_WRITE only); **deployment history**; Deploy latest; rollback |
| **PR review** | In the SCM provider (out of app), reading the serialized diff |

Frontend follows `web/**` conventions; promotion editor / large-table work consults the frontend-architecture skill; the flow gets a browser review (seeded via the seed CLI) before signoff.

---

## 16. Security

### 16.1 Tenant isolation — org↔repo binding (D7/D8)
1. `.langfuse/source-control.yaml` carries a per-org **binding marker** (orgId fingerprint / signed token provisioned at connect time); **sync refuses any repo whose marker ≠ the connecting org's** (`connectionStatus = BINDING_MISMATCH`). Closes the "two orgs → same repoUrl → cross-org writes" path (schema allows distinct orgs with the same `repoUrl`; the marker, not the URL, is the gate).
2. **One repo per org is a locked v1 constraint** (D7); a startup guard warns if another active config shares `repoUrl` under a different org.
3. On apply, a `projectKey` resolves **only** against a project explicitly in `projectMappings`; unknown projectKeys are refused (**no name-match fallthrough**, D8).
4. Negative test: a repo containing `projectKey X` must never write into a different org's project named `X`.

### 16.2 Integrity & safe parsing (the repo is a trust boundary)
- The Publisher **HMAC-signs** each `dist/` snapshot with `signingSecret`; the Sync reader **verifies before `applyToDb`** and refuses unsigned/hand-crafted entries. (Defense-in-depth above SCM branch protection — a user with raw repo write but no Langfuse access cannot inject config.)
- **Safe YAML loader** with anchor/alias limits; reject `__proto__`/`constructor` keys; hard size/line caps on `items.jsonl` enforced at parse time (alias-bomb / prototype-pollution / memory-DoS).
- Every deserialized entity is **Zod-validated, fail-closed**.

### 16.3 The leak surface (verified field shapes)
`DatasetItem.input/expectedOutput/metadata` (`Json`), `JobConfiguration.filter` (`Json`) and `variableMapping`, and prompt/eval **bodies + configs** routinely carry PII / secrets / internal hostnames — and would be committed to a BYO repo, immutable in `dist/` history. A field-type "no secret column" guard is insufficient.

### 16.4 Data-export controls
- Reframe protection as a **consented data export** (UI consent at protect time, §15).
- **Datasets default to schema/metadata-only**; item-body export is **opt-in per dataset**.
- **Pre-commit secret scan** (entropy + patterns) over bodies/configs/`filter` values that **blocks on hit** (must be pre-commit — `dist/` is immutable).
- **Region gating**: disable item-body and filter-value export on HIPAA/EU-restricted deployments.

### 16.5 SSRF across the full transport (not just save-time)
The transport is multiple redirect-following outbound surfaces (bare fetch + provider REST: read-tree/open-PR/merge-status) on a 30s loop. Add `validateGitRepoUrl` (`packages/shared/src/server/outbound-url/`) invoked at: (1) `config.upsert` **and** `config.test`; (2) **every** worker fetch/clone/REST call (DNS can move between polls — defeats save-time-only checks); (3) **redirect time**, stripping `Authorization` on cross-origin hops. Restrict schemes to **https** on Cloud (forbid `git://`/`file://`/`http://`; `ssh://` handled separately). Define the env allowlist trio (`LANGFUSE_SC_REPO_WHITELISTED_HOST/IPS/IP_SEGMENTS`) and add to `.env*.example`. **Rate-limit `config.test`** (it is a probing oracle). Negative tests: loopback, `169.254.169.254`, RFC1918 literal, DNS-rebinding host, `user:pass@host`, `http://` on Cloud. (Per the `security-review` skill.)

### 16.6 Credential read-path & log sanitization
- `config.get` **hard-omits `auth`/`signingSecret`** (masked indicator only); decryption happens only inside the worker at use time.
- A **sanitizer** strips `Authorization`/token query params / credential-bearing URLs from `SyncRun.error` and audit payloads; test asserts a provider `401` never persists the token.
- Require a **fine-grained / single-repo-scoped PAT** or GitHub App installation; document the stored-credential blast radius.

---

## 17. Edge cases & constraints

### 17.1 Identity & deletion locks
Identity is the stable `sourceControlId` UUID (D10), so **renames are allowed** — the repo path moves but identity and history survive (Retool rename-locks; we don't need to, because we key on the UUID not the name). **Deleting a PROTECTED entity is still blocked** without unprotecting (§10.3), and direct edits are blocked (§12.4). Enforced in the entity routers + §12.4 guard.

### 17.2 Merge strategy & history rewrites
Change detection via **head-SHA delta is robust to squash vs merge-commit** (any new head re-reads the tree at ref; we never diff commit ranges). **Force-push / history rewrite still breaks SHA tracking** — guardrails: require non-force-push branch protection on the tracked branch; detect an unreachable tracked SHA and fall back to **"Deploy latest"** full re-materialize; document a re-import recovery path. (We intentionally avoid Retool's deeper linear-history fragility because Git history is *not* our version store — `dist/` releases are.)

### 17.3 Branch staleness (catch-up dropped)
`SourceControlChange.baseSha` records the branch base; the UI surfaces a **"branch behind main"** state (§15). In v1 the author **manually re-bases** the working copy before re-opening the PR — Retool's automatic cherry-pick catch-up is **explicitly dropped** (extra machinery; revisit later).

### 17.4 Concurrency, scale, connectivity
Immutable releases + single-writer labels keep conflicts rare; two branches editing one entity → second PR conflicts in the SCM (resolved there; `status = CONFLICT`). `items.jsonl` size is capped per dataset for v1; very large datasets may stay unprotected. A disconnected instance keeps serving its last materialized state; `SyncRun` records the failure.

---

## 18. Migration & backward compatibility

### 18.1 Protected-labels reconciliation (D4)
`PromptProtectedLabels` + `promptProtectedLabels:CUD` (today EE-gated) become a special case of the protection model and move to **OSS-core**. **End-state:** for projects that **never** enable source control, `promptProtectedLabels:CUD` + `checkHasProtectedLabels.ts` remain **permanently** (not deprecated). Enabling source control on a project does **not** auto-convert existing `PromptProtectedLabels` to `ProtectedEntity` rows — it is a **manual, explicit transition** (documented). No behavior change for projects that don't enable SC.

### 18.2 Existing entities & schema
Entities are untouched until explicitly protected. New Prisma tables/enums + `Project.projectKey` + `JobConfiguration` logical-identity handling via migration; ClickHouse untouched. Run `pnpm run db:generate` + targeted web/worker regressions per repo verification rules.

---

## 19. Phasing (within v1)

1. **Foundation:** `SourceControlConfig` (+ binding, mappings, masked auth), `Project.projectKey`, serialization + adapter for **prompts**, GitHub PAT provider, SSRF wrapper, protect/branch/commit/PR (+ `SourceControlDraft`), Publisher, single-instance Sync reader (no manifests → instance tracks head), §12.4 guard.
2. **Versioning & integrity:** §6.5 release-version identity, HMAC signing + safe-parse, deployment history (`SyncRun`), reliability/observability (§10.4).
3. **Manifests & promotion:** per-instance manifests, promotion editor (READ_WRITE only), selective promotion, rollback, READ_ONLY mode, label single-writer (§9.3).
4. **Datasets + evaluators:** adapters + materialization (temporal items §5.5; `EvalTemplate` versions), reconciliation matrix, deletion lifecycle.
5. **Eval-jobs (last):** reference resolution by `sourceControlId` (§5.4) + current-only materialization + blocked-state handling.
6. **Diff & polish:** generic diff UI, GitLab provider, GitHub App auth, public API + Fern, data-export consent + region gating, audit-UI filtering (separate deliverable).

---

## 20. Residual open questions (non-blocking)

1. Git transport library (API-only vs server-side fetch) — implementation-plan choice; spec fixes only the operation set.
2. Webhook-based sync (lower latency) — deferred to a fast-follow with its own security model (§14.2).
3. Item-level dataset diff rendering/perf at scale (§5.5).
4. `signingSecret` rotation procedure across instances.
5. Cross-org repo sharing — out of scope (D7).
6. Whether eval-jobs warrant a real `version` schema column vs. current-only (§4.6) once usage is observed.

---

## 21. Testing strategy

- **Serialization** round-trip + determinism (stable ordering, esp. dataset items §5.5) + reference-resolution (§5.4) tests.
- **Security:** SSRF negative tests (§16.5); cross-org binding negative test (§16.1); signature-verify + safe-parse (alias bomb, `__proto__`, oversized `items.jsonl`) tests; credential-omission + log-sanitization tests (§16.6); secret-scan blocks (§16.4).
- **Sync:** release-version allocation (§6.5), prompt version+label materialization, dataset temporal upsert, eval-job reference resolution + blocked state, reconciliation matrix, retry/quarantine, bootstrap unmapped-projectKey failure.
- **Protection:** §12.4 guard rejects direct mutation across all listed routers; unprotected unaffected; delete-of-protected lock + renames-allowed (§17.1).
- **Promotion/rollback:** selective promotion leaves others untouched; stale-manifest rejection (§9.6); rollback pins prior release + `ROLLBACK` trigger.
- **RBAC:** scope gating incl. READ_ONLY may not author promotes.
- **Public API** server tests + Fern regeneration.
- **Frontend browser review** of protect → branch → PR → promote → diff, seeded via the seed CLI.

---

## Appendix A — Retool → Langfuse mapping (condensed)
Full 22-row mapping in the research doc Part C. Key adaptations: Git substrate kept; **manifests kept** (selective promotion); **integer release versions, repo-authoritative** (no semver; decoupled from per-instance DB sequences); **merge = release** (collapsed, single Publisher); **approval delegated to SCM**; **content export is consented, signed, and SSRF/secret-guarded**; per-entity **adapters** replace Toolscript with default-omitting YAML + extracted bodies + UUID-based reference resolution.

## Appendix B — Glossary
Instance, logical id, **release version**, manifest, release artifact, **Publisher**, **Sync reader**, working file, draft, protected entity — defined in §2 and inline.
