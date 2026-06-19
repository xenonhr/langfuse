import { describe, it, expect, beforeEach, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../outbound-url/fetch", () => ({
  fetchWithSecureRedirects: (...args: unknown[]) => fetchMock(...args),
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

  it("getHeadSha reads the branch ref", async () => {
    fetchMock.mockResolvedValueOnce(json({ object: { sha: "abc123" } }));
    const sha = await provider.getHeadSha("main");
    expect(sha).toBe("abc123");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/repos/acme/repo/git/ref/heads/main");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer tok",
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
});
