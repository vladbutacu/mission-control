export type KnowledgeMode = "read" | "write";
export type KnowledgeSettings = {
  destination: string;
  projects: Array<{ ref: string; name: string; read: boolean; write: boolean }>;
};
export type KnowledgePreview = {
  ref: string; projectId?: string; name: string; destination: string; fields: string[]; mode: KnowledgeMode;
};
export type Correction = { projectId: string; id: string; revision: number; body: string; reason: string };
export type CorrectionPreview = { ref: string; title: string; previous: string; body: string; reason: string };
export type KnowledgeCommand =
  | { action: "preview"; projectId: string; mode: KnowledgeMode }
  | { action: "revoke"; projectId: string; mode: KnowledgeMode }
  | { action: "confirm"; ref: string }
  | { action: "correction-preview"; correction: Correction }
  | { action: "correction-confirm"; ref: string }
  | { action: "flag"; projectId: string; source: string; reason: string };
export type KnowledgeControl = (command: KnowledgeCommand) => Promise<KnowledgePreview | CorrectionPreview | null>;
