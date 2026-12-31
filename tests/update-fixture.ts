import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

export async function makeGlobalInstallation(prefix: string, name: string) {
  prefix = await realpath(prefix);
  const pkg = path.join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", name);
  await mkdir(path.join(pkg, "bin"), { recursive: true });
  await mkdir(path.join(pkg, "dist"), { recursive: true });
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({
    name, version: "0.1.3", bin: { "mission-control": "bin/mc.js" }
  }));
  await writeFile(path.join(pkg, "bin/mc.js"), "cli");
  await writeFile(path.join(pkg, "dist/server.js"), "server");
  if (process.platform === "win32") {
    await writeFile(path.join(prefix, "mission-control.cmd"), path.join("node_modules", name, "bin/mc.js"));
  } else {
    await mkdir(path.join(prefix, "bin"));
    await symlink(path.join(pkg, "bin/mc.js"), path.join(prefix, "bin/mission-control"));
  }
  return pkg;
}
