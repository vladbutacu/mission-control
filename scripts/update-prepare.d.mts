export function prepareUpdate(options: {
  prefix: string;
  packageName: string;
  target: string;
  deadline: number;
  env: NodeJS.ProcessEnv;
  root?: string;
  attemptId?: string;
  registerBuild?: (token: string) => void;
  progress?: (progress: string) => void;
}): Promise<() => Promise<string>>;
