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

// NOTE (Phase 1): this guard blocks direct edits to any source-controlled
// entity regardless of instance mode. READ_ONLY-instance enforcement (refusing
// the protect/publish path on a non-authoring instance, spec §3) lands with
// manifests in Phase 3; `instanceMode` is stored on SourceControlConfig now but
// not yet read here.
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
