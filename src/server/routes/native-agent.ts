import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Router } from "express";
import { chatGptSettingsLink } from "../../core/native-agent/settings-link.ts";
import { ChatGptPlan } from "../../core/native-agent/chatgpt.ts";
import { getTask } from "../../core/tasks/tasks.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

async function openAuthorization(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    await promisify(execFile)(cmd, args, { timeout: 10000 });
  } catch {
    throw new Error("Could not open your system browser for ChatGPT sign-in.");
  }
}

export function createNativeAgentRouter(
  options: ServerOptions,
  plan = new ChatGptPlan(options.root, options.vault),
  openBrowser = openAuthorization
) {
  const router = Router();
  router.get(
    "/native-agent/status",
    asyncRoute(async (_req, res) => {
      res.set("Cache-Control", "no-store").json(await plan.status());
    })
  );
  router.post(
    "/native-agent/sign-in",
    asyncRoute(async (req, res) => {
      const ticket = req.body?.ticket;
      if (
        !req.is("application/json") ||
        (ticket !== undefined && (typeof ticket !== "string" || !(await getTask(options.root, ticket))))
      ) {
        res.status(400).json({ error: "Invalid ChatGPT sign-in request." });
        return;
      }
      const callback = "http://127.0.0.1:" + req.socket.localPort + "/api/native-agent/callback";
      const url = await plan.begin(callback, ticket ?? "");
      await openBrowser(url);
      res.json({ opened: true });
    })
  );
  router.get(
    "/native-agent/callback",
    asyncRoute(async (req, res) => {
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      const params = new URL(req.originalUrl, "http://127.0.0.1").searchParams;
      const ticket = await plan.returnToTicket(params);
      res.redirect(303, ticket ? "/#/task/" + encodeURIComponent(ticket) : "/" + chatGptSettingsLink);
    })
  );
  return router;
}
