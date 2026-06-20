import { describe, it, expect } from "vitest";
import { v4 as uuidv4 } from "uuid";
import { prisma } from "../../../db";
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
        sourceControlId: uuidv4(),
        projectId: project.id,
        projectKey: "g-proj",
        entityType: "PROMPT",
        entityName: "locked",
        status: "PROTECTED",
        repoPath: "g-proj/prompts/locked-12345678.yaml",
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
