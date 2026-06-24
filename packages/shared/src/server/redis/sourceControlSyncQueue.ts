import { Queue } from "bullmq";
import { QueueName, QueueJobs, TQueueJobTypes } from "../queues";
import { createBullMQQueueOptionsWithRedis } from "./redis";
import { logger } from "../logger";

export class SourceControlSyncQueue {
  private static instance: Queue<
    TQueueJobTypes[QueueName.SourceControlSync]
  > | null = null;

  public static getInstance(): Queue<
    TQueueJobTypes[QueueName.SourceControlSync]
  > | null {
    if (SourceControlSyncQueue.instance) return SourceControlSyncQueue.instance;

    const queueOptionsWithRedis = createBullMQQueueOptionsWithRedis(
      QueueName.SourceControlSync,
    );
    SourceControlSyncQueue.instance = queueOptionsWithRedis
      ? new Queue<TQueueJobTypes[QueueName.SourceControlSync]>(
          QueueName.SourceControlSync,
          {
            ...queueOptionsWithRedis,
            defaultJobOptions: {
              removeOnComplete: true,
              removeOnFail: 1_000,
              attempts: 5,
              backoff: {
                type: "exponential",
                delay: 5000,
              },
            },
          },
        )
      : null;

    SourceControlSyncQueue.instance?.on("error", (err) => {
      logger.error("SourceControlSyncQueue error", err);
    });

    // Poll every 30s for new commits on the tracked branch. `orgId: "*"` is a
    // sentinel: the poll job fans out to all configured orgs in the processor.
    // (Phase 2 replaces this with per-org repeatable jobs `sync:<orgId>`.)
    SourceControlSyncQueue.instance
      ?.add(
        QueueJobs.SourceControlSyncJob,
        {
          timestamp: new Date(),
          id: "source-control-sync-poll",
          payload: { orgId: "*" },
          name: QueueJobs.SourceControlSyncJob,
        },
        {
          repeat: { pattern: "*/30 * * * * *" },
          jobId: "source-control-sync-poll",
        },
      )
      .catch((err) => {
        logger.error("Failed to schedule SourceControlSync poll", err);
      });

    return SourceControlSyncQueue.instance;
  }
}
