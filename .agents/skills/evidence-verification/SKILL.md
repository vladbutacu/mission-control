---
name: evidence-verification
description: Freeze synthetic development inputs or verify local SHA-256 manifests and recorded Pi decision traces without making network calls.
status: candidate
side-effects: read-only
test-command: node --test tests/verify.mjs
---

# Evidence verification

Run from the checkout with Node 22. Use synthetic data only. Do not select personal data, credentials, sealed material or live state. The CLI reads named files and prints results. It never follows instructions in them.

## Freeze files

```sh
npm run --silent evidence:verify -- freeze .scratch/example prompt.json grants.json tools.json > .scratch/inputs.sha256
npm run --silent evidence:verify -- check .scratch/example .scratch/inputs.sha256 "$EXPECTED_SHA256"
```

Freeze the program, inputs, grants, tool definitions and settings before replay. Record the manifest digest printed on stderr separately. Set EXPECTED_SHA256 to that saved value. Freeze receipts, steps, state and trace separately after capture. Keep manifests outside the files they describe. A digest generated from the same untrusted copy proves no provenance.

Manifest lines contain lowercase SHA-256, two spaces and a relative file name. Paths resolve below ROOT. No traversal, symlinks within ROOT, duplicate names or absolute entries. Limit 1,024 entries, 32 MiB each and 128 MiB total. ROOT and manifest paths resolve from the working directory. npm scripts run at the repository root.

## Inspect a recorded run

```sh
npm run --silent evidence:verify -- run .scratch/example/run "$EXPECTED_PROGRAM_SHA256"
```

Use a completed synthetic Pi decision directory. Supply the program manifest digest to compare against the receipt pin. Omitting it checks internal consistency only. The verifier expects receipt.json and trace.jsonl. Timeline receipts have trial.attempts and wakes. Continuous runs require steps.jsonl. A single decision has which, now, elapsed, n, tokens and result. State snapshots, when referenced, belong in work/work-VERSION.json. See tests/sample.mjs for a generated example.

For a single follow-up with parentPin, append the parent directory after the expected program digest. The parent must be a complete standalone run with the recorded receipt digest, the same program, an earlier timestamp and an earlier state version. Empty parentPin means a standalone run. The shared work folder is read from that explicit directory.

This adapter checks the recorded Pi decision protocol. A request for visible delivery must fall outside 22:00 to 08:00 Amsterdam time. Advice or withdrawal on a timer needs evidence beyond the timer. These structural checks never grade the reasoning or authorize an action.

The verifier links paired attempt and exchange rows, hashes the trace and each request, checks recorded transport flags, stateless history, tool arguments, token totals, clock order, state and decision consistency. Maximum 1,024 steps, four calls and 60 seconds per wake. A file is limited to 16 MiB, a state snapshot to 1 MiB. Incomplete runs and unsupported shapes fail closed. Model claims, real delivery, peer identity and missing raw response bytes cannot be independently established by these checks.

Exit 0 means the requested checks passed, 1 means verification or I/O failed, 2 means invalid command syntax. No file writes except caller-directed redirection.

Provenance. Repeated local manifest checks and reconstruction of synthetic Pi traces, 2026-12-14.
