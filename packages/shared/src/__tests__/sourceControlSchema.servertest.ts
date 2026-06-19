import { describe, it, expect } from "vitest";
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
