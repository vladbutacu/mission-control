// Release format and integrity checks follow AgentKit's MIT-licensed archive-assets.mts.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function stableVersion(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/.test(value);
}
export type ArchiveRelease = { version: string; digest: string; size: number };

const repository = "VladButacu/agentkit";
const releases = `https://api.github.com/repos/${repository}/releases`;
const archive = "agentkit.tar.gz";
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const maxArchiveSize = 32 * 1024 * 1024;
const maxTarSize = 64 * 1024 * 1024;
const assetHosts = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com"
]);

function validSize(size: unknown): size is number {
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= maxArchiveSize;
}

async function fetchReleaseFile(url: URL, fetcher: typeof fetch, asset = false): Promise<Response> {
  const signal = AbortSignal.timeout(30_000);
  const headers: Record<string, string> = asset
    ? { "User-Agent": "Agentkit" }
    : {
        "User-Agent": "Agentkit",
        Accept: "application/vnd.github+json"
      };
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetcher(url, { redirect: "manual", signal, headers });
    if (response.ok) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error(`GitHub returned HTTP ${response.status} while reading the Agentkit release.`);
    }
    url = new URL(location, url);
    if (
      !asset ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !assetHosts.has(url.hostname)
    ) {
      throw new Error("Unexpected redirect while reading the Agentkit release.");
    }
  }
  throw new Error("Too many redirects while reading the Agentkit release.");
}

async function bytes(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The Agentkit release response was empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("The Agentkit release response exceeded its size limit.");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function releaseMetadata(url: URL, fetcher: typeof fetch, expected?: string): Promise<ArchiveRelease> {
  const release: unknown = JSON.parse(
    (await bytes(await fetchReleaseFile(url, fetcher), 2 * 1024 * 1024)).toString()
  );
  const version =
    isRecord(release) && typeof release["tag_name"] === "string" && release["tag_name"].startsWith("v")
      ? release["tag_name"].slice(1)
      : "";
  if (
    !isRecord(release) ||
    release["draft"] !== false ||
    release["prerelease"] !== false ||
    release["immutable"] !== true ||
    !stableVersion(version) ||
    (expected !== undefined && version !== expected)
  ) {
    throw new Error(
      `GitHub did not return an immutable stable Agentkit release${expected ? ` for v${expected}` : ""}.`
    );
  }
  const assets = Array.isArray(release["assets"])
    ? release["assets"].filter((value: unknown) => isRecord(value) && value["name"] === archive)
    : [];
  const asset: unknown = assets[0];
  if (
    assets.length !== 1 ||
    !isRecord(asset) ||
    asset["state"] !== "uploaded" ||
    !validSize(asset["size"]) ||
    typeof asset["digest"] !== "string" ||
    !digestPattern.test(asset["digest"])
  ) {
    throw new Error(`Agentkit v${version} does not have a verifiable ${archive} asset.`);
  }
  return { version, digest: asset["digest"], size: asset["size"] };
}

export function latestArchive(fetcher: typeof fetch = fetch): Promise<ArchiveRelease> {
  return releaseMetadata(new URL(`${releases}/latest`), fetcher);
}

export async function publishedArchive(version: string, fetcher: typeof fetch = fetch): Promise<ArchiveRelease> {
  if (!stableVersion(version)) throw new Error("Invalid Agentkit release version.");
  return releaseMetadata(new URL(`${releases}/tags/v${version}`), fetcher, version);
}

const exec = promisify(execFile);
async function tar(directory: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await exec("tar", args, {
      cwd: directory,
      timeout: 30000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, TAR_OPTIONS: "", LC_ALL: "C", COPYFILE_DISABLE: "1" }
    });
    if (stderr.trim()) throw new Error("Invalid archive entry.");
    return stdout.replace(/\r?\n$/, "");
  } catch {
    throw new Error("Could not read the verified AgentKit archive with the system tar.");
  }
}
async function checkTar(directory: string, file: string): Promise<void> {
  const names = (await tar(directory, ["-tf", file])).split(/\r?\n/);
  const entries = (await tar(directory, ["-tvf", file])).split(/\r?\n/);
  const seen = new Set<string>();
  if (names.length !== entries.length) throw new Error("The Agentkit archive directory listing is invalid.");
  for (const [index, name] of names.entries()) {
    const relative = name.replace(/\/$/, "");
    const parts = relative.split("/");
    if (
      parts[0] !== "agentkit" ||
      parts.some(
        (part) =>
          !/^[a-zA-Z0-9._-][a-zA-Z0-9._ -]*$/.test(part) ||
          /[. ]$/.test(part) ||
          /^(?:\.git|(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?)$/i.test(part)
      ) ||
      seen.has(relative.toLowerCase())
    ) {
      throw new Error("The Agentkit archive contains an unsafe or duplicate path.");
    }
    const entry = entries[index] ?? "";
    const kind = name.endsWith("/") ? "d" : "-";
    if (
      entry[0] !== kind ||
      !entry.endsWith(` ${name}`) ||
      !/^[drwx-]+$/.test(entry.slice(0, 10)) ||
      (relative === "agentkit" && kind !== "d")
    ) {
      throw new Error("The Agentkit archive must contain only regular files and directories.");
    }
    seen.add(relative.toLowerCase());
  }
  if (!seen.has("agentkit")) throw new Error("The Agentkit archive package root is missing.");
}

export async function stageArchive(release: ArchiveRelease, directory: string, fetcher: typeof fetch = fetch) {
  if (!stableVersion(release.version) || !digestPattern.test(release.digest) || !validSize(release.size))
    throw new Error("Invalid AgentKit release metadata.");
  const asset = new URL(`https://github.com/${repository}/releases/download/v${release.version}/${archive}`);
  const data = await bytes(await fetchReleaseFile(asset, fetcher, true), release.size);
  if (
    data.length !== release.size ||
    "sha256:" + createHash("sha256").update(data).digest("hex") !== release.digest
  )
    throw new Error("AgentKit release checksum mismatch.");
  const file = path.join(directory, "package.tar");
  await writeFile(file, gunzipSync(data, { maxOutputLength: maxTarSize }), { flag: "wx", mode: 0o600 });
  await checkTar(directory, file);
  await tar(directory, ["--no-same-owner", "--no-same-permissions", "--no-xattrs", "--no-acls", "-xkf", file]);
  const root = path.join(directory, "agentkit");
  const manifest = JSON.parse(await readFile(path.join(root, ".codex-plugin", "plugin.json"), "utf8"));
  if (
    (await readFile(path.join(root, ".agentkit-package"), "utf8")).trim() !== "agentkit" ||
    manifest.name !== "agentkit" ||
    manifest.version !== release.version
  )
    throw new Error("The AgentKit manifest did not match the selected release.");
  return root;
}
