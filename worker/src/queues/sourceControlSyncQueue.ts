import { Job } from "bullmq";
import {
  QueueName,
  TQueueJobTypes,
  logger,
  redis,
  createGitHubProvider,
  validateGitRepoUrl,
  decryptAuth,
  syncPromptsFromHead,
} from "@langfuse/shared/src/server";
import { prisma } from "@langfuse/shared/src/db";

/**
 * Poll processor for the source-control sync reader. Fans out across every org
 * with `syncEnabled`, builds a provider per config, and materializes prompts
 * from the tracked branch into Postgres for each of the org's projects.
 *
 * Per-org isolation: a failure for one repo (invalid URL, auth, network) is
 * logged and swallowed so a single bad config never fails the whole poll. The
 * decrypted token is never logged.
 */
export const sourceControlSyncProcessor = async (
  _job: Job<TQueueJobTypes[QueueName.SourceControlSync]>,
) => {
  const configs = await prisma.sourceControlConfig.findMany({
    where: { syncEnabled: true },
  });

  for (const config of configs) {
    try {
      const repoUrl = await validateGitRepoUrl(config.repoUrl);
      const provider = createGitHubProvider({
        repoUrl,
        token: decryptAuth(config.auth),
      });

      const projects = await prisma.project.findMany({
        where: { orgId: config.orgId },
      });

      for (const project of projects) {
        await syncPromptsFromHead({
          prisma,
          redis,
          gitProvider: provider,
          projectId: project.id,
          projectKey: project.projectKey ?? project.id,
          branch: config.defaultBranch,
        });
      }
    } catch (e) {
      // Never log the token; surface only the org id + error message.
      logger.error("SourceControlSync failed for org", {
        orgId: config.orgId,
        error: e instanceof Error ? e.message : "unknown",
      });
      // Do not rethrow per-org so one bad repo doesn't fail the whole poll.
    }
  }

  return true;
};
