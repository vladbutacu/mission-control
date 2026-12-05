import type { ComponentChildren } from "preact";
import type { SkillCategoryId } from "../../../core/catalog/skill-categories.ts";
import { icon } from "@ui/shell/icons.js";

export interface SkillSummary {
  name: string;
  description: string;
  category: SkillCategoryId;
  source?: "harness" | "agentkit" | "mission-control";
  practice?: string;
  practiceVersion?: string;
  sourceId?: string;
  version?: string;
}

export interface SkillsResponse {
  skills: SkillSummary[];
  agentKitVersion?: string | null;
  kernelSections: string[];
  textMatches?: string[];
}

export interface SkillBody {
  name: string;
  content: string;
}

export type Selection = { kind: "skill"; name: string } | { kind: "kernel"; name: string };

export const CATEGORY_ICONS: Record<SkillCategoryId, string> = {
  loop: "workflow",
  platform: "shield",
  engineering: "git-branch",
  domain: "zap",
  other: "sparkles"
};

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

export function CatalogItem({
  iconName,
  name,
  sub,
  selected,
  onSelect,
  children
}: {
  iconName: string;
  name: string;
  sub: string;
  selected: boolean;
  onSelect: () => void;
  /** Shown under the row when it is selected (the stacked-layout failure notice). */
  children?: ComponentChildren;
}) {
  return (
    <>
      <button
        type="button"
        class={`catalog-item${selected ? " is-selected" : ""}`}
        data-skill={name}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span class="catalog-item-logo">
          <Icon name={iconName} size={15} />
        </span>
        <span class="catalog-item-meta">
          <span class="catalog-item-name">{name}</span>
          <span class="catalog-item-sub">{sub}</span>
        </span>
      </button>
      {selected && children ? <div class="catalog-item-inline">{children}</div> : null}
    </>
  );
}

export function Group({
  label,
  count,
  expanded,
  onToggle,
  children
}: {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ComponentChildren;
}) {
  return (
    <div class="catalog-group">
      <button type="button" class="catalog-group-head" aria-expanded={expanded} onClick={onToggle}>
        <span class="catalog-group-chevron">
          <Icon name="chevron-right" size={13} />
        </span>
        <span>{label}</span>
        <span class="catalog-group-count">{count}</span>
      </button>
      {expanded ? children : null}
    </div>
  );
}
