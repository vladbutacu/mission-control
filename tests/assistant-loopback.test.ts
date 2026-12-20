import { once } from "node:events";
import { request } from "node:http";
import WebSocket from "ws";
import { connect, Server } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { startViewer } from "../src/assistant/service/supervisor.ts";

function worker() {
  let stop!: () => void;
  const exited = new Promise<void>(resolve => { stop = resolve; });
  const health = async () => ({ protocol: 1, epoch: "fixture", mode: "ready", coverage: "synthetic", lastSuccess: null } as const);
  return { exited, health, stop };
}

it("rejects wildcard binding and default HTTP port before listen", async () => {
  const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(() => { throw Error("unsafe listen"); });
  try {
    await expect(async () => startViewer(worker(), { host: "0.0.0.0" as "127.0.0.1" })).rejects.toThrow("Invalid viewer binding");
    await expect(startViewer(worker(), { host: "127.0.0.1", port: 80 })).rejects.toThrow("Invalid viewer binding");
    expect(listen).not.toHaveBeenCalled();
  } finally {
    listen.mockRestore();
  }
});

async function open(host: "127.0.0.1" | "::1" = "127.0.0.1", port = 0) {
  const service = worker();
  const viewer = await startViewer(service, { host, port });
  onTestFinished(viewer.stop);
  return { ...viewer, service, ws: viewer.origin.replace(/^http/, "ws") + "/updates" };
}

function visit(origin: string, headers: Record<string, string> = {}, method = "GET", path = "/") {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    request(origin, { headers, method, path, agent: false }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    }).on("error", reject).end();
  });
}

it.each(["127.0.0.1", "::1"] as const)("navigates and reconnects on %s through restart", async host => {
  let port = 0;
  for (let launch = 0; launch < 2; launch++) {
    const viewer = await open(host, port);
    const url = new URL(viewer.origin);
    expect(url.hostname).toBe(host === "::1" ? "[::1]" : host);
    expect(Number(url.port)).toBeGreaterThan(0);
    if (launch) expect(Number(url.port)).toBe(port);
    port = Number(url.port);
    expect(await visit(viewer.origin)).toEqual({ status: 200, body: "" });
    for (let i = 0; i < 2; i++) {
      const client = new WebSocket(viewer.ws, { origin: viewer.origin });
      const [data, binary] = await once(client, "message");
      expect([data.length, binary]).toEqual([0, false]);
      const closed = once(client, "close");
      if (i === 0) client.close();
      else viewer.service.stop();
      await closed;
    }
    await viewer.stop();
    await expect(visit(viewer.origin)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  }
});

it("refuses a busy binding without fallback", async () => {
  const viewer = await open();
  const port = Number(new URL(viewer.origin).port);
  await expect(open("127.0.0.1", port)).rejects.toMatchObject({ code: "EADDRINUSE" });
  await viewer.stop();
  await expect(visit(viewer.origin)).rejects.toMatchObject({ code: "ECONNREFUSED" });
});

it("refuses a stopped service", async () => {
  const service = worker();
  service.stop();
  await expect(startViewer(service, { host: "::1" })).rejects.toThrow("stopped");
});

it("guards every route and upgrade by exact authority", async () => {
  const { origin, ws } = await open();
  const wrongPort = "http://127.0.0.1:1";
  const wrong = [
    { Host: "other.example" }, { Host: new URL(origin).hostname }, { Host: new URL(wrongPort).host },
    { Origin: wrongPort }, { Origin: "https://other.example" }, { Origin: "null" }, { Origin: origin + "/" },
    { Origin: "bad" }, { Origin: "" },
  ];
  for (const headers of wrong) {
    expect((await visit(origin, headers)).status).toBe(403);
    expect((await visit(origin, headers, "GET", "/api")).status).toBe(403);
  }
  expect((await visit(origin, {}, "POST")).status).toBe(403);
  expect((await visit(origin, { Origin: origin }, "POST")).status).toBe(404);
  expect((await visit(origin, {}, "GET", "/api")).status).toBe(404);
  expect((await visit(origin, {}, "GET", "http://other.example/")).status).toBe(404);
  for (const headers of [{}, ...wrong.map(entry => ({ Origin: origin, ...entry }))]) {
    const client = new WebSocket(ws, { headers });
    const [, response] = await once(client, "unexpected-response");
    response.resume();
    expect(response.statusCode).toBe(403);
  }
});

it("closes partial HTTP requests and active subscriptions on disable", async () => {
  const viewer = await open();
  const socket = connect(Number(new URL(viewer.origin).port), "127.0.0.1");
  await once(socket, "connect");
  socket.write("GET / HTTP/1.1\r\n");
  const stream = new WebSocket(viewer.ws, { origin: viewer.origin });
  await once(stream, "message");
  const closed = Promise.all([once(socket, "close"), once(stream, "close")]);
  await viewer.stop();
  await closed;
});

it("rejects duplicate authorities even beyond the usual header count", async () => {
  const { origin } = await open();
  const { host, port } = new URL(origin);
  for (const duplicate of ["Host: other.example", "Origin: null"]) {
    const socket = connect(Number(port), "127.0.0.1");
    await once(socket, "connect");
    const headers = "X-A: 1\r\n".repeat(2050);
    socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\n${headers}${duplicate}\r\n\r\n`);
    const [data] = await once(socket, "data");
    socket.destroy();
    expect(data.toString()).toMatch(/^HTTP\/1\.1 40[03] /);
  }
});

it("keeps a single worker exit subscription across viewer restarts", async () => {
  const service = worker();
  const watch = vi.spyOn(service.exited, "then");
  try {
    for (let i = 0; i < 3; i++) {
      const viewer = await startViewer(service, { host: "127.0.0.1" });
      await viewer.stop();
    }
    expect(watch).toHaveBeenCalledTimes(1);
  } finally {
    service.stop();
    watch.mockRestore();
  }
});
