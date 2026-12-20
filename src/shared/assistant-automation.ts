export interface RuleDraft {
  version: 1;
  enabled: false;
  policyDigest: string;
  source: "engineering.review-status";
  trigger: { days: "weekdays" | "daily"; time: string; zone: string };
  filter: "awaiting_review";
  action: "private.inbox";
  scope: { project: string; target: string; revision: number; generation: number; workflowDigest: string };
  preview: {
    source: string;
    trigger: string;
    condition: string;
    action: string;
    scope: string;
    coverage: string;
    runs: string[];
  };
}

export type AutomationReply =
  | { kind: "preview"; continuation: string; draft: RuleDraft; consent?: Consent }
  | { kind: "clarify"; continuation: string; question: string }
  | { kind: "unsupported"; reason: string };

export interface Grant {
  authority: string;
  revision: number;
  expiresAt: number;
  maxActive: 1;
  days: "weekdays" | "daily";
  revoke: string;
}

export type Consent =
  | { kind: "approval_required"; reason: string }
  | { kind: "confirm"; confirmationId: string; grant: Grant };

export interface ConsentReceipt {
  confirmationId?: string;
  state: "active" | "refused" | "revoked";
  grant: Grant;
}
