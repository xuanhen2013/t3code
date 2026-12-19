import type { ModelSelection } from "@t3tools/contracts";
import type { Pool } from "./modelPool";
import { useGT } from "gt-react";
import { Select, SelectTrigger, SelectItem, SelectPopup } from "../ui/select";

export function ModelChoice({
  pool,
  value,
  label,
  disabled,
  onChange,
  compact = false,
  autoLabel,
}: {
  pool: Pool;
  value: ModelSelection | null;
  label: string;
  disabled: boolean;
  onChange: (next: ModelSelection | null) => void;
  compact?: boolean;
  autoLabel?: string | undefined;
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
          {value?.model ?? autoLabel ?? (compact ? gt`Auto diversity` : gt`Auto`)}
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
