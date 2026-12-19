import { createHmac } from "node:crypto";
import { Socket } from "node:net";
import { exact, requireValid } from "../../../memory/engine.ts";
import { createMemory, type MemoryScope } from "../../memory-revisions.ts";
import type { Enrollment } from "./contract.ts";

export function identity(scope: MemoryScope) {
  createMemory(scope);
  return JSON.stringify([scope.owner, scope.account, scope.generation]);
}

export function fingerprint(key: Buffer, purpose: string, value: string) {
  return createHmac("sha256", key).update(purpose).update("\0").update(value).digest("hex");
}

const maxAccounts = 16;
const limit = 256 * 1024;

function overlap(a: Buffer, b: Buffer) {
  return a.buffer === b.buffer && a.byteOffset < b.byteOffset + b.length && b.byteOffset < a.byteOffset + a.length;
}

function check(key: Buffer, enrollments: readonly Enrollment[]) {
  requireValid(key.some(Boolean) && Array.isArray(enrollments) && enrollments.length <= maxAccounts);
  const scopes = new Set<string>();
  const keys = [key];
  for (const entry of enrollments) {
    exact(entry, "scope", "key", ...(Object.hasOwn(entry, "create") ? ["create"] : []));
    requireValid(!Object.hasOwn(entry, "create") || typeof entry.create === "boolean");
    const id = identity(entry.scope);
    requireValid(entry.scope.owner === enrollments[0]!.scope.owner);
    requireValid(!scopes.has(id) && Buffer.isBuffer(entry.key) && entry.key.length === 32);
    // Cleared buffers are valid only for previously removed slots. The registry checks that on open.
    const retired = !entry.key.some(Boolean);
    requireValid(!keys.some(other => overlap(other, entry.key) || (!retired && other.equals(entry.key))));
    scopes.add(id);
    keys.push(entry.key);
  }
  return keys;
}

// fd 4 carries the raw device key, then optional fixed-width keys and a key-free directory.
export function encodeKeys(key: Buffer, enrollments: readonly Enrollment[]) {
  const keys = check(key, enrollments);
  if (!enrollments.length) return Buffer.from(key);
  const directory = Buffer.from(JSON.stringify(enrollments.map(({ scope, create }) => ({ scope, create }))));
  requireValid(directory.length + keys.length * 32 + 1 <= limit);
  return Buffer.concat([...keys, directory, Buffer.from([enrollments.length])]);
}

export async function receiveKeys(run: (key: Buffer, enrollments: Enrollment[]) => Promise<void>) {
  const bytes = Buffer.alloc(limit);
  try {
    let count = 0;
    for await (const chunk of new Socket({ fd: 4, readable: true, writable: false })) {
      try {
        requireValid(count + chunk.length <= limit);
        count += chunk.copy(bytes, count);
      } finally {
        chunk.fill(0);
      }
    }
    const key = bytes.subarray(0, 32);
    if (count === 32) return await run(key, []);
    const size = bytes[count - 1]!;
    requireValid(size > 0 && size <= maxAccounts && count > 32 * (size + 1) + 1);
    const directory: Omit<Enrollment, "key">[] = JSON.parse(bytes.toString("utf8", 32 * (size + 1), count - 1));
    requireValid(Array.isArray(directory) && directory.length === size);
    const enrollments = directory.map((record, i) => ({ ...record, key: bytes.subarray(32 * (i + 1), 32 * (i + 2)) }));
    check(key, enrollments);
    await run(key, enrollments);
  } finally {
    bytes.fill(0);
  }
}
