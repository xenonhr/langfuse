import type { PrismaClient } from "@prisma/client";
import type { Redis, Cluster } from "ioredis";
import type { GitProvider, GitFile } from "./types";
import { deserializePrompt } from "./serialization/promptAdapter";
import { PromptService } from "../services/PromptService";

/**
 * Group serialized prompt files into entity sibling sets by their shared file
 * stem. Files are `<projectKey>/prompts/<encodedName>-<uuid8>.yaml` and
 * `...-<uuid8>.prompt.txt`; the two siblings share the same stem (everything
 * before `.yaml` / `.prompt.txt`). NOTE: the stem is NOT the prompt name — the
 * encoded+uuid8 stem is only a grouping key. The real, decoded prompt name and
 * its stable `sourceControlId` come from the deserialized YAML metadata.
 */
function groupByEntity(files: GitFile[], projectKey: string) {
  const byStem = new Map<string, GitFile[]>();
  const prefix = `${projectKey}/prompts/`;
  for (const f of files) {
    if (!f.path.startsWith(prefix)) continue;
    const rest = f.path.slice(prefix.length);
    const stem = rest.replace(/\.prompt\.txt$/, "").replace(/\.yaml$/, "");
    byStem.set(stem, [...(byStem.get(stem) ?? []), f]);
  }
  return byStem;
}

/**
 * Read the tracked branch HEAD, materialize every prompt found in the repo into
 * Postgres as a new local version, and reconcile protected-entity identity +
 * protected labels. Lives in `@langfuse/shared` so the worker can consume it
 * without violating the worker→shared dependency direction.
 *
 * Phase-1 interim: release-version identity (spec §6.5) is formalized in Phase
 * 2; here we append the next local version. The repo/manifest is the sole
 * writer of protected labels (spec §9.3), so labels carried by the synced
 * version are stripped from any prior local versions that still hold them.
 *
 * KNOWN LIMITATION (Phase 1) — sync amplification: the only idempotency guard
 * is the org-level `lastSyncedSha`. When HEAD moves for ANY reason (even an
 * unrelated commit), this re-reads ALL `<projectKey>/prompts/**` files and
 * appends a NEW local version for EVERY prompt — there is no per-entity content
 * comparison. With N protected prompts, one merged PR yields N new versions per
 * sync. The worker consumer ships DEFAULT-OFF
 * (`QUEUE_CONSUMER_SOURCE_CONTROL_SYNC_QUEUE_IS_ENABLED=false`) precisely
 * because of this; do NOT enable it before Phase 2 adds release-version
 * identity + per-entity content hashing to make materialization idempotent.
 */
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

  // Idempotency guard: skip materialization when the repo HEAD hasn't moved.
  const config = await prisma.sourceControlConfig.findFirst({
    where: { organization: { projects: { some: { id: projectId } } } },
  });
  if (config?.lastSyncedSha && config.lastSyncedSha === headSha) {
    return { syncedSha: headSha, materialized: [] };
  }

  const files = await gitProvider.readPromptFiles(headSha, projectKey);
  const byStem = groupByEntity(files, projectKey);

  const materialized: string[] = [];
  for (const [, entityFiles] of byStem) {
    // The prompt NAME comes from the deserialized YAML, never the file stem.
    const draft = deserializePrompt(entityFiles);

    const latest = await prisma.prompt.findFirst({
      where: { projectId, name: draft.name },
      orderBy: [{ version: "desc" }],
    });
    const nextVersion = latest?.version ? latest.version + 1 : 1;

    const repoPath = `${projectKey}/prompts/${encodeURIComponent(
      draft.name,
    )}-${draft.sourceControlId.slice(0, 8)}.yaml`;

    await prisma.$transaction(async (tx) => {
      // The manifest/repo is the sole writer of protected labels (spec §9.3):
      // strip the labels we're about to assign from any prior local versions.
      if (draft.labels.length > 0) {
        const prev = await tx.prompt.findMany({
          where: {
            projectId,
            name: draft.name,
            labels: { hasSome: draft.labels },
          },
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

      // Preserve cross-instance identity (spec D10): a downstream instance
      // reuses the SAME sourceControlId read from the repo, never a fresh one.
      // Upsert BY sourceControlId so a rename keeps the same identity row.
      await tx.protectedEntity.upsert({
        where: { sourceControlId: draft.sourceControlId },
        create: {
          sourceControlId: draft.sourceControlId,
          projectId,
          projectKey,
          entityType: "PROMPT",
          entityName: draft.name,
          status: "PROTECTED",
          repoPath,
        },
        update: {
          entityName: draft.name,
          status: "PROTECTED",
          repoPath,
        },
      });
    });

    materialized.push(draft.name);
  }

  // Invalidate the prompt cache for this project. PromptService lives in shared,
  // so the worker can call it — preserves the worker→shared dependency direction.
  await new PromptService(prisma, redis).invalidateCache({ projectId });

  // Phase 1: one repo per org, so all projects share the same HEAD / lastSyncedSha.
  // Phase 2's per-repo model will revisit this updateMany scope.
  await prisma.sourceControlConfig.updateMany({
    where: { organization: { projects: { some: { id: projectId } } } },
    data: { lastSyncedSha: headSha },
  });

  return { syncedSha: headSha, materialized };
}
