---
title: "Edit pattern: rows open a shared dialog"
description: Editable rows open one shared dialog instead of carrying their own Edit buttons.
order: 2
status: accepted
date: 2026-12-03
---

# Edit pattern: rows open a shared dialog

An editable row is a button that opens one shared dialog. There are no separate Edit buttons.

## Decision

- No separate Edit buttons. An editable row is a real button with hover, a right chevron and keyboard access. It opens a dialog.
- Fields are grouped. Advanced is closed at the bottom.
- Save is the one primary button, next to Cancel.
- Delete, Disconnect and Remove sit bottom-left as red text and ask for confirmation.
- On phones the dialog is a full-screen sheet.
- Closing with unsaved changes asks "Discard your changes?".
- A switch inside a row acts in place and does not open the dialog.

## Why

Edit buttons repeated on every row and crowded the list. One pattern lets people learn it once.

## Consequences

- Build new edit UI on `EditDialog` in `src/ui/shared/components/edit-dialog.tsx` and `EditRow` in `src/ui/shared/components/edit-row.tsx`. Do not add another dialog.
- The discard prompt comes with `EditDialog`. Pass its dirty flag.
- Tests: `tests/catalog-edit-primitives.test.tsx`.

## Links

- Issue #34
- PR #40 (merged)
