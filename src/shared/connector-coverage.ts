export interface DiscoveryCoverage {
  complete: boolean;
  reason: "complete" | "limit" | "failure" | "repeated" | "timeout" | "issue-limit";
  nextPage: number | null;
  continuation: string | null;
  issueLimit: boolean;
  position?: { resourcePage: number; resourceIndex: number; issuePage: number };
}

export interface DiscoveryResult<T> {
  items: T[];
  coverage: DiscoveryCoverage | null;
}
