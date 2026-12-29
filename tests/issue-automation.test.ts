import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmRoot } from "./helpers/rm-root.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { listTasks } from "../src/core/tasks/tasks.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { identityFor } from "../src/connectors/enrollment.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { discoverIssues } from "../src/connectors/issue-discovery.ts";
import { configureAutomation, automationSources } from "../src/connectors/automation-sources.ts";
import { hasMention, trustedText } from "../src/connectors/automation-policy.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "automation-")); await ensureHarnessRepository(root); });
afterEach(async () => { vi.unstubAllGlobals(); await rmRoot(root); });

it("only accepts standalone human instructions", () => {
  for (const text of ["@omc","name@mc.org","@mc-bot","> @mc go","\u0060@mc\u0060",'"@mc go"', "“@mc”","@mc.test","@mc_other"]) {
    expect(hasMention(text), text).toBe(false);
  }
  expect(hasMention("Please @MC, plan")).toBe(true);
  expect(trustedText({ body: "@mc", author: "1", edited: true }, ["1"])).toBe(false);
  expect(trustedText({ body: "@mc", author: "1", edited: true, editor: "2" }, ["1"])).toBe(false);
});

async function fixture() {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  await onboardProject(root, { repoPath, name: "Demo", repositoryUrl: "https://github.com/acme/demo" });
  const account = await saveConnection(root, { id: "gh", providerId: "github", status: "connected",
    authMethod: "token", identity: identityFor("github", 99, 1), connectedAt: "test", config: {} });
  const vault = new MemoryConnectorVault();
  await vault.set("gh", { accessToken: "fixture" });
  const state = { label: false, blocked: false, date:"2025-01-01T00:00:00Z", created:"2025-01-01T00:00:00Z",
    author:99, type:"User", description:"", failed:false };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const author = { __typename:state.type, databaseId:state.author };
    if (url.pathname === "/repos/acme/demo") return Response.json({full_name:"acme/demo"}, {status:state.failed?503:200, headers:{Date:new Date(state.date).toUTCString()}});
    if (url.pathname === "/user/repos") return Response.json([{id:1,full_name:"acme/demo",owner:{login:"acme"},name:"demo"}]);
    if (url.pathname === "/graphql") {
      const later = JSON.parse(String(init?.body)).variables.cursor;
      return Response.json({data:{repository:{issue:{number:1, state:"OPEN", body:state.description,author,lastEditedAt:null,
        labels:{nodes:state.label?[{name:"MC"}]:[]}, comments:{pageInfo:{hasNextPage:!later,endCursor:"more"},
          nodes:later?[{id:"c",createdAt:state.created,body:"@MC plan",author,lastEditedAt:null}]:[]}}}}});
    }
    if (url.pathname.includes("/dependencies/")) return Response.json(state.blocked && url.pathname.endsWith("/blocked_by") ?
      [{number:2,state:"open",html_url:"https://github.com/acme/demo/issues/2"}] : []);
    const issue = {number:1,body:"",title:"@mc title",state:"open",html_url:"https://github.com/acme/demo/issues/1"};
    return Response.json(url.pathname.endsWith("/issues")?[issue]:issue);
  });
  const enroll = (enabled=true, authors:string[]=[]) => configureAutomation(root,"gh",{source:"acme/demo",enabled,authors},{vault});
  const sync = () => discoverIssues(root,"gh",{vault});
  return {state,account,enroll,sync};
}

it("keeps the original enrollment cutoff across refresh, rejects ties and bot echoes and reads later pages once",async()=>{
  const {state,account,enroll,sync}=await fixture();
  state.failed=true;
  await expect(enroll()).rejects.toThrow();
  expect(await automationSources(root,account)).toHaveLength(0);
  state.failed=false;
  await enroll();
  await sync();
  state.created="2025-01-02T00:00:00Z";
  state.date="2025-01-03T00:00:00Z";
  state.type="Bot";
  await enroll();
  await sync();
  expect(await listTasks(root)).toHaveLength(0);
  state.type="User";
  await sync();
  await sync();
  expect(await listTasks(root)).toMatchObject([{workflowRun:{currentStepId:"plan"}}]);
  await enroll(false);
  await enroll();
  expect((await automationSources(root,account))[0]?.since).toBe(Date.parse(state.date));
});

it("rechecks current requests and blockers rather than replaying pending intent",async()=>{
  const {state,enroll,sync}=await fixture();
  state.label=true;
  await sync();
  await enroll();
  state.blocked=true;
  await sync();
  state.blocked=false;
  state.label=false;
  await sync();
  expect(await listTasks(root)).toHaveLength(0);
  state.label=true;
  await sync();
  expect(await listTasks(root)).toHaveLength(1);
});

it("revokes explicit authors without trusting the account label",async()=>{
  const {state,enroll,sync}=await fixture();
  state.author=71;
  state.description="@mc go";
  await enroll(true,["71"]);
  await enroll();
  await sync();
  expect(await listTasks(root)).toHaveLength(0);
  await enroll(true,["71"]);
  await sync();
  expect(await listTasks(root)).toHaveLength(1);
});

it("rejects stale changes to trusted authors and quoted Markdown continuations", async () => {
  expect(hasMention("> Suggestion\n@mc ship")).toBe(false);
  const {account,enroll}=await fixture();
  const [first]=await enroll(true,["7"]);
  await enroll();
  await expect(configureAutomation(root,account.id,{source:"acme/demo",enabled:true,paused:true,
    authors:["7"],revision:first!.revision},{})).rejects.toThrow(/changed/i);
  expect((await automationSources(root,account))[0]?.authors).toEqual(["99"]);
});

it("requires a fresh request after retirement", async () => {
  const { githubSignal } = await import("../src/connectors/github-automation.ts");
  const {state,enroll}=await fixture();
  const [source]=await enroll();
  const issue={provider:"github" as const,id:"1",url:"https://github.com/acme/demo/issues/1"};
  state.label=true;
  const retired=Date.parse("2025-01-03T00:00:00Z");
  expect(await githubSignal(issue,source!,"fixture",retired)).toBeUndefined();
  state.created="2025-01-04T00:00:00Z";
  expect(await githubSignal(issue,source!,"fixture",retired)).toMatchObject({kind:"@mc comment"});
});

it("accepts a post-retirement label event but never a retained old label",async()=>{
  const { githubSignal } = await import("../src/connectors/github-automation.ts");
  const {enroll}=await fixture();
  const [source]=await enroll();
  const issue={provider:"github" as const,id:"1",url:"https://github.com/acme/demo/issues/1"};
  const retired=Date.parse("2025-01-03T00:00:00Z");
  vi.stubGlobal("fetch",async()=>Response.json({data:{repository:{issue:{state:"OPEN",number:1,body:"",
    labels:{nodes:[{name:"MC"}]},timelineItems:{nodes:[{label:{name:"MC"},createdAt:"2025-01-04T00:00:00Z"}]},
    comments:{nodes:[],pageInfo:{hasNextPage:false}}}}}}));
  expect(await githubSignal(issue,source!,"fixture",retired)).toMatchObject({kind:"MC label"});
});

it("does not revive an old enrollment when a list is removed and subscribed again",async()=>{
  const { updateConnectionConfig, getConnection } = await import("../src/connectors/store.ts");
  const saved = await saveConnection(root, { id:"cu",providerId:"clickup",identity:identityFor("clickup",22,1),
    status:"connected",connectedAt:"test",authMethod:"token",config:{clickup:{subscribedListIds:["11"]}} });
  const vault = new MemoryConnectorVault();
  await vault.set("cu",{accessToken:"fixture"});
  vi.stubGlobal("fetch",async()=>Response.json({id:"11"},{headers:{Date:new Date().toUTCString()}}));
  await configureAutomation(root,"cu",{source:"11",enabled:true,authors:[]},{vault});
  expect(await automationSources(root,saved)).toHaveLength(1);
  await updateConnectionConfig(root,"cu",{clickup:{subscribedListIds:[]}});
  await updateConnectionConfig(root,"cu",{clickup:{subscribedListIds:["11"]}});
  expect(await automationSources(root,(await getConnection(root,"cu"))!)).toHaveLength(0);
});

it("resumes a bounded GitHub comment scan and rechecks the matching page before starting", async () => {
  const { githubSignal } = await import("../src/connectors/github-automation.ts");
  const {enroll}=await fixture();
  const [source]=await enroll();
  const issue={provider:"github" as const,id:"1",url:"https://github.com/acme/demo/issues/1"};
  const pages:number[]=[];
  vi.stubGlobal("fetch",async (_input:unknown,init:RequestInit)=>{
    const page=Number(JSON.parse(String(init.body)).variables.cursor ?? "0");
    pages.push(page);
    return Response.json({data:{repository:{issue:{state:"OPEN",number:1,body:"",labels:{nodes:[]},
      comments:{nodes:page===20?[{id:"final",body:"@MC",createdAt:"2026-01-02T00:00:00Z",
        author:{__typename:"User",databaseId:99},lastEditedAt:null}]:[],
      pageInfo:{hasNextPage:page!==20,endCursor:String(page+1)}}}}}});
  });
  const read=()=>githubSignal(issue,source!,"fixture",undefined,root);
  await expect(read()).rejects.toThrow(/incomplete/i);
  expect(await read()).toMatchObject({id:"final"});
  expect(await read()).toMatchObject({id:"final"});
  expect(pages.slice(-2)).toEqual([20,20]);
});

it("waits for complete ClickUp membership and preserves the second list's trusted request once",async()=>{
  const repoPath = join(root, "checkout");
  await mkdir(repoPath);
  execFileSync("git", ["init","-q"], {cwd:repoPath});
  const project = await onboardProject(root,{repoPath,name:"Demo"});
  const lists = Array.from({length:21},(_,i)=>String(100+i));
  await saveConnection(root,{ id:"cu",providerId:"clickup",identity:identityFor("clickup",22,1),
    status:"connected",connectedAt:"test",authMethod:"token",config:{clickup:{
      subscribedListIds:lists,listProjectBindings:{"100":project.id,"120":project.id}}} });
  const vault = new MemoryConnectorVault();
  await vault.set("cu",{accessToken:"fixture"});
  const task = { id:"x",name:"Shared task",list:{id:"100"},status:{type:"open"},dependencies:[],tags:[{name:"MC"}] };
  vi.stubGlobal("fetch",async (input:string|URL|Request)=>{
    const url=new URL(String(input));
    const list=url.pathname.match(/list\/(\d+)/)?.[1];
    if (list && url.pathname.endsWith("/task")) return Response.json({tasks:["100","120"].includes(list)?[task]:[],last_page:true});
    if (list) return Response.json({id:list},{headers:{Date:"Wed, 01 Jan 2025 00:00:00 GMT"}});
    if (url.pathname.endsWith("/comment")) return Response.json({comments:[
      {id:"c",date:"1750000000000",user:{id:99},comment_text:"@mc include a regression test"}]});
    return Response.json(task);
  });
  for (const source of ["100","120"]) await configureAutomation(root,"cu",
    {source,enabled:true,authors:source==="120"?["99"]:[]},{vault});
  const first=await discoverIssues(root,"cu",{vault});
  expect(first.coverage?.continuation).toBeTruthy();
  expect(await listTasks(root)).toHaveLength(0);
  task.tags=[];
  await discoverIssues(root,"cu",{vault},first.coverage!.continuation!);
  const started=await listTasks(root);
  expect(started).toMatchObject([{projectId:project.id,upstream:{triggerCommentId:"c"}}]);
  expect(started[0]?.description).toContain("@mc include a regression test");
});

it("checks the most recently retired pickup before allowing another start", async () => {
  const { createTask, cancelTask } = await import("../src/core/tasks/tasks.ts");
  const { pickupLinkedIssue } = await import("../src/connectors/issue-discovery.ts");
  const input = {
    source: "github" as const, title: "Issue", description: "Issue",
    upstream: { provider: "github" as const, id: "1", connectionId: "gh", url: "https://github.com/acme/demo/issues/1" }
  };
  const first = await createTask(root, input);
  await cancelTask(root, first.id);
  const second = await createTask(root, input);
  await cancelTask(root, second.id);
  let checked: string | undefined;
  await expect(pickupLinkedIssue(root, input, {
    restartClosed: true,
    automatic: async retired => {
      checked = retired?.id;
      throw Error("No fresh request");
    }
  })).rejects.toThrow("No fresh request");
  expect(checked).toBe(second.id);
});
