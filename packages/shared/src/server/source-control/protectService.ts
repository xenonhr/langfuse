import { v4 as uuidv4 } from "uuid";
import type { PrismaClient } from "@prisma/client";
import type { GitFile, GitProvider } from "./types";
import { serializePrompt } from "./serialization/promptAdapter";
import { toCanonicalYaml } from "./serialization/yaml";

/**
 * Short, stable identity prefix shared by an entity's serialized file paths,
 * its `repoPath`, and (for uniqueness) its protect branch name. Derived from
 * the entity's stable `sourceControlId` UUID (spec D10).
 */
const uuid8 = (id: string) => id.slice(0, 8);

/** Make an arbitrary entity name safe to embed in a git ref. */
function sanitizeForRef(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "entity"
  );
}

/**
 * Files that scaffold a fresh source-control repo on the very first protect
 * (spec D11). Committed alongside the first protected entity's files so the
 * repo is self-describing and renders machine-generated files collapsed in PR
 * diffs. Per-org binding-marker validation is a later phase; the marker here is
 * a minimal registry only.
 */
export function bootstrapFiles(projectKey: string): GitFile[] {
  return [
    {
      path: ".gitattributes",
      content:
        "# Collapse machine-generated/positional files in PR diffs\n" +
        "**/*.positions.json linguist-generated=true\n",
    },
    {
      path: "README.md",
      content:
        "# Langfuse Source Control\n\n" +
        "This repository is managed by Langfuse Source Control. Files here are\n" +
        "serialized representations of protected Langfuse entities (e.g. prompts).\n" +
        "Edit them through pull requests; Langfuse reconciles merged changes back\n" +
        "into the application.\n",
    },
    {
      path: ".langfuse/source-control.yaml",
      content: toCanonicalYaml({
        schemaVersion: 1,
        projects: [{ projectKey }],
      }),
    },
  ];
}

/**
 * Protect a prompt: serialize its latest version, branch + commit (bootstrapping
 * the repo on first protect), open a PR, and record the resulting
 * SourceControlChange + ProtectedEntity in Postgres.
 */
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

  // 1. Load the latest version to serialize.
  const prompt = await prisma.prompt.findFirst({
    where: { projectId, name: promptName },
    orderBy: [{ version: "desc" }],
  });
  if (!prompt) throw new Error(`Prompt "${promptName}" not found`);

  // 2. Resolve a stable cross-instance identity (spec D10). On re-protect we
  //    REUSE the existing sourceControlId so committed file paths and
  //    ProtectedEntity.repoPath always reference the same uuid8 prefix. On
  //    first protect we generate a fresh UUID. The lookup must happen BEFORE
  //    the bootstrap count check so that count still reflects the pre-upsert
  //    state (bootstrap only fires when the org has zero ProtectedEntity rows).
  const existing = await prisma.protectedEntity.findUnique({
    where: {
      projectId_entityType_entityName: {
        projectId,
        entityType: "PROMPT",
        entityName: promptName,
      },
    },
  });
  const sourceControlId = existing?.sourceControlId ?? uuidv4();
  const { files: promptFiles } = serializePrompt({
    projectKey,
    name: prompt.name,
    type: prompt.type,
    prompt: prompt.prompt,
    config: prompt.config,
    tags: prompt.tags,
    labels: prompt.labels,
    commitMessage: prompt.commitMessage,
    sourceControlId,
  });

  // 3. Repo bootstrap detection (spec D11): the first protect into the org's
  //    repo also commits scaffolding. There is no GitProvider.fileExists, so use
  //    a DB proxy — zero existing ProtectedEntity rows for the org (counted
  //    BEFORE we upsert the new one) means this is the first protect.
  const existingProtectedCount = await prisma.protectedEntity.count({
    where: { project: { orgId } },
  });
  const isFirstProtect = existingProtectedCount === 0;

  // 4. Resolve the base commit. Three onboarding cases (chosen design):
  //    (a) Empty repo — the default branch has no ref yet (getHeadShaOrNull is
  //        null). Create an initial ROOT COMMIT on the default branch carrying
  //        ONLY the bootstrap scaffolding, then branch off it. Bootstrap is now
  //        on the default branch, so the feature commit must NOT repeat it.
  //    (b) Non-empty repo, first protect for the org — include bootstrap in the
  //        FEATURE commit alongside the prompt files (current Task-7 behavior).
  //    (c) Non-empty repo, subsequent protect — feature commit has prompt files
  //        only.
  let baseSha = await gitProvider.getHeadShaOrNull(defaultBranch);
  let bootstrapHandledOnInit = false;
  if (baseSha === null) {
    baseSha = await gitProvider.initializeRepo(
      defaultBranch,
      bootstrapFiles(projectKey),
      "Initialize Langfuse source control",
    );
    bootstrapHandledOnInit = true;
  }

  const branchName = `langfuse/protect-prompt-${sanitizeForRef(
    promptName,
  )}-${uuid8(sourceControlId)}`;
  await gitProvider.createBranch(branchName, baseSha);

  const featureFiles: GitFile[] = [
    ...(isFirstProtect && !bootstrapHandledOnInit
      ? bootstrapFiles(projectKey)
      : []),
    ...promptFiles,
  ];
  await gitProvider.commitFiles(
    branchName,
    featureFiles,
    `Protect prompt "${promptName}"`,
    baseSha,
  );
  const pr = await gitProvider.openPullRequest(
    branchName,
    defaultBranch,
    `Protect prompt "${promptName}"`,
  );

  // 5. Record DB state.
  // TODO(phase-2): no rollback if a DB write fails after the PR opens; the
  // reconciliation job recovers OPEN changes with no ProtectedEntity.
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

  const repoPath = `${projectKey}/prompts/${encodeURIComponent(
    promptName,
  )}-${uuid8(sourceControlId)}.yaml`;

  await prisma.protectedEntity.upsert({
    where: {
      projectId_entityType_entityName: {
        projectId,
        entityType: "PROMPT",
        entityName: promptName,
      },
    },
    create: {
      sourceControlId,
      projectId,
      projectKey,
      entityType: "PROMPT",
      entityName: promptName,
      status: "PROTECTING",
      repoPath,
    },
    update: { status: "PROTECTING", repoPath },
  });

  return { branchName, prUrl: pr.url, changeId: change.id };
}
