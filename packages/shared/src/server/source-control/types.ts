/** A set of files that together represent a serialized entity in a git repo. */
export type SerializedEntity = { files: { path: string; content: string }[] };

/**
 * The deserialized form of a prompt, ready to be created/updated in Langfuse.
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

/** A single file path + decoded text content, used for git read/write ops. */
export type GitFile = { path: string; content: string };

/**
 * Abstraction over a remote Git host (GitHub, GitLab, …).
 * All methods operate on a single repository configured at construction time.
 */
export interface GitProvider {
  /** Resolve a branch to its current HEAD commit SHA. */
  getHeadSha(branch: string): Promise<string>;
  /**
   * Resolve a branch to its current HEAD commit SHA, or `null` if the ref does
   * not exist yet (e.g. a brand-new empty repo with no default-branch ref).
   * Used to detect the empty-repo onboarding case.
   */
  getHeadShaOrNull(branch: string): Promise<string | null>;
  /**
   * Initialize an empty repo: create the initial root commit (no parents) on
   * `branch` containing `files` and create the branch ref. Returns the SHA of
   * the new root commit.
   */
  initializeRepo(
    branch: string,
    files: GitFile[],
    message: string,
  ): Promise<string>;
  /** Read all files matching `<projectKey>/prompts/**` at the given ref. */
  readPromptFiles(ref: string, projectKey: string): Promise<GitFile[]>;
  /** Create a new branch pointing at `fromSha`. */
  createBranch(name: string, fromSha: string): Promise<void>;
  /**
   * Commit one or more files to `branch` using `baseSha` as the parent commit.
   * Returns the SHA of the new commit.
   */
  commitFiles(
    branch: string,
    files: GitFile[],
    message: string,
    baseSha: string,
  ): Promise<string>;
  /** Open a pull request and return its URL + number. */
  openPullRequest(
    head: string,
    base: string,
    title: string,
  ): Promise<{ url: string; number: number }>;
  /** Return true if the pull request has been merged. */
  getPullRequestMerged(prNumber: number): Promise<boolean>;
}
