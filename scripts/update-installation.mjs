import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export function verifiedInstallation(installation, name) {
  try {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) ||
        realpathSync(installation) !== installation || installation.split(path.sep).includes("_npx")) return false;
    const suffix = path.join(process.platform === "win32" ? "" : "lib", "node_modules", name);
    if (!installation.endsWith(path.sep + suffix)) return false;
    const prefix = installation.slice(0, -suffix.length - 1) || path.parse(installation).root;
    if (existsSync(path.join(installation, ".git"))) return false;
    const manifest = JSON.parse(readFileSync(path.join(installation, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.bin?.["mission-control"] !== "bin/mc.js") return false;
    const cli = path.join(installation, "bin", "mc.js");
    const entry = path.join(installation, "dist", "server.js");
    if (realpathSync(cli) !== cli || !statSync(cli).isFile() || !statSync(entry).isFile()) return false;
    const link = path.join(prefix, ...(process.platform === "win32" ? [] : ["bin"]), "mission-control" + (process.platform === "win32" ? ".cmd" : ""));
    if (process.platform === "win32") {
      const shim = readFileSync(link, "utf8");
      return shim.includes(path.join("node_modules", name, "bin", "mc.js")) && lstatSync(link).isFile();
    }
    return lstatSync(link).isSymbolicLink() && realpathSync(link) === cli;
  } catch { return false; }
}
