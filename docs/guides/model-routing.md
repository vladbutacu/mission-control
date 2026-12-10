---
title: Model routing and Metrics
description: Set model tiers, compare costs and inspect workflow decisions.
order: 4
---

# Model routing and Metrics

Open **Settings → Agents → Tools & models**. Select a tool, add the models you want to use and open each model to check its **Intelligence tier** and **Usage cost**. Configure each route separately if several tools offer the same model.

| Tier | Typical work |
| --- | --- |
| Light | Intake and bounded changes with clear verification |
| Standard | Routine implementation and fixes |
| Advanced | Planning, investigation, complex implementation and independent review |
| Frontier | Exceptional unresolved reasoning or an explicit step selection |

A model's tier is separate from its supported effort levels and the workflow's minimum reasoning class. A step chooses its model before checking whether a session can resume. After review, implementation gets a fresh decision. For example, a small contract test can qualify for Light at high effort once its plan is approved.

## Check the model profile

The catalog supplies starting tiers for known models. When an Intake or Light model is configured, adding or enabling a model can run a separate classification request with selected descriptive terms. This may consume quota. If the evidence is insufficient, assign a tier manually. Choose the automatic option to clear a manual tier. A tool without classified models for a role can still use its unclassified pools.

Use the same **Shared quota group** for routes that draw from one account limit. For metered models, enter USD rates per million tokens. Setting a price does not enable metered spending.

## Compare runs

Open **Metrics** and filter by date, project or model. Compare the same step and complexity across tools. Select a period to inspect its runs and open the associated tickets.

Within a suitable tier, routing favors low incremental cost. It estimates metered spend from at least three complete usage samples among the latest 24 comparable completed runs. Without enough data, it uses billing category and other signals such as remaining quota and strengths.

Check coverage before comparing costs or first-review approval rates. A run without a recorded price or linked verdict may have an unknown result. Changing today's rates leaves historical snapshots intact.
