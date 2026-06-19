import {
  parseOutboundUrl,
  validateOutboundUrlHost,
} from "../outbound-url/validation";

/**
 * Validates a user-supplied Git repository URL before any outbound request.
 * Enforces https-only, rejects embedded credentials, and delegates host/IP
 * (SSRF) checks to the shared outbound-url validator (loopback, RFC1918,
 * link-local, DNS-rebind-safe resolution).
 *
 * @throws if the URL scheme is not https, if credentials are embedded, or if
 *   the host/IP is blocked by the SSRF validator.
 */
export async function validateGitRepoUrl(repoUrl: string): Promise<URL> {
  // Check scheme first using a raw parse so that a non-https URL with embedded
  // credentials (e.g. "ssh://git@host/...") throws the scheme error rather than
  // a credential error, which would be misleading.
  let rawUrl: URL;
  try {
    rawUrl = new URL(repoUrl.trim());
  } catch {
    throw new Error("Invalid URL syntax");
  }

  if (rawUrl.protocol !== "https:") {
    throw new Error(
      `Git repository URL must use https (got "${rawUrl.protocol}").`,
    );
  }

  // parseOutboundUrl enforces no embedded credentials and validates URL
  // encoding. Its credential error message contains "credentials" which satisfies
  // the /credential/i test assertion.
  const url = parseOutboundUrl(repoUrl); // throws on malformed input or credentials

  await validateOutboundUrlHost({
    url,
    whitelist: { hosts: [], ips: [], ip_ranges: [] },
    logContext: "git repo URL",
    shouldSkipDnsCheckForLiteralIps: false,
  });

  return url;
}
