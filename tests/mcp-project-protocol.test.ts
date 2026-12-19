import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { readMessage } from "../src/mcp/project-protocol.ts";

afterEach(() => vi.useRealTimers());

it("rejects oversized frames before the newline", async () => {
  const socket = new Socket();
  try {
    const message = readMessage(socket);
    socket.emit("data", "é".repeat(4 * 1024 * 1024 + 1));
    expect(socket.destroyed).toBe(true);
    await expect(message).rejects.toThrow();
  } finally { socket.destroy(); }
});

it("bounds total receive time even with intermittent input", async () => {
  vi.useFakeTimers();
  const socket = new Socket();
  try {
    const message = readMessage(socket);
    vi.advanceTimersByTime(14000);
    socket.emit("data", "{");
    vi.advanceTimersByTime(1001);
    expect(socket.destroyed).toBe(true);
    await expect(message).rejects.toThrow();
  } finally { socket.destroy(); }
});
