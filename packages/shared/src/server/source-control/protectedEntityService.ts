import type { PrismaClient } from "@prisma/client";
import { BaseError } from "../../errors/BaseError";

export class SourceControlProtectedError extends BaseError {
  public readonly code = "SOURCE_CONTROL_PROTECTED";

  constructor(entityName: string) {
    super(
      "SourceControlProtectedError",
      403,
      `"${entityName}" is source-controlled. Create a branch and open a pull request to change it.`,
      true,
    );
  }
}

export async function assertEntityEditable(args: {
  prisma: PrismaClient;
  projectId: string;
  entityType: "PROMPT" | "DATASET" | "EVALUATOR" | "EVAL_JOB";
  entityName: string;
}): Promise<void> {
  const protectedEntity = await args.prisma.protectedEntity.findUnique({
    where: {
      projectId_entityType_entityName: {
        projectId: args.projectId,
        entityType: args.entityType,
        entityName: args.entityName,
      },
    },
  });
  if (protectedEntity) {
    throw new SourceControlProtectedError(args.entityName);
  }
}
