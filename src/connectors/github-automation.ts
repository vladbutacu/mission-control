import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import type { UpstreamIssue } from "../core/types.ts";
import type { AutomationSource } from "./automation-sources.ts";
import { hasMcLabel, trustedText, type AutomationSignal } from "./automation-policy.ts";

interface Actor { __typename: string; databaseId?: number }
interface Post {
  id: string;
  body: string;
  author?: Actor;
  editor?: Actor;
  lastEditedAt: string | null;
  createdAt: string;
  isMinimized?: boolean;
}
interface Issue extends Post {
  timelineItems?: { nodes: { label?: { name: string }; createdAt: string }[] };
  state: string;
  number: number;
  labels: { nodes: { name: string }[]; pageInfo?: { hasNextPage: boolean } };
  comments: { nodes: Post[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

const content = `id body createdAt lastEditedAt
  author { __typename ... on User { databaseId } }
  editor { __typename ... on User { databaseId } }`;
const query = `query PlanningRequest($owner:String!, $repo:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    issue(number:$number) {
      number state ${content}
      timelineItems(last:100, itemTypes:[LABELED_EVENT]) { nodes { ... on LabeledEvent { label { name } createdAt } } }
      labels(first:100) { nodes { name } pageInfo { hasNextPage } }
      comments(first:100, after:$cursor) {
        nodes { isMinimized ${content} }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

function human(actor?: Actor) {
  return actor?.__typename === "User" && Number.isSafeInteger(actor.databaseId) ? String(actor.databaseId) : undefined;
}

function request(post: Post, source: AutomationSource) {
  const author = human(post.author);
  if (!post.isMinimized && trustedText({ body:post.body, author, edited:post.lastEditedAt !== null,
    editor:human(post.editor) }, source.authors)) return author;
}

export async function githubSignal(issue: UpstreamIssue, source: AutomationSource, token: string,
  retiredAt?: number, root?: string, fetchImpl: typeof fetch = fetch): Promise<AutomationSignal | undefined> {
  const [owner, repo] = source.source.split("/");
  const file = "data/state/github-request-pages.json";
  const key = JSON.stringify([source.revision, issue.id, retiredAt]);
  const saved = root ? (await readJsonFile<Record<string, string>>(root, file, {}))[key] : undefined;
  let cursor: string | null = saved ?? null;
  const checkpoint = async (position: string | null) => {
    if (!root || !position && !saved) return;
    await updateJsonFile<Record<string, string>>(root, file, {}, state => {
      if (position) state[key] = position;
      else delete state[key];
      return state;
    });
  };
  const deadline = AbortSignal.timeout(15000);
  const seen = new Set<string>();
  for (let page = 0; page < 20; page++) {
    const response = await fetchImpl("https://api.github.com/graphql", {
      method:"POST", headers:{ Authorization:"Bearer " + token, "Content-Type":"application/json" },
      body:JSON.stringify({query,variables:{owner,repo,number:Number(issue.id),cursor}}),
      signal:deadline, redirect:"error"
    });
    if (!response.ok) throw Error("GitHub request verification failed.");
    const result = await response.json() as { errors?: unknown[]; data?: { repository?: { issue?: Issue } } };
    const current: Issue | undefined = result.data?.repository?.issue;
    if (result.errors?.length && cursor) await checkpoint(null);
    if (result.errors?.length || !current || current.number !== Number(issue.id)) throw Error("Incomplete GitHub issue.");
    if (current.state !== "OPEN") return;
    const freshLabel = retiredAt === undefined || current.timelineItems?.nodes.some(event =>
      event?.label && hasMcLabel([event.label.name]) && Date.parse(event.createdAt) > retiredAt);
    if (freshLabel && hasMcLabel(current.labels.nodes.map(label => label.name))) return { kind:"MC label", id:"MC" };
    const writer = request(current, source);
    if (writer && (retiredAt === undefined || Date.parse(current.lastEditedAt ?? "") > retiredAt)) {
      return { kind:"@mc description", id:issue.id, author:writer };
    }
    for (const comment of current.comments.nodes) {
      const author = request(comment, source);
      if (author && comment.id && Date.parse(comment.createdAt) > Math.max(source.since, retiredAt ?? 0)) {
        return { kind:"@mc comment", id:comment.id, text:comment.body, author };
      }
    }
    if (!current.comments.pageInfo.hasNextPage) {
      await checkpoint(null);
      if (current.labels.pageInfo?.hasNextPage) throw Error("Incomplete GitHub labels.");
      return;
    }
    cursor = current.comments.pageInfo.endCursor;
    if (!cursor || seen.has(cursor)) {
      await checkpoint(null);
      break;
    }
    await checkpoint(cursor);
    seen.add(cursor);
  }
  throw Error("Incomplete GitHub comments.");
}
