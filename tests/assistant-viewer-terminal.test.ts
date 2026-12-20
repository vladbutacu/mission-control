import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import * as host from "../src/assistant/service/supervisor.ts";

it("discards buffered lines after quitting and restores the terminal once", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const issueGrant = vi.fn(() => ({ code: "synthetic-entry", expiresAt: Date.now() + 60000 }));
  vi.useFakeTimers();
  try {
    const closed = host.showViewerCodes({ issueGrant }, input, output);
    input.write("q\n\n");
    await closed;
    expect(issueGrant).not.toHaveBeenCalled();
    expect(output.read(output.readableLength).toString().split("\x1b[?1049l")).toEqual([expect.any(String), ""]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    input.destroy();
    output.destroy();
  }
});

it("offers a one-time code only after Return in the trusted terminal", async () => {
  expect(host).toHaveProperty("showViewerCodes");
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: false });
  const grant = vi.fn(() => ({ code: "synthetic-entry", expiresAt: Date.now() + 60000 }));
  const viewer = { issueGrant: grant };
  expect(() => host.showViewerCodes(viewer, input, output)).toThrow(/terminal/);
  expect(grant).not.toHaveBeenCalled();
  output.isTTY = true;
  input.isTTY = false;
  expect(() => host.showViewerCodes(viewer, input, output)).toThrow(/terminal/);
  input.isTTY = true;
  vi.useFakeTimers();
  try {
    const closed = host.showViewerCodes(viewer, input, output, { dashboardPort: 4827 });
    expect(output.read(output.readableLength).toString()).toContain("Return");
    expect(grant).not.toHaveBeenCalled();
    input.write("\n");
    const issued = output.read(output.readableLength).toString();
    expect(issued).toContain("synthetic-entry");
    expect(issued).toContain("http://127.0.0.1:4827/#/assistant");
    vi.advanceTimersByTime(60000);
    const expired = output.read(output.readableLength).toString();
    expect(expired).not.toContain("synthetic-entry");
    expect(expired).toContain("Return");
    input.write("\n");
    expect(grant).toHaveBeenCalledTimes(2);
    input.end();
    await closed;
    expect(output.read(output.readableLength).toString()).toContain("\x1b[?1049l");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    input.destroy();
    output.destroy();
  }
});
