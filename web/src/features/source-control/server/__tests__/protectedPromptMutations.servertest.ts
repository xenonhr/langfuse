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
 *
 * A second test covers the remaining inlined tRPC prompt-router mutations that
 * had bypassed the guard before this fix — `delete` (by promptName), the bulk
 * `delete` (by pathPrefix), `deleteVersion`, `setLabels`, `updateTags`, and
 * `duplicatePrompt` (into a protected target name) — proving each rejects a
 * protected prompt with a FORBIDDEN TRPCError while succeeding on an
 * unprotected one.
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
const seedPromptVersion = async (
  projectId: string,
  name: string,
  version = 1,
  labels: string[] = ["production", "latest"],
) => {
  return prisma.prompt.create({
    data: {
      id: uuidv4(),
      projectId,
      name,
      version,
      type: "text",
      // A "text" prompt's content column must be a non-empty string per
      // PromptContentSchema; duplication re-parses it, so it can't be an object.
      prompt: `${name} v${version}`,
      labels,
      createdBy: "API",
    },
  });
};

/** Mark a prompt name as source-controlled via a ProtectedEntity row. */
const protectPromptName = async (projectId: string, name: string) => {
  return prisma.protectedEntity.create({
    data: {
      sourceControlId: uuidv4(),
      projectId,
      projectKey: projectId,
      entityType: "PROMPT",
      entityName: name,
      status: "PROTECTED",
      repoPath: `prompts/${name}.json`,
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

  it("rejects the inlined tRPC mutations (delete, deleteVersion, setLabels, updateTags, duplicate) on a protected prompt but allows them on an unprotected one", async () => {
    const { project, caller } = await prepare();

    const FORBIDDEN = { code: "FORBIDDEN" } as const;

    // ---- delete by promptName ----
    {
      const protectedName = `del-locked-${uuidv4()}`;
      const freeName = `del-free-${uuidv4()}`;
      const lockedV1 = await seedPromptVersion(project.id, protectedName);
      await seedPromptVersion(project.id, freeName);
      await protectPromptName(project.id, protectedName);

      // Protected: rejected with FORBIDDEN, prompt still present.
      await expect(
        caller.prompts.delete({
          projectId: project.id,
          promptName: protectedName,
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        await prisma.prompt.findUnique({ where: { id: lockedV1.id } }),
      ).not.toBeNull();

      // Unprotected: succeeds.
      await caller.prompts.delete({
        projectId: project.id,
        promptName: freeName,
      });
      expect(
        await prisma.prompt.findMany({
          where: { projectId: project.id, name: freeName },
        }),
      ).toHaveLength(0);
    }

    // ---- bulk delete by pathPrefix (one protected prompt in the folder) ----
    {
      const folder = `folder-${uuidv4()}`;
      const protectedInFolder = `${folder}/locked`;
      const freeInFolder = `${folder}/free`;
      const protectedV1 = await seedPromptVersion(
        project.id,
        protectedInFolder,
      );
      const freeV1 = await seedPromptVersion(project.id, freeInFolder);
      await protectPromptName(project.id, protectedInFolder);

      // A single protected prompt in the folder must reject the whole delete,
      // and NO prompt in the folder may be removed.
      await expect(
        caller.prompts.delete({
          projectId: project.id,
          pathPrefix: folder,
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        await prisma.prompt.findUnique({ where: { id: protectedV1.id } }),
      ).not.toBeNull();
      expect(
        await prisma.prompt.findUnique({ where: { id: freeV1.id } }),
      ).not.toBeNull();
    }

    // ---- deleteVersion ----
    {
      const protectedName = `dv-locked-${uuidv4()}`;
      const freeName = `dv-free-${uuidv4()}`;
      const lockedV1 = await seedPromptVersion(project.id, protectedName);
      const freeV1 = await seedPromptVersion(project.id, freeName);
      await protectPromptName(project.id, protectedName);

      await expect(
        caller.prompts.deleteVersion({
          projectId: project.id,
          promptVersionId: lockedV1.id,
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        await prisma.prompt.findUnique({ where: { id: lockedV1.id } }),
      ).not.toBeNull();

      await caller.prompts.deleteVersion({
        projectId: project.id,
        promptVersionId: freeV1.id,
      });
      expect(
        await prisma.prompt.findUnique({ where: { id: freeV1.id } }),
      ).toBeNull();
    }

    // ---- setLabels ----
    {
      const protectedName = `sl-locked-${uuidv4()}`;
      const freeName = `sl-free-${uuidv4()}`;
      const lockedV1 = await seedPromptVersion(project.id, protectedName);
      const freeV1 = await seedPromptVersion(project.id, freeName);
      await protectPromptName(project.id, protectedName);

      await expect(
        caller.prompts.setLabels({
          projectId: project.id,
          promptId: lockedV1.id,
          labels: ["staging"],
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        (await prisma.prompt.findUnique({ where: { id: lockedV1.id } }))
          ?.labels,
      ).not.toContain("staging");

      await caller.prompts.setLabels({
        projectId: project.id,
        promptId: freeV1.id,
        labels: ["staging"],
      });
      expect(
        (await prisma.prompt.findUnique({ where: { id: freeV1.id } }))?.labels,
      ).toContain("staging");
    }

    // ---- updateTags ----
    {
      const protectedName = `ut-locked-${uuidv4()}`;
      const freeName = `ut-free-${uuidv4()}`;
      const lockedV1 = await seedPromptVersion(project.id, protectedName);
      const freeV1 = await seedPromptVersion(project.id, freeName);
      await protectPromptName(project.id, protectedName);

      await expect(
        caller.prompts.updateTags({
          projectId: project.id,
          name: protectedName,
          tags: ["new-tag"],
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        (await prisma.prompt.findUnique({ where: { id: lockedV1.id } }))?.tags,
      ).not.toContain("new-tag");

      await caller.prompts.updateTags({
        projectId: project.id,
        name: freeName,
        tags: ["new-tag"],
      });
      expect(
        (await prisma.prompt.findUnique({ where: { id: freeV1.id } }))?.tags,
      ).toContain("new-tag");
    }

    // ---- duplicatePrompt (into a protected target name) ----
    {
      const protectedTarget = `dup-target-locked-${uuidv4()}`;
      const freeTarget = `dup-target-free-${uuidv4()}`;
      // The SOURCE we duplicate FROM is unprotected; only the TARGET name is
      // protected. Duplicating INTO a protected name must be rejected.
      const source = await seedPromptVersion(
        project.id,
        `dup-source-${uuidv4()}`,
      );
      await protectPromptName(project.id, protectedTarget);

      await expect(
        caller.prompts.duplicatePrompt({
          projectId: project.id,
          promptId: source.id,
          name: protectedTarget,
          isSingleVersion: true,
        }),
      ).rejects.toMatchObject(FORBIDDEN);
      expect(
        await prisma.prompt.findMany({
          where: { projectId: project.id, name: protectedTarget },
        }),
      ).toHaveLength(0);

      // Unprotected target: duplication succeeds.
      const duplicated = await caller.prompts.duplicatePrompt({
        projectId: project.id,
        promptId: source.id,
        name: freeTarget,
        isSingleVersion: true,
      });
      expect(duplicated).toMatchObject({ name: freeTarget });
    }
  });
});
