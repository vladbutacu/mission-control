import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { protocol } from "./protocol.ts";
import type { startAdvisoryService } from "./supervisor.ts";

type Service = Pick<Awaited<ReturnType<typeof startAdvisoryService>>, "health" | "exited">;
type Binding = { host: "127.0.0.1" | "::1"; port?: number };

const lifetimes = new WeakMap<Promise<void>, AbortSignal>();

function lifetime(exited: Promise<void>) {
  const existing = lifetimes.get(exited);
  if (existing) return existing;
  const controller = new AbortController();
  exited.then(() => controller.abort());
  lifetimes.set(exited, controller.signal);
  return controller.signal;
}

function permitted(req: IncomingMessage, origin: string, upgrade = false) {
  const { host, origin: origins } = req.headersDistinct;
  if (host?.length !== 1 || "http://" + host[0] !== origin) return false;
  if (!origins) return !upgrade && req.method === "GET";
  return origins.length === 1 && origins[0] === origin;
}

function navigate(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; connect-src 'self'; frame-ancestors 'none'");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.writeHead(req.method === "GET" && req.url === "/" ? 200 : 404).end();
}

function subscribe(client: WebSocket) {
  client.on("error", () => client.terminate());
  client.on("message", () => client.terminate());
  client.send("");
}

type PrivateRoutes = {
  interactive?: true;
  serve: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  close: () => void;
};

export async function startViewer(service: Service, { host, port = 0 }: Binding, routes?: PrivateRoutes) {
  // Browsers omit port 80 from HTTP authorities, but the viewer requires an explicit port.
  if ((host !== "127.0.0.1" && host !== "::1") || !Number.isInteger(port) || port < 0 || port === 80 || port > 65535) {
    throw Error("Invalid viewer binding");
  }
  const signal = lifetime(service.exited);
  const health = await service.health();
  const expected = routes?.interactive ? "interactive" : "synthetic";
  if (signal.aborted || health.protocol !== protocol || health.coverage !== expected) throw Error("Viewer service stopped or incompatible");

  let origin = "";
  const streams = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const sockets = new Set<Socket>();
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    if (!permitted(req, origin)) return res.writeHead(403).end();
    if (routes) void routes.serve(req, res).catch(() => res.destroy());
    else navigate(req, res);
  });
  server.maxConnections = 32;
  // Keep the byte limit but never silently truncate a duplicate Host or Origin.
  server.maxHeadersCount = 0;
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (routes || !permitted(req, origin, true) || req.url !== "/updates" || req.headers["sec-websocket-protocol"] !== undefined) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    streams.handleUpgrade(req, socket, head, subscribe);
  });

  server.listen({ host, port, exclusive: true });
  await once(server, "listening");
  let closing: Promise<void> | undefined;
  function stop() {
    return closing ??= new Promise<void>(resolve => {
      signal.removeEventListener("abort", stop);
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
      streams.close();
      routes?.close();
    });
  }
  signal.addEventListener("abort", stop, { once: true });
  const address = server.address();
  if (signal.aborted || !address || typeof address === "string" || address.address !== host || (port && address.port !== port)) {
    await stop();
    throw Error("Viewer service stopped or binding unavailable");
  }
  origin = "http://" + (host === "::1" ? "[::1]" : host) + ":" + address.port;
  return { origin, stop };
}
