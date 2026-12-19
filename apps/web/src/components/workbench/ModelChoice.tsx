import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { workbenchModelPool } from "@t3tools/shared/workbench";
import { useGT } from "gt-react";
import { Select, SelectTrigger, SelectItem, SelectPopup } from "../ui/select";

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
    config.providers.filter(
      (p) =>
        (p.driver === "codex" || p.driver === "claudeAgent") &&
        isManagedDriverAllowed(config.managedPolicy, p.driver) &&
        (!p.supportedRuntimeModes?.length || p.supportedRuntimeModes.includes("approval-required")),
    ),
  );
}
type Pool = ReturnType<typeof readyModels>;
export function ModelChoice({
  pool,
  value,
  label,
  disabled,
  onChange,
  compact = false,
}: {
  pool: Pool;
  value: ModelSelection | null;
  label: string;
  disabled: boolean;
  onChange: (next: ModelSelection | null) => void;
  compact?: boolean;
}) {
  const gt = useGT();
  const index = pool.findIndex(
    ({ selection: s }) => s.instanceId === value?.instanceId && s.model === value.model,
  );
  return (
    <Select
      disabled={disabled}
      value={value === null ? -1 : index === -1 ? -2 : index}
      onValueChange={(next) => {
        if (next === -1) onChange(null);
        else if (next !== null && pool[next]) onChange(pool[next].selection);
      }}
    >
      <SelectTrigger size="compact" variant={compact ? "ghost" : "default"} aria-label={label}>
        <span className="truncate">
          {value?.model ?? (compact ? gt`Auto diversity` : gt`Auto`)}
        </span>
      </SelectTrigger>
      <SelectPopup align="end">
        <SelectItem value={-1}>{gt`Auto`}</SelectItem>
        {pool.map(({ selection }, i) => (
          <SelectItem value={i} key={JSON.stringify([selection.instanceId, selection.model])}>
            <span className="truncate">{selection.model}</span>
            <span className="ms-auto ps-3 text-xs text-muted-foreground">
              {selection.instanceId}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
