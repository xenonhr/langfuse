import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createTRPCRouter,
  protectedOrganizationProcedure,
} from "@/src/server/api/trpc";
import { throwIfNoOrganizationAccess } from "@/src/features/rbac/utils/checkOrganizationAccess";
import { auditLog } from "@/src/features/audit-logs/auditLog";
import {
  validateGitRepoUrl,
  encryptAuth,
  maskConfig,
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

      // Validate URL scheme and host (SSRF guard). Converts plain errors to
      // BAD_REQUEST so the message is preserved rather than masked as 500.
      try {
        await validateGitRepoUrl(input.repoUrl);
      } catch (e) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: e instanceof Error ? e.message : "Invalid repository URL",
        });
      }

      const data = {
        provider: input.provider,
        repoUrl: input.repoUrl,
        defaultBranch: input.defaultBranch,
        auth: encryptAuth(input.pat),
        instanceName: process.env.LANGFUSE_SC_INSTANCE ?? "default",
        instanceMode:
          (process.env.LANGFUSE_SC_INSTANCE_MODE as
            | "READ_WRITE"
            | "READ_ONLY") ?? "READ_WRITE",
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

export const sourceControlRouter = createTRPCRouter({
  config: configRouter,
});
