/** Palette items in the engine's wire format: one line per item, `label US section US meta`. */

export interface PaletteRecord {
  label: string;
  section: string;
  meta?: string | undefined;
}

// shortcut: line breaks inside a label become spaces (the wire format is line-based), so such a
// label is scored as if it had spaces. Upgrade to length-prefixed records if titles need them.
const clean = (s: string | undefined): string => (s ?? "").replace(/[\r\n]/g, " ").replaceAll("\u001f", " ");

export function encodePaletteRecords(records: PaletteRecord[]): Uint8Array {
  const text = records.map((r) => `${clean(r.label)}\u001f${clean(r.section)}\u001f${clean(r.meta)}`).join("\n");
  return new TextEncoder().encode(text);
}
