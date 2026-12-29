export const providers = [
  { id: "github", resource: "org/demo", repo: "https://github.com/org/demo",
    url: "https://github.com/org/demo/issues/7", method: "PATCH", body: { state: "closed" } },
  { id: "gitlab", resource: "11", repo: "https://gitlab.com/org/demo",
    url: "https://gitlab.com/org/demo/-/issues/7", method: "PUT", body: { state_event: "close" } },
  { id: "clickup", resource: "42", repo: "", url: "https://app.clickup.com/t/7",
    method: "PUT", body: { status: "Done" } }
] as const;

const list = { id: "42", name: "Inbox" };
const task = { id: "7", name: "Example", date_updated: "123", list, status: { type: "open" } };
const reads = new Map<string, unknown>([
  ["api.github.com/user", { id: 21, login: "Example" }],
  ["api.github.com/user/repos", [{ owner: { login: "org" }, name: "demo", full_name: "org/demo" }]],
  ["api.github.com/repos/org/demo/issues", [{ number: 7, title: "Example", html_url: providers[0].url }]],
  ["api.github.com/repos/org/demo/issues/7", { number: 7, state: "open" }],
  ["gitlab.com/api/v4/user", { id: 22, username: "Example" }],
  ["gitlab.com/api/v4/projects", [{ id: 11, path_with_namespace: "org/demo" }]],
  ["gitlab.com/api/v4/projects/11/issues", [{ iid: 7, title: "Example", web_url: providers[1].url }]],
  ["gitlab.com/api/v4/projects/11/issues/7", { project_id: 11, iid: 7, state: "opened" }],
  ["api.clickup.com/api/v2/user", { user: { id: 23 } }],
  ["api.clickup.com/api/v2/team", { teams: [{ id: "1", name: "Example" }] }],
  ["api.clickup.com/api/v2/team/1/space", { spaces: [{ id: "2", name: "Work" }] }],
  ["api.clickup.com/api/v2/space/2/folder", { folders: [] }],
  ["api.clickup.com/api/v2/space/2/list", { lists: [list] }],
  ["api.clickup.com/api/v2/list/42/task", { tasks: [task] }],
  ["api.clickup.com/api/v2/task/7/comment", { comments: [] }],
  ["api.clickup.com/api/v2/task/7", task],
  ["api.clickup.com/api/v2/list/42", { statuses: [{ type: "closed", status: "Done" }] }]
]);

const writes = new Map<string, unknown>([
  ["PATCH api.github.com/repos/org/demo/issues/7", { number: 7, state: "closed" }],
  ["PUT gitlab.com/api/v4/projects/11/issues/7", { project_id: 11, iid: 7, state: "closed" }],
  ["PUT api.clickup.com/api/v2/task/7", { id: "7", status: { type: "closed" } }]
]);

export const fixtureFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const key = url.host + url.pathname;
  const method = init?.method ?? "GET";
  const data = method === "GET" ? reads.get(key) : writes.get(`${method} ${key}`);
  if (!data || url.protocol !== "https:") throw new Error(`Unexpected fixture request ${method} ${key}`);
  return Response.json(data);
};
