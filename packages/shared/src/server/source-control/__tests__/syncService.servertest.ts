import { describe, it, expect } from "vitest";
import { v4 as uuidv4 } from "uuid";
import { prisma } from "../../../db";
import { redis } from "../../redis/redis";
import { syncPromptsFromHead } from "../syncService";
import { serializePrompt } from "../serialization/promptAdapter";
import type { GitProvider } from "../types";

describe("syncPromptsFromHead", () => {
  it("materializes a prompt from the repo head and preserves its sourceControlId", async () => {
    const org = await prisma.organization.create({ data: { name: "s-org" } });
    const project = await prisma.project.create({
      data: { name: "s-proj", orgId: org.id, projectKey: "s-proj" },
    });
    await prisma.sourceControlConfig.create({
      data: {
        orgId: org.id,
        provider: "GITHUB",
        repoUrl: "https://github.com/acme/repo.git",
        defaultBranch: "main",
        auth: "enc:dummy",
        instanceName: "test",
        instanceMode: "READ_WRITE",
      },
    });

    const scId = uuidv4();
    const { files } = serializePrompt({
      projectKey: "s-proj",
      name: "synced",
      type: "text",
      prompt: "from repo {{x}}",
      config: {},
      tags: [],
      labels: ["production"],
      commitMessage: "via sync",
      sourceControlId: scId,
    });

    const git: GitProvider = {
      async getHeadSha() {
        return "head-sha";
      },
      async getHeadShaOrNull() {
        return "head-sha";
      },
      async initializeRepo(_branch: string, _files: any[], _message: string) {
        return "init-sha";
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

    // downstream identity preservation (spec D10): ProtectedEntity carries the
    // SAME sourceControlId read from the repo, not a fresh one.
    const pe = await prisma.protectedEntity.findUnique({
      where: { sourceControlId: scId },
    });
    expect(pe?.entityName).toBe("synced");
    expect(pe?.status).toBe("PROTECTED");

    // After the first sync, lastSyncedSha must be persisted on the config.
    const cfg = await prisma.sourceControlConfig.findUnique({
      where: { orgId: org.id },
    });
    expect(cfg?.lastSyncedSha).toBe("head-sha");

    // Second sync with the same HEAD SHA must be a no-op (idempotency guard).
    const res2 = await syncPromptsFromHead({
      prisma,
      redis,
      gitProvider: git,
      projectId: project.id,
      projectKey: "s-proj",
      branch: "main",
    });
    expect(res2.materialized).toEqual([]);
    expect(
      await prisma.prompt.count({
        where: { projectId: project.id, name: "synced" },
      }),
    ).toBe(1);

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
