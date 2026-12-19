import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { CapabilityProfile, ModelSelection, ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpIcon, GripVerticalIcon, LayersIcon, PlusIcon, XIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { describeModel, ModelChip } from "../team/teamPresentation";
import { Button } from "../ui/button";
import { Select, SelectTrigger, SelectItem, SelectPopup } from "../ui/select";

type ChoiceProps = {
  providers: readonly ServerProvider[];
  value: ModelSelection | null;
  label: string;
  onChange: (model: ModelSelection | null) => void;
  fallback?: boolean;
  disabled: boolean;
};
const automatic = -1;
const unlisted = -2;

function ModelChoice({
  label,
  providers,
  value,
  onChange,
  fallback = false,
  disabled,
}: ChoiceProps) {
  const gt = useGT();
  const choices = providers.flatMap(({ instanceId, models }) =>
    models.map(({ slug }) => ({ instanceId, model: slug })),
  );
  const index = choices.findIndex(
    (item) => item.instanceId === value?.instanceId && item.model === value.model,
  );
  const missing = value && index < 0;
  return (
    <Select
      disabled={disabled}
      value={missing ? unlisted : value === null ? automatic : index}
      onValueChange={(next) => {
        if (next === automatic) onChange(null);
        else if (next !== null && choices[next]) onChange(choices[next]);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        {value ? (
          <ModelChip selection={value} providers={providers} />
        ) : fallback ? (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <PlusIcon className="size-3.5" />
            {gt`Add fallback`}
          </span>
        ) : (
          gt`Auto`
        )}
      </SelectTrigger>
      <SelectPopup>
        {!fallback && <SelectItem value={automatic}>{gt`Auto`}</SelectItem>}
        {missing && (
          <SelectItem value={unlisted} disabled>
            <ModelChip providers={providers} selection={value} showProvider />
          </SelectItem>
        )}
        {choices.map((item, i) => (
          <SelectItem key={item.instanceId + ":" + item.model} value={i}>
            <ModelChip selection={item} providers={providers} showProvider />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
type ChainProps = {
  providers: readonly ServerProvider[];
  profile: CapabilityProfile;
  change: (patch: Partial<CapabilityProfile>) => void;
  disabled: boolean;
};

function FallbackRow({
  id,
  index,
  selection,
  providers,
  disabled,
  profile,
  change,
}: ChainProps & { id: string; index: number; selection: ModelSelection }) {
  const gt = useGT();
  const motion = usePanelAnimationSettings();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled,
    transition: motion.active ? { duration: motion.durationMs, easing: "ease-out" } : null,
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex min-w-0 items-center gap-1 rounded-lg py-1",
        isDragging && "relative z-10 bg-card shadow-md",
      )}
    >
      <span className="touch-none">
        <Button
          {...attributes}
          {...listeners}
          ref={setActivatorNodeRef}
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={disabled}
          aria-label={gt`Reorder fallback ${{ position: index + 1 }}`}
        >
          <GripVerticalIcon />
        </Button>
      </span>
      <span className="me-1 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
      <div className="min-w-0 flex-1">
        <ModelChoice
          label={gt`Fallback model`}
          providers={providers}
          value={selection}
          fallback
          disabled={disabled}
          onChange={(next) => {
            if (next) change({ fallbacks: profile.fallbacks.with(index, next) });
          }}
        />
      </div>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Move up`}
        disabled={disabled || index === 0}
        onClick={() => change({ fallbacks: arrayMove([...profile.fallbacks], index, index - 1) })}
      >
        <ArrowUpIcon />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Remove fallback`}
        disabled={disabled}
        onClick={() => change({ fallbacks: profile.fallbacks.filter((_, i) => i !== index) })}
      >
        <XIcon />
      </Button>
    </div>
  );
}

export function TeamModelChain(props: ChainProps) {
  const { providers, profile, change, disabled } = props;
  const gt = useGT();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = profile.fallbacks.map((selection, i) => {
    const previous = profile.fallbacks
      .slice(0, i)
      .filter(
        (value) => value.instanceId === selection.instanceId && value.model === selection.model,
      );
    return JSON.stringify([selection.instanceId, selection.model, previous.length]);
  });
  function announce(id: string | number, target = id) {
    const index = ids.indexOf(String(target));
    const model = profile.fallbacks[ids.indexOf(String(id))];
    return model
      ? gt`Fallback model` + " " + (index + 1) + " · " + describeModel(providers, model).name
      : undefined;
  }
  return (
    <section className="space-y-2 rounded-xl border bg-card p-3">
      <h4 className="flex items-center gap-1.5 font-medium">
        <LayersIcon className="size-4 text-info-foreground" />
        {gt`Primary model`}
      </h4>
      <ModelChoice
        providers={providers}
        label={gt`Primary model`}
        value={profile.primary}
        onChange={(primary) => change({ primary })}
        disabled={disabled}
      />
      <div className="space-y-1 border-t pt-2">
        <h5 className="text-xs text-muted-foreground">{gt`Capability fallback chain`}</h5>
        <DndContext
          accessibility={{
            screenReaderInstructions: {
              draggable: gt`Press Space to pick up a model, use the arrow keys to move it, then press Space to drop or Escape to cancel.`,
            },
            announcements: {
              onDragStart: ({ active }) => announce(active.id),
              onDragOver: ({ over }) => (over ? announce(over.id) : undefined),
              onDragEnd: ({ active, over }) =>
                over ? announce(active.id, over.id) : gt`Cancelled`,
              onDragCancel: () => gt`Cancelled`,
            },
          }}
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragEnd={({ active, over }) => {
            if (disabled || !over || over.id === active.id) return;
            const from = ids.indexOf(String(active.id)),
              to = ids.indexOf(String(over.id));
            if (from >= 0 && to >= 0)
              change({ fallbacks: arrayMove([...profile.fallbacks], from, to) });
          }}
        >
          <SortableContext items={ids} strategy={verticalListSortingStrategy}>
            {profile.fallbacks.map((selection, index) => (
              <FallbackRow
                key={ids[index]}
                {...props}
                id={ids[index]!}
                selection={selection}
                index={index}
              />
            ))}
          </SortableContext>
        </DndContext>
        <ModelChoice
          label={gt`Add fallback`}
          providers={providers}
          value={null}
          fallback
          disabled={disabled}
          onChange={(next) => {
            if (next) change({ fallbacks: [...profile.fallbacks, next] });
          }}
        />
      </div>
    </section>
  );
}
