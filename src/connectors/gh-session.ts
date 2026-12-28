import { getGhToken } from "./auth/gh-cli.ts";
import { identityFor } from "./enrollment.ts";
import { fetchGithubAccount } from "./providers/github.ts";
import { resolveConnection } from "./store.ts";

export async function readGhSession(fetchImpl: typeof fetch) {
  // Neither subprocess stderr nor provider exceptions are safe to forward to the UI.
  const token = await getGhToken().catch(() => {
    throw new Error("Sign in to GitHub CLI with `gh auth login` on this computer, then try again.");
  });
  try {
    const account = await fetchGithubAccount(token, fetchImpl);
    const subject = identityFor("github", account.id, 1).subject;
    if (typeof account.accountLabel !== "string" || !/^[a-z\d_-]+$/i.test(account.accountLabel) ||
        !/^[1-9]\d*$/.test(subject) || account.accountLabel.includes(token) || subject.includes(token)) {
      throw new Error("Invalid GitHub profile.");
    }
    return { token, account, subject };
  } catch {
    throw new Error("Could not check GitHub CLI. Check your network and run `gh auth login` if signed out, then try again.");
  }
}

export async function previewGhAccount(root: string, connectionId: string) {
  const selected = await resolveConnection(root, "github", connectionId);
  if (selected?.authMethod !== "gh_cli" || selected.identity) {
    throw new Error("Select an unverified GitHub CLI connection.");
  }
  const { account, subject } = await readGhSession(fetch);
  return { login: account.accountLabel, subject };
}
