/**
 * Runtime regression test for the Source Control protected-write guard.
 *
 * The unit test for `assertEntityEditable` proves the helper throws in
 * isolation. This test proves the guard is actually WIRED into the prompt
 * mutation paths: once a prompt is protected, creating a new version /
 * updating / deleting it is rejected, while the same operations on an
 * unprotected prompt succeed (no regression).
 *
 * Two faithful paths are exercised:
 *  - `prompts.create` is driven through the real tRPC caller, so we also prove
 *    the 403 `SourceControlProtectedError` maps end-to-end to a FORBIDDEN
 *    TRPCError via the global `withErrorHandling` middleware.
 *  - `updatePrompt` / `deletePrompt` are NOT reachable through the tRPC prompt
 *    router (only the public REST handlers call them), so they are invoked
 *    directly and asserted to throw `SourceControlProtectedError`.
 */
import { appRouter } from "@/src/server/api/root";
import { createInnerTRPCContext } from "@/src/server/api/trpc";
import { updatePrompt } from "@/src/features/prompts/server/actions/updatePrompts";
import { deletePrompt } from "@/src/features/prompts/server/actions/deletePrompt";
import { prisma } from "@langfuse/shared/src/db";
import {
  createOrgProjectAndApiKey,
  SourceControlProtectedError,
} from "@langfuse/shared/src/server";
import type { Session } from "next-auth";
import { v4 as uuidv4 } from "uuid";

const __orgIds: string[] = [];

const PROTECTED_NAME = "locked";
const UNPROTECTED_NAME = "free";

const prepare = async () => {
  const { project, org } = await createOrgProjectAndApiKey();

  const session: Session = {
    expires: "1",
    user: {
      id: "user-1",
      canCreateOrganizations: true,
      name: "Demo User",
      organizations: [
        {
          id: org.id,
          name: org.name,
          role: "OWNER",
          plan: "cloud:hobby",
          cloudConfig: undefined,
          metadata: {},
          projects: [
            {
              id: project.id,
              role: "ADMIN",
              retentionDays: 30,
              deletedAt: null,
              name: project.name,
              metadata: {},
            },
          ],
        },
      ],
      featureFlags: {
        excludeClickhouseRead: false,
        templateFlag: true,
      },
      admin: true,
    },
    environment: {
      enableExperimentalFeatures: false,
      selfHostedInstancePlan: "cloud:hobby",
    },
  };

  const ctx = createInnerTRPCContext({ session, headers: {} });
  const caller = appRouter.createCaller({ ...ctx, prisma });

  __orgIds.push(org.id);

  return { org, project, caller };
};

/** Seed an initial v1 of a prompt so update/delete have a target. */
const seedPromptVersion = async (projectId: string, name: string) => {
  return prisma.prompt.create({
    data: {
      id: uuidv4(),
      projectId,
      name,
      version: 1,
      type: "text",
      prompt: { text: `${name} v1` },
      labels: ["production", "latest"],
      createdBy: "API",
    },
  });
};

describe("source control protected-write guard (wired into prompt mutations)", () => {
  afterAll(async () => {
    await prisma.protectedEntity.deleteMany({
      where: { project: { orgId: { in: __orgIds } } },
    });
    await prisma.auditLog.deleteMany({
      where: { orgId: { in: __orgIds } },
    });
    await prisma.organization.deleteMany({
      where: { id: { in: __orgIds } },
    });
  });

  it("rejects create/update/delete on a protected prompt but allows them on an unprotected one", async () => {
    const { project, caller } = await prepare();

    // Seed a v1 for both the protected and the unprotected prompt so that
    // update and delete have an existing row to act on.
    const lockedV1 = await seedPromptVersion(project.id, PROTECTED_NAME);
    const freeV1 = await seedPromptVersion(project.id, UNPROTECTED_NAME);

    // Protect "locked" via a ProtectedEntity row. A sourceControlId (unique
    // UUID) is required by the schema.
    await prisma.protectedEntity.create({
      data: {
        sourceControlId: uuidv4(),
        projectId: project.id,
        projectKey: project.id,
        entityType: "PROMPT",
        entityName: PROTECTED_NAME,
        status: "PROTECTED",
        repoPath: "prompts/locked.json",
      },
    });

    // ---- CREATE NEW VERSION (via real tRPC prompts.create) ----

    // Protected: rejected and mapped to FORBIDDEN by withErrorHandling.
    await expect(
      caller.prompts.create({
        projectId: project.id,
        name: PROTECTED_NAME,
        type: "text",
        prompt: "locked v2",
        config: {},
        labels: [],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Unprotected: succeeds, creating v2.
    const freeV2 = await caller.prompts.create({
      projectId: project.id,
      name: UNPROTECTED_NAME,
      type: "text",
      prompt: "free v2",
      config: {},
      labels: [],
    });
    expect(freeV2).toMatchObject({ name: UNPROTECTED_NAME, version: 2 });

    // ---- UPDATE (direct action call: not reachable via tRPC router) ----

    // Protected: throws the guard error.
    await expect(
      updatePrompt({
        promptName: PROTECTED_NAME,
        projectId: project.id,
        promptVersion: lockedV1.version,
        newLabels: ["staging"],
      }),
    ).rejects.toThrow(SourceControlProtectedError);

    // Unprotected: succeeds (label added to v1).
    const updatedFree = await updatePrompt({
      promptName: UNPROTECTED_NAME,
      projectId: project.id,
      promptVersion: freeV1.version,
      newLabels: ["staging"],
    });
    expect(updatedFree?.labels).toContain("staging");

    // ---- DELETE (direct action call: not reachable via tRPC router) ----

    // Protected: throws the guard error before any deletion happens.
    await expect(
      deletePrompt({
        promptName: PROTECTED_NAME,
        projectId: project.id,
        promptVersions: [lockedV1],
      }),
    ).rejects.toThrow(SourceControlProtectedError);

    // Unprotected: succeeds, deleting the seeded v1.
    await deletePrompt({
      promptName: UNPROTECTED_NAME,
      projectId: project.id,
      promptVersions: [freeV1],
    });

    // The protected prompt's v1 must still exist (guard blocked every write);
    // the unprotected prompt's v1 must be gone (delete went through).
    const remainingLocked = await prisma.prompt.findMany({
      where: { projectId: project.id, name: PROTECTED_NAME },
    });
    expect(remainingLocked).toHaveLength(1);
    expect(remainingLocked[0]?.id).toBe(lockedV1.id);

    const remainingFreeV1 = await prisma.prompt.findUnique({
      where: { id: freeV1.id },
    });
    expect(remainingFreeV1).toBeNull();
  });
});
