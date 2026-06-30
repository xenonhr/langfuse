import { describe, it, expect } from "vitest";
import { prisma } from "../../../db";
import { protectPrompt } from "../protectService";
import type { GitProvider } from "../types";

function fakeGit(): GitProvider & { commits: any[]; inits: any[] } {
  const commits: any[] = [];
  const inits: any[] = [];
  return {
    commits,
    inits,
    async getHeadSha() {
      return "base-sha";
    },
    async getHeadShaOrNull() {
      return "base-sha";
    },
    async initializeRepo(branch: string, files: any[], message: string) {
      inits.push({ branch, files, message });
      return "init-sha";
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
  } as GitProvider & { commits: any[]; inits: any[] };
}

// A fake that simulates a brand-new EMPTY repo: the default branch ref does not
// exist yet, so getHeadShaOrNull resolves to null and initializeRepo creates
// the root commit (recording the call) before any feature branch/commit.
function fakeEmptyRepoGit(): GitProvider & { commits: any[]; inits: any[] } {
  const commits: any[] = [];
  const inits: any[] = [];
  return {
    commits,
    inits,
    async getHeadSha() {
      return "base-sha";
    },
    async getHeadShaOrNull() {
      return null;
    },
    async initializeRepo(branch: string, files: any[], message: string) {
      inits.push({ branch, files, message });
      return "init-sha";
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
  } as GitProvider & { commits: any[]; inits: any[] };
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

  it("onboards an EMPTY repo: initializes the default branch with bootstrap, feature commit has prompt files only", async () => {
    const org = await prisma.organization.create({ data: { name: "e-org" } });
    const project = await prisma.project.create({
      data: { name: "e-proj", orgId: org.id, projectKey: "e-proj" },
    });
    await prisma.prompt.create({
      data: {
        projectId: project.id,
        name: "greet",
        version: 1,
        type: "text",
        prompt: "hello {{x}}",
        labels: ["production", "latest"],
        tags: [],
        createdBy: "u1",
        config: {},
      },
    });

    const git = fakeEmptyRepoGit();
    const res = await protectPrompt({
      prisma,
      gitProvider: git,
      orgId: org.id,
      projectId: project.id,
      projectKey: "e-proj",
      defaultBranch: "main",
      promptName: "greet",
      createdBy: "u1",
    });

    expect(res.prUrl).toContain("/pr/");

    // initializeRepo was called once, on the default branch, with EXACTLY the
    // 3 bootstrap files (root commit on main).
    expect(git.inits).toHaveLength(1);
    expect(git.inits[0].branch).toBe("main");
    const initPaths: string[] = git.inits[0].files.map((f: any) => f.path);
    expect(initPaths.sort()).toEqual(
      [".gitattributes", ".langfuse/source-control.yaml", "README.md"].sort(),
    );
    const initGitattributes = git.inits[0].files.find(
      (f: any) => f.path === ".gitattributes",
    ).content;
    expect(initGitattributes).toContain("linguist-generated");

    // The feature commit contains ONLY the prompt files — bootstrap was already
    // placed on main by initializeRepo, so it must NOT be repeated here.
    const featurePaths: string[] = git.commits[0].files.map((f: any) => f.path);
    expect(
      featurePaths.some((p) =>
        /^e-proj\/prompts\/greet-[0-9a-f]{8}\.yaml$/.test(p),
      ),
    ).toBe(true);
    expect(
      featurePaths.some((p) =>
        /^e-proj\/prompts\/greet-[0-9a-f]{8}\.prompt\.txt$/.test(p),
      ),
    ).toBe(true);
    expect(featurePaths).not.toContain(".gitattributes");
    expect(featurePaths).not.toContain("README.md");
    expect(featurePaths).not.toContain(".langfuse/source-control.yaml");

    const pe = await prisma.protectedEntity.findFirst({
      where: { projectId: project.id, entityName: "greet" },
    });
    expect(pe?.status).toBe("PROTECTING");
    expect(pe?.sourceControlId).toBeTruthy();

    const change = await prisma.sourceControlChange.findFirst({
      where: { id: res.changeId },
    });
    expect(change?.status).toBe("OPEN");

    await prisma.organization.delete({ where: { id: org.id } });
  });
});
