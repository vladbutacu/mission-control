import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { fetchGithubResources, importGithubIssues } from "../src/connectors/providers/github.ts";
import { fetchGitlabResources, importGitlabIssues } from "../src/connectors/providers/gitlab.ts";

function fixture(total: number): typeof fetch {
  return async target => {
    const url = new URL(String(target));
    const offset = (Number(url.searchParams.get("page")) - 1) * 100;
    return Response.json(Array.from({ length: Math.min(100, total - offset) }, (_, index) => {
      const id = offset + index + 1;
      return url.hostname === "api.github.com"
        ? { id, full_name: `org/repo${id}`, owner: { login: "org" }, name: `repo${id}` }
        : { id, path_with_namespace: `org/repo${id}` };
    }));
  };
}

it("returns the 501st GitHub resource", async () => {
  const rows = await fetchGithubResources("fixture", fixture(501));
  expect(rows.length).toBe(501);
  expect(rows[500]?.id).toBe("org/repo501");
});

describe.each([["GitHub", fetchGithubResources], ["GitLab", fetchGitlabResources]] as const)(
  "%s discovery", (provider, discover) => {
    it.each([0, 499, 500, 501])("returns %i distinct resources with verified coverage", async total => {
      const onCoverage = vi.fn();
      const rows = await discover("fixture", fixture(total), { onCoverage });
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: total }, (_, i) =>
        provider === "GitHub" ? `org/repo${i + 1}` : String(i + 1)));
      expect(onCoverage).toHaveBeenCalledExactlyOnceWith({
        complete: true, reason: "complete", pages: Math.floor(total / 100) + 1,
        count: total, startPage: 1, nextPage: null
      });
    });

    it("resumes a full page boundary without inferring completion", async () => {
      const onCoverage = vi.fn();
      const first = await discover("fixture", fixture(501), { maxPages: 5, onCoverage });
      expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({
        complete: false, nextPage: 6, reason: "limit", count: 500
      }));
      const last = await discover("fixture", fixture(501), { startPage: 6, onCoverage });
      expect(new Set([...first, ...last].map(row => row.id)).size).toBe(501);
      expect(onCoverage).toHaveBeenLastCalledWith(expect.objectContaining({ complete: true, startPage: 6, count: 1 }));
      await expect(discover("fixture", fixture(501), { maxPages: 5 })).rejects.toThrow();
    });

    it("stops before a repeated slice", async () => {
      const onCoverage = vi.fn();
      const rows = await discover("fixture", target => fixture(501)(new URL("?page=1", String(target))), { onCoverage });
      expect(rows).toHaveLength(100);
      expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, nextPage: 2, reason: "repeated" }));
    });

    it("reports a failed first request and rejects without a coverage consumer", async () => {
      const onCoverage = vi.fn();
      const fail = async () => new Response(null, { status: 503 });
      expect(await discover("fixture", fail, { onCoverage })).toEqual([]);
      expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, nextPage: 1, reason: "failure" }));
      await expect(discover("fixture", fail)).rejects.toThrow();
    });

    it("bounds a stalled sixth response body even if fetch ignores cancellation", async () => {
      vi.useFakeTimers();
      try {
        const onCoverage = vi.fn();
        const pending = discover("fixture", async target => {
          if (new URL(String(target)).searchParams.get("page") !== "6") return fixture(501)(target);
          const response = Response.json([]);
          response.json = () => new Promise(() => {});
          return response;
        }, { onCoverage, timeoutMs: 200 });
        await vi.advanceTimersByTimeAsync(201);
        expect(await pending).toHaveLength(500);
        expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, nextPage: 6, reason: "timeout" }));
      } finally {
        vi.useRealTimers();
      }
    });
  });

it.each(["github", "gitlab"])("preserves %s issue scope on a resumed slice", async provider => {
  const projectsRoot = await mkdtemp(join(tmpdir(), "coverage-"));
  try {
    await ensureHarnessRepository(projectsRoot);
    const onCoverage = vi.fn();
    const fetchImpl: typeof fetch = async target => {
      const url = new URL(String(target));
      if (!url.pathname.endsWith("/issues")) return fixture(502)(target);
      expect(url.pathname).toBe(provider === "github" ? "/repos/org/repo501/issues" : "/api/v4/projects/501/issues");
      return Response.json([{ number: 12, iid: 12, title: "Test", html_url: "https://example.test/12", web_url: "https://example.test/12" }]);
    };
    const options = { token: "fixture", projectsRoot, onCoverage, fetchImpl, startPage: 6 };
    const tasks = provider === "github"
      ? await importGithubIssues({ ...options, scope: { owner: "org", repo: "repo501" } })
      : await importGitlabIssues({ ...options, projectId: "501" });
    expect(tasks.map(task => task.upstream?.id)).toEqual(["12"]);
    expect(onCoverage).toHaveBeenCalledExactlyOnceWith({
      complete: true, reason: "complete", startPage: 6, nextPage: null, count: 2, pages: 1
    });
  } finally {
    await rm(projectsRoot, { recursive: true, force: true });
  }
});

it.each(["github", "gitlab"])("rejects a gap in %s continuation", async provider => {
  const discover = provider === "github" ? fetchGithubResources : fetchGitlabResources;
  const onCoverage = vi.fn();
  const result = await discover("fixture", async target => {
    const response = await fixture(1)(target);
    if (new URL(String(target)).searchParams.get("page") === "1") {
      if (provider === "github") response.headers.set("link", '<https://example.test/?page=3>; rel="next"');
      else response.headers.set("x-next-page", "3");
    }
    return response;
  }, { onCoverage });
  expect(result).toHaveLength(0);
  expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, nextPage: 1, reason: "failure" }));
});

it("uses the numeric next relation among other links and keeps the provider origin", async () => {
  const urls: URL[] = [];
  const result = await fetchGithubResources("fixture", async target => {
    urls.push(new URL(String(target)));
    const response = await fixture(1)(target);
    if (urls.length === 1) {
      response.headers.set("link", '<https://example.test/?page=1>; rel="first", <https://example.test/?page=2>; rel="prev next"');
    }
    return response;
  });
  expect(result).toHaveLength(1);
  expect(urls.map(url => [url.hostname, url.searchParams.get("page")])).toEqual([
    ["api.github.com", "1"], ["api.github.com", "2"]
  ]);
});

it("requires a coverage consumer for a resumed slice", async () => {
  await expect(fetchGitlabResources("fixture", fixture(501), { startPage: 6 })).rejects.toThrow();
});

describe.each(["github", "gitlab"])("%s contradictory progress", provider => {
  const discover = provider === "github" ? fetchGithubResources : fetchGitlabResources;
  const inconsistent: typeof fetch = async target => {
    const response = await fixture(1)(target);
    if (provider === "github") {
      response.headers.set("link", '<https://example.test/?page=2>; rel="next');
    } else {
      response.headers.set("x-page", "1");
      response.headers.set("x-total-pages", "2");
      response.headers.set("x-next-page", "");
    }
    return response;
  };

  it("reports partial coverage before accepting the page", async () => {
    const onCoverage = vi.fn();
    const rows = await discover("fixture", inconsistent, { onCoverage });
    expect(onCoverage).toHaveBeenCalledExactlyOnceWith({
      complete: false, nextPage: 1, startPage: 1, count: 0, pages: 0, reason: "failure"
    });
    expect(rows).toEqual([]);
  });

  it("rejects without a coverage consumer", async () => {
    await expect(discover("fixture", inconsistent)).rejects.toThrow("Incomplete resource discovery");
  });
});

describe("bounded issue discovery", () => {
  let projectsRoot: string;
  beforeEach(async () => {
    projectsRoot = await mkdtemp(join(tmpdir(), "issues-"));
    await ensureHarnessRepository(projectsRoot);
  });
  afterEach(async () => { await rm(projectsRoot, { recursive: true, force: true }); });

  it.each(["github", "gitlab"])("rejects prior %s keys before reading issues", async provider => {
    const github = provider === "github";
    const previousKeys: string[] = [];
    await (github ? fetchGithubResources : fetchGitlabResources)("fixture", fixture(1), {
      onResourceKeys: keys => previousKeys.push(...keys)
    });
    const onResourceKeys = vi.fn();
    const onCoverage = vi.fn();
    const fetchImpl = vi.fn(async () => fixture(2)(github ? "https://api.github.com/?page=1" : "https://gitlab.com/?page=1"));
    const options = { projectsRoot, token: "fixture", startPage: 2, previousKeys, onResourceKeys, onCoverage, fetchImpl };
    expect(await (github ? importGithubIssues : importGitlabIssues)(options)).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onCoverage).toHaveBeenCalledWith(expect.objectContaining({ complete: false, reason: "repeated", nextPage: 2 }));
    expect(onResourceKeys).toHaveBeenCalledExactlyOnceWith(previousKeys);
    expect(previousKeys).toContain("1");
  });

  it("limits a GitLab response to the configured project count", async () => {
    const onIssueLimit = vi.fn();
    const rows = await importGitlabIssues({ projectsRoot, token: "fixture", perProjectLimit: 1, onIssueLimit,
      fetchImpl: async target => String(target).includes("/issues?")
        ? Response.json([1, 2].map(iid => ({ iid, title: "Test", web_url: "https://example.test/" })))
        : fixture(1)(target)
    });
    expect(rows).toHaveLength(1);
    expect(onIssueLimit).toHaveBeenCalledTimes(1);
  });

  it.each(["unique", "repeated"])("bounds %s pull request pages", async mode => {
    let calls = 0;
    await expect(importGithubIssues({ projectsRoot, token: "fixture", fetchImpl: async target => {
      if (!String(target).includes("/issues?")) return fixture(1)(target);
      if (++calls > 21) throw new Error("Overrun");
      return Response.json([{ number: mode === "unique" ? calls : 1, pull_request: {}, title: "PR", html_url: "https://example.test" }],
        { headers: { link: `<https://example.test/?page=${calls + 1}>; rel="next"` } });
    } })).rejects.toThrow();
    expect(calls).toBe(mode === "unique" ? 20 : 2);
  });

  it.each(["github", "gitlab"])("rejects unavailable %s issues", async provider => {
    await expect((provider === "github" ? importGithubIssues : importGitlabIssues)({
      projectsRoot, token: "fixture", fetchImpl: async target => String(target).includes("/issues?")
        ? new Response(null, { status: 503 }) : fixture(1)(target)
    })).rejects.toThrow();
  });

  it("aborts stalled issue bodies", async () => {
    await expect(importGithubIssues({ projectsRoot, token: "fixture", timeoutMs: 200, fetchImpl: async target => {
      if (!String(target).includes("/issues?")) return fixture(1)(target);
      const response = Response.json([]);
      response.json = () => new Promise(() => {});
      return response;
    } })).rejects.toThrow();
  });

  it("emits the union after accepting a resumed page", async () => {
    const onResourceKeys = vi.fn();
    const previousKeys = ["1"];
    await fetchGitlabResources("fixture", fixture(101), {
      previousKeys, startPage: 2, onResourceKeys, onCoverage: vi.fn()
    });
    expect(onResourceKeys).toHaveBeenCalledExactlyOnceWith(["1", "101"]);
    expect(previousKeys).toEqual(["1"]);
  });
});
