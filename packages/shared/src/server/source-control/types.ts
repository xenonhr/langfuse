/** A set of files that together represent a serialized entity in a git repo. */
export type SerializedEntity = { files: { path: string; content: string }[] };

/**
 * The deserialized form of a prompt, ready to be created/updated in Langfuse.
 * Task 4 will extend this file with GitProvider / GitFile types.
 */
export type PromptDraft = {
  name: string;
  type: string;
  prompt: unknown;
  config: unknown;
  tags: string[];
  labels: string[];
  commitMessage: string | null;
  sourceControlId: string;
};
