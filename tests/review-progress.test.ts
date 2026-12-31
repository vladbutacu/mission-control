import { parseReviewerVerdict } from "../src/core/review/code-review.ts";
import { reviewProgress } from "../src/daemon/review-progress.ts";
import { decideReviewRework, reviewReworkIsPaused, REVIEW_REWORK_PAUSED } from "../src/core/review/rework.ts";

describe("review rework progress", () => {
  const first = { revision: "a", content: "tree-a", findings: ["caller default"] };
  const second = { revision: "b", content: "tree-b", findings: ["empty input"] };
  const third = { revision: "c", content: "tree-c", findings: ["error handling"] };

  it("continues beyond two passes when checked content and findings advance", () => {
    expect(decideReviewRework([first, second], third)).toBe("continue");
    expect(decideReviewRework([first, second, third], {
      revision: "d", content: "tree-d", findings: ["cleanup"]
    })).toBe("continue");
  });

  it("pauses on unchanged or cycling content even if the commit changes", () => {
    expect(decideReviewRework([first], { ...second, content: "tree-a" })).toBe("unchanged");
    expect(decideReviewRework([first, second], { ...third, content: "tree-a" })).toBe("cycle");
  });

  it("pauses when all findings repeat and permits a batch with a new finding", () => {
    expect(decideReviewRework([first, second], { ...third, findings: first.findings })).toBe("repeated");
    expect(decideReviewRework([first], { ...second, findings: [...first.findings, "new issue"] })).toBe("continue");
  });

  it("requires checked content to continue after a prior review", () => {
    expect(decideReviewRework([first], { revision: "b", findings: ["new"] })).toBe("unverified");
    expect(decideReviewRework([], first)).toBe("continue");
    expect(decideReviewRework([first], { ...second, findings: [] })).toBe("unverified");
  });

  it("recognizes current and persisted pauses only at the review step", () => {
    const task = { blockedReason: REVIEW_REWORK_PAUSED, reviewRemediation: {
      authorStepId: "implement", reviewStepId: "review", findings: "Fix it."
    }, workflowRun: { currentStepId: "review" } };
    expect(reviewReworkIsPaused(task)).toBe(true);
    expect(reviewReworkIsPaused({ ...task, blockedReason: "Review needs a decision after two automatic rework passes." })).toBe(true);
    expect(reviewReworkIsPaused({ ...task, workflowRun: { currentStepId: "plan" } })).toBe(false);
  });
});

describe("review finding identity", () => {
  it("ignores line drift in legacy findings while preserving file and message", async () => {
    const keys = async (text: string) => {
      const verdict = parseReviewerVerdict(JSON.stringify({ decision: "request_changes", comments: [text] }));
      return (await reviewProgress(".", undefined, verdict)).findings;
    };
    const original = await keys("src/a.ts:18 — Check the default");
    expect(await keys("src/a.ts:42-44 — Check the default")).toEqual(original);
    expect(await keys("src/b.ts:18 — Check the default")).not.toEqual(original);
    expect(await keys("src/a.ts:18 — Check the result")).not.toEqual(original);
  });

  it("ignores changing line numbers and summaries for the same structured finding", async () => {
    const first = await reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "First summary.",
      comments: [{ file_path: "src/example.ts", start_line: 12, title: "Preserve the default", rationale: "Missing caller default", evidence: "First evidence" }]
    });
    const second = await reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "New summary.",
      comments: [{ file_path: "src/example.ts", start_line: 40, title: "Preserve the default", rationale: "Missing caller default", evidence: "First evidence" }]
    });
    expect(second.findings).toEqual(first.findings);
    expect(second.findings).toHaveLength(1);
    const distinct = await reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "First summary.",
      comments: [{ file_path: "src/example.ts", title: "Preserve the default", rationale: "Missing other default" }]
    });
    expect(distinct.findings).not.toEqual(first.findings);
  });

  it("distinguishes separate call sites with identical review wording", async () => {
    const finding = (evidence: string) => reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "Check defaults.",
      comments: [{ file_path: "src/example.ts", title: "Missing default", rationale: "Missing caller default", evidence }]
    });
    const first = await finding("loadSettings(user)");
    expect((await finding("loadSettings(project)")).findings).not.toEqual(first.findings);
  });

  it("uses a standalone summary when the reviewer supplies no comments", async () => {
    const review = (summary: string) => reviewProgress(".", undefined, {
      decision: "changes_requested", summary, comments: []
    });
    expect((await review("Add accessibility steps.")).findings).toHaveLength(1);
    expect((await review("  ")).findings).toHaveLength(0);
  });

  it("recognizes evidence alone and rejects empty feedback", async () => {
    const evidence = await reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "Needs work.",
      comments: [{ evidence: "The test fails on empty input." }]
    });
    const empty = await reviewProgress(".", undefined, {
      decision: "changes_requested", summary: "Needs work.", comments: [{ file_path: "src/example.ts" }]
    });
    expect(evidence.findings).toHaveLength(1);
    expect(empty.findings).toHaveLength(0);
    expect(decideReviewRework([], empty)).toBe("unverified");
  });
});
