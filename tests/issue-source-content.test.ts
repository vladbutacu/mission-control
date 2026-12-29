import { expect, it } from "vitest";
import { importGithubIssues } from "../src/connectors/providers/github.ts";
import { importGitlabIssues } from "../src/connectors/providers/gitlab.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("preserves source descriptions and labels from both forges", async () => {
  const root = await mkdtemp(join(tmpdir(), "source-content-"));
  try {
    const gh = await importGithubIssues({ token: "fixture", projectsRoot: root, fetchImpl: async url =>
      String(url).includes("/user/repos") ? Response.json([{ full_name: "a/b", owner: { login: "a" }, name: "b" }])
        : Response.json([{ number: 1, title: "Test", html_url: "https://github.com/a/b/issues/1",
          labels: [{ name: "P1" }], body: "## Integrate after\n\n- #2" }]) });
    const gl = await importGitlabIssues({ token: "fixture", projectsRoot: root, fetchImpl: async url =>
      String(url).includes("/projects?") ? Response.json([{ id: 2, path_with_namespace: "a/b" }])
        : Response.json([{ iid: 1, title: "Test", web_url: "https://gitlab.com/a/b/-/issues/1",
          labels: ["P2"], description: "Original text" }]) });
    expect(gh[0]?.upstream).toMatchObject({ labels: ["P1"], description: "## Integrate after\n\n- #2" });
    expect(gl[0]?.upstream).toMatchObject({ labels: ["P2"], description: "Original text" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
