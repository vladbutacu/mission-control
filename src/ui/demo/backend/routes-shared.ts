export interface DemoRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export interface DemoResponse {
  status: number;
  json?: unknown;
  text?: string;
}

export const ok = (json: unknown = {}): DemoResponse => ({ status: 200, json });
export const fail = (status: number, message: string): DemoResponse => ({ status, json: { error: message } });
export const notInDemo = (): DemoResponse => fail(400, "This action is not available in the demo.");

export function bodyOf(req: DemoRequest): Record<string, unknown> {
  return req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
}
