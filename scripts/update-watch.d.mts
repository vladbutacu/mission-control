export function startSwitchWatcher(options: {
  ownerPid: number;
  installation: string;
  journal: string;
}): Promise<() => void>;
