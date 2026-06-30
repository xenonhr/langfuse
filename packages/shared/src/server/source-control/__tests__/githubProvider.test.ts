import { describe, it, expect, beforeEach, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../outbound-url/fetch", () => ({
  fetchWithSecureRedirects: (...args: unknown[]) => fetchMock(...args),
}));

// Also mock the validation helpers used by the provider so unit tests do not
// perform real DNS lookups.
vi.mock("../../outbound-url/validation", () => ({
  parseOutboundUrl: (url: string) => new URL(url),
  validateOutboundUrlHost: async () => undefined,
}));

import { createGitHubProvider } from "../git/githubProvider";

// Helper: build a mock RedirectResult as returned by fetchWithSecureRedirects
const json = (body: unknown, status = 200) => ({
  response: {
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response,
  redirectChain: [],
  finalUrl: "https://api.github.com",
});

describe("github provider", () => {
  beforeEach(() => fetchMock.mockReset());

  const provider = createGitHubProvider({
    repoUrl: new URL("https://github.com/acme/repo.git"),
    token: "tok",
  });

  it("getHeadSha reads the branch ref (plural /refs/)", async () => {
    fetchMock.mockResolvedValueOnce(json({ object: { sha: "abc123" } }));
    const sha = await provider.getHeadSha("main");
    expect(sha).toBe("abc123");
    const [url, init] = fetchMock.mock.calls[0];
    // Must be plural /git/refs/ — singular /git/ref/ is a 404 on GitHub
    expect(url).toContain("/repos/acme/repo/git/refs/heads/main");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer tok",
    });
  });

  describe("getHeadShaOrNull", () => {
    it("returns the sha on 200", async () => {
      fetchMock.mockResolvedValueOnce(json({ object: { sha: "abc123" } }));
      const sha = await provider.getHeadShaOrNull("main");
      expect(sha).toBe("abc123");
      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain("/repos/acme/repo/git/refs/heads/main");
    });

    it("returns null on 404 (no ref)", async () => {
      fetchMock.mockResolvedValueOnce(json({ message: "Not Found" }, 404));
      const sha = await provider.getHeadShaOrNull("main");
      expect(sha).toBeNull();
    });

    it("returns null on 409 (empty repo)", async () => {
      fetchMock.mockResolvedValueOnce(
        json({ message: "Git Repository is empty." }, 409),
      );
      const sha = await provider.getHeadShaOrNull("main");
      expect(sha).toBeNull();
    });

    it("throws status-only on other non-ok statuses", async () => {
      fetchMock.mockResolvedValueOnce(json({ message: "boom" }, 500));
      await expect(provider.getHeadShaOrNull("main")).rejects.toThrow(/500/);
    });
  });

  describe("initializeRepo", () => {
    it("creates blob→tree(no base_tree)→commit(parents: [])→POST ref and returns the commit sha", async () => {
      // Step 1: POST /git/blobs (one file)
      fetchMock.mockResolvedValueOnce(json({ sha: "blob-sha-1" }));
      // Step 2: POST /git/trees (no base_tree)
      fetchMock.mockResolvedValueOnce(json({ sha: "tree-sha-1" }));
      // Step 3: POST /git/commits (parents: [])
      fetchMock.mockResolvedValueOnce(json({ sha: "root-commit-1" }));
      // Step 4: POST /git/refs (create the ref)
      fetchMock.mockResolvedValueOnce(json({ ref: "refs/heads/main" }));

      const commitSha = await provider.initializeRepo(
        "main",
        [{ path: "README.md", content: "hi" }],
        "Initialize Langfuse source control",
      );

      expect(commitSha).toBe("root-commit-1");
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // Step 1: blob creation
      const [blobUrl, blobInit] = fetchMock.mock.calls[0];
      expect(blobUrl).toContain("/git/blobs");
      expect((blobInit as RequestInit).method).toBe("POST");
      expect(
        JSON.parse((blobInit as RequestInit).body as string),
      ).toMatchObject({ content: "hi", encoding: "utf-8" });

      // Step 2: tree creation has NO base_tree (root tree)
      const [treeUrl, treeInit] = fetchMock.mock.calls[1];
      expect(treeUrl).toContain("/git/trees");
      expect((treeInit as RequestInit).method).toBe("POST");
      const treeBody = JSON.parse((treeInit as RequestInit).body as string);
      expect(treeBody.base_tree).toBeUndefined();
      expect(treeBody.tree).toEqual([
        { path: "README.md", mode: "100644", type: "blob", sha: "blob-sha-1" },
      ]);

      // Step 3: commit has empty parents (root commit)
      const [commitUrl, commitInit] = fetchMock.mock.calls[2];
      expect(commitUrl).toContain("/git/commits");
      expect((commitInit as RequestInit).method).toBe("POST");
      const commitBody = JSON.parse((commitInit as RequestInit).body as string);
      expect(commitBody.tree).toBe("tree-sha-1");
      expect(commitBody.parents).toEqual([]);
      expect(commitBody.message).toBe("Initialize Langfuse source control");

      // Step 4: POST (not PATCH) /git/refs to CREATE the ref
      const [refUrl, refInit] = fetchMock.mock.calls[3];
      expect(refUrl).toContain("/git/refs");
      expect((refInit as RequestInit).method).toBe("POST");
      expect(JSON.parse((refInit as RequestInit).body as string)).toEqual({
        ref: "refs/heads/main",
        sha: "root-commit-1",
      });
    });
  });

  it("opens a pull request", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ html_url: "https://github.com/acme/repo/pull/7", number: 7 }),
    );
    const pr = await provider.openPullRequest("feat/x", "main", "Protect x");
    expect(pr).toEqual({
      url: "https://github.com/acme/repo/pull/7",
      number: 7,
    });
  });

  it("reports merged status", async () => {
    fetchMock.mockResolvedValueOnce(json({ merged: true }));
    expect(await provider.getPullRequestMerged(7)).toBe(true);
  });

  describe("readPromptFiles", () => {
    it("filters to <projectKey>/prompts/ blobs and fetches via /git/blobs/{sha}", async () => {
      // Recursive tree response — mix of types and paths
      fetchMock.mockResolvedValueOnce(
        json({
          tree: [
            { path: "acme/prompts/hello.txt", type: "blob", sha: "sha-hello" },
            {
              path: "acme/prompts/nested/world.txt",
              type: "blob",
              sha: "sha-world",
            },
            { path: "acme/prompts/", type: "tree", sha: "sha-dir" }, // tree node — must be excluded
            { path: "other/prompts/x.txt", type: "blob", sha: "sha-x" }, // wrong project — must be excluded
          ],
        }),
      );
      // Per-blob responses (in tree-walk order: hello, then world)
      fetchMock.mockResolvedValueOnce(
        json({
          content: Buffer.from("hello content").toString("base64"),
          encoding: "base64",
        }),
      );
      fetchMock.mockResolvedValueOnce(
        json({
          content: Buffer.from("world content").toString("base64"),
          encoding: "base64",
        }),
      );

      const files = await provider.readPromptFiles("ref-abc", "acme");

      expect(files).toEqual([
        { path: "acme/prompts/hello.txt", content: "hello content" },
        { path: "acme/prompts/nested/world.txt", content: "world content" },
      ]);

      // Tree call
      const [treeUrl] = fetchMock.mock.calls[0];
      expect(treeUrl).toContain("/git/trees/ref-abc");
      expect(treeUrl).toContain("recursive=1");

      // Blob calls must use /git/blobs/{sha} (not /contents/)
      const [blobUrl1] = fetchMock.mock.calls[1];
      expect(blobUrl1).toContain("/git/blobs/sha-hello");

      const [blobUrl2] = fetchMock.mock.calls[2];
      expect(blobUrl2).toContain("/git/blobs/sha-world");
    });

    it("returns an empty array when no matching blobs exist", async () => {
      fetchMock.mockResolvedValueOnce(
        json({
          tree: [{ path: "other/prompts/x.txt", type: "blob", sha: "sha-x" }],
        }),
      );
      const files = await provider.readPromptFiles("ref-abc", "acme");
      expect(files).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1); // only the tree call
    });
  });

  describe("createBranch", () => {
    it("POSTs to /git/refs with the correct body", async () => {
      fetchMock.mockResolvedValueOnce(json({ ref: "refs/heads/feat/x" }));

      await provider.createBranch("feat/x", "deadbeef");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain("/repos/acme/repo/git/refs");
      expect((init as RequestInit).method).toBe("POST");
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({
        ref: "refs/heads/feat/x",
        sha: "deadbeef",
      });
    });
  });

  describe("commitFiles", () => {
    it("chains blob→tree→commit→patch-ref and returns the commit sha", async () => {
      // Step 1: POST /git/blobs (one file)
      fetchMock.mockResolvedValueOnce(json({ sha: "blob-sha-1" }));
      // Step 2: POST /git/trees
      fetchMock.mockResolvedValueOnce(json({ sha: "tree-sha-1" }));
      // Step 3: POST /git/commits
      fetchMock.mockResolvedValueOnce(json({ sha: "commit-sha-1" }));
      // Step 4: PATCH /git/refs/heads/<branch>
      fetchMock.mockResolvedValueOnce(json({ ref: "refs/heads/feat/y" }));

      const commitSha = await provider.commitFiles(
        "feat/y",
        [{ path: "acme/prompts/foo.txt", content: "hello" }],
        "add foo",
        "base-sha",
      );

      expect(commitSha).toBe("commit-sha-1");
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // Step 1: blob creation
      const [blobUrl, blobInit] = fetchMock.mock.calls[0];
      expect(blobUrl).toContain("/git/blobs");
      expect((blobInit as RequestInit).method).toBe("POST");
      expect(
        JSON.parse((blobInit as RequestInit).body as string),
      ).toMatchObject({
        content: "hello",
        encoding: "utf-8",
      });

      // Step 2: tree creation references the blob sha and base_tree
      const [treeUrl, treeInit] = fetchMock.mock.calls[1];
      expect(treeUrl).toContain("/git/trees");
      expect((treeInit as RequestInit).method).toBe("POST");
      const treeBody = JSON.parse((treeInit as RequestInit).body as string);
      expect(treeBody.base_tree).toBe("base-sha");
      expect(treeBody.tree).toEqual([
        {
          path: "acme/prompts/foo.txt",
          mode: "100644",
          type: "blob",
          sha: "blob-sha-1",
        },
      ]);

      // Step 3: commit references tree sha and parents
      const [commitUrl, commitInit] = fetchMock.mock.calls[2];
      expect(commitUrl).toContain("/git/commits");
      expect((commitInit as RequestInit).method).toBe("POST");
      const commitBody = JSON.parse((commitInit as RequestInit).body as string);
      expect(commitBody.tree).toBe("tree-sha-1");
      expect(commitBody.parents).toEqual(["base-sha"]);
      expect(commitBody.message).toBe("add foo");

      // Step 4: PATCH the branch ref to point to the new commit
      const [refUrl, refInit] = fetchMock.mock.calls[3];
      expect(refUrl).toContain("/git/refs/heads/feat%2Fy");
      expect((refInit as RequestInit).method).toBe("PATCH");
      expect(JSON.parse((refInit as RequestInit).body as string)).toMatchObject(
        {
          sha: "commit-sha-1",
          force: false,
        },
      );
    });
  });
});
