import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { workbenchModelPool, workbenchReadOnlyPolicy } from "@t3tools/shared/workbench";

export function readyModels(
  config: {
    settings: ServerSettings;
    providers: readonly ServerProvider[];
    managedPolicy?: ManagedPolicySummary | undefined;
  },
  projectId: ProjectId | null,
) {
  return workbenchModelPool(
    config.settings,
    projectId,
    config.providers.filter((p) => isManagedDriverAllowed(config.managedPolicy, p.driver)),
  );
}
export type Pool = ReturnType<typeof readyModels>;
export function isReadOnlyModel({ provider }: Pool[number]) {
  return workbenchReadOnlyPolicy(provider.driver, provider.supportedRuntimeModes) !== undefined;
}
