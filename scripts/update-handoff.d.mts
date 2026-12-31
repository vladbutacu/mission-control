export function startHandoff(options: {
  capability: string;
  status: () => unknown;
}): Promise<{ origin: string; acknowledged(): boolean; close(): void }>;
