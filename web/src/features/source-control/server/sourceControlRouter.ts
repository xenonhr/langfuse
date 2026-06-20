import { z } from "zod";
import {
  createTRPCRouter,
  protectedOrganizationProcedure,
  protectedProjectProcedure,
} from "@/src/server/api/trpc";
import { throwIfNoOrganizationAccess } from "@/src/features/rbac/utils/checkOrganizationAccess";
import { throwIfNoProjectAccess } from "@/src/features/rbac/utils/checkProjectAccess";
import { auditLog } from "@/src/features/audit-logs/auditLog";
import { InvalidRequestError } from "@langfuse/shared";
import { env } from "@langfuse/shared/src/env";
import {
  validateGitRepoUrl,
  encryptAuth,
  decryptAuth,
  maskConfig,
  createGitHubProvider,
  protectPrompt,
} from "@langfuse/shared/src/server";

const configRouter = createTRPCRouter({
  get: protectedOrganizationProcedure
    .input(z.object({ orgId: z.string() }))
    .query(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });
      const config = await ctx.prisma.sourceControlConfig.findUnique({
        where: { orgId: input.orgId },
      });
      return config ? maskConfig(config) : null;
    }),

  upsert: protectedOrganizationProcedure
    .input(
      z.object({
        orgId: z.string(),
        provider: z.enum(["GITHUB", "GITLAB"]),
        repoUrl: z.string(),
        defaultBranch: z.string().min(1).default("main"),
        pat: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });

      // Validate URL scheme and host (SSRF guard). validateGitRepoUrl throws a
      // plain Error; wrap as InvalidRequestError so the withErrorHandling
      // middleware surfaces it as a 400 with the original message.
      try {
        await validateGitRepoUrl(input.repoUrl);
      } catch (e) {
        throw new InvalidRequestError(
          e instanceof Error ? e.message : "Invalid repository URL",
        );
      }

      const data = {
        provider: input.provider,
        repoUrl: input.repoUrl,
        defaultBranch: input.defaultBranch,
        auth: encryptAuth(input.pat),
        instanceName: env.LANGFUSE_SC_INSTANCE ?? "default",
        instanceMode: env.LANGFUSE_SC_INSTANCE_MODE,
      };

      const config = await ctx.prisma.sourceControlConfig.upsert({
        where: { orgId: input.orgId },
        create: { orgId: input.orgId, ...data },
        update: data,
      });

      await auditLog(
        {
          session: ctx.session,
          resourceType: "sourceControl",
          resourceId: config.id,
          action: "upsert",
          after: maskConfig(config),
        },
        ctx.prisma,
      );
      return maskConfig(config);
    }),

  disconnect: protectedOrganizationProcedure
    .input(z.object({ orgId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      throwIfNoOrganizationAccess({
        session: ctx.session,
        organizationId: input.orgId,
        scope: "sourceControl:CUD",
      });
      await ctx.prisma.sourceControlConfig.deleteMany({
        where: { orgId: input.orgId },
      });
      // Use orgId as resourceId because the config row was deleted above and
      // config.id is no longer available (unlike upsert which can use config.id).
      await auditLog(
        {
          session: ctx.session,
          resourceType: "sourceControl",
          resourceId: input.orgId,
          action: "disconnect",
        },
        ctx.prisma,
      );
      return { success: true };
    }),
});

const entityRouter = createTRPCRouter({
  protect: protectedProjectProcedure
    .input(
      z.object({
        projectId: z.string(),
        entityType: z.literal("PROMPT"),
        entityName: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      throwIfNoProjectAccess({
        session: ctx.session,
        projectId: input.projectId,
        scope: "sourceControl:protect",
      });

      const project = await ctx.prisma.project.findUniqueOrThrow({
        where: { id: input.projectId },
      });
      const config = await ctx.prisma.sourceControlConfig.findUnique({
        where: { orgId: project.orgId },
      });
      if (!config) {
        throw new InvalidRequestError(
          "Source control is not configured for this organization",
        );
      }

      // Re-validate the stored repo URL (SSRF guard) before building a provider.
      let repoUrl: URL;
      try {
        repoUrl = await validateGitRepoUrl(config.repoUrl);
      } catch (e) {
        throw new InvalidRequestError(
          e instanceof Error ? e.message : "Invalid repository URL",
        );
      }

      const provider = createGitHubProvider({
        repoUrl,
        token: decryptAuth(config.auth),
      });

      return protectPrompt({
        prisma: ctx.prisma,
        gitProvider: provider,
        orgId: project.orgId,
        projectId: input.projectId,
        projectKey: project.projectKey ?? project.id,
        defaultBranch: config.defaultBranch,
        promptName: input.entityName,
        createdBy: ctx.session.user.id,
      });
    }),
});

export const sourceControlRouter = createTRPCRouter({
  config: configRouter,
  entity: entityRouter,
});
