export function publishReady(root: string, version: string | null, pid: number, port: number): void;
export function readyPath(root: string): string;
export function readReady(root: string): { id: string; version: string; pid: number; port: number } | null;
