-- CreateEnum
CREATE TYPE "SourceControlProvider" AS ENUM ('GITHUB', 'GITLAB');

-- CreateEnum
CREATE TYPE "SourceControlInstanceMode" AS ENUM ('READ_WRITE', 'READ_ONLY');

-- CreateEnum
CREATE TYPE "ProtectedEntityType" AS ENUM ('PROMPT', 'DATASET', 'EVALUATOR', 'EVAL_JOB');

-- CreateEnum
CREATE TYPE "ProtectedEntityStatus" AS ENUM ('PROTECTING', 'PROTECTED', 'UNPROTECTING');

-- CreateEnum
CREATE TYPE "SourceControlChangeStatus" AS ENUM ('OPEN', 'MERGED', 'CLOSED', 'CONFLICT');

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "project_key" TEXT;

-- CreateTable
CREATE TABLE "source_control_configs" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "org_id" TEXT NOT NULL,
    "provider" "SourceControlProvider" NOT NULL,
    "repo_url" TEXT NOT NULL,
    "default_branch" TEXT NOT NULL DEFAULT 'main',
    "auth" TEXT NOT NULL,
    "instance_name" TEXT NOT NULL,
    "instance_mode" "SourceControlInstanceMode" NOT NULL DEFAULT 'READ_WRITE',
    "sync_enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_synced_sha" TEXT,

    CONSTRAINT "source_control_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "protected_entities" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source_control_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "project_key" TEXT NOT NULL,
    "entity_type" "ProtectedEntityType" NOT NULL,
    "entity_name" TEXT NOT NULL,
    "status" "ProtectedEntityStatus" NOT NULL,
    "repo_path" TEXT NOT NULL,

    CONSTRAINT "protected_entities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_control_changes" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "org_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "branch_name" TEXT NOT NULL,
    "status" "SourceControlChangeStatus" NOT NULL DEFAULT 'OPEN',
    "pr_url" TEXT,
    "pr_number" INTEGER,
    "base_sha" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "entities" JSONB NOT NULL,

    CONSTRAINT "source_control_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_control_drafts" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "change_id" TEXT NOT NULL,
    "project_key" TEXT NOT NULL,
    "entity_type" "ProtectedEntityType" NOT NULL,
    "entity_name" TEXT NOT NULL,
    "draft_content" JSONB NOT NULL,

    CONSTRAINT "source_control_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "source_control_configs_org_id_key" ON "source_control_configs"("org_id");

-- CreateIndex
CREATE UNIQUE INDEX "protected_entities_source_control_id_key" ON "protected_entities"("source_control_id");

-- CreateIndex
CREATE INDEX "protected_entities_project_id_idx" ON "protected_entities"("project_id");

-- CreateIndex
CREATE UNIQUE INDEX "protected_entities_project_id_entity_type_entity_name_key" ON "protected_entities"("project_id", "entity_type", "entity_name");

-- CreateIndex
CREATE INDEX "source_control_changes_project_id_idx" ON "source_control_changes"("project_id");

-- CreateIndex
CREATE INDEX "source_control_drafts_change_id_idx" ON "source_control_drafts"("change_id");

-- AddForeignKey
ALTER TABLE "source_control_configs" ADD CONSTRAINT "source_control_configs_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "protected_entities" ADD CONSTRAINT "protected_entities_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_control_drafts" ADD CONSTRAINT "source_control_drafts_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "source_control_changes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
