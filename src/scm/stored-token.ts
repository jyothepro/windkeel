import type { InstallationToken, MintInstallationTokenInput } from "../github/client.js";

export interface StoredTokens {
  readonly api: string;
  readonly push: string;
  readonly read: string;
}

const LEASE_MS = 60 * 60 * 1000;

export function storedInstallationToken(
  input: MintInstallationTokenInput,
  tokens: StoredTokens,
  username: string,
  now: () => number = Date.now,
): InstallationToken {
  const write = input.permissions.contents === "write";
  return {
    token: write ? tokens.push : tokens.read,
    username,
    expiresAt: new Date(now() + LEASE_MS).toISOString(),
    repository: { owner: input.repository.owner, name: input.repository.name },
    permissions: { contents: write ? "write" : "read" },
  };
}
