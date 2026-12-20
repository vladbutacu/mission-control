import type { ComponentChildren } from "preact";
import type { validateView } from "./catalog.js";

export function evidenceGroup(leaves: ReturnType<typeof validateView>, references: string[],
  fact: (ref: string) => ComponentChildren, includes: (ref: string) => boolean = () => true) {
  if (!leaves) return <div class="fallback">{references.filter(includes).map(fact)}</div>;
  return leaves.map(({ id, component, refs }) => {
    const selected = refs.filter(includes);
    if (!selected.length) return null;
    const kind = component.toLowerCase();
    if (component === "List" || component === "Timeline") {
      const Tag = component === "List" ? "ul" : "ol";
      return <Tag key={id} data-view={kind}>{selected.map(ref => <li key={ref}>{fact(ref)}</li>)}</Tag>;
    }
    return <div key={id} data-view={kind}>{selected.map(fact)}</div>;
  });
}
