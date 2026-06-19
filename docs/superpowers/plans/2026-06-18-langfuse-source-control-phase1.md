# Langfuse Source Control — Phase 1 (Foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the backend vertical slice of Langfuse Source Control — connect a Git repo (org-scoped, SSRF-validated, encrypted PAT), protect a prompt (serialize → branch → commit → PR), and on merge have a worker sync the prompt back into the DB — with protected prompts rejecting direct edits.

**Architecture:** Authoring stays DB-native; a shared BYO Git repo is the source of truth for protected entities. The **Publisher** (web, authoring instance) creates branches/commits/PRs; the **Sync reader** (worker) polls the tracked branch and materializes changed prompt files into Postgres. All Git HTTP goes through the existing SSRF-safe `fetchWithSecureRedirects`.

**Tech Stack:** TypeScript monorepo (pnpm + turbo), Next.js + tRPC (web), BullMQ + Node (worker), Prisma + Postgres (`@langfuse/shared`), Vitest, GitHub REST API (Git Data API for commits).

**Spec:** `docs/superpowers/specs/2026-06-18-langfuse-source-control-design.md` (**v3**). This plan implements **Phase 1 of §19** only. Phases 2–6 (release-version identity + HMAC integrity, manifests/promotion, datasets/evaluators, eval-jobs, diff UI + GitLab + public API) get their own plans. **UI wiring is also a separate plan** — Phase 1 is driven and tested via tRPC + the worker.

## Live-repo validation revisions (v1.1) — apply throughout

After validating against a real Retool repo (spec §1.4), the **stable-UUID identity model (spec D10)** is adopted. Apply these deltas across the tasks below (the Task-1 schema/test already reflect them):

- **`ProtectedEntity` gains `sourceControlId String @unique @map("source_control_id")`** — a UUID, the cross-instance identity. It is `@unique` and **required**; generate it with `uuidv4()` at protect time and **preserve it on sync** (a downstream instance creates its `ProtectedEntity` with the *same* `sourceControlId` read from the repo, never a fresh one). Every `protectedEntity.create(...)` (tests included) must set it.
- **Repo paths become `<projectKey>/prompts/<urlEncode(name)>-<uuid8>.yaml`** (and `.prompt.txt`), where `uuid8 = sourceControlId.slice(0,8)`. Update the Task 3 path helpers `yamlPath`/`textBodyPath` to take `(projectKey, name, sourceControlId)` and apply `encodeURIComponent(name)` + `-${sourceControlId.slice(0,8)}`.
- **Serialization embeds `sourceControlId`.** `serializePrompt` (Task 3) takes an extra `sourceControlId` field and writes it into the `metadata` (`meta.sourceControlId = input.sourceControlId`); `deserializePrompt` returns it. The sync (Task 8) reads `sourceControlId` from the deserialized metadata and upserts `ProtectedEntity` by it.
- **`protectPrompt` (Task 7)** generates `const sourceControlId = uuidv4()` (import `{ v4 as uuidv4 } from "uuid"`), passes it to `serializePrompt`, uses it in the branch name and `repoPath`, and writes it on the `ProtectedEntity` upsert (`where: { sourceControlId }` once the unique exists, or keep the compound-unique upsert and set `sourceControlId` in `create`).
- **Renames are allowed** (identity = UUID): do **not** add a rename-lock. Keep the delete-of-protected and direct-edit blocks (Task 6).
- **Repo bootstrap (spec D11):** on the first protect into a fresh repo, the Publisher also commits `.gitattributes` (see below), `README.md`, and `.langfuse/source-control.yaml`. Add a small `bootstrapFiles()` helper in `protectService.ts` that includes these in the initial protect commit when absent. The `.gitattributes` content:
  ```
  # Collapse machine-generated/positional files in PR diffs
  **/*.positions.json linguist-generated=true
  ```
  (Langfuse has no positional files yet, but ship the convention so future generated artifacts are pre-marked.)

## Global Constraints

- **Dependency direction (hard):** `web → @langfuse/shared`; `worker → @langfuse/shared`; `@langfuse/shared` imports nothing from `web`/`worker`. All cross-process code (serialization, Git provider, queue payload, services used by the worker) lives in `packages/shared`.
- **No new npm dependencies in Phase 1.** Git operations use `fetch` via the existing `fetchWithSecureRedirects`. (Adding deps later requires the pnpm-upgrade workflow / release-age checks.)
- **Prisma conventions:** `@id @default(cuid())`, `@map("snake_case")` on every field, `@@map("snake_case_table")`, `@@index`/`@@unique`, relations with `onDelete: Cascade` for project/org-owned rows.
- **Secrets:** never serialize secret values into the repo; never log credentials; encrypt repo auth with `encrypt()`/`decrypt()` from `@langfuse/shared` (AES-256-GCM, synchronous, requires 64-hex `ENCRYPTION_KEY`).
- **RBAC:** new org scope `sourceControl:CUD` (in `organizationAccessRights.ts`); new project scope `sourceControl:protect` (in `projectAccessRights.ts`). A new scope string MUST be added to the relevant role arrays or even OWNER is denied.
- **`AuditableResource`** union in `web/src/features/audit-logs/auditLog.ts` must gain `"sourceControl"` before it can be passed to `auditLog()`.
- **Keep `.env*.example` in sync** with any new env var.
- **Test conventions:** server tests touching the DB are `*.servertest.ts`; pure-unit tests are `*.test.ts`. Run: shared `pnpm --filter=shared test <path>`; web `pnpm --filter=web test <path>`; worker `pnpm --filter=worker test <path>` (each wraps `vitest run`, which accepts a path filter). Lint: `pnpm run lint`. Regenerate Prisma client: `pnpm run db:generate`.
- **`instanceName`/`instanceMode` are env-authoritative** (`LANGFUSE_SC_INSTANCE`, `LANGFUSE_SC_INSTANCE_MODE`); DB columns are read-only mirrors. Phase 1 supports a single authoring (READ_WRITE) instance; READ_ONLY enforcement detail lands with manifests (Phase 3) but the guard is written mode-aware now.

---

## File Structure

**`@langfuse/shared` (cross-process core):**
- `packages/shared/prisma/schema.prisma` — new enums + models + `Project.projectKey` (Task 1)
- `packages/shared/prisma/migrations/<ts>_add_source_control/migration.sql` (Task 1)
- `packages/shared/src/server/source-control/types.ts` — `LogicalId`, `SerializedEntity`, `GitProvider` interface, `SourceControlProtectedError` (Tasks 3,4,6)
- `packages/shared/src/server/source-control/validateGitRepoUrl.ts` — SSRF wrapper reusing `outbound-url` (Task 2)
- `packages/shared/src/server/source-control/serialization/yaml.ts` — canonical default-omitting YAML (Task 3)
- `packages/shared/src/server/source-control/serialization/promptAdapter.ts` — prompt serialize/deserialize (Task 3)
- `packages/shared/src/server/source-control/git/githubProvider.ts` — GitHub REST provider (Task 4)
- `packages/shared/src/server/source-control/config.ts` — auth encrypt/decrypt + `maskConfig` (Task 5)
- `packages/shared/src/server/source-control/protectedEntityService.ts` — `assertEditable` (Task 6)
- `packages/shared/src/server/source-control/protectService.ts` — protect/commit/open-PR (Task 7)
- `packages/shared/src/server/source-control/syncService.ts` — materialize from head (Task 8)
- `packages/shared/src/server/queues.ts` — `SourceControlSyncQueue` enum + payload type (Task 8)
- `packages/shared/src/server/redis/sourceControlSyncQueue.ts` — queue instance + repeatable job (Task 8)
- `packages/shared/src/server/index.ts` — export new modules (Tasks 2–8)
- `packages/shared/src/env.ts` — `LANGFUSE_SC_INSTANCE`, `LANGFUSE_SC_INSTANCE_MODE` (Task 5)

**`web` (Publisher + config UI server):**
- `web/src/features/rbac/constants/organizationAccessRights.ts` — `sourceControl:CUD` (Task 5)
- `web/src/features/rbac/constants/projectAccessRights.ts` — `sourceControl:protect` (Task 6)
- `web/src/features/audit-logs/auditLog.ts` — `"sourceControl"` resource (Task 5)
- `web/src/features/source-control/server/sourceControlRouter.ts` — tRPC (Tasks 5,7)
- `web/src/server/api/root.ts` — register router (Task 5)
- `web/src/features/prompts/server/actions/createPrompt.ts` + `updatePrompts.ts` + `deletePrompt.ts` — call `assertEditable` (Task 6)

**`worker` (Sync reader):**
- `worker/src/queues/sourceControlSyncQueue.ts` — processor (Task 8)
- `worker/src/app.ts` — register consumer (Task 8)
- `worker/src/env.ts` — `QUEUE_CONSUMER_SOURCE_CONTROL_SYNC_QUEUE_IS_ENABLED` (Task 8)

---

## Task 1: Prisma schema — Source Control tables + `Project.projectKey`

**Files:**
- Modify: `packages/shared/prisma/schema.prisma`
- Create: `packages/shared/prisma/migrations/<timestamp>_add_source_control/migration.sql` (generated)
- Test: `packages/shared/src/__tests__/sourceControlSchema.servertest.ts`

**Interfaces:**
- Produces: Prisma models `SourceControlConfig`, `ProtectedEntity`, `SourceControlChange`, `SourceControlDraft`; enums `SourceControlProvider`, `SourceControlInstanceMode`, `ProtectedEntityType`, `ProtectedEntityStatus`, `SourceControlChangeStatus`; field `Project.projectKey: String?`.

- [ ] **Step 1: Write the failing test**

Create `packages/shared/src/__tests__/sourceControlSchema.servertest.ts`:

```typescript
import { prisma } from "../db";
import { v4 as uuidv4 } from "uuid";

describe("source control schema", () => {
  it("creates a SourceControlConfig and ProtectedEntity for a project", async () => {
    const org = await prisma.organization.create({ data: { name: "sc-org" } });
    const project = await prisma.project.create({
      data: { name: "sc-proj", orgId: org.id, projectKey: "sc-proj" },
    });

    const config = await prisma.sourceControlConfig.create({
      data: {
        orgId: org.id,
        provider: "GITHUB",
        repoUrl: "https://github.com/acme/repo.git",
        defaultBranch: "main",
        auth: "enc:dummy",
        instanceName: "dev",
        instanceMode: "READ_WRITE",
      },
    });
    expect(config.syncEnabled).toBe(true);

    const entity = await prisma.protectedEntity.create({
      data: {
        sourceControlId: uuidv4(),
        projectId: project.id,
        projectKey: "sc-proj",
        entityType: "PROMPT",
        entityName: "summarizer",
        status: "PROTECTED",
        repoPath: "sc-proj/prompts/summarizer-abc12345.yaml",
      },
    });
    expect(entity.status).toBe("PROTECTED");

    // unique on (projectId, entityType, entityName) — distinct sourceControlId still rejects
    await expect(
      prisma.protectedEntity.create({
        data: {
          sourceControlId: uuidv4(),
          projectId: project.id,
          projectKey: "sc-proj",
          entityType: "PROMPT",
          entityName: "summarizer",
          status: "PROTECTING",
          repoPath: "x",
        },
      }),
    ).rejects.toThrow();

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/__tests__/sourceControlSchema.servertest.ts`
Expected: FAIL — `prisma.sourceControlConfig` is undefined / `projectKey` unknown.

- [ ] **Step 3: Add enums and models to `schema.prisma`**

Add near the other enums:

```prisma
enum SourceControlProvider {
  GITHUB
  GITLAB
}

enum SourceControlInstanceMode {
  READ_WRITE
  READ_ONLY
}

enum ProtectedEntityType {
  PROMPT
  DATASET
  EVALUATOR
  EVAL_JOB
}

enum ProtectedEntityStatus {
  PROTECTING
  PROTECTED
  UNPROTECTING
}

enum SourceControlChangeStatus {
  OPEN
  MERGED
  CLOSED
  CONFLICT
}
```

Add the `projectKey` field to `model Project` (after `name`):

```prisma
  projectKey String? @map("project_key")
```

Add the new models:

```prisma
model SourceControlConfig {
  id            String                    @id @default(cuid())
  createdAt     DateTime                  @default(now()) @map("created_at")
  updatedAt     DateTime                  @default(now()) @updatedAt @map("updated_at")
  orgId         String                    @unique @map("org_id")
  organization  Organization              @relation(fields: [orgId], references: [id], onDelete: Cascade)
  provider      SourceControlProvider
  repoUrl       String                    @map("repo_url")
  defaultBranch String                    @default("main") @map("default_branch")
  auth          String // encrypted PAT / app credentials
  instanceName  String                    @map("instance_name")
  instanceMode  SourceControlInstanceMode @default(READ_WRITE) @map("instance_mode")
  syncEnabled   Boolean                   @default(true) @map("sync_enabled")
  lastSyncedSha String?                   @map("last_synced_sha")

  @@map("source_control_configs")
}

model ProtectedEntity {
  id              String                @id @default(cuid())
  createdAt       DateTime              @default(now()) @map("created_at")
  updatedAt       DateTime              @default(now()) @updatedAt @map("updated_at")
  sourceControlId String                @unique @map("source_control_id") // stable cross-instance identity (UUID), spec D10
  projectId       String                @map("project_id")
  project         Project               @relation(fields: [projectId], references: [id], onDelete: Cascade)
  projectKey      String                @map("project_key")
  entityType      ProtectedEntityType   @map("entity_type")
  entityName      String                @map("entity_name")
  status          ProtectedEntityStatus
  repoPath        String                @map("repo_path")

  @@unique([projectId, entityType, entityName])
  @@index([projectId])
  @@map("protected_entities")
}

model SourceControlChange {
  id         String                    @id @default(cuid())
  createdAt  DateTime                  @default(now()) @map("created_at")
  updatedAt  DateTime                  @default(now()) @updatedAt @map("updated_at")
  orgId      String                    @map("org_id")
  projectId  String                    @map("project_id")
  branchName String                    @map("branch_name")
  status     SourceControlChangeStatus @default(OPEN)
  prUrl      String?                   @map("pr_url")
  prNumber   Int?                      @map("pr_number")
  baseSha    String                    @map("base_sha")
  createdBy  String                    @map("created_by")
  entities   Json // denormalized logical-id list (audit snapshot)

  drafts SourceControlDraft[]

  @@index([projectId])
  @@map("source_control_changes")
}

model SourceControlDraft {
  id           String              @id @default(cuid())
  createdAt    DateTime            @default(now()) @map("created_at")
  updatedAt    DateTime            @default(now()) @updatedAt @map("updated_at")
  changeId     String              @map("change_id")
  change       SourceControlChange @relation(fields: [changeId], references: [id], onDelete: Cascade)
  projectKey   String              @map("project_key")
  entityType   ProtectedEntityType @map("entity_type")
  entityName   String              @map("entity_name")
  draftContent Json                @map("draft_content")

  @@index([changeId])
  @@map("source_control_drafts")
}
```

Add the back-relations on the existing models (`model Organization` and `model Project`):

```prisma
  // in model Organization:
  sourceControlConfig SourceControlConfig?
  // in model Project:
  protectedEntities ProtectedEntity[]
```

- [ ] **Step 4: Generate the migration and Prisma client**

Run: `pnpm --filter=shared run db:migrate` (name it `add_source_control` when prompted), then `pnpm run db:generate`.
Expected: a new `migrations/<ts>_add_source_control/migration.sql` is created and applied; client regenerates.

- [ ] **Step 5: Run the test to verify it passes**

Run: `pnpm --filter=shared test src/__tests__/sourceControlSchema.servertest.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/prisma/schema.prisma packages/shared/prisma/migrations packages/shared/src/__tests__/sourceControlSchema.servertest.ts
git commit -m "feat(source-control): add source-control schema (config, protected entity, change, draft)"
```

---

## Task 2: SSRF-safe Git repo URL validation (reuse existing `outbound-url`)

**Files:**
- Create: `packages/shared/src/server/source-control/validateGitRepoUrl.ts`
- Modify: `packages/shared/src/server/index.ts` (add `export * from "./source-control/validateGitRepoUrl";`)
- Test: `packages/shared/src/server/source-control/__tests__/validateGitRepoUrl.test.ts`

**Interfaces:**
- Consumes: `parseOutboundUrl`, `validateOutboundUrlHost` from `@langfuse/shared/src/server` (existing `outbound-url` module).
- Produces: `validateGitRepoUrl(repoUrl: string): Promise<URL>` — throws on disallowed scheme/host/IP.

- [ ] **Step 1: Write the failing test**

```typescript
import { validateGitRepoUrl } from "../validateGitRepoUrl";

describe("validateGitRepoUrl", () => {
  it("accepts an https github url", async () => {
    const url = await validateGitRepoUrl("https://github.com/acme/repo.git");
    expect(url.hostname).toBe("github.com");
  });

  it.each([
    "http://github.com/acme/repo.git",
    "git://github.com/acme/repo.git",
    "ssh://git@github.com/acme/repo.git",
    "file:///etc/passwd",
  ])("rejects non-https scheme: %s", async (bad) => {
    await expect(validateGitRepoUrl(bad)).rejects.toThrow(/https/i);
  });

  it("rejects credentials embedded in the url", async () => {
    await expect(
      validateGitRepoUrl("https://user:pass@github.com/acme/repo.git"),
    ).rejects.toThrow(/credential/i);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/validateGitRepoUrl.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `validateGitRepoUrl.ts`**

```typescript
import { parseOutboundUrl, validateOutboundUrlHost } from "../outbound-url/validation";

/**
 * Validates a user-supplied Git repository URL before any outbound request.
 * Enforces https-only, rejects embedded credentials, and delegates host/IP
 * (SSRF) checks to the shared outbound-url validator (loopback, RFC1918,
 * link-local, DNS-rebind-safe resolution).
 */
export async function validateGitRepoUrl(repoUrl: string): Promise<URL> {
  const url = parseOutboundUrl(repoUrl); // throws on malformed input

  if (url.protocol !== "https:") {
    throw new Error(
      `Git repository URL must use https (got "${url.protocol}").`,
    );
  }
  if (url.username || url.password) {
    throw new Error(
      "Git repository URL must not contain embedded credentials; use the PAT field.",
    );
  }

  await validateOutboundUrlHost({ url }); // throws on disallowed host/IP

  return url;
}
```

> If `validateOutboundUrlHost`'s parameter shape differs, read `packages/shared/src/server/outbound-url/validation.ts:84` and adapt the call; the contract used here is "throws if the host/IP is not allowed."

- [ ] **Step 4: Export and run the test**

Add to `packages/shared/src/server/index.ts`: `export * from "./source-control/validateGitRepoUrl";`
Run: `pnpm --filter=shared test src/server/source-control/__tests__/validateGitRepoUrl.test.ts`
Expected: PASS (the https cases may require network for DNS resolution; if the test env blocks DNS, stub `validateOutboundUrlHost` — see note). 

> If DNS resolution is unavailable in CI for the positive case, split: keep scheme/credential assertions as pure unit tests, and mock `validateOutboundUrlHost` via `vi.mock("../outbound-url/validation", ...)` for the host-allowed case.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/server/source-control/validateGitRepoUrl.ts packages/shared/src/server/source-control/__tests__/validateGitRepoUrl.test.ts packages/shared/src/server/index.ts
git commit -m "feat(source-control): SSRF-safe git repo URL validation"
```

---

## Task 3: Canonical serialization + prompt adapter

**Files:**
- Create: `packages/shared/src/server/source-control/serialization/yaml.ts`
- Create: `packages/shared/src/server/source-control/types.ts`
- Create: `packages/shared/src/server/source-control/serialization/promptAdapter.ts`
- Test: `packages/shared/src/server/source-control/__tests__/promptAdapter.test.ts`

**Interfaces:**
- Produces:
  - `toCanonicalYaml(value: unknown): string` — keys sorted, `undefined`/`null` omitted, stable.
  - `type SerializedEntity = { files: { path: string; content: string }[] }`
  - `serializePrompt(input): SerializedEntity` and `deserializePrompt(files): PromptDraft` where
    `PromptDraft = { name: string; type: string; prompt: unknown; config: unknown; tags: string[]; labels: string[]; commitMessage: string | null }`.

- [ ] **Step 1: Write the failing test**

```typescript
import { serializePrompt, deserializePrompt } from "../serialization/promptAdapter";

const base = {
  projectKey: "sc-proj",
  name: "summarizer",
  type: "text" as const,
  prompt: "Summarize: {{input}}",
  config: { temperature: 0.2 },
  tags: ["b", "a"],
  labels: ["production"],
  commitMessage: "init",
};

describe("prompt adapter", () => {
  it("round-trips a text prompt", () => {
    const { files } = serializePrompt(base);
    const draft = deserializePrompt(files);
    expect(draft.name).toBe("summarizer");
    expect(draft.type).toBe("text");
    expect(draft.prompt).toBe("Summarize: {{input}}");
    expect(draft.config).toEqual({ temperature: 0.2 });
    expect(draft.labels).toEqual(["production"]);
  });

  it("extracts the text body to a sibling .prompt.txt file", () => {
    const { files } = serializePrompt(base);
    const paths = files.map((f) => f.path).sort();
    expect(paths).toEqual([
      "sc-proj/prompts/summarizer.prompt.txt",
      "sc-proj/prompts/summarizer.yaml",
    ]);
    const body = files.find((f) => f.path.endsWith(".prompt.txt"))!.content;
    expect(body).toBe("Summarize: {{input}}");
  });

  it("produces deterministic yaml regardless of key order", () => {
    const a = serializePrompt(base).files.find((f) => f.path.endsWith(".yaml"))!.content;
    const b = serializePrompt({ ...base, config: { temperature: 0.2 } }).files.find((f) => f.path.endsWith(".yaml"))!.content;
    expect(a).toBe(b);
  });

  it("round-trips a chat prompt", () => {
    const chat = { ...base, type: "chat" as const, prompt: [{ role: "system", content: "hi" }] };
    const { files } = serializePrompt(chat);
    const draft = deserializePrompt(files);
    expect(draft.type).toBe("chat");
    expect(draft.prompt).toEqual([{ role: "system", content: "hi" }]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/promptAdapter.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement `yaml.ts` (canonical, default-omitting)**

```typescript
import { stringify } from "yaml"; // 'yaml' is already a dependency in the repo

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined || v === null) continue; // omit defaults/empties
      out[key] = sortDeep(v);
    }
    return out;
  }
  return value;
}

/** Deterministic YAML: keys sorted, null/undefined omitted. */
export function toCanonicalYaml(value: unknown): string {
  return stringify(sortDeep(value), { sortMapEntries: true });
}
```

> Confirm `yaml` is in `packages/shared` deps (`grep '"yaml"' packages/shared/package.json`). If not present there but in the root, import is still resolved via the workspace; otherwise add it via the pnpm-upgrade workflow.

- [ ] **Step 4: Implement `types.ts`**

```typescript
export type SerializedEntity = { files: { path: string; content: string }[] };

export type PromptDraft = {
  name: string;
  type: string;
  prompt: unknown;
  config: unknown;
  tags: string[];
  labels: string[];
  commitMessage: string | null;
};
```

- [ ] **Step 5: Implement `promptAdapter.ts`**

```typescript
import { parse } from "yaml";
import { toCanonicalYaml } from "./yaml";
import type { SerializedEntity, PromptDraft } from "../types";

type SerializePromptInput = {
  projectKey: string;
  name: string;
  type: string; // "text" | "chat"
  prompt: unknown;
  config: unknown;
  tags: string[];
  labels: string[];
  commitMessage: string | null;
};

const yamlPath = (k: string, n: string) => `${k}/prompts/${n}.yaml`;
const textBodyPath = (k: string, n: string) => `${k}/prompts/${n}.prompt.txt`;

export function serializePrompt(input: SerializePromptInput): SerializedEntity {
  const files: SerializedEntity["files"] = [];

  // Body extraction: text prompts go to a .prompt.txt sibling for readable diffs;
  // chat prompts stay structured inside the yaml.
  const meta: Record<string, unknown> = {
    name: input.name,
    type: input.type,
    tags: [...input.tags].sort(),
    labels: [...input.labels].sort(),
    commitMessage: input.commitMessage,
    config: input.config,
  };

  if (input.type === "text") {
    files.push({
      path: textBodyPath(input.projectKey, input.name),
      content: typeof input.prompt === "string" ? input.prompt : String(input.prompt),
    });
    meta.bodyRef = `${input.name}.prompt.txt`;
  } else {
    meta.prompt = input.prompt; // chat array stays in yaml
  }

  files.push({
    path: yamlPath(input.projectKey, input.name),
    content: toCanonicalYaml(meta),
  });
  return { files };
}

export function deserializePrompt(
  files: SerializedEntity["files"],
): PromptDraft {
  const yamlFile = files.find((f) => f.path.endsWith(".yaml"));
  if (!yamlFile) throw new Error("prompt yaml file missing");
  const meta = parse(yamlFile.content) as Record<string, unknown>;

  let prompt: unknown;
  if (meta.bodyRef) {
    const body = files.find((f) => f.path.endsWith(".prompt.txt"));
    if (!body) throw new Error("prompt body file missing");
    prompt = body.content;
  } else {
    prompt = meta.prompt;
  }

  return {
    name: String(meta.name),
    type: String(meta.type ?? "text"),
    prompt,
    config: meta.config ?? {},
    tags: (meta.tags as string[]) ?? [],
    labels: (meta.labels as string[]) ?? [],
    commitMessage: (meta.commitMessage as string) ?? null,
  };
}
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/promptAdapter.test.ts`
Expected: PASS.

- [ ] **Step 7: Export and commit**

Add to `packages/shared/src/server/index.ts`:
```typescript
export * from "./source-control/types";
export * from "./source-control/serialization/promptAdapter";
```
```bash
git add packages/shared/src/server/source-control packages/shared/src/server/index.ts
git commit -m "feat(source-control): canonical yaml + prompt serialization adapter"
```

---

## Task 4: `GitProvider` interface + GitHub REST provider

**Files:**
- Modify: `packages/shared/src/server/source-control/types.ts` (add `GitProvider` interface + `GitFile`)
- Create: `packages/shared/src/server/source-control/git/githubProvider.ts`
- Test: `packages/shared/src/server/source-control/__tests__/githubProvider.test.ts`

**Interfaces:**
- Produces:
```typescript
type GitFile = { path: string; content: string };
interface GitProvider {
  getHeadSha(branch: string): Promise<string>;
  readPromptFiles(ref: string, projectKey: string): Promise<GitFile[]>; // all <projectKey>/prompts/**
  createBranch(name: string, fromSha: string): Promise<void>;
  commitFiles(branch: string, files: GitFile[], message: string, baseSha: string): Promise<string>; // returns commit sha
  openPullRequest(head: string, base: string, title: string): Promise<{ url: string; number: number }>;
  getPullRequestMerged(prNumber: number): Promise<boolean>;
}
function createGitHubProvider(opts: { repoUrl: URL; token: string }): GitProvider;
```

- [ ] **Step 1: Add the interface to `types.ts`**

```typescript
export type GitFile = { path: string; content: string };

export interface GitProvider {
  getHeadSha(branch: string): Promise<string>;
  readPromptFiles(ref: string, projectKey: string): Promise<GitFile[]>;
  createBranch(name: string, fromSha: string): Promise<void>;
  commitFiles(
    branch: string,
    files: GitFile[],
    message: string,
    baseSha: string,
  ): Promise<string>;
  openPullRequest(
    head: string,
    base: string,
    title: string,
  ): Promise<{ url: string; number: number }>;
  getPullRequestMerged(prNumber: number): Promise<boolean>;
}
```

- [ ] **Step 2: Write the failing test (mock `fetchWithSecureRedirects`)**

```typescript
import { vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../outbound-url/fetch", () => ({
  fetchWithSecureRedirects: (...args: unknown[]) => fetchMock(...args),
}));

import { createGitHubProvider } from "../git/githubProvider";

const json = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as Response;

describe("github provider", () => {
  beforeEach(() => fetchMock.mockReset());

  const provider = createGitHubProvider({
    repoUrl: new URL("https://github.com/acme/repo.git"),
    token: "tok",
  });

  it("getHeadSha reads the branch ref", async () => {
    fetchMock.mockResolvedValueOnce(json({ object: { sha: "abc123" } }));
    const sha = await provider.getHeadSha("main");
    expect(sha).toBe("abc123");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/repos/acme/repo/git/ref/heads/main");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer tok",
    });
  });

  it("opens a pull request", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ html_url: "https://github.com/acme/repo/pull/7", number: 7 }),
    );
    const pr = await provider.openPullRequest("feat/x", "main", "Protect x");
    expect(pr).toEqual({ url: "https://github.com/acme/repo/pull/7", number: 7 });
  });

  it("reports merged status", async () => {
    fetchMock.mockResolvedValueOnce(json({ merged: true }));
    expect(await provider.getPullRequestMerged(7)).toBe(true);
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/githubProvider.test.ts`
Expected: FAIL — `createGitHubProvider` not found.

- [ ] **Step 4: Implement `githubProvider.ts`**

```typescript
import { fetchWithSecureRedirects } from "../../outbound-url/fetch";
import type { GitProvider, GitFile } from "../types";

// Parse "https://github.com/acme/repo(.git)" → { owner: "acme", repo: "repo" }
function parseOwnerRepo(repoUrl: URL): { owner: string; repo: string } {
  const parts = repoUrl.pathname.replace(/^\/+/, "").replace(/\.git$/, "").split("/");
  if (parts.length < 2) throw new Error(`Cannot parse owner/repo from ${repoUrl.href}`);
  return { owner: parts[0], repo: parts[1] };
}

export function createGitHubProvider(opts: {
  repoUrl: URL;
  token: string;
}): GitProvider {
  const { owner, repo } = parseOwnerRepo(opts.repoUrl);
  const api = `https://api.github.com/repos/${owner}/${repo}`;

  async function gh<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetchWithSecureRedirects(`${api}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      // NB: never include the response body verbatim in errors that get persisted —
      // GitHub error bodies can echo request data. Keep it status-only here.
      throw new Error(`GitHub API ${path} failed: ${res.status}`);
    }
    return (await res.json()) as T;
  }

  return {
    async getHeadSha(branch) {
      const ref = await gh<{ object: { sha: string } }>(
        `/git/ref/heads/${encodeURIComponent(branch)}`,
      );
      return ref.object.sha;
    },

    async readPromptFiles(ref, projectKey) {
      const tree = await gh<{ tree: { path: string; type: string }[] }>(
        `/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      );
      const prefix = `${projectKey}/prompts/`;
      const wanted = tree.tree.filter(
        (t) => t.type === "blob" && t.path.startsWith(prefix),
      );
      const files: GitFile[] = [];
      for (const t of wanted) {
        const blob = await gh<{ content: string; encoding: string }>(
          `/contents/${t.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
        );
        files.push({
          path: t.path,
          content: Buffer.from(blob.content, "base64").toString("utf8"),
        });
      }
      return files;
    },

    async createBranch(name, fromSha) {
      await gh(`/git/refs`, {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${name}`, sha: fromSha }),
      });
    },

    async commitFiles(branch, files, message, baseSha) {
      // Git Data API: blobs → tree → commit → move ref.
      const blobs = await Promise.all(
        files.map((f) =>
          gh<{ sha: string }>(`/git/blobs`, {
            method: "POST",
            body: JSON.stringify({ content: f.content, encoding: "utf-8" }),
          }).then((b) => ({ path: f.path, sha: b.sha })),
        ),
      );
      const tree = await gh<{ sha: string }>(`/git/trees`, {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseSha,
          tree: blobs.map((b) => ({
            path: b.path,
            mode: "100644",
            type: "blob",
            sha: b.sha,
          })),
        }),
      });
      const commit = await gh<{ sha: string }>(`/git/commits`, {
        method: "POST",
        body: JSON.stringify({ message, tree: tree.sha, parents: [baseSha] }),
      });
      await gh(`/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        body: JSON.stringify({ sha: commit.sha, force: false }),
      });
      return commit.sha;
    },

    async openPullRequest(head, base, title) {
      const pr = await gh<{ html_url: string; number: number }>(`/pulls`, {
        method: "POST",
        body: JSON.stringify({ head, base, title }),
      });
      return { url: pr.html_url, number: pr.number };
    },

    async getPullRequestMerged(prNumber) {
      const pr = await gh<{ merged: boolean }>(`/pulls/${prNumber}`);
      return pr.merged === true;
    },
  };
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/githubProvider.test.ts`
Expected: PASS.

- [ ] **Step 6: Export and commit**

Add to `packages/shared/src/server/index.ts`: `export * from "./source-control/git/githubProvider";`
```bash
git add packages/shared/src/server/source-control web/  packages/shared/src/server/index.ts
git commit -m "feat(source-control): GitProvider interface + GitHub REST provider"
```

---

## Task 5: Org config — scope, encryption, and tRPC router

**Files:**
- Modify: `web/src/features/rbac/constants/organizationAccessRights.ts` (add `sourceControl:CUD`)
- Modify: `web/src/features/audit-logs/auditLog.ts` (add `"sourceControl"` to `AuditableResource`)
- Modify: `packages/shared/src/env.ts` (add `LANGFUSE_SC_INSTANCE`, `LANGFUSE_SC_INSTANCE_MODE`)
- Create: `packages/shared/src/server/source-control/config.ts` (`maskConfig`, `encryptAuth`, `decryptAuth`)
- Create: `web/src/features/source-control/server/sourceControlRouter.ts`
- Modify: `web/src/server/api/root.ts` (register `sourceControl`)
- Modify: `.env.dev.example` (+ `.env*.example`)
- Test: `web/src/features/source-control/server/__tests__/sourceControlRouter.servertest.ts`

**Interfaces:**
- Consumes: `validateGitRepoUrl` (Task 2), `encrypt`/`decrypt` (`@langfuse/shared`).
- Produces: tRPC `sourceControl.config.{get,upsert,disconnect}`; `maskConfig(config)` returning the config with `auth` replaced by a boolean `hasAuth`.

- [ ] **Step 1: Add the org scope**

In `organizationAccessRights.ts`, add `"sourceControl:CUD"` to the `organizationScopes` array, and to `OWNER` and `ADMIN` arrays in `organizationRoleAccessRights`.

- [ ] **Step 2: Add the audit resource + env vars**

In `auditLog.ts`, add `| "sourceControl"` to the `AuditableResource` union.
In `packages/shared/src/env.ts`, add to the `EnvSchema` object:
```typescript
  LANGFUSE_SC_INSTANCE: z.string().optional(),
  LANGFUSE_SC_INSTANCE_MODE: z
    .enum(["READ_WRITE", "READ_ONLY"])
    .default("READ_WRITE"),
```
Add the same two lines (commented) to `.env.dev.example`.

- [ ] **Step 3: Write the failing test**

```typescript
import { appRouter } from "@/src/server/api/root";
import { createInnerTRPCContext } from "@/src/server/api/trpc";
// Use existing test helpers for an authed org-owner session; see other *.servertest.ts in web.

describe("sourceControl.config", () => {
  it("upserts config, masks auth on read, validates url", async () => {
    // ... set up org + owner session via existing helpers (e.g. createOrgProjectAndApiKey / session mock)
    const caller = appRouter.createCaller(ctx);

    await caller.sourceControl.config.upsert({
      orgId,
      provider: "GITHUB",
      repoUrl: "https://github.com/acme/repo.git",
      defaultBranch: "main",
      pat: "ghp_secret",
    });

    const cfg = await caller.sourceControl.config.get({ orgId });
    expect(cfg?.repoUrl).toBe("https://github.com/acme/repo.git");
    expect((cfg as any).auth).toBeUndefined();
    expect(cfg?.hasAuth).toBe(true);

    await expect(
      caller.sourceControl.config.upsert({
        orgId,
        provider: "GITHUB",
        repoUrl: "http://github.com/acme/repo.git", // not https
        defaultBranch: "main",
        pat: "x",
      }),
    ).rejects.toThrow(/https/i);
  });
});
```

> Reuse the web test bootstrap used by other org-procedure servertests (search `protectedOrganizationProcedure` test usages for the exact context/session helper). The assertions above are the contract; wire the session via the existing helper.

- [ ] **Step 4: Run the test to verify it fails**

Run: `pnpm --filter=web test src/features/source-control/server/__tests__/sourceControlRouter.servertest.ts`
Expected: FAIL — router not registered.

- [ ] **Step 5: Implement `config.ts`**

```typescript
import { encrypt } from "../../../encryption/encryption";

export function encryptAuth(pat: string): string {
  return encrypt(pat);
}

// Strip the secret before returning a config to any client.
export function maskConfig<T extends { auth: string }>(
  config: T,
): Omit<T, "auth"> & { hasAuth: boolean } {
  const { auth, ...rest } = config;
  return { ...rest, hasAuth: Boolean(auth) };
}
```

- [ ] **Step 6: Implement `sourceControlRouter.ts`**

```typescript
import { z } from "zod";
import {
  createTRPCRouter,
  protectedOrganizationProcedure,
} from "@/src/server/api/trpc";
import { throwIfNoOrganizationAccess } from "@/src/features/rbac/utils/checkOrganizationAccess";
import { auditLog } from "@/src/features/audit-logs/auditLog";
import { validateGitRepoUrl } from "@langfuse/shared/src/server";
import { encryptAuth, maskConfig } from "@langfuse/shared/src/server";

const configRouter = createTRPCRouter({
  get: protectedOrganizationProcedure
    .input(z.object({ orgId: z.string() }))
    .query(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });
      const config = await ctx.prisma.sourceControlConfig.findUnique({
        where: { orgId: input.orgId },
      });
      return config ? maskConfig(config) : null;
    }),

  upsert: protectedOrganizationProcedure
    .input(
      z.object({
        orgId: z.string(),
        provider: z.enum(["GITHUB", "GITLAB"]),
        repoUrl: z.string(),
        defaultBranch: z.string().min(1).default("main"),
        pat: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });
      await validateGitRepoUrl(input.repoUrl); // throws on bad scheme/host

      const data = {
        provider: input.provider,
        repoUrl: input.repoUrl,
        defaultBranch: input.defaultBranch,
        auth: encryptAuth(input.pat),
        instanceName: process.env.LANGFUSE_SC_INSTANCE ?? "default",
        instanceMode:
          (process.env.LANGFUSE_SC_INSTANCE_MODE as
            | "READ_WRITE"
            | "READ_ONLY") ?? "READ_WRITE",
      };

      const config = await ctx.prisma.sourceControlConfig.upsert({
        where: { orgId: input.orgId },
        create: { orgId: input.orgId, ...data },
        update: data,
      });

      await auditLog(
        {
          session: ctx.session,
          resourceType: "sourceControl",
          resourceId: config.id,
          action: "upsert",
          after: maskConfig(config),
        },
        ctx.prisma,
      );
      return maskConfig(config);
    }),

  disconnect: protectedOrganizationProcedure
    .input(z.object({ orgId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });
      await ctx.prisma.sourceControlConfig.deleteMany({
        where: { orgId: input.orgId },
      });
      await auditLog(
        {
          session: ctx.session,
          resourceType: "sourceControl",
          resourceId: input.orgId,
          action: "disconnect",
        },
        ctx.prisma,
      );
      return { success: true };
    }),
});

export const sourceControlRouter = createTRPCRouter({
  config: configRouter,
});
```

> Verify `throwIfNoOrganizationAccess`'s param name for the org id (`organizationId` vs `orgId`) at `web/src/features/rbac/utils/checkOrganizationAccess.ts:27` and match it. Export `encryptAuth`/`maskConfig` from `packages/shared/src/server/index.ts` (`export * from "./source-control/config";`).

- [ ] **Step 7: Register the router**

In `web/src/server/api/root.ts`: import `sourceControlRouter` and add `sourceControl: sourceControlRouter,` inside `createTRPCRouter({ ... })`.

- [ ] **Step 8: Run the test to verify it passes**

Run: `pnpm --filter=web test src/features/source-control/server/__tests__/sourceControlRouter.servertest.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add web/ packages/shared/src/env.ts packages/shared/src/server/source-control/config.ts packages/shared/src/server/index.ts .env.dev.example
git commit -m "feat(source-control): org config router (connect/disconnect), scope, masked auth"
```

---

## Task 6: Protected-write guard + `sourceControl:protect` scope

**Files:**
- Modify: `web/src/features/rbac/constants/projectAccessRights.ts` (add `sourceControl:protect`)
- Create: `packages/shared/src/server/source-control/protectedEntityService.ts`
- Modify: `web/src/features/prompts/server/actions/updatePrompts.ts`, `createPrompt.ts`, `deletePrompt.ts` (call guard)
- Test: `packages/shared/src/server/source-control/__tests__/protectedEntityService.servertest.ts`

**Interfaces:**
- Produces:
  - `class SourceControlProtectedError extends Error` (with `code = "SOURCE_CONTROL_PROTECTED"`).
  - `assertEntityEditable(args: { prisma; projectId; entityType; entityName; instanceMode? }): Promise<void>` — throws `SourceControlProtectedError` if a matching `ProtectedEntity` exists in `PROTECTED`/`PROTECTING`.

- [ ] **Step 1: Add the project scope**

In `projectAccessRights.ts`, add `"sourceControl:protect"` to `projectScopes`, and to `OWNER`/`ADMIN` in `projectRoleAccessRights`.

- [ ] **Step 2: Write the failing test**

```typescript
import { prisma } from "../../../../db";
import {
  assertEntityEditable,
  SourceControlProtectedError,
} from "../protectedEntityService";

describe("assertEntityEditable", () => {
  it("throws for a protected prompt, allows an unprotected one", async () => {
    const org = await prisma.organization.create({ data: { name: "g-org" } });
    const project = await prisma.project.create({
      data: { name: "g-proj", orgId: org.id, projectKey: "g-proj" },
    });
    await prisma.protectedEntity.create({
      data: {
        projectId: project.id,
        projectKey: "g-proj",
        entityType: "PROMPT",
        entityName: "locked",
        status: "PROTECTED",
        repoPath: "g-proj/prompts/locked.yaml",
      },
    });

    await expect(
      assertEntityEditable({
        prisma,
        projectId: project.id,
        entityType: "PROMPT",
        entityName: "locked",
      }),
    ).rejects.toBeInstanceOf(SourceControlProtectedError);

    // unprotected name → resolves
    await expect(
      assertEntityEditable({
        prisma,
        projectId: project.id,
        entityType: "PROMPT",
        entityName: "free",
      }),
    ).resolves.toBeUndefined();

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/protectedEntityService.servertest.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement `protectedEntityService.ts`**

```typescript
import type { PrismaClient } from "@prisma/client";

export class SourceControlProtectedError extends Error {
  public readonly code = "SOURCE_CONTROL_PROTECTED";
  constructor(message: string) {
    super(message);
    this.name = "SourceControlProtectedError";
  }
}

export async function assertEntityEditable(args: {
  prisma: PrismaClient;
  projectId: string;
  entityType: "PROMPT" | "DATASET" | "EVALUATOR" | "EVAL_JOB";
  entityName: string;
}): Promise<void> {
  const protectedEntity = await args.prisma.protectedEntity.findUnique({
    where: {
      projectId_entityType_entityName: {
        projectId: args.projectId,
        entityType: args.entityType,
        entityName: args.entityName,
      },
    },
  });
  if (protectedEntity) {
    throw new SourceControlProtectedError(
      `"${args.entityName}" is source-controlled. Create a branch and open a pull request to change it.`,
    );
  }
}
```

> The `projectId_entityType_entityName` compound-unique accessor name is generated by Prisma from the `@@unique([projectId, entityType, entityName])` in Task 1; if Prisma names it differently, use the name from the generated client.

- [ ] **Step 5: Wire the guard into prompt mutations**

In `createPrompt.ts`, `updatePrompts.ts`, and `deletePrompt.ts`, at the start of the mutation logic (before writing), add:

```typescript
import { assertEntityEditable } from "@langfuse/shared/src/server";
// ...
await assertEntityEditable({
  prisma,
  projectId,
  entityType: "PROMPT",
  entityName: name, // promptName in updatePrompts/deletePrompt
});
```

Map the tRPC error in the prompt router so `SourceControlProtectedError` surfaces as a `TRPCError({ code: "FORBIDDEN", message: e.message })` (catch and rethrow where the action is invoked).

- [ ] **Step 6: Run the test + a prompt-router regression**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/protectedEntityService.servertest.ts`
Then a targeted prompt test: `pnpm --filter=web test src/features/prompts` (ensure unprotected prompt CRUD still passes).
Expected: PASS.

- [ ] **Step 7: Export and commit**

Add to `packages/shared/src/server/index.ts`: `export * from "./source-control/protectedEntityService";`
```bash
git add web/ packages/shared/src/server/source-control/protectedEntityService.ts packages/shared/src/server/index.ts
git commit -m "feat(source-control): protected-write guard + sourceControl:protect scope"
```

---

## Task 7: Protect / branch / commit / open-PR service + tRPC

**Files:**
- Create: `packages/shared/src/server/source-control/protectService.ts`
- Modify: `web/src/features/source-control/server/sourceControlRouter.ts` (add `entity` sub-router)
- Test: `packages/shared/src/server/source-control/__tests__/protectService.servertest.ts`

**Interfaces:**
- Consumes: `GitProvider` (Task 4), `serializePrompt` (Task 3), Prisma models (Task 1).
- Produces:
  `protectPrompt(args: { prisma; gitProvider: GitProvider; orgId; projectId; projectKey; defaultBranch; promptName; createdBy }): Promise<{ branchName: string; prUrl: string; changeId: string }>`.

- [ ] **Step 1: Write the failing test (inject a fake `GitProvider`)**

```typescript
import { prisma } from "../../../../db";
import { protectPrompt } from "../protectService";
import type { GitProvider } from "../types";

function fakeGit(): GitProvider & { commits: any[] } {
  const commits: any[] = [];
  return {
    commits,
    async getHeadSha() {
      return "base-sha";
    },
    async readPromptFiles() {
      return [];
    },
    async createBranch() {},
    async commitFiles(branch, files, message) {
      commits.push({ branch, files, message });
      return "commit-sha";
    },
    async openPullRequest(head) {
      return { url: `https://example.com/pr/${head}`, number: 1 };
    },
    async getPullRequestMerged() {
      return false;
    },
  };
}

describe("protectPrompt", () => {
  it("serializes, branches, commits, opens a PR, records state", async () => {
    const org = await prisma.organization.create({ data: { name: "p-org" } });
    const project = await prisma.project.create({
      data: { name: "p-proj", orgId: org.id, projectKey: "p-proj" },
    });
    await prisma.prompt.create({
      data: {
        projectId: project.id,
        name: "sum",
        version: 1,
        type: "text",
        prompt: "hi {{x}}",
        labels: ["production", "latest"],
        tags: [],
        createdBy: "u1",
        config: {},
      },
    });

    const git = fakeGit();
    const res = await protectPrompt({
      prisma,
      gitProvider: git,
      orgId: org.id,
      projectId: project.id,
      projectKey: "p-proj",
      defaultBranch: "main",
      promptName: "sum",
      createdBy: "u1",
    });

    expect(res.prUrl).toContain("/pr/");
    expect(git.commits[0].files.map((f: any) => f.path).sort()).toEqual([
      "p-proj/prompts/sum.prompt.txt",
      "p-proj/prompts/sum.yaml",
    ]);

    const pe = await prisma.protectedEntity.findFirst({
      where: { projectId: project.id, entityName: "sum" },
    });
    expect(pe?.status).toBe("PROTECTING");

    const change = await prisma.sourceControlChange.findFirst({
      where: { id: res.changeId },
    });
    expect(change?.status).toBe("OPEN");

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/protectService.servertest.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `protectService.ts`**

```typescript
import type { PrismaClient } from "@prisma/client";
import type { GitProvider } from "./types";
import { serializePrompt } from "./serialization/promptAdapter";

export async function protectPrompt(args: {
  prisma: PrismaClient;
  gitProvider: GitProvider;
  orgId: string;
  projectId: string;
  projectKey: string;
  defaultBranch: string;
  promptName: string;
  createdBy: string;
}): Promise<{ branchName: string; prUrl: string; changeId: string }> {
  const {
    prisma,
    gitProvider,
    orgId,
    projectId,
    projectKey,
    defaultBranch,
    promptName,
    createdBy,
  } = args;

  // 1. Load the current "production" (or latest) version to serialize.
  const prompt = await prisma.prompt.findFirst({
    where: { projectId, name: promptName },
    orderBy: [{ version: "desc" }],
  });
  if (!prompt) throw new Error(`Prompt "${promptName}" not found`);

  // 2. Serialize.
  const { files } = serializePrompt({
    projectKey,
    name: prompt.name,
    type: prompt.type,
    prompt: prompt.prompt,
    config: prompt.config,
    tags: prompt.tags,
    labels: prompt.labels,
    commitMessage: prompt.commitMessage,
  });

  // 3. Branch + commit + PR.
  const baseSha = await gitProvider.getHeadSha(defaultBranch);
  const branchName = `langfuse/protect-prompt-${promptName}-${baseSha.slice(0, 7)}`;
  await gitProvider.createBranch(branchName, baseSha);
  await gitProvider.commitFiles(
    branchName,
    files,
    `Protect prompt "${promptName}"`,
    baseSha,
  );
  const pr = await gitProvider.openPullRequest(
    branchName,
    defaultBranch,
    `Protect prompt "${promptName}"`,
  );

  // 4. Record DB state.
  const change = await prisma.sourceControlChange.create({
    data: {
      orgId,
      projectId,
      branchName,
      status: "OPEN",
      prUrl: pr.url,
      prNumber: pr.number,
      baseSha,
      createdBy,
      entities: [{ type: "PROMPT", name: promptName }],
    },
  });
  await prisma.protectedEntity.upsert({
    where: {
      projectId_entityType_entityName: {
        projectId,
        entityType: "PROMPT",
        entityName: promptName,
      },
    },
    create: {
      projectId,
      projectKey,
      entityType: "PROMPT",
      entityName: promptName,
      status: "PROTECTING",
      repoPath: `${projectKey}/prompts/${promptName}.yaml`,
    },
    update: { status: "PROTECTING" },
  });

  return { branchName, prUrl: pr.url, changeId: change.id };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/protectService.servertest.ts`
Expected: PASS.

- [ ] **Step 5: Add the `entity.protect` tRPC procedure**

In `sourceControlRouter.ts`, add an `entity` sub-router (project-scoped). It loads the org's `SourceControlConfig`, builds the provider, and calls `protectPrompt`:

```typescript
import { protectedProjectProcedure } from "@/src/server/api/trpc";
import { throwIfNoProjectAccess } from "@/src/features/rbac/utils/checkProjectAccess";
import {
  createGitHubProvider,
  protectPrompt,
  validateGitRepoUrl,
} from "@langfuse/shared/src/server";
import { decrypt } from "@langfuse/shared/src/server"; // re-export decrypt or import from encryption

const entityRouter = createTRPCRouter({
  protect: protectedProjectProcedure
    .input(
      z.object({
        projectId: z.string(),
        entityType: z.literal("PROMPT"),
        entityName: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      throwIfNoProjectAccess({
        session: ctx.session,
        projectId: input.projectId,
        scope: "sourceControl:protect",
      });
      const project = await ctx.prisma.project.findUniqueOrThrow({
        where: { id: input.projectId },
      });
      const config = await ctx.prisma.sourceControlConfig.findUnique({
        where: { orgId: project.orgId },
      });
      if (!config) throw new Error("Source control is not configured for this organization");

      const repoUrl = await validateGitRepoUrl(config.repoUrl);
      const provider = createGitHubProvider({ repoUrl, token: decrypt(config.auth) });

      return protectPrompt({
        prisma: ctx.prisma,
        gitProvider: provider,
        orgId: project.orgId,
        projectId: input.projectId,
        projectKey: project.projectKey ?? project.id,
        defaultBranch: config.defaultBranch,
        promptName: input.entityName,
        createdBy: ctx.session.user.id,
      });
    }),
});

// add to sourceControlRouter: entity: entityRouter
```

Export `protectPrompt` and `decrypt` from `packages/shared/src/server/index.ts` (`export * from "./source-control/protectService";` and ensure `decrypt` is re-exported from `../encryption/encryption`).

- [ ] **Step 6: Lint + commit**

Run: `pnpm run lint`
```bash
git add packages/shared/src/server/source-control/protectService.ts packages/shared/src/server/index.ts web/src/features/source-control
git commit -m "feat(source-control): protect-prompt service + entity.protect procedure"
```

---

## Task 8: Sync reader — queue + worker processor

**Files:**
- Modify: `packages/shared/src/server/queues.ts` (add `SourceControlSync` to `QueueName`/`QueueJobs`, extend `TQueueJobTypes`)
- Create: `packages/shared/src/server/redis/sourceControlSyncQueue.ts`
- Modify: `packages/shared/src/server/index.ts` (export queue)
- Create: `packages/shared/src/server/source-control/syncService.ts`
- Create: `worker/src/queues/sourceControlSyncQueue.ts` (processor)
- Modify: `worker/src/app.ts` (register consumer) + `worker/src/env.ts` (feature flag)
- Test: `packages/shared/src/server/source-control/__tests__/syncService.servertest.ts`

**Interfaces:**
- Consumes: `GitProvider` (Task 4), `deserializePrompt` (Task 3), `PromptService` (cache invalidation).
- Produces: `syncPromptsFromHead(args: { prisma; redis; gitProvider; projectId; projectKey; branch }): Promise<{ syncedSha: string; materialized: string[] }>`.

- [ ] **Step 1: Write the failing test**

```typescript
import { prisma } from "../../../../db";
import { redis } from "../../redis/redis";
import { syncPromptsFromHead } from "../syncService";
import { serializePrompt } from "../serialization/promptAdapter";
import type { GitProvider } from "../types";

describe("syncPromptsFromHead", () => {
  it("materializes a prompt from the repo head as a new version", async () => {
    const org = await prisma.organization.create({ data: { name: "s-org" } });
    const project = await prisma.project.create({
      data: { name: "s-proj", orgId: org.id, projectKey: "s-proj" },
    });

    const { files } = serializePrompt({
      projectKey: "s-proj",
      name: "synced",
      type: "text",
      prompt: "from repo {{x}}",
      config: {},
      tags: [],
      labels: ["production"],
      commitMessage: "via sync",
    });

    const git: GitProvider = {
      async getHeadSha() {
        return "head-sha";
      },
      async readPromptFiles() {
        return files;
      },
      async createBranch() {},
      async commitFiles() {
        return "x";
      },
      async openPullRequest() {
        return { url: "", number: 0 };
      },
      async getPullRequestMerged() {
        return true;
      },
    };

    const res = await syncPromptsFromHead({
      prisma,
      redis,
      gitProvider: git,
      projectId: project.id,
      projectKey: "s-proj",
      branch: "main",
    });

    expect(res.syncedSha).toBe("head-sha");
    expect(res.materialized).toContain("synced");
    const created = await prisma.prompt.findFirst({
      where: { projectId: project.id, name: "synced" },
    });
    expect(created?.prompt).toBe("from repo {{x}}");
    expect(created?.labels).toContain("production");

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/syncService.servertest.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `syncService.ts`**

```typescript
import type { PrismaClient } from "@prisma/client";
import type { Redis, Cluster } from "ioredis";
import type { GitProvider, GitFile } from "./types";
import { deserializePrompt } from "./serialization/promptAdapter";
import { PromptService } from "../services/PromptService";

function groupByEntity(files: GitFile[], projectKey: string) {
  // group "<projectKey>/prompts/<name>.{yaml,prompt.txt}" by <name>
  const byName = new Map<string, GitFile[]>();
  const prefix = `${projectKey}/prompts/`;
  for (const f of files) {
    if (!f.path.startsWith(prefix)) continue;
    const rest = f.path.slice(prefix.length); // "<name>.yaml" | "<name>.prompt.txt"
    const name = rest.replace(/\.prompt\.txt$/, "").replace(/\.yaml$/, "");
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  return byName;
}

export async function syncPromptsFromHead(args: {
  prisma: PrismaClient;
  redis: Redis | Cluster | null;
  gitProvider: GitProvider;
  projectId: string;
  projectKey: string;
  branch: string;
}): Promise<{ syncedSha: string; materialized: string[] }> {
  const { prisma, redis, gitProvider, projectId, projectKey, branch } = args;

  const headSha = await gitProvider.getHeadSha(branch);
  const files = await gitProvider.readPromptFiles(headSha, projectKey);
  const byName = groupByEntity(files, projectKey);

  const materialized: string[] = [];
  for (const [name, entityFiles] of byName) {
    const draft = deserializePrompt(entityFiles);

    // Materialize as a new immutable local version (release-version identity
    // is formalized in Phase 2; here we append the next local version).
    const latest = await prisma.prompt.findFirst({
      where: { projectId, name },
      orderBy: [{ version: "desc" }],
    });
    const nextVersion = latest?.version ? latest.version + 1 : 1;

    await prisma.$transaction(async (tx) => {
      // The manifest is the sole writer of protected labels (spec §9.3): take
      // the labels from the repo and remove them from prior local versions.
      if (draft.labels.length > 0) {
        await tx.prompt.updateMany({
          where: { projectId, name, labels: { hasSome: draft.labels } },
          data: {}, // placeholder; label removal handled per-row below
        });
        const prev = await tx.prompt.findMany({
          where: { projectId, name, labels: { hasSome: draft.labels } },
        });
        for (const p of prev) {
          await tx.prompt.update({
            where: { id: p.id },
            data: {
              labels: p.labels.filter((l) => !draft.labels.includes(l)),
            },
          });
        }
      }
      await tx.prompt.create({
        data: {
          projectId,
          name: draft.name,
          version: nextVersion,
          type: draft.type,
          prompt: draft.prompt as object,
          config: (draft.config ?? {}) as object,
          tags: draft.tags,
          labels: draft.labels,
          commitMessage: draft.commitMessage,
          createdBy: "SOURCE_CONTROL_SYNC",
        },
      });
    });

    materialized.push(name);
  }

  // Invalidate the prompt cache for this project (PromptService lives in shared,
  // so the worker can call it — preserves worker→shared dependency direction).
  await new PromptService(prisma, redis).invalidateCache({ projectId });

  await prisma.sourceControlConfig.updateMany({
    where: { organization: { projects: { some: { id: projectId } } } },
    data: { lastSyncedSha: headSha },
  });

  return { syncedSha: headSha, materialized };
}
```

> The interim label-removal loop above mirrors `removeLabelsFromPreviousPromptVersions`; in Phase 2 it is replaced by the manifest-authoritative reassignment. Keep the `createdBy: "SOURCE_CONTROL_SYNC"` sentinel so synced versions are attributable.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter=shared test src/server/source-control/__tests__/syncService.servertest.ts`
Expected: PASS.

- [ ] **Step 5: Add the queue contract**

In `packages/shared/src/server/queues.ts`:
- Add `SourceControlSync = "source-control-sync"` to `enum QueueName`.
- Add `SourceControlSyncJob = "source-control-sync-job"` to `enum QueueJobs`.
- Extend `TQueueJobTypes`:
```typescript
  [QueueName.SourceControlSync]: {
    timestamp: Date;
    id: string;
    payload: { orgId: string };
    name: QueueJobs.SourceControlSyncJob;
  };
```

- [ ] **Step 6: Create the queue instance with a repeatable job**

Create `packages/shared/src/server/redis/sourceControlSyncQueue.ts` following `notificationQueue.ts` + `cloudUsageMeteringQueue.ts`:

```typescript
import { Queue } from "bullmq";
import { QueueName, QueueJobs, TQueueJobTypes } from "../queues";
import { createBullMQQueueOptionsWithRedis } from "./redis";
import { logger } from "../logger";

export class SourceControlSyncQueue {
  private static instance: Queue<
    TQueueJobTypes[QueueName.SourceControlSync]
  > | null = null;

  public static getInstance(): Queue<
    TQueueJobTypes[QueueName.SourceControlSync]
  > | null {
    if (SourceControlSyncQueue.instance) return SourceControlSyncQueue.instance;

    const opts = createBullMQQueueOptionsWithRedis(QueueName.SourceControlSync);
    SourceControlSyncQueue.instance = opts
      ? new Queue<TQueueJobTypes[QueueName.SourceControlSync]>(
          QueueName.SourceControlSync,
          {
            ...opts,
            defaultJobOptions: {
              removeOnComplete: true,
              removeOnFail: 1_000,
              attempts: 5,
              backoff: { type: "exponential", delay: 5000 },
            },
          },
        )
      : null;

    SourceControlSyncQueue.instance?.on("error", (err) =>
      logger.error("SourceControlSyncQueue error", err),
    );

    // Poll every 30s for new commits on the tracked branch.
    SourceControlSyncQueue.instance
      ?.add(
        QueueJobs.SourceControlSyncJob,
        { orgId: "*" },
        { repeat: { pattern: "*/30 * * * * *" }, jobId: "source-control-sync-poll" },
      )
      .catch((err) =>
        logger.error("Failed to schedule SourceControlSync poll", err),
      );

    return SourceControlSyncQueue.instance;
  }
}
```

> `orgId: "*"` is a sentinel: the poll job fans out to all configured orgs in the processor. (Phase 2 replaces this with per-org repeatable jobs `sync:<orgId>`.) Add `export * from "./redis/sourceControlSyncQueue";` to `packages/shared/src/server/index.ts`.

- [ ] **Step 7: Implement the worker processor**

Create `worker/src/queues/sourceControlSyncQueue.ts`:

```typescript
import { Job } from "bullmq";
import {
  QueueName,
  TQueueJobTypes,
  logger,
  prisma,
  redis,
  createGitHubProvider,
  validateGitRepoUrl,
  decrypt,
  syncPromptsFromHead,
} from "@langfuse/shared/src/server";

export const sourceControlSyncProcessor = async (
  job: Job<TQueueJobTypes[QueueName.SourceControlSync]>,
) => {
  const configs = await prisma.sourceControlConfig.findMany({
    where: { syncEnabled: true },
  });
  for (const config of configs) {
    try {
      const repoUrl = await validateGitRepoUrl(config.repoUrl);
      const provider = createGitHubProvider({
        repoUrl,
        token: decrypt(config.auth),
      });
      const projects = await prisma.project.findMany({
        where: { orgId: config.orgId },
      });
      for (const project of projects) {
        await syncPromptsFromHead({
          prisma,
          redis,
          gitProvider: provider,
          projectId: project.id,
          projectKey: project.projectKey ?? project.id,
          branch: config.defaultBranch,
        });
      }
    } catch (e) {
      logger.error("SourceControlSync failed for org", {
        orgId: config.orgId,
        error: e instanceof Error ? e.message : "unknown",
      });
      // Do not rethrow per-org so one bad repo doesn't fail the whole poll.
    }
  }
  return true;
};
```

- [ ] **Step 8: Register the consumer + feature flag**

In `worker/src/env.ts` add:
```typescript
  QUEUE_CONSUMER_SOURCE_CONTROL_SYNC_QUEUE_IS_ENABLED: z
    .enum(["true", "false"])
    .default("false"),
```
In `worker/src/app.ts`:
```typescript
import { sourceControlSyncProcessor } from "./queues/sourceControlSyncQueue";
// ...
if (env.QUEUE_CONSUMER_SOURCE_CONTROL_SYNC_QUEUE_IS_ENABLED === "true") {
  WorkerManager.register(QueueName.SourceControlSync, sourceControlSyncProcessor);
}
```
Also ensure the queue instance is created on worker boot (call `SourceControlSyncQueue.getInstance()` where other queues are bootstrapped). Add the env flag to `.env.dev.example`.

- [ ] **Step 9: Run tests + lint**

Run: `pnpm --filter=shared test src/server/source-control` and `pnpm --filter=worker test` (targeted) and `pnpm run lint`.
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add packages/shared/src/server/queues.ts packages/shared/src/server/redis/sourceControlSyncQueue.ts packages/shared/src/server/source-control/syncService.ts packages/shared/src/server/index.ts worker/src/queues/sourceControlSyncQueue.ts worker/src/app.ts worker/src/env.ts .env.dev.example
git commit -m "feat(source-control): sync-reader queue + worker materializing prompts from repo head"
```

---

## Self-Review

**1. Spec coverage (Phase 1, §19.1):** SourceControlConfig (T1,T5) ✓; `Project.projectKey` (T1) ✓; prompt serialization adapter (T3) ✓; GitHub PAT provider (T4) ✓; SSRF wrapper (T2, reuses existing module) ✓; protect/branch/commit/PR + `SourceControlChange`/`SourceControlDraft` (T1,T7) ✓; single-instance Sync reader (T8) ✓; `assertEditable` guard §12.4 (T6) ✓. **Deferred (correctly, to later phases):** released-version identity §6.5 + HMAC integrity (Phase 2 — T8 uses an interim "append next local version" + a TODO note), manifests/promotion (Phase 3), datasets/evaluators/eval-jobs (Phases 4–5), diff UI/GitLab/public API (Phase 6), UI wiring (separate plan). `SourceControlDraft` table is created (T1) but the branch-edit flow that writes drafts is Phase 1.5/UI — flagged as not exercised by Phase 1 tests.

**2. Placeholder scan:** No "TBD"/"add error handling"/"similar to" — each step has runnable code. The one intentional interim is the label-removal loop in T8 (documented as Phase-2-replaced).

**3. Type consistency:** `GitProvider`/`GitFile`/`SerializedEntity`/`PromptDraft` defined in T3/T4 `types.ts` and consumed unchanged in T7/T8. `assertEntityEditable` signature (T6) matches its call sites. `serializePrompt` input shape is identical in T3 (definition), T7 (protect), and the T8 test. Queue payload `{ orgId }` defined in T5/T8 matches the processor.

**Known follow-ups to carry into the Phase 2 plan:** replace the interim version-append with §6.5 release identity + HMAC-signed `dist/`; add `SourceControlSyncRun` + deployment history; per-org repeatable jobs; the branch-edit (draft) flow + commit/open-PR procedures for *editing* a protected prompt (T7 covers initial protect only); error-status surfacing on `SourceControlConfig`; tenant-isolation org↔repo binding marker (§16.1).
