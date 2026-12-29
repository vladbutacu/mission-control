export type EngineeringOption = { ref: string; name: string; granted: boolean };
export type EngineeringPreview = {
  ref: string; name: string; destination: string; fields: string[];
};
export type EngineeringSettings = { destination: string; projects: EngineeringOption[] };
export type EngineeringCommand = { action: "preview" | "revoke"; ref: string } |
  { action: "confirm"; ref: string };
export type EngineeringControl = (command: EngineeringCommand) => Promise<EngineeringPreview | null>;
