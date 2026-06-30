import { fetchWithSecureRedirects } from "../../outbound-url/fetch";
import {
  parseOutboundUrl,
  validateOutboundUrlHost,
} from "../../outbound-url/validation";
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

/**
 * Redirect-target validator for GitHub API fetches. GitHub REST API endpoints
 * do not issue redirects in normal operation, so this is never called at
 * runtime (maxRedirects is 0). It is supplied to satisfy the RedirectOptions
 * discriminated union that requires redirectValidation when skipValidation is
 * absent, and would block any unexpected redirect to a private or loopback host.
 */
async function validateGitHubApiRedirectUrl(urlString: string): Promise<void> {
  const url = parseOutboundUrl(urlString);
  await validateOutboundUrlHost({
    url,
    whitelist: { hosts: [], ips: [], ip_ranges: [] },
    logContext: "GitHub API redirect",
    shouldSkipDnsCheckForLiteralIps: false,
  });
}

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

  // Tolerant fetch: returns the raw Response without throwing on non-ok, so
  // callers can branch on specific statuses (e.g. 404/409 for a missing ref on
  // an empty repo). All requests share the same SSRF settings + auth headers.
  async function ghRaw(path: string, init?: RequestInit): Promise<Response> {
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
        // GitHub REST API endpoints return JSON inline and do not issue
        // redirects, so maxRedirects: 0 is correct. SSRF validation on the
        // initial request is active via the connection-time dispatcher injected
        // by fetchWithSecureRedirects (skipValidation is absent/false).
        // redirectValidation is required by the RedirectOptions union when
        // skipValidation is absent; it would fire only on an unexpected 3xx.
        maxRedirects: 0,
        redirectValidation: {
          validateUrl: validateGitHubApiRedirectUrl,
          logContext: "GitHub API",
        },
      },
    );
    return response;
  }

  async function gh<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await ghRaw(path, init);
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
        `/git/refs/heads/${encodeURIComponent(branch)}`,
      );
      return ref.object.sha;
    },

    async getHeadShaOrNull(branch) {
      const response = await ghRaw(
        `/git/refs/heads/${encodeURIComponent(branch)}`,
      );
      // 404: the ref does not exist. 409: "Git Repository is empty" — a
      // brand-new repo with no commits/default-branch ref yet. Both mean there
      // is no head to branch off of; the caller should initialize the repo.
      if (response.status === 404 || response.status === 409) return null;
      if (!response.ok) {
        // Status-only error, matching gh(): never echo response bodies.
        throw new Error(
          `GitHub API /git/refs/heads/${branch} failed: ${response.status}`,
        );
      }
      const ref = (await response.json()) as { object: { sha: string } };
      return ref.object.sha;
    },

    async readPromptFiles(ref, projectKey) {
      const tree = await gh<{
        tree: { path: string; type: string; sha: string }[];
      }>(`/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      const prefix = `${projectKey}/prompts/`;
      const wanted = tree.tree.filter(
        (t) => t.type === "blob" && t.path.startsWith(prefix),
      );
      const files: GitFile[] = [];
      for (const t of wanted) {
        // Use the Git Data Blobs API (/git/blobs/{sha}) instead of the Contents
        // API (/contents/{path}). The Contents API returns empty content for
        // files >1 MB and requires fetching a download_url instead; the Blobs
        // API always returns the full base64-encoded content regardless of size.
        const blob = await gh<{ content: string; encoding: string }>(
          `/git/blobs/${t.sha}`,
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

    async initializeRepo(branch, files, message) {
      // Git Data API root commit for an empty repo: blobs → tree (NO base_tree,
      // so it is a fresh root tree) → commit (parents: [] makes it a root
      // commit) → POST /git/refs to CREATE the ref (it does not exist yet, so
      // POST, not PATCH).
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
        body: JSON.stringify({ message, tree: tree.sha, parents: [] }),
      });
      await gh(`/git/refs`, {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/heads/${branch}`,
          sha: commit.sha,
        }),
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
