import { describe, it, expect } from "vitest";
import { prisma } from "../../../db";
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
    async commitFiles(branch: string, files: any[], message: string) {
      commits.push({ branch, files, message });
      return "commit-sha";
    },
    async openPullRequest(head: string) {
      return { url: `https://example.com/pr/${head}`, number: 1 };
    },
    async getPullRequestMerged() {
      return false;
    },
  } as GitProvider & { commits: any[] };
}

describe("protectPrompt", () => {
  it("serializes, bootstraps, branches, commits, opens a PR, records state", async () => {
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

    const paths: string[] = git.commits[0].files.map((f: any) => f.path);
    expect(
      paths.some((p) => /^p-proj\/prompts\/sum-[0-9a-f]{8}\.yaml$/.test(p)),
    ).toBe(true);
    expect(
      paths.some((p) =>
        /^p-proj\/prompts\/sum-[0-9a-f]{8}\.prompt\.txt$/.test(p),
      ),
    ).toBe(true);
    // first protect into a fresh repo bootstraps repo scaffolding (spec D11)
    expect(paths).toContain(".gitattributes");
    expect(paths).toContain("README.md");
    expect(paths).toContain(".langfuse/source-control.yaml");
    const gitattributes = git.commits[0].files.find(
      (f: any) => f.path === ".gitattributes",
    ).content;
    expect(gitattributes).toContain("linguist-generated");

    const pe = await prisma.protectedEntity.findFirst({
      where: { projectId: project.id, entityName: "sum" },
    });
    expect(pe?.status).toBe("PROTECTING");
    expect(pe?.sourceControlId).toBeTruthy();
    expect(pe?.repoPath).toMatch(/^p-proj\/prompts\/sum-[0-9a-f]{8}\.yaml$/);

    const change = await prisma.sourceControlChange.findFirst({
      where: { id: res.changeId },
    });
    expect(change?.status).toBe("OPEN");

    // --- Re-protect: sourceControlId must be STABLE (spec D10) ---
    const peBefore = await prisma.protectedEntity.findFirstOrThrow({
      where: { projectId: project.id, entityName: "sum" },
    });
    const git2 = fakeGit();
    await protectPrompt({
      prisma,
      gitProvider: git2,
      orgId: org.id,
      projectId: project.id,
      projectKey: "p-proj",
      defaultBranch: "main",
      promptName: "sum",
      createdBy: "u1",
    });
    const peAfter = await prisma.protectedEntity.findFirstOrThrow({
      where: { projectId: project.id, entityName: "sum" },
    });
    expect(peAfter.sourceControlId).toBe(peBefore.sourceControlId); // stable identity
    const stableUuid8 = peAfter.sourceControlId.slice(0, 8);
    // committed files on re-protect use the SAME uuid8 as the DB record
    const paths2: string[] = git2.commits[0].files.map((f: any) => f.path);
    expect(paths2).toContain(`p-proj/prompts/sum-${stableUuid8}.yaml`);
    expect(peAfter.repoPath).toBe(`p-proj/prompts/sum-${stableUuid8}.yaml`);
    // re-protect into a non-fresh repo does NOT re-bootstrap
    expect(paths2).not.toContain(".gitattributes");

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
