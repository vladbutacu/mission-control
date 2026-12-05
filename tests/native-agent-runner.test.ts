import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { NativeAgentRunner } from "../src/runners/native/runner.ts";
import type { HarnessTask } from "../src/core/types.ts";

it("rejects workspace writes outside an authorized task worktree in every execution mode", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "mc-native-runner-"));
  const file = path.join(cwd,"sum.js");
  const task = { id:"fixture", title:"Fix sum", messages:[] } as unknown as HarnessTask;
  const http: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/models")) return Response.json({models:[{slug:"test-model", visibility:"list"}]});
    const body = JSON.parse(String(init?.body));
    expect(body.tools.flatMap((group:{tools:{name:string}[]})=>group.tools.map(t=>t.name))).not.toContain("write_file");
    const output = [{type:"function_call",namespace:"workspace",name:"write_file",call_id:"edit",arguments:JSON.stringify({path:"sum.js",content:"changed"})}];
    return new Response("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output}})+"\n\n");
  };
  try {
    await writeFile(file,"original");
    const runner = new NativeAgentRunner(false, async () => "granted", http);
    for (const mode of ["execute","plan","classify"] as const) {
      expect((await runner.runTurn({cwd,harnessRoot:cwd,task,prompt:"edit",turnNumber:1,mode})).exitCode).toBe(1);
      expect(await readFile(file,"utf8")).toBe("original");
    }
  } finally { await rm(cwd,{force:true,recursive:true}); }
});

it("halts on plan quota and reports provider failure without issuing another request", async () => {
  let calls = 0;
  const http: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/models")) return Response.json({ models: [{ slug: "test", visibility: "list" }] });
    calls++;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer user-plan");
    return Response.json({ error: { code: "quota_exceeded" } }, { status: 429 });
  };
  const runner = new NativeAgentRunner(false, async () => "user-plan", http);
  const result = await runner.runTurn({
    cwd: ".",
    harnessRoot: ".",
    task: { messages: [] } as unknown as HarnessTask,
    prompt: "Inspect",
    turnNumber: 1
  });
  expect(result.blockedReason).toMatch(/quota.*429.*another configured agent/);
  expect(calls).toBe(1);
});
