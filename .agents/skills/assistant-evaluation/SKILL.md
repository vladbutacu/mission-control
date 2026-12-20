---
name: assistant-evaluation
description: Replay one recorded synthetic Pi case offline, compare runs, resume a review and generate a self-contained HTML inspector or a blinded judgment packet.
status: candidate
side-effects: repo-write
test-command: node --test tests/cli.mjs tests/report.mjs
---

# Offline assistant evaluation

Use only reviewed synthetic development evidence. No live model access, personal data, credentials or sealed answers. Use [evidence-verification](../evidence-verification/SKILL.md) to freeze inputs and verify the external manifests first. The same receipt, state and trace requirements apply here.

## Inspect one case

```sh
npm run --silent assistant:eval -- --offline --case .scratch/example/run --pin "$EXPECTED_PROGRAM_SHA256" --through 1 --checkpoint .scratch/first.json --report .scratch/first.html --blind .scratch/packet.json
```

Run from the repository root. Direct Node invocation resolves paths from the current directory. Outputs are new private files in existing directories. Use ignored local paths. Never publish reports automatically. Inspect the first decision before expanding. A skipped clock tick is not a decision. A quiet decision has a model call and no user-facing suggestion.

For a single follow-up with parentPin, add --parent DIRECTORY pointing to the prior receipt and shared work folder. Use --compare-parent DIRECTORY for the comparison. The verifier checks the parent receipt digest and chronology.

The command verifies the whole recording before replaying the chosen steps. It reconstructs recorded outcomes without invoking the candidate or executing tools. Offline is the only mode. The optional pin checks the primary program digest. JSON stdout reports usage, choices and requests for visible delivery. It awards no credit for correctness or actual delivery.

## Continue after review

```sh
npm run --silent assistant:eval -- --case .scratch/example/run --resume .scratch/first.json --review .scratch/grade.md --report .scratch/remainder.html
npm run --silent assistant:eval -- --case .scratch/example/run --compare .scratch/example/other --first
```

- Use --through N for an inclusive one-based step. --resume revalidates the recording and continues after the saved boundary. Use --checkpoint with a new filename to save another boundary. Repeat the same comparison and stopping options.
- --first stops each recording at its first suggestion or question. The default preserves continuous history. Compare only matching case IDs, timestamps, triggers and initial context at every step. Verify the second program pin separately. Review both runs independently. Do not pool unrelated samples.
- --blind exports decision inputs, observed tool outputs and advice for independent judgment. It omits strategy, model, timing metrics and reviewer notes. Inspect free text for identifying clues before handoff. This is not a privacy filter. No automated semantic grading.
- --report creates a local HTML file with native disclosures. --review includes up to 128 KiB of plain text. Reports contain synthetic evidence. Visible calls cannot reconstruct hidden reasoning. Invalid evidence stops the command before export. Read stderr and preserve the original failure.
- Stop on a blocking judgment, missing evidence or verification failure. The command never advances to another case, sends a request or runs on a timer.

Exit 0 means the selected replay completed, 1 indicates an input, verification or output failure, and 2 indicates incorrect usage.

Provenance. Repeated chronological replay, independent review and offline inspection of synthetic assistant decisions, 2026-12-14.
