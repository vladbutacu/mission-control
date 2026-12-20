import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createGoogleConnectors } from "../src/connectors/google/index.ts";
import { FileConnectorVault } from "../src/connectors/vault/file.ts";
import { readKeychainToken } from "../src/connectors/vault/keychain.ts";


it("retries a failed vault read and never replaces an unreadable Google account list", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-google-credentials-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  await ensureHarnessRepository(root);
  const lookup = vi.fn();
  const write = vi.fn();
  const google = createGoogleConnectors(root, { get: () => readKeychainToken(lookup()), set: write, delete: vi.fn() });
  onTestFinished(() => google.close());
  const client = { clientId: "example", clientSecret: "private" };
  lookup.mockRejectedValueOnce({ code: 36 }).mockResolvedValueOnce({
    stdout: JSON.stringify({ accessToken: JSON.stringify({ accounts: [], client }) }),
  });
  await expect(google.settings()).rejects.toThrow();
  await expect(google.configure(client)).rejects.toThrow();
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  expect((await google.settings()).configured).toBe(true);
  expect(await readKeychainToken(Promise.reject({ code: 44 }))).toBeNull();

  const vault = new FileConnectorVault(root);
  const path = join(root, "data/state/connector-tokens.json");
  await writeFile(path, "incomplete");
  await expect(vault.set("google", { accessToken: "example" })).rejects.toThrow();
  expect(await readFile(path, "utf8")).toBe("incomplete");
});
