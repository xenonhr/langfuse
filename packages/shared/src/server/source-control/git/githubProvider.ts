import { fetchWithSecureRedirects } from "../../outbound-url/fetch";
import type { GitProvider, GitFile } from "../types";

// Parse "https://github.com/acme/repo(.git)" → { owner: "acme", repo: "repo" }
function parseOwnerRepo(repoUrl: URL): { owner: string; repo: string } {
  const parts = repoUrl.pathname
    .replace(/^\/+/, "")
    .replace(/\.git$/, "")
    .split("/");
  if (parts.length < 2) {
    throw new Error(`Cannot parse owner/repo from ${repoUrl.href}`);
  }
  return { owner: parts[0], repo: parts[1] };
}

const GITHUB_MAX_REDIRECTS = 5;

export function createGitHubProvider(opts: {
  repoUrl: URL;
  token: string;
}): GitProvider {
  const { owner, repo } = parseOwnerRepo(opts.repoUrl);
  const api = `https://api.github.com/repos/${owner}/${repo}`;

  // Build the common headers as a plain record so they survive vi.mock assertions.
  const commonHeaders: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  async function gh<T>(path: string, init?: RequestInit): Promise<T> {
    const { response } = await fetchWithSecureRedirects(
      `${api}${path}`,
      {
        ...init,
        headers: {
          ...commonHeaders,
          ...(init?.headers as Record<string, string> | undefined),
        },
      },
      {
        maxRedirects: GITHUB_MAX_REDIRECTS,
        // api.github.com is a known-trusted endpoint; SSRF validation is not
        // required here. Redirect targets are still capped to maxRedirects.
        skipValidation: true,
      },
    );
    if (!response.ok) {
      // NB: never include the response body in errors that get persisted —
      // GitHub error bodies can echo request data. Keep it status-only.
      throw new Error(`GitHub API ${path} failed: ${response.status}`);
    }
    return (await response.json()) as T;
  }

  return {
    async getHeadSha(branch) {
      const ref = await gh<{ object: { sha: string } }>(
        `/git/ref/heads/${encodeURIComponent(branch)}`,
      );
      return ref.object.sha;
    },

    async readPromptFiles(ref, projectKey) {
      const tree = await gh<{ tree: { path: string; type: string }[] }>(
        `/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      );
      const prefix = `${projectKey}/prompts/`;
      const wanted = tree.tree.filter(
        (t) => t.type === "blob" && t.path.startsWith(prefix),
      );
      const files: GitFile[] = [];
      for (const t of wanted) {
        const blob = await gh<{ content: string; encoding: string }>(
          `/contents/${t.path
            .split("/")
            .map(encodeURIComponent)
            .join("/")}?ref=${encodeURIComponent(ref)}`,
        );
        files.push({
          path: t.path,
          content: Buffer.from(blob.content, "base64").toString("utf8"),
        });
      }
      return files;
    },

    async createBranch(name, fromSha) {
      await gh(`/git/refs`, {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${name}`, sha: fromSha }),
      });
    },

    async commitFiles(branch, files, message, baseSha) {
      // Git Data API: blobs → tree → commit → move ref.
      const blobs = await Promise.all(
        files.map((f) =>
          gh<{ sha: string }>(`/git/blobs`, {
            method: "POST",
            body: JSON.stringify({ content: f.content, encoding: "utf-8" }),
          }).then((b) => ({ path: f.path, sha: b.sha })),
        ),
      );
      const tree = await gh<{ sha: string }>(`/git/trees`, {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseSha,
          tree: blobs.map((b) => ({
            path: b.path,
            mode: "100644",
            type: "blob",
            sha: b.sha,
          })),
        }),
      });
      const commit = await gh<{ sha: string }>(`/git/commits`, {
        method: "POST",
        body: JSON.stringify({ message, tree: tree.sha, parents: [baseSha] }),
      });
      await gh(`/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        body: JSON.stringify({ sha: commit.sha, force: false }),
      });
      return commit.sha;
    },

    async openPullRequest(head, base, title) {
      const pr = await gh<{ html_url: string; number: number }>(`/pulls`, {
        method: "POST",
        body: JSON.stringify({ head, base, title }),
      });
      return { url: pr.html_url, number: pr.number };
    },

    async getPullRequestMerged(prNumber) {
      const pr = await gh<{ merged: boolean }>(`/pulls/${prNumber}`);
      return pr.merged === true;
    },
  };
}
