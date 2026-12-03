# Settings layout: top tabs, each entry once

- Date: 2026-12-03
- Status: accepted

## Decision

- Settings uses top tabs across the full width.
- There is no overview page or tile set that repeats entries from other menus.
- Each setting and entry point appears once.
- Depth runs tab, section, item, detail, advanced. Advanced starts closed.
- Each view has one primary button. Secondary and destructive actions sit lower.

## Why

Widening a side menu took width from the detail panel and fixed nothing. The owner wanted a layout change, and filled space instead of empty space.

## Consequences

- A new setting goes under an existing tab and section. Do not add a second entry for it elsewhere.
- Settings code lives in `src/ui/features/settings/`.
- The tabs have not landed on `main` yet. They arrive with PR #38.

## Links

- Issue #34
- PR #38 (open)
