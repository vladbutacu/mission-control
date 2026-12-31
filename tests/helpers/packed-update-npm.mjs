/* global process, console, setInterval */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync } from "node:fs";
import path from "node:path";
const temp = process.env.MC_FIXTURE;
const name = "@vladbutacu/mission-control";
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
const installation = process.env.MC_INSTALLATION;
const target = process.env.MC_TARGET;
if (args.length !== 7 || args[0] !== "install" || args[1] !== "--global" ||
    args[2] !== "--foreground-scripts" || args[3] !== "--color=false" || args[4] !== "--prefix" ||
    !target || args[6] !== name + "@" + target || !installation || !prefix ||
    path.dirname(realpathSync(prefix)) !== path.dirname(realpathSync(installation)) ||
    !path.basename(prefix).startsWith(".mc-update-")) {
  throw Error("Unexpected package specification or installation prefix");
}
const marker = path.join(temp, "slow");
if (!existsSync(marker)) {
  writeFileSync(marker, "started");
  console.log("> node-pty@1.1.0 install");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  writeFileSync(path.join(temp, "native-pid"), String(child.pid));
  setInterval(() => {}, 1000);
} else {
  const dest = path.join(prefix, "lib/node_modules", name);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(path.join(temp, "unpacked/package"), dest, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(dest, "package.json")));
  manifest.version = target;
  writeFileSync(path.join(dest, "package.json"), JSON.stringify(manifest));
  symlinkSync(process.env.MC_MODULES, path.join(dest, "node_modules"), "dir");
  mkdirSync(path.join(prefix, "bin"));
  symlinkSync("../lib/node_modules/" + name + "/bin/mc.js", path.join(prefix, "bin/mission-control"));
}
