import { describe, it, expect, vi } from "vitest";
import { validateGitRepoUrl } from "../validateGitRepoUrl";

// Mock the outbound-url validation module so DNS resolution is not required
// in the test environment. Scheme and credential assertions are pure-unit
// checks that run before the host validator is ever called.
vi.mock("../../outbound-url/validation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../outbound-url/validation")>();
  return {
    ...actual,
    validateOutboundUrlHost: vi.fn().mockResolvedValue(undefined),
  };
});

describe("validateGitRepoUrl", () => {
  it("accepts an https github url", async () => {
    const url = await validateGitRepoUrl("https://github.com/acme/repo.git");
    expect(url.hostname).toBe("github.com");
  });

  it.each([
    "http://github.com/acme/repo.git",
    "git://github.com/acme/repo.git",
    "ssh://git@github.com/acme/repo.git",
    "file:///etc/passwd",
  ])("rejects non-https scheme: %s", async (bad) => {
    await expect(validateGitRepoUrl(bad)).rejects.toThrow(/https/i);
  });

  it("rejects credentials embedded in the url", async () => {
    await expect(
      validateGitRepoUrl("https://user:pass@github.com/acme/repo.git"),
    ).rejects.toThrow(/credential/i);
  });
});
