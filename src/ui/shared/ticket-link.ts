const sources = {
  github: { name: "GitHub", origin: "https://github.com", path: /^\/[^/]+\/[^/]+\/(?:issues|pull)\/\d+\/?$/ },
  gitlab: { name: "GitLab", origin: "https://gitlab.com", path: /^\/(?:[^/]+\/)+-\/issues\/\d+\/?$/ },
  clickup: { name: "ClickUp", origin: "https://app.clickup.com", path: /^\/t\/(?:[^/]+\/)?[^/]+\/?$/ }
};

export function ticketLink(provider: string, value: string) {
  if (provider !== "github" && provider !== "gitlab" && provider !== "clickup") return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const source = sources[provider];
  if (url.origin !== source.origin || url.username || url.password || !source.path.test(url.pathname)) return null;
  return { url: url.href, label: `Open in ${source.name}` };
}
