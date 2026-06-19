import { parse } from "yaml";
import { toCanonicalYaml } from "./yaml";
import type { SerializedEntity, PromptDraft } from "../types";

type SerializePromptInput = {
  projectKey: string;
  name: string;
  type: string; // "text" | "chat"
  prompt: unknown;
  config: unknown;
  tags: string[];
  labels: string[];
  commitMessage: string | null;
  sourceControlId: string;
};

const uuid8 = (id: string) => id.slice(0, 8);

const yamlPath = (projectKey: string, name: string, sourceControlId: string) =>
  `${projectKey}/prompts/${encodeURIComponent(name)}-${uuid8(sourceControlId)}.yaml`;

const textBodyPath = (
  projectKey: string,
  name: string,
  sourceControlId: string,
) =>
  `${projectKey}/prompts/${encodeURIComponent(name)}-${uuid8(sourceControlId)}.prompt.txt`;

export function serializePrompt(input: SerializePromptInput): SerializedEntity {
  const files: SerializedEntity["files"] = [];

  // Body extraction: text prompts go to a .prompt.txt sibling for readable diffs;
  // chat prompts stay structured inside the yaml.
  const meta: Record<string, unknown> = {
    name: input.name,
    type: input.type,
    tags: [...input.tags].sort(),
    labels: [...input.labels].sort(),
    commitMessage: input.commitMessage,
    config: input.config,
    sourceControlId: input.sourceControlId,
  };

  if (input.type === "text") {
    const bodyBasename = `${encodeURIComponent(input.name)}-${uuid8(input.sourceControlId)}.prompt.txt`;
    files.push({
      path: textBodyPath(input.projectKey, input.name, input.sourceControlId),
      content:
        typeof input.prompt === "string" ? input.prompt : String(input.prompt),
    });
    meta.bodyRef = bodyBasename;
  } else {
    meta.prompt = input.prompt; // chat array stays in yaml
  }

  files.push({
    path: yamlPath(input.projectKey, input.name, input.sourceControlId),
    content: toCanonicalYaml(meta),
  });
  return { files };
}

export function deserializePrompt(
  files: SerializedEntity["files"],
): PromptDraft {
  const yamlFile = files.find((f) => f.path.endsWith(".yaml"));
  if (!yamlFile) throw new Error("prompt yaml file missing");
  const meta = parse(yamlFile.content) as Record<string, unknown>;

  let prompt: unknown;
  if (meta.bodyRef) {
    // Find the .prompt.txt sibling by the bodyRef basename
    const body = files.find((f) => f.path.endsWith(".prompt.txt"));
    if (!body) throw new Error("prompt body file missing");
    prompt = body.content;
  } else {
    prompt = meta.prompt;
  }

  return {
    name: String(meta.name),
    type: String(meta.type ?? "text"),
    prompt,
    config: meta.config ?? {},
    tags: (meta.tags as string[]) ?? [],
    labels: (meta.labels as string[]) ?? [],
    commitMessage: (meta.commitMessage as string) ?? null,
    sourceControlId: String(meta.sourceControlId),
  };
}
