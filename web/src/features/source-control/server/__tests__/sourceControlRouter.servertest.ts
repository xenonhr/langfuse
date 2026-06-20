import type { Session } from "next-auth";

import { appRouter } from "@/src/server/api/root";
import { createInnerTRPCContext } from "@/src/server/api/trpc";
import { prisma } from "@langfuse/shared/src/db";
import { createOrgProjectAndApiKey } from "@langfuse/shared/src/server";

const __orgIds: string[] = [];

const prepare = async () => {
  const { org } = await createOrgProjectAndApiKey();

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
          projects: [],
        },
      ],
      featureFlags: {
        excludeClickhouseRead: false,
        templateFlag: true,
      },
      admin: false,
    },
    environment: {
      enableExperimentalFeatures: false,
      selfHostedInstancePlan: "cloud:hobby",
    },
  };

  const ctx = createInnerTRPCContext({ session, headers: {} });
  const caller = appRouter.createCaller({ ...ctx, prisma });

  __orgIds.push(org.id);

  return { org, session, ctx, caller };
};

describe("sourceControl.config", () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: { orgId: { in: __orgIds } },
    });
    await prisma.sourceControlConfig.deleteMany({
      where: { orgId: { in: __orgIds } },
    });
    await prisma.organization.deleteMany({
      where: { id: { in: __orgIds } },
    });
  });

  it("upserts config, masks auth on read, validates url", async () => {
    const { org, caller } = await prepare();

    // NOTE: validateGitRepoUrl makes a real DNS lookup for https:// URLs, so
    // this upsert call requires network access. It would fail in air-gapped CI.
    await caller.sourceControl.config.upsert({
      orgId: org.id,
      provider: "GITHUB",
      repoUrl: "https://github.com/acme/repo.git",
      defaultBranch: "main",
      pat: "ghp_secret",
    });

    // get returns masked config: repoUrl is present, auth is absent, hasAuth is true
    const cfg = await caller.sourceControl.config.get({ orgId: org.id });
    expect(cfg?.repoUrl).toBe("https://github.com/acme/repo.git");
    expect((cfg as any).auth).toBeUndefined();
    expect(cfg?.hasAuth).toBe(true);

    // upsert with non-https URL should reject with a message mentioning "https"
    await expect(
      caller.sourceControl.config.upsert({
        orgId: org.id,
        provider: "GITHUB",
        repoUrl: "http://github.com/acme/repo.git",
        defaultBranch: "main",
        pat: "x",
      }),
    ).rejects.toThrow(/https/i);
  });
});
