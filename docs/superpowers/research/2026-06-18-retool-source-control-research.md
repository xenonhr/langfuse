# Retool Source Control → Langfuse: Research & Reverse-Engineering Findings

**Date:** 2026-06-18
**Status:** Research complete; design not yet started (input to brainstorming/spec)
**Author:** Generated via a 24-agent research workflow (parallel doc-reading of Retool's public docs + parallel exploration of the Langfuse monorepo), followed by an adversarial completeness/accuracy critique pass and a correcting refinement pass.

## Purpose

Faithfully reverse-engineer how **Retool** implements source control, entity protection, multi-instance development, releases/promotion, version history, and diffing — then map that model onto **Langfuse's** domain (prompts and other entities) as the factual basis for an OSS feature design. This document is deliverables #1 (reverse-engineering) and #2 (Langfuse mapping). The design spec and implementation plan are produced separately.

## How to read this document

- **Part A** is the reverse-engineered Retool model. It is reconstructed from Retool's public docs with inline source URLs per claim. Where a claim could not be verified it is explicitly flagged `[INFERRED]` or `[UNVERIFIED]`. Retool's docs are internally inconsistent in a few places (e.g. `.rsx` vs `.tsx`); these are flagged rather than silently resolved.
- **Part B** is the current state of the relevant Langfuse entities, with file/line references confirmed directly against the repo at the time of writing.
- **Part C** is a concept-by-concept mapping (Retool → closest Langfuse equivalent → gap → adaptation note).
- **Part D** lists the open design questions that the mapping surfaces — the decisions a designer must make to adapt this to Langfuse OSS.

## Confidence & known caveats (from the adversarial critique pass)

The critique pass corrected several first-draft errors (now fixed in Part A) and flagged residual items to treat with care:

- **Retool Source Control is Enterprise-licensed in its entirety.** Any "OSS equivalent" is therefore a net-new capability, not a port.
- **Atomic cross-entity promotion is NOT a documented Retool feature.** Retool's release manifest pins each entity (UUID → version) independently; at PR time it only *warns* about unprotected dependencies — it does not enforce or atomically promote them. So "atomic multi-entity promotion" would be a genuinely new capability for Langfuse, not something to copy.
- **Retool has no internal approval/reviewer role.** Approval is delegated entirely to the external SCM provider's PR/branch-protection rules. (This is well-corroborated but the precise "no internal gate" wording is partly inferred.)
- **Merge-strategy compatibility (squash vs. merge-commit vs. rebase-merge) with Retool's linear-history + SHA tracking is undocumented** — an open question Retool itself leaves unresolved, and one any "Git-mirror" adaptation inherits.
- A few numeric/version details remain `[UNVERIFIED]` and are flagged inline (e.g. CPU/RAM sizing; default poll interval).

---

# Part A — Reverse-Engineered Retool Model

# Retool Source Control & Multi-Instance Development — Reverse-Engineered Model

> Comprehensive, self-contained model of Retool's branch-based version control, multi-instance development, releases/promotion, diffing, version history, and entity protection. Inline source URLs are provided per claim. Reconstructed from public docs; internal manifest/serialization schemas are partly undocumented (see Open Design Questions). Where a claim could not be verified, it is explicitly flagged as **[INFERRED]** or **[UNVERIFIED]**.

## 0. TL;DR Mental Model

Retool Source Control is an **Enterprise-licensed, Git-backed version-control layer** ([source-control overview](https://docs.retool.com/source-control/)). The remote Git repo (conventionally `retool_source`) becomes the source of truth for "protected" entities (apps, workflows, resources, queries, themes, agents). Once protected, an entity can no longer be edited directly on `main`; all changes flow through **feature branches → commits → pull requests reviewed in the external SCM provider → merge → automatic deploy**. The PR review happens entirely in the SCM provider (GitHub/GitLab/etc.), and reviewers read **human-readable Toolscript diffs** of the changes.

For multiple environments (dev/staging/prod), one repo connects to **multiple Retool instances**. Promotion between instances is **not** the same mechanism as the branch/PR flow: it is done by **editing per-instance release manifests** that pin each app/workflow UUID to a specific immutable **release version** (semver). Editing a manifest produces another PR; merging it makes the target instance publish the pinned versions. This decoupling means "what is in source control" (entity definitions) and "what version each instance runs" (manifests) are two separate concerns.

## 1. Core Concepts

| Concept | Definition | Source |
|---|---|---|
| **Protected entity** | An app/workflow/resource/query/theme/agent checked into the remote SCM repo. Once protected it can only be edited via branches; direct edits to `main` are blocked. | [protect/apps](https://docs.retool.com/source-control/guides/protect/apps) |
| **Branch-based workflow** | All changes are isolated on feature branches; `main` is always stable and deployed to the live instance. All branches originate from `main`. | [overview](https://docs.retool.com/source-control), [manage-branches](https://docs.retool.com/source-control/guides/manage-branches) |
| **Toolscript** | A JSX-style/XML-like markup language that serializes protected apps/queries; human-reviewable in PR diffs. Uses the `.rsx` (Retool Scripting XML) extension. Toolscript omits default values to produce more readable diffs and is functionally equivalent to the deprecated YAML format. | [toolscript](https://docs.retool.com/source-control/concepts/toolscript) |
| **Catch-up commit** | Auto-generated commit that re-applies `main` changes onto an open feature branch. Implemented via `git cherry-pick` (Retool explicitly does **not** rebase). Can be disabled. | [catch-up-commits](https://docs.retool.com/source-control/concepts/catch-up-commits) |
| **Multi-element branching** | One branch can hold commits across multiple apps/modules/workflows/queries. **One entity per commit, many entities per branch** — enabling dependent changes in a single PR. | [manage-branches](https://docs.retool.com/source-control/guides/manage-branches) |
| **Release** | An immutable, semantically-versioned (MAJOR.MINOR.PATCH) snapshot of a protected app/workflow, stored as a `.zip` artifact under `dist/`. | [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases) |
| **Release manifest** | Per-instance YAML file under `manifests/` mapping element UUIDs → assigned release versions; determines what each instance publishes. | [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases) |
| **Multi-instance development** | One Git repo connected to many Retool instances (dev/staging/prod), each pinning versions via its own manifest. | [multi-instance-development](https://docs.retool.com/source-control/concepts/multi-instance-development) |
| **Toolscript diff** | First-class in-app feature to compare two app versions as a Toolscript diff (Unified or Split view). | [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history) |

## 2. Diffing & Version Comparison (first-class capability)

Diffing is a named, first-class capability in Retool, surfaced in two places:

1. **In-app version comparison.** "You can compare changes between two different versions of your Retool app as a ToolScript diff by clicking *Compare changes*, then selecting the Base and Compare versions to show for comparison. You can also switch between Unified or Split view modes." ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history)) The diff is rendered against the Toolscript serialization; because Toolscript "omits default values to produce more readable diffs" ([toolscript](https://docs.retool.com/source-control/concepts/toolscript)), the comparison is intended to be readable rather than noisy.

2. **PR review diffs in the SCM provider.** When a PR is opened, "the team performs a Pull Request review of the App/Query change by examining the ToolScript zip contents. Reviewers use the source control provider (e.g., GitHub) to review the pull request." ([CoE source-control](https://docs.retool.com/education/coe/customer-resources/source-control)) PR review is explicitly "using Toolscript—a readable, JSX-like markup language." ([quickstart](https://docs.retool.com/source-control/quickstart))

**History navigation.** Retool maintains a complete change history; the `_historyOffset` URL parameter launches an app in user mode containing only changes up to a previous history point (zero-indexed, `0` = current working version, ordered newest→oldest). Revert actions are themselves recorded as history entries. ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history))

**Unclear/unverified:**
- The in-app *Compare changes* UI is documented for **releases**; whether two arbitrary **history points** (via `_historyOffset`) can be directly compared in the same Compare UI, or only previewed individually, is **not documented**. ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history))
- Whether SCM PR diffs render with the **identical Unified/Split representation** as the in-app Toolscript diff viewer is **not confirmed** by the docs — PRs show Toolscript text in the provider's native diff viewer, which is a different surface from Retool's in-app diff. ([CoE source-control](https://docs.retool.com/education/coe/customer-resources/source-control))

## 3. Entities & Data Model

### Protectable entity types

| Entity | Protection notes | Source |
|---|---|---|
| **Apps** (classic) | Standard protect flow; uploaded images for protected apps live only in the dev-instance DB (downstream instances need public URLs or manual upload). | [protect/apps](https://docs.retool.com/source-control/guides/protect/apps) |
| **Workflows** | Protectable. **Triggers are automatically included** when a workflow is first protected, but can be **independently removed** via a separate *Unprotect triggers* action. Trigger config stored in `startTrigger.yml` and versioned/released with the workflow. Protected workflow **triggers** are an Enterprise feature (Cloud 3.317+, Edge 3.300.32+, closed beta on Stable). | [protect/workflows](https://docs.retool.com/source-control/guides/protect/workflows), [protect-workflow-triggers changelog](https://docs.retool.com/changelog/protect-workflow-triggers) |
| **Resources** (DB/API connections) | Only the **production environment** of a protected resource is tracked. Must be unprotected before deletion. | [protect/resources](https://docs.retool.com/source-control/guides/protect/resources) |
| **Query Library queries** | Require their underlying **resource to also be protected and shared** to sync across instances; a warning is shown if not. SQL/JS extracted into `lib/`. | [protect/queries](https://docs.retool.com/source-control/guides/protect/queries) |
| **Themes** (org-level) | Enterprise. | [overview](https://docs.retool.com/source-control) |
| **Agents** | Agent **config** is protectable; agent **triggers cannot be protected** (asymmetry vs. workflows, whose triggers *can* be protected). Evals/datasets are inaccessible from protected agents/workflows. | [protect/agents](https://docs.retool.com/source-control/guides/protect/agents) |

> **Note on Enterprise gating:** All Source Control features require an Enterprise license ("Retool Platform provides source code management (SCM) integration when using an Enterprise license," [overview](https://docs.retool.com/source-control/)). The prior synthesis labeled *workflow protection itself* as "Enterprise beta" — the docs confirm Source Control (and thus workflow protection) is Enterprise, but the "beta" qualifier specifically applies to **protected workflow triggers** (closed beta on Stable) and to **multi-instance releases for workflows** (opt-out beta, enabled by default), not to base workflow protection. ([protect-workflow-triggers changelog](https://docs.retool.com/changelog/protect-workflow-triggers))

### Repository layout (reconstructed)

| Path | Contents | Source |
|---|---|---|
| `*.rsx` | Toolscript serialization of protected apps/queries. | [toolscript](https://docs.retool.com/source-control/concepts/toolscript) |
| `src/` | Per-component Toolscript extracts named after component IDs (e.g., `container1.rsx`). | [toolscript](https://docs.retool.com/source-control/concepts/toolscript) |
| `lib/*.sql`, `lib/*.js` | SQL/JS bodies for queries/functions, referenced via `include(...)`. | [toolscript](https://docs.retool.com/source-control/concepts/toolscript), [protect/queries](https://docs.retool.com/source-control/guides/protect/queries) |
| `.retool/protected-apps.yaml` (a.k.a. `.yml`) | Protection metadata file with a `version` field: `1.0.0` = legacy YAML (must migrate); `2.0.0+` = Toolscript. Post-migration commit reads "Convert to ToolScript v2.0.0". (The full schema / any other fields are **not documented** — only the `version` field is described.) | [yaml-serialization-deprecation changelog](https://docs.retool.com/changelog/yaml-serialization-deprecation), [migrate-yaml-to-toolscript](https://docs.retool.com/source-control/guides/migrate-yaml-to-toolscript) |
| `dist/apps/<uuid>/<version>.zip`, `dist/workflows/<uuid>/<version>.zip` | Immutable release artifacts. | [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases) |
| `manifests/<instance>.yaml` (e.g. `dev.yaml`, `prod.yaml`) | Per-instance manifest: list of element UUIDs → assigned release version. | [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases) |
| `.metadata.json`, `.positions.json`, `metadata.json`, `functions.rsx`, `startTrigger.yml` | Component metadata, canvas positions, workflow trigger config. | [manage-branches](https://docs.retool.com/source-control/guides/manage-branches), [protect-workflow-triggers changelog](https://docs.retool.com/changelog/protect-workflow-triggers) |

> **Documentation inconsistencies flagged:** (a) Retool's docs are internally inconsistent about the Toolscript extension — the toolscript concept doc says `.rsx`, while the manage-branches "do not edit" warning refers to `*.tsx`. `.rsx` is the authoritative spelling per the concept doc. (b) The protection-metadata file is referred to as both `.retool/protected-apps.yaml` and `.retool/protected-apps.yml` across docs. The "version 2.0.0 == Toolscript" claim is **verified** (it was uncertain in the prior synthesis); the complete schema is **not documented**.

### Identity & key invariants
- Entity **name is the unique identifier** in source control → protected entities (and their parent folders) cannot be renamed or moved without unprotecting. ([protect/workflows](https://docs.retool.com/source-control/guides/protect/workflows))
- Git history must be **linear and append-only**; Retool tracks the latest commit SHA at all times. History rewrites (`git push --force`, `git rebase -i`, `git reset`) break tracking because the tracked SHA may cease to exist. ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- **Recovery from broken history** (documented procedure): (1) export the affected apps as JSON via the Retool UI; (2) create a new branch in the UI and import the JSON; (3) retry commit/push; (4) verify the generated PR contains all changes. This effectively bypasses corrupted history and signals that the Git integration is brittle to out-of-band Git operations. Scope of what JSON export covers beyond apps (workflows/resources/queries) is **not documented**. ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- Only the **production environment** of a protected resource is tracked — because "multi-instance Retool deployments typically only use a single environment in their downstream (non-development) instances." This architectural assumption (downstream = single environment) directly shapes the whole model. ([protect/resources](https://docs.retool.com/source-control/guides/protect/resources))
- Secrets/credentials are **not serialized verbatim**; differentiate per instance via `RETOOL_EXPOSED_*` env vars, config variables `{{ environment.variables.X }}`, or a secrets manager (AWS Secrets Manager / HashiCorp Vault). ([protect/resources](https://docs.retool.com/source-control/guides/protect/resources))
- Manifests and `dist/` artifacts must **not be edited directly in the repo**; all changes go through the Retool UI/API. Manual YAML edits, non-YAML files, or OS files (e.g. `.DS_Store`) can cause deployment failures. ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases), [troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))

## 4. States & Transitions

### Entity protection state machine

| State | Meaning | Transition trigger |
|---|---|---|
| **Unprotected** | Local-only, editable directly, not in repo, freely renamable/deletable. | default |
| **Protecting (unmerged)** | Branch + initial PR created but not yet merged; UI shows "unmerged changes" warning. | Click *Protect* |
| **Protected** | Tracked in repo; edits only via branch→commit→PR→merge; syncs to all instances. | Merge initial PR |
| **In development** | New app/module created on a feature branch; visible only to creator until merged. | Create on current branch |
| **Protected (unmerged changes)** | Protected entity edited on a branch with an open PR. | Edit + commit on branch |

`Unprotected → Protecting → Protected ↔ (branch edit) In development/Unmerged → (merge) Protected → (Remove protection) Unprotected`. Deletion requires unprotect first. ([manage-branches](https://docs.retool.com/source-control/guides/manage-branches), [protect/resources](https://docs.retool.com/source-control/guides/protect/resources))

### Release state machine (per app/workflow, single instance)

| State | Meaning | Source |
|---|---|---|
| **Working version ("latest")** | Auto-saved current canvas; live by default until a release is published. | [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history) |
| **Draft release** | Created but unpublished; available for preview/compare. | [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history) |
| **Published release** | Live to end users, carries "Live" badge, semver number. | [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history) |
| **Unpublished** | Removing live status restores `latest` (NOT the prior release — a known footgun). | [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history) |

### Branch lifecycle
Created from `main` → active (owner-only by default, or collaborative) → merged → auto-deleted within ~1 hour if the remote branch no longer exists and there are no uncommitted changes. ([manage-branches](https://docs.retool.com/source-control/guides/manage-branches))

## 5. End-to-End Workflows

### 5.1 Configure Source Control (initial setup)
Admin: Settings → Source Control → choose provider (GitHub, GitLab, AWS CodeCommit, Bitbucket, Azure Repos). For GitHub there are **two authentication options**: (a) the **GitHub App** flow (App ID, Installation ID, base64-encoded private key) or (b) a **GitHub Personal Access Token** — "You can choose to use a GitHub Personal Access Token for authentication instead of the GitHub app." Set repo + branch; *Test connection*; *Save and deploy*. ([tutorials/github](https://docs.retool.com/source-control/tutorials/github))

### 5.2 Protect an entity (initial protection)
1. From the entity IDE/overview `...` menu → *Protect app/workflow/resource/query/agent*. Retool creates a branch + initial commit. ([protect/apps](https://docs.retool.com/source-control/guides/protect/apps))
2. *Open pull request* → review on SCM (reviewers read the Toolscript diff) → **merge initial PR to main** → entity becomes Protected ("Protected" badge); syncs to all instances. ([protect/apps](https://docs.retool.com/source-control/guides/protect/apps))

### 5.3 Edit a protected entity (feature branch flow)
*Edit* → *Create new branch* (descriptive name; optional *Make collaborative*) → edit in IDE → *Commit* (+ optional *Review changes* showing the Toolscript diff) with description → branch menu → *Create pull request* → review/merge on SCM → Retool auto-deploys. ([protect/apps](https://docs.retool.com/source-control/guides/protect/apps), [manage-branches](https://docs.retool.com/source-control/guides/manage-branches))

**Dependency handling at PR time:** when opening a PR Retool surfaces "any dependencies your workflow has on other protected objects, such as resources" for reviewer attention, and shows a **warning** if a dependent resource is not yet protected. This is a **review aid / warning, not enforcement** — Retool does **not** block the merge or atomically promote dependents. The only hard rule is that protected queries require their resource to be protected+shared to *function* across instances. ([protect/workflows](https://docs.retool.com/source-control/guides/protect/workflows), [protect/queries](https://docs.retool.com/source-control/guides/protect/queries))

### 5.4 dev → staging → prod promotion (multi-instance)
- **Single shared repo** with identical Source Control config (provider/repo) across all instances. Recommended topology: a **single `main` branch** all instances point to; staging/prod typically run **read-only** (`VERSION_CONTROL_LOCKED=true`). ([multi-instance-development](https://docs.retool.com/source-control/concepts/multi-instance-development), [overview](https://docs.retool.com/source-control))
- **Create a release** of a protected app/workflow (Releases tab → *Create new* → pick Major/Minor/Patch → *Create and publish* or *Create draft*). Artifact written to `dist/apps/<uuid>/<version>.zip` (or `dist/workflows/...`). ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history), [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- **Promotion = manifest edit (per-element / selective).** In Settings → Source Control → Releases, the graphical manifest editor shows a per-element table; you "click on the version number in the column and select the release to use" — and "you can make multiple changes" in one edit. This is **selective/partial promotion**: you can promote a *subset* of elements to new versions while leaving others pinned to older versions. Retool auto-commits the manifest change to a branch → *Open pull request* → review/merge → the target instance publishes the pinned versions. Each instance has exactly one manifest. ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- **Atomicity of selective promotion is NOT documented.** Manifests pin per-element (UUID→version); there is **no documented guarantee** that an app and its dependent queries/resources are promoted together atomically, nor documented behavior for missing/dangling UUID references. Treat cross-entity atomic promotion as **absent / unspecified** in Retool, not just in Langfuse. ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases) — see Open Questions)
- Promotion is **decoupled from source control of the entity**: "Release creation and publishing are not captured in source control, and can be treated as a deploy mechanism." ([multi-instance-development](https://docs.retool.com/source-control/concepts/multi-instance-development))

### 5.5 Release & rollback
- **Release**: semver, draft or publish. Working version always auto-saves; publishing pins a snapshot live. ([workflows/version-and-publish](https://docs.retool.com/workflows/guides/version-and-publish))
- **Rollback (single instance)**: *Unpublish* (restores `latest`, NOT the prior release) or *Revert* to a history point (discards intervening changes but preserves them in history; logged as a "Reverted changes" entry; does not change the published release). ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history))
- **Rollback (multi-instance)**: edit the manifest to point an element at an earlier release version → merge PR → rollback. The `_releaseVersion` URL param can preview a specific release. ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- **Hotfix**: create a hotfix branch on a `major.minor` release, patch, publish a patch release. **One hotfix per major.minor at a time.** ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))

### 5.6 Branch / merge / sync
- **Catch-up commits** keep open branches synced with `main` via **cherry-pick** (auto; disable in Settings → Source Control → *Disable auto catch up commits*, or implicitly when enabling Branch merging Beta). Retool explicitly does **not** rebase. ([catch-up-commits](https://docs.retool.com/source-control/concepts/catch-up-commits))
- **Branch merging (Beta)**: in-product merge using the **`git merge` strategy**, with automatic Toolscript-validity checking during conflict resolution. Conflict heuristics: keep higher `.metadata.json` version; keep unique `.positions.json` keys; carefully order `.rsx` components. ([branch-merging](https://docs.retool.com/source-control/guides/branch-merging), [manage-branches](https://docs.retool.com/source-control/guides/manage-branches))
- **Reset branch** syncs a branch with changes from another instance. **Rebase is owner-only.** ([manage-branches](https://docs.retool.com/source-control/guides/manage-branches))

**Merge-strategy guidance for PR merges (operational gap, explicitly flagged).** Retool requires linear, append-only history and tracks the latest SHA, yet the docs do **not** state whether **squash merge / merge commit / rebase-merge** in the SCM provider are supported or prohibited. The provider's merge-button label "may differ depending on your repository's configuration for merging (e.g., Rebase and merge or Squash and merge)" — acknowledging different configs exist — but no Retool-specific recommendation is given. Because squash-merge rewrites the merged commits into a new SHA, its compatibility with Retool's SHA tracking is an **open, undocumented question**; any "merge to deploy" adaptation must resolve this. ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting), [protect/apps](https://docs.retool.com/source-control/guides/protect/apps))

### 5.7 Deployment
- **Partial deployment (automatic)**: the jobs runner polls `main` every **10 s**; on a detected SHA change it auto-syncs **only the changed protected elements**. Poll interval is tunable via `GIT_POLL_INTERVAL_SECONDS` (default value **not documented**). ([manage-deployment](https://docs.retool.com/source-control/guides/manage-deployment), [troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- **Full deployment (manual)**: an admin clicks *Deploy latest* to sync **all** protected elements from `main`. A full deployment "overrides and can help fix failing intermediary partial deployments." ([manage-deployment](https://docs.retool.com/source-control/guides/manage-deployment), [troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- **Distinction (partial deployment vs. selective promotion):** "Partial deployment" = automatic sync of *changed* elements after a `main` merge (a deploy mechanic). "Selective promotion" = an operator deliberately choosing *which* element versions a given instance runs via the manifest editor (a release/promotion mechanic). They are different concepts that the docs sometimes blur. ([manage-deployment](https://docs.retool.com/source-control/guides/manage-deployment), [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- **Failure granularity (unclear):** deployments have a binary **successful/failed** state at the dashboard level. "Failing intermediary partial deployments" can occur, but whether failures are surfaced **per-element** vs. whole-deployment, and whether a partial deployment can leave an instance in an inconsistent state, are **not documented**. ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- **Deployment Dashboard** (self-hosted; cloud GitHub/GitLab): status/SHA/trigger/logs (from DeployBot) for recent deploys. ([manage-deployment](https://docs.retool.com/source-control/guides/manage-deployment))
- **Jobs runner constraint:** the jobs runner performs migrations as a single container and **must not be replicated**. ([self-hosted/requirements](https://docs.retool.com/self-hosted/requirements))

## 6. UI Controls (reference)

| Control | Location | Purpose |
|---|---|---|
| Branch menu | bottom-left status bar | commit log, switch/rename/reset/delete branch, create PR |
| Protect / Remove protection / Unprotect triggers | entity `...` menu | enter/exit protection; selectively unprotect workflow triggers |
| Create new branch (+ Make collaborative) | Edit dialog | isolate changes; allow multi-user push |
| Commit / Review changes | top-right IDE | push to branch; *Review changes* shows the Toolscript diff |
| Create pull request / Open pull request | branch menu | open PR on SCM |
| Releases & history panel; Compare changes (Base/Compare, Unified/Split) | View mode / left panel / status bar | create/publish/draft/unpublish/preview/compare(diff)/revert |
| Ask to publish | app builder top-right | publish protected app (validation gate) |
| Settings → Source Control → Releases (manifest editor / version-per-instance dropdown) | settings | selective per-instance version pinning / promotion |
| Deploy latest | settings (admin) | full deployment |
| Settings → Source Control → Edit settings → "Disable auto catch up commits" | settings | toggle catch-up commits |
| Settings → Beta | settings | toggle branch merging, workflow multi-instance releases |

([manage-branches](https://docs.retool.com/source-control/guides/manage-branches), [releases-history](https://docs.retool.com/apps/guides/app-management/releases-history), [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases), [catch-up-commits](https://docs.retool.com/source-control/concepts/catch-up-commits))

## 7. Permissions / RBAC / Governance

- **Configuration is admin-gated, per-space.** Configuring Source Control requires the **"Manage source control"** admin permission (available on Business and Enterprise plans). **Space administrators** can configure Source Control independently for their own space, and Retool **recommends** defining source control "on a space by space basis" so teams manage development independently. Each space can connect to a **different Git repository**; there is no org-wide unified repository model. The "Manage source control" permission itself appears to be granted at the **org level** (via Roles & Permissions); space admins manage *within* their space but do not grant the permission. ([labs/governance/scm](https://docs.retool.com/education/labs/governance/scm), [spaces tutorial](https://docs.retool.com/org-users/tutorials/spaces), [admin-permissions](https://docs.retool.com/permissions/reference/admin-permissions), [roles-permissions](https://docs.retool.com/permissions/guides/roles-permissions))
- **Branch ownership.** By default only the **owner** can commit/merge their branch and rebase (rebase is owner-only). Collaborative branches let all users push, but **only admins** can rename/reset/disable collaboration/delete. ([collaborative-branches](https://docs.retool.com/source-control/guides/collaborative-branches), [manage-branches](https://docs.retool.com/source-control/guides/manage-branches))
- **Releases permissions.** Creating releases requires **Edit/Own**; viewing draft/prior versions requires the "Allow access to unpublished versions" permission. ([releases-history](https://docs.retool.com/apps/guides/app-management/releases-history))
- **Approval gate is delegated to the SCM provider — well-supported, no longer just inferred.** The governance docs state reviewers "use the source control provider (e.g., GitHub) to review the pull request, and once merged, Retool deploys the changes automatically," and Retool exposes **no internal reviewer/approver role, no review queue, and no voting mechanism**. Internal governance is therefore "only as strong as the SCM provider's branch protection rules." (This was inferred in the prior synthesis; the governance/CoE docs now corroborate it explicitly. Whether PR approval *status* is visible inside Retool is not documented.) ([labs/governance/scm](https://docs.retool.com/education/labs/governance/scm), [CoE source-control](https://docs.retool.com/education/coe/customer-resources/source-control), [governance concepts](https://docs.retool.com/org-users/concepts/governance))
- **Read-only instances (`VERSION_CONTROL_LOCKED`).** Self-hosted **v2.91+**. When `true`, the instance cannot create/edit/protect any element. **Carve-outs:** users with **edit/own** can still **create releases**, and **admins can still delete unprotected elements** (but not protected ones). Authoritative reference: the source-control env-vars page (the prior synthesis mis-cited this to the overview page). ([env-vars/source-control](https://docs.retool.com/self-hosted/reference/environment-variables/source-control), [tutorials/github](https://docs.retool.com/source-control/tutorials/github), [security-hardening](https://docs.retool.com/self-hosted/self-managed/concepts/security-hardening))

## 8. Self-Hosted Environment Variables (control surface)

| Variable | Effect | Version / notes | Source |
|---|---|---|---|
| `VERSION_CONTROL_LOCKED` | Read-only instance: blocks create/edit/protect. Edit/own can still create releases; admins can still delete *unprotected* elements. | self-hosted **2.91+** | [env-vars/source-control](https://docs.retool.com/self-hosted/reference/environment-variables/source-control), [security-hardening](https://docs.retool.com/self-hosted/self-managed/concepts/security-hardening) |
| `DISABLE_SOURCE_CONTROL_SYNCING` | Pauses syncing with the repo; protected items are unaffected. | — | [env-vars/source-control](https://docs.retool.com/self-hosted/reference/environment-variables/source-control) |
| `DISABLE_GIT_SYNCING` | Disables **legacy** Git Syncing (the pre-Source-Control system). | legacy; migration to Source Control needs **v2.69.17+** | [env-vars/source-control](https://docs.retool.com/self-hosted/reference/environment-variables/source-control), [migrating-from-git-syncing](https://docs.retool.com/changelog/migrating-from-git-syncing) |
| `GIT_POLL_INTERVAL_SECONDS` | Polling interval for remote-commit detection (default 10 s in practice; **explicit default not documented**). | — | [troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting) |
| Provider config vars | Per-provider auth/repo/branch (GitHub, GitLab, AWS CodeCommit, Bitbucket, Azure Repos). | — | [env-vars/source-control](https://docs.retool.com/self-hosted/reference/environment-variables/source-control) |

Catch-up commits are toggled via **UI settings**, not a documented env var (an explicit `DISABLE_AUTO_CATCH_UP` env var is not confirmed). ([catch-up-commits](https://docs.retool.com/source-control/concepts/catch-up-commits))

## 9. Version / Migration / Sizing Requirements

- **Multi-instance releases (self-hosted):** each instance must run **version 3.252 or later** (the prior synthesis incorrectly said v3.330+). ([multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- **Sizing:** the troubleshooting doc states "Each Retool instance requires 4+ CPU cores and 4GB+ of memory" and that resource needs scale with commits/concurrent users. (The prior synthesis attributed "4+ CPU / 4GB+ RAM per instance" to the multi-instance-releases page; the corroborating source is the **troubleshooting** doc. This is a **general self-hosted sizing baseline**, not necessarily multi-instance-releases-specific.) ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))
- **Toolscript availability vs. YAML removal (two distinct milestones):** Toolscript is **available** on Cloud and self-hosted **3.6.0+**; YAML **support was removed in the Q2 2025 stable release** (forced migration). 3.6.0 is the availability floor, *not* the mandatory-cutover date — these are different milestones and should not be conflated. Migration is unidirectional. Multi-instance deployments with different syncing branches need **3.10.2+** for the YAML→Toolscript migration. ([toolscript](https://docs.retool.com/source-control/concepts/toolscript), [migrate-yaml-to-toolscript](https://docs.retool.com/source-control/guides/migrate-yaml-to-toolscript))
- **Legacy coexistence:** legacy Git Syncing and Source Control cannot coexist (`DISABLE_GIT_SYNCING=true` to migrate; migration needs v2.69.17+). ([migrating-from-git-syncing](https://docs.retool.com/changelog/migrating-from-git-syncing))

## 10. Constraints & Edge Cases (summary)

- Protected entities/parent folders cannot be renamed or moved without unprotecting; resources must be unprotected before deletion. ([protect/workflows](https://docs.retool.com/source-control/guides/protect/workflows))
- Protected queries require their underlying resource to be protected **and shared** to sync across instances. ([protect/queries](https://docs.retool.com/source-control/guides/protect/queries))
- Cross-dependencies between protected and unprotected entities on the same branch are unsupported. ([overview](https://docs.retool.com/source-control))
- Do not manually edit `.rsx`/YAML/JSON/manifests outside Retool (no linting/typing tooling; risks deploy failures). ([manage-branches](https://docs.retool.com/source-control/guides/manage-branches), [multi-instance-releases](https://docs.retool.com/source-control/guides/multi-instance-releases))
- Releases are instance-exclusive by default; releasing to one instance does not affect others. ([multi-instance-development](https://docs.retool.com/source-control/concepts/multi-instance-development))
- Agent **triggers cannot be protected** (config only), whereas workflow triggers **can** be (Enterprise; independently unprotectable). Evals/datasets are inaccessible from protected agents/workflows. ([protect/agents](https://docs.retool.com/source-control/guides/protect/agents), [protect/workflows](https://docs.retool.com/source-control/guides/protect/workflows))
- Linear history is mandatory; history rewrites break SHA tracking; recovery is JSON export → new branch → reimport. ([troubleshooting](https://docs.retool.com/source-control/guides/troubleshooting))

---

# Part B — Langfuse Current State (verified against the repo)

> All file/line references below were confirmed directly against the repository while writing. Line numbers are point-in-time. Unlike Retool, Langfuse has **no version-control, branching, PR/review, promotion, or deployment-target subsystem today.** What exists is per-entity DB versioning (strongest for prompts), an observational audit log, and an additive RBAC model.

## B.1 Prompts — the only mature versioning/deployment model

- `model Prompt` — `packages/shared/prisma/schema.prisma:830`. Each prompt **version is an immutable row** (integer `version`), unique per `(projectId, name, version)`.
  - `labels String[] @default([])` (`:847`) — labels such as `production`, `latest`, and arbitrary custom labels are the **deployment mechanism**: a consumer fetches a prompt *by label*, and "deploying" a new version means **reassigning a label** to point at it. A label is unique per prompt (moving it off the old version onto the new).
  - `commitMessage String? @map("commit_message")` (`:848`) — a per-version free-text message. This is the closest existing analog to a VCS commit message, and it exists **only on prompts**.
  - `isActive` (`:844`) — deprecated, superseded by the `production` label.
- `model PromptDependency` — `:859`. Prompts can **depend on other prompts** (composition), so a prompt change can have downstream dependents already modeled in Postgres.
- `model PromptProtectedLabels` — `:879`. Lets a project mark specific labels (e.g. `production`) as **protected**: moving a protected label requires the `promptProtectedLabels:CUD` scope. This is Langfuse's **only existing "protection" primitive**, and it protects a *label transition*, not the entity. Enforcement: `web/src/features/prompts/server/utils/checkHasProtectedLabels.ts`; routing/mutations in `web/src/features/prompts/server/routers/promptRouter.ts`. (Protected labels are an Enterprise-gated entitlement today.)
- Prompts already have a **version-history view with side-by-side comparison** in the UI — the only diffing surface in the product, and it diffs JSON, not a diff-optimized serialization.

## B.2 Org / Project / RBAC

- Hierarchy: `model Organization` (`:95`) → `model Project` (`:119`); membership via `model OrganizationMembership` (`:318`) and `model ProjectMembership` (`:335`).
- RBAC is an **additive scope model**: roles map to sets of scope strings in `web/src/features/rbac/constants/projectAccessRights.ts`. Relevant scopes today include `prompts:CUD`, `prompts:read`, and `promptProtectedLabels:CUD` (`:36–38`, repeated per role). There is **no `*:promote` / `*:approve` scope** and no notion of an approver distinct from an editor.
- **Projects are isolated silos.** There is no shared config source across projects and no general cross-project copy/promote (the one exception is dashboard-widget copy — see B.4).

## B.3 "Environment" already means something else

- `environment String @default("default")` (`:390`) is a **telemetry/data-filtering axis** carried on ingested data (traces/observations/scores), with an `environment-repository` backing it (`web/src/__tests__/server/repositories/environment-repository.servertest.ts`). It is **not** a deployment target and does **not** pin config versions. Any "promote between environments" design must consciously reconcile or disambiguate this existing term to avoid collision.

## B.4 Other entities — inconsistent or absent versioning

| Entity | Model (schema.prisma) | Versioning / state today |
|---|---|---|
| Datasets | `Dataset` (`:656`), `DatasetItem` (`:680`), `DatasetRuns` (`:714`), `DatasetRunItems` (`:734`) | Point-in-time/temporal item versioning; no labels/promotion |
| Eval templates | `EvalTemplate` (`:987`) | Has a `version` field; no labels/promotion |
| Eval jobs | `JobConfiguration` (`:1046`) | Config row; no versioning |
| Model definitions | `Model` (`:892`) | No versioning |
| Dashboards / widgets | `Dashboard` (`:1453`), `DashboardWidget` (`:1495`) | JSON definitions; **widget copy/import-export exists** (`web/src/features/widgets/utils/import-export-utils*`, `copyToProject` in `web/src/server/api/routers/dashboardWidgets.ts`) — the only cross-project "copy" precedent |
| LLM connections | `LlmApiKeys` (`:294`) | Per `(projectId, provider)`, **encrypted secrets**; project-scoped, not promotable |

## B.5 Audit & export

- `model AuditLog` (`:961`) + `web/src/features/audit-logs/auditLog.ts` — records create/update with before/after. **Observational, not actionable** (no "revert from audit entry"), generic (not promotion-aware), and Enterprise-gated.
- `model BatchExport` (`:1295`) — bulk **data** export (traces etc.), not a config-entity serialization/portability mechanism.

## B.6 Summary of the gap

Langfuse today has: immutable prompt versions, label-based deployment, a single protected-label primitive, prompt-only diffing, an observational audit log, and additive RBAC. It has **no** branching, no PR/review/approval gate, no promotion-between-targets, no deployment-target ("instance/environment-as-target") concept for config, no rollback API, no uniform versioning contract across entity types, and no diff-friendly serialization for anything but prompts.


---

# Part C — Concept Mapping (Retool → Langfuse)

| Retool concept | Closest Langfuse equivalent | Gap | Adaptation note |
|---|---|---|---|
| Source Control (Git-backed VCS for entities) | None as a system. Closest: prompt version history (immutable Prompt.version rows) + commitMessage field; AuditLog before/after for other entities | No external Git, no repository, no SCM provider integration, no branch/PR/merge. Versioning is per-entity DB rows, not a unified VCS. Retool is Enterprise-licensed Git integration; Langfuse has no Git layer at all. | OSS could introduce an internal 'change set' abstraction rather than real Git. Reuse Prompt.commitMessage pattern across entities. A true Git mirror (export entities to .rsx/.json + push) is a large new subsystem requiring stable per-entity serialization and answers to merge-strategy/linear-history questions Retool itself leaves partly open; an internal append-only version table per entity type is the cheaper path. |
| Protected entity (checked into repo; edits only via branch/PR) | Partial: PromptProtectedLabels gates WHO can move a label (promptProtectedLabels:CUD). Prompt versions are inherently immutable. | Langfuse protects a *label transition*, not the entity itself. No edit-lock; any prompts:CUD user can create a new version and (if label not protected) move 'production'. No protection for datasets/evals/dashboards/models. | Generalize the protected-label concept into 'protected promotion targets' per entity type. Add an entity-level lock state + a scope like 'entity:promote'. Note Retool also has independently-unprotectable sub-elements (workflow triggers) — a protection model may need per-sub-entity granularity. Immutability of published versions must be enforced (today only prompt versions are immutable). |
| Toolscript diff / Compare changes (Unified/Split, two-version comparison) | Prompt version history view (side-by-side compare of prompt versions). No diff for other config entities. | Diffing exists only for prompts and is JSON-based, not a diff-optimized serialization that omits defaults like Toolscript. No diff for dashboards/evaluators/models/score-configs. No SCM-style PR diff because there is no Git layer. | User explicitly asked about diffing: elevate it. Define a stable, default-omitting serialization per entity to make diffs readable (Toolscript's design goal). Extend prompt-style version compare to other versioned entities. A readable diff is a prerequisite for any PR-style review and for trustworthy promotion. |
| Branch (feature branch from main) | None | No branching model anywhere. Prompt versions are linear; no isolation of in-progress changes from consumers. | A lightweight 'draft' state per entity (like Retool draft releases) is more realistic for OSS than full branches. Datasets already have temporal versioning that could back a 'working copy' concept. |
| Commit (one entity per commit, description) / multi-element branch | Prompt.commitMessage on each version; AuditLog records create/update with before/after | commitMessage only on prompts; AuditLog is observational, not a commit object you can act on (no revert-from-audit). No multi-element grouping (Retool: many entities per branch, one per commit). | Add commitMessage to other versioned entities. Make AuditLog entries actionable (revert-to). If grouping is desired, model a change-set that bundles multiple entity versions (analogous to Retool's multi-element branch). |
| Pull request + review/approval gate (delegated to SCM provider) | None | No async review/approval step before a change goes live. All authorized edits are immediate. Retool delegates approval entirely to the SCM provider (now doc-confirmed: no internal reviewer/approver role). | Two paths mirror Retool's reality: (a) integrate external Git/GitHub and let provider branch protection be the gate (matches Retool exactly, inherits its 'governance only as strong as the SCM' tradeoff), or (b) build a native in-app change-request + approver role (which Retool does NOT have). Either way add an 'approve promotion' scope distinct from edit; reuse annotation-queue assignment patterns if native. |
| Merge to main -> auto-deploy (10s poll, SHA tracking) | Label reassignment is the 'deploy' - instant via PATCH; consumers pick up via Redis-cached fetch by label | No merge gate, no deployment job, no polling pipeline, no SHA/linear-history concept; deploy is a single DB+cache write. Retool's merge-strategy compatibility (squash vs merge-commit vs rebase-merge) is itself undocumented. | Label reassignment is already an effective instant deploy. To match Retool, gate the label move behind approval; cache invalidation already exists. Langfuse sidesteps Retool's entire merge-strategy/linear-history fragility class by not using Git. |
| Toolscript (.rsx) human-readable, default-omitting serialization (src/ + lib/ extracts) | Prompt.prompt as JSON; Dashboard/Widget definition as JSON; widget JSON import/export | No canonical, diff-friendly, repo-stored text serialization for all entity types; JSON blobs not designed for PR review and do not omit defaults. | Define stable JSON/YAML export schemas per entity that omit defaults (Toolscript's readability trick). Widget import-export-utils.ts is a template. Needed before any Git mirroring AND before readable diffing. |
| Release (immutable semver snapshot in dist/<uuid>/<version>.zip) | Prompt version (immutable, integer-versioned). EvalTemplate.version. Dataset point-in-time snapshot. | No semver (integer only), no draft/published distinction for prompts, no immutable release artifact for dashboards/models/score configs/LLM connections. | Add a draft->published release state for prompts (currently a version is live the moment its label is set). Generalize immutable versioning to evaluators/dashboards/models. Semver vs integer is a UX choice. |
| Release manifest (per-instance UUID->version map; selective/partial promotion) | Prompt labels approximate 'which version is active' but per-project, not per-instance | No instance concept; labels are project-global, not pinned per deployment target. No selective promotion of a subset of entities while leaving others pinned. No documented atomic multi-entity promotion (NOTE: Retool's manifest is also per-element and atomicity across dependents is UNdocumented there too). | If OSS adds environments-as-targets, a manifest = {entity -> version/label} per environment. Labels could be reinterpreted as manifest entries. Selective promotion (promote some entities, pin others) is the key behavior to replicate. Do not over-promise atomic multi-entity promotion as a 'Retool has it' feature — Retool does not document it. |
| Multi-instance development (dev/staging/prod instances on one repo; downstream = single environment) | Separate Langfuse projects (or orgs) per environment; ingestion 'environment' tag for telemetry | Projects are isolated silos with no shared config source and no cross-project promotion (except widget copyToProject). The 'environment' column is telemetry-only. Retool assumes downstream instances run a SINGLE environment, which simplifies its model. | Decide topology: (a) project-per-environment with copy/promote ops, or (b) first-class Environment entity under a project. Retool's 'downstream = single environment' assumption argues a deployment-target need not carry multiple sub-environments, simplifying option (b). Reconcile carefully with Langfuse's existing telemetry 'environment' axis to avoid term collision. |
| dev->staging->prod promotion | Manual label reassignment per environment label (e.g., 'staging' then 'production') | No ordered/staged transitions, no validation that staging precedes prod, no atomic batch promotion, no promotion audit semantics. | Model label hierarchy/order and enforce valid transitions. Add a batch 'promote' action (extend BatchAction types). Emit distinct 'promotion' audit events. Retool's promotion is a manifest edit -> PR -> merge; Langfuse's is a label PATCH. |
| Rollback (unpublish / revert / manifest pin to old version) | Manual: reassign label back to an older immutable prompt version | No one-click rollback UI/API, no 'restore previous release', no rollback history distinct from generic version moves. | Add a rollback endpoint that reassigns a protected label to a prior version and records a rollback audit event. Prompt immutability makes the data available; only UX/API is missing. Avoid Retool's unpublish footgun (it restores 'latest', not the prior release). |
| Hotfix branch (patch a released major.minor; one hotfix per major.minor) | None | No branch model, so no hotfix path; only forward versioning. | Lower priority for OSS. Could be modeled as 'create new version based on version N, label as production' once draft/branch states exist. |
| Catch-up commits (cherry-pick, not rebase) / branch merge (git merge, conflict resolution) | DatasetItem version-conflict error message; no merge logic | No concurrent-edit merge, no cherry-pick, no conflict resolution UI for config entities. | With immutable versions + last-write-wins on labels, conflicts are largely avoided. If drafts/branches are added, need optimistic concurrency (updatedAt checks) and a conflict UX. Retool explicitly uses cherry-pick (never rebase) to preserve linear history — irrelevant to Langfuse unless a Git layer is added. |
| Collaborative branches (multi-user, owner-only commit/merge, admin-gated mgmt) | Shared project membership; everyone with prompts:CUD edits the same linear history | No per-change ownership, no branch-level access control. | If change-requests/drafts are introduced, add owner + collaborator semantics reusing the additive RBAC model. Retool's pattern: owner commits/merges/rebases; admins rename/reset/delete. |
| Deployment Dashboard (status/SHA/trigger/logs; binary success/failed) | AuditLog table + AuditLogsTable UI (create/update events) | Audit is generic and not deployment-oriented; no per-deploy status, no SHA, no success/failure of a 'deploy'. Note Retool itself does not document per-element failure granularity. | A 'promotion history' view filtered to promotion audit events + rollback links would approximate this. Add resourceType/action filtering to audit UI (currently missing). Don't over-engineer per-element failure surfacing beyond what Retool documents. |
| Protected resources/queries with per-instance secrets (env vars / secrets manager); production-env-only tracking | LlmApiKeys per (projectId,provider), encrypted; project-scoped config | Connections/credentials are project-scoped, not promotable; no secret-templating across environments. Retool tracks only the production environment of a resource and never serializes secrets. | Keep secrets out of any export/serialization (Retool does the same). Per-environment credential override needs an Environment entity or project-per-env with key duplication. Mirror Retool's 'production env only + secrets via env vars/secrets manager' pattern. |
| Source Control config is admin-only & per-space; SCM PR review is the approval gate (no internal approver) | RBAC: admin/owner manage members; protectedLabels:CUD gates label moves; no review gate | No delegated external review gate; no internal approval workflow; no per-space config (Langfuse projects are the rough analog of Retool spaces). | Map Retool 'space' onto Langfuse 'project' for config-scope. Either integrate external Git/GitHub for PR review, or build a native approval queue (which Retool lacks). Add an 'approver' role/scope distinct from editor. |
| VERSION_CONTROL_LOCKED (read-only downstream instance; edit/own can still release; admins can still delete unprotected) | VIEWER role / read-only scopes per project | Read-only is per-user-role, not per-deployment-target; cannot make an entire project/environment read-only except by membership. No nuanced carve-outs (release-creation, admin-delete-unprotected). | A project/environment 'locked' flag that blocks config CUD regardless of role would mirror this, with carve-outs (e.g., allow promotion/release ops while blocking edits) modeled on Retool's exceptions. |
| Entity name = unique identifier; cannot rename/move when protected | Prompt name unique per project; EvalTemplate name+version unique; rename allowed | No rename-lock tied to protection/promotion state. | If entities become promotion-tracked, lock renames/moves while a version is published/promoted, mirroring Retool. |
| Linear append-only history + JSON export/reimport recovery for corruption | Immutable prompt version rows in Postgres (no history to corrupt) | N/A by construction — DB rows are not a Git history. But this also means there is no portable export/reimport recovery for config entities (only data via BatchExport). | DB-backed versioning avoids Retool's history-corruption fragility entirely. If a Git mirror is ever added, the JSON export/reimport recovery pattern (Retool's) is the model. Otherwise no action needed. |

---

# Part D — Open Design Questions

_These are the decisions that must be made to adapt the model to Langfuse OSS. The first four are the gating forks._

1. Topology choice: model environments as separate Langfuse projects (reuse existing isolation + build cross-project copy/promote for all entity types) OR as a new first-class Environment entity under a project (deeper schema change, closer to Retool's single-repo/many-instance model)? Note Retool assumes downstream instances run a SINGLE environment, which would simplify an Environment-entity design. This decision gates almost every other choice.
2. Reconcile the two meanings of 'environment': the existing ingestion/telemetry `environment` column (on traces/observations/scores + project_environments) is a data-filtering axis. Will config-promotion environments be a separate concept or unified with it? Conflating them risks confusing telemetry filtering with deployment targets — and Langfuse's environment is orthogonal to Retool's instance/environment model.
3. Source of truth: native DB-backed versioning/promotion (cheaper, reuses Prompt versioning + AuditLog) vs. a real external Git mirror with PR review. A Git mirror matches Retool but inherits Retool's unresolved fragilities: linear-history requirement, undocumented merge-strategy (squash/merge-commit/rebase) compatibility with SHA tracking, and brittle out-of-band-Git recovery via JSON export/reimport. Decide whether to take on that complexity.
4. Diffing (user explicitly asked): what is the readable-diff strategy? Retool's Toolscript omits default values for readable diffs and renders Unified/Split comparisons. Langfuse only diffs prompt versions today. Define (a) a default-omitting serialization per promotable entity, and (b) a version-compare UI generalized beyond prompts, since readable diffing is a prerequisite for PR-style review and trustworthy promotion.
5. Which entities are promotable in v1? Prompts have the machinery; datasets/evaluators/dashboards/models/score-configs/LLM-connections have inconsistent or no versioning. Define the minimal promotable set and a uniform versioning contract before generalizing.
6. Promotion state machine and label/stage ordering: enforce ordered transitions (dev->staging->prod), allow skips, define direct-jump. Prompt labels currently have no ordering or transition rules. Mirror Retool's selective/partial promotion (promote a subset of entities while leaving others pinned).
7. Approval/review model: external (delegate to GitHub/GitLab PRs like Retool, which has NO internal approver — governance is only as strong as the SCM's branch protection) vs. native in-app change-request + approver role (which Retool lacks). If native, define a new RBAC scope ('entity:promote' / 'approve-promotion') distinct from edit scopes, and reviewer assignment (reuse annotation-queue patterns?).
8. Atomicity & dependencies: must a promotion be atomic across multiple entities (a prompt + its PromptDependency children + an evaluator)? IMPORTANT: Retool does NOT document atomic cross-entity promotion — its manifest is per-element and it only WARNS about unprotected dependencies at PR time (no enforcement). So 'atomic multi-entity promotion' is a genuine new capability, not a Retool feature to copy. Define dependency surfacing (warn vs. enforce) and whether copying a prompt offers to copy its dependencies/resources.
9. Immutability & rollback semantics: which states are immutable once promoted (only prompt versions are today)? Define rollback UX/API (reassign protected label to prior version + emit a distinct rollback audit event). Avoid Retool's unpublish footgun where unpublish restores 'latest' rather than the prior release.
10. Secrets handling across environments: how do LLM connections / resource credentials differ per environment without being serialized? Retool tracks only the production environment of a resource, never serializes secrets, and differentiates via env vars / config variables / secrets managers. Define per-environment credential override and ensure secrets are excluded from any export/serialization.
11. Serialization format: do we need a canonical, diff-friendly, default-omitting JSON/YAML export per entity (prerequisite for both Git mirroring and PR/diff-style review)? Widget import-export-utils.ts is the only precedent; prompts are close. Model Toolscript's readability design (omit defaults, extract bodies to lib/).
12. Edit-locking & rename rules: should promotion-tracked/published entities be locked from rename/move/delete (Retool's name-as-identifier constraint)? Consider per-sub-entity granularity (Retool independently (un)protects workflow triggers). Today renames/deletes are unrestricted except prompt-label-dependency checks.
13. Audit & observability of promotions: extend AuditLog with semantic promotion events, add resourceType/action filtering and a before/after diff view (both missing), and build a 'promotion history' view analogous to Retool's Deployment Dashboard (status/trigger/logs + rollback links). Don't over-engineer per-element failure granularity beyond what Retool documents.
14. Concurrency: with immutable versions + last-write-wins labels, conflicts are mostly avoided; if drafts/branches are added, define optimistic-concurrency (updatedAt) and conflict UX. Decide whether a draft state per entity (cheaper) replaces full branching. Note Retool uses cherry-pick (never rebase) to preserve linear history — only relevant if a Git layer is adopted.
15. Read-only/locked deployment targets: do we need a project/environment 'locked' flag (analogous to VERSION_CONTROL_LOCKED, self-hosted 2.91+) that blocks config CUD regardless of role, with carve-outs (allow release/promotion ops; allow admin delete of unprotected entities) mirroring Retool's exceptions, separate from VIEWER membership?
16. Entitlement & OSS scope: Retool's entire Source Control is Enterprise-licensed. Which parts ship in Langfuse OSS vs. Enterprise? Protected labels and audit logs are already Enterprise-gated; decide whether promotion/approval is OSS-core or gated, to avoid fragmenting the deployment story.
17. Per-space/per-project config autonomy: Retool recommends configuring source control per-space so teams work independently (each space -> separate repo). If a promotion system is built, decide whether config/promotion settings are per-project (the Langfuse 'space' analog) or org-wide, and who can configure them (org admin vs project admin).

---

# Part E — Where this goes next

> **Update (2026-06-18):** Decisions have since been made and the spec written — see `docs/superpowers/specs/2026-06-18-langfuse-source-control-design.md`. The "native-DB" thesis below was **superseded**: because the target topology is *separate Langfuse deployments per environment*, a pure-DB approach cannot cross the instance boundary, so the chosen architecture is **Git-backed (Retool-faithful) with DB-native authoring + a shared Git substrate for protection/versioning/promotion**. Read the spec for the actual design; the analysis below is preserved as the original research conclusion.

This document is the **research/reverse-engineering** deliverable. The next deliverables are produced through the brainstorming → spec → plan flow:

1. **Resolve the open design questions in Part D** — starting with the few that gate everything else (mechanism: native-DB vs. Git-mirror vs. hybrid; environment topology; OSS-vs-Enterprise scope; the v1 promotable entity set).
2. **Write the design spec** for the Langfuse "source control / promotion / protection" feature, scoped to the agreed decisions.
3. **Write the implementation plan.**

The guiding adaptation thesis from the mapping: Langfuse should **not** clone Retool's external-Git/PR architecture wholesale (it inherits Retool's unresolved fragilities — linear-history requirement, undocumented merge-strategy compatibility, brittle out-of-band recovery). Langfuse already has the strongest primitive Retool lacks an internal version of — **immutable versions + label-based instant deploy** — plus an audit log and additive RBAC. The highest-leverage path is to **generalize the prompt model (immutable versions + protected labels + commit messages + readable diff) across entities, add an internal promotion/approval workflow with a dedicated RBAC scope, and add deployment-target semantics** — capturing Retool's *governance outcomes* with a much smaller, DB-native surface.

---

# Part F — Live-repo validation (CialDNB/retool-apps, 2026-06-20)

The reverse-engineered model was checked against a **real Retool source-control repository** (~5,600 tracked files) cloned to a temp dir. This validates the inferred model and feeds the spec's v3 revisions.

## Confirmed
- **Serialization:** Toolscript `.rsx` (1,238 files) is real; `.gitattributes` sets `*.rsx linguist-language=TSX` — which explains the `.rsx`-vs-`.tsx` doc inconsistency Part A flagged. App = `main.rsx` (`<App><Include src="./src/page1.rsx"/></App>`) + `metadata.json` + `src/*.rsx` (components) + `lib/*.{sql,soql,js,query,json}` (extracted bodies). Dominant metadata format is `.yml` (1,088 files).
- **Secrets:** resources are tracked `environment: "production"` only, and **true secrets are omitted** — the demo S3 resource serialized `s3_access_key_id` (non-secret id, len 20) but `s3_secret_access_key_id` as an empty string. Confirms "secrets never serialized" for the genuinely-secret fields.
- **Topology:** a single shared repo; branch-per-change named **`<user>/<op>-commit-<shorthash>`** (`protect-commit`, `unprotect-commit`, `update-commit`), plus many human feature branches.
- **Protection membership:** `.retool/protected-apps.yaml` is literally just `version: 2.0.0` — a **format-version marker, not a registry**. Protection is determined by **presence in the repo** (validates the spec's DB `ProtectedEntity` table for membership rather than a repo manifest list).
- A protect/update commit also bootstraps `.gitattributes`, `README.md`, `.vscode/settings.json`, and the format marker, and adds large machine files (`.positions.json` ~277 lines, `functions.rsx`, per-page `.positions/`).

## Surprises → spec v3 changes
1. **Cross-references use stable UUIDs, not names.** A query's `metadata.json` is `{ uuid, resourceName: "<uuid>", version }` — `resourceName` is the resource's **UUID**, and the query folder is `<name>-<uuid8>` (the uuid prefix). Retool keeps UUIDs identical across instances rather than rewriting names. → **Spec D10 / §6.2 / §5.4 revised** to a stable `sourceControlId` UUID identity; the prior logical-name-rewriting approach is dropped. Renames become allowed (identity survives).
2. **`.gitattributes` is a diff-quality tool.** Retool marks `.positions.json`/`.mobile_positions.json`/`.defaults.json` as `linguist-generated=true` so GitHub collapses them in PR diffs. → **Spec D11 / §5.2 / §6.4** add `.gitattributes` + first-protect bootstrap.
3. **Name encoding.** Query paths URL-encode names (`count%20per%20week`, `%5BAutobahn%5D`); apps/resources use raw names with spaces (`[demo] s3`). → Spec §5.2 standardizes on `<url-encoded-name>-<uuid8>`.
4. **Multi-instance is the minority case.** This org has **no `manifests/` or `dist/`** — only the protect/branch/PR base. → Reinforces the spec's phasing (base first; manifests are a later layer).

## ⚠️ Security finding (the inspected repo, not Langfuse)
While verifying the secrets claim, app/query **logic** was found to contain hardcoded secrets — a ~60-char bearer token inlined in a query's REST `Authorization` header (`queries/query1-dfb62e15/query.rsx`), plus ~3 files with `Bearer <token>` values — committed in plaintext and immutable in git history. This is exactly the leak the spec's §16.3 warns about and validates §16.4 (mandatory pre-commit secret scan + consented data-export). **Recommendation to the repo owner: rotate those tokens and move them to Retool-managed resource auth / secrets.**
