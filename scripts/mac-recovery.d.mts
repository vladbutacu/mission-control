export function recoverMacApp(config: { root: string; packageRoot: string; port: number; version: string }, actions?: {
  confirm?: (message: string) => boolean | Promise<boolean>;
  alert?: (message: string) => void | Promise<void>;
  open?: () => boolean | Promise<boolean>;
  prepare?: (options: { prefix: string; packageName: string; target: string; deadline: number; env: NodeJS.ProcessEnv }) =>
    Promise<() => Promise<string>>;
}): Promise<boolean>;
