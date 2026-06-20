import { encrypt, decrypt } from "../../encryption/encryption";

/**
 * Encrypts a plain-text PAT for storage.
 */
export function encryptAuth(pat: string): string {
  return encrypt(pat);
}

/**
 * Decrypts a stored encrypted PAT back to plain text for use with a provider.
 */
export function decryptAuth(enc: string): string {
  return decrypt(enc);
}

/**
 * Strip the encrypted auth field before returning a config to any client.
 * Replaces `auth` with `hasAuth: boolean`.
 */
export function maskConfig<T extends { auth: string }>(
  config: T,
): Omit<T, "auth"> & { hasAuth: boolean } {
  const { auth, ...rest } = config;
  return { ...rest, hasAuth: Boolean(auth) };
}
