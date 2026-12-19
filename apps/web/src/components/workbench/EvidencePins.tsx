import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { Evidence, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, FileCodeIcon, PinIcon } from "lucide-react";
import { useState } from "react";
import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";
import { cn } from "../../lib/utils";

function location({ source }: Pick<Evidence, "source">) {
  switch (source.kind) {
    case "git":
      return source.path + ":" + source.line;
    case "web":
      return source.url;
    case "artifact":
      return source.artifactId;
  }
}

export function Pin({ item, thread }: { item: Pick<Evidence, "source">; thread: ScopedThreadRef }) {
  const { source } = item;
  const label = location(item);
  const style =
    "inline-flex max-w-48 shrink-0 items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-secondary-label";
  return source.kind === "git" ? (
    <SharedTooltipTrigger
      label={label + " · " + source.sha}
      render={
        <button
          type="button"
          className={cn(style, "cursor-pointer hover:border-info/50 hover:bg-info/10")}
          onClick={() => useRightPanelStore.getState().openFile(thread, source.path, source.line)}
        />
      }
    >
      <FileCodeIcon className="size-3 shrink-0" />
      <span className="truncate">
        {source.path.split("/").at(-1)}:{source.line}
      </span>
    </SharedTooltipTrigger>
  ) : (
    <SharedTooltipTrigger label={label} render={<span className={style} />}>
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

export function EvidencePins({
  items,
  thread,
}: {
  items: readonly Evidence[];
  thread: ScopedThreadRef;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-1.5">
        <PinIcon className="size-3.5 text-muted-foreground" />
        <h3 className="me-auto font-medium">{gt`Evidence pins`}</h3>
        <span className="text-xs text-muted-foreground tabular-nums">{items.length}</span>
        {items.length > 0 && (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Evidence pins`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <ChevronDownIcon className={cn(open && "rotate-180")} />
          </Button>
        )}
      </div>
      {!open ? (
        <div className="flex gap-1 overflow-x-auto">
          {items.map((item) => (
            <Pin
              key={JSON.stringify([item.attemptId, location(item), item.claim])}
              item={item}
              thread={thread}
            />
          ))}
        </div>
      ) : (
        <ul className="divide-y divide-border/50">
          {items.map((item) => {
            const label = location(item);
            const disputed = items.some(
              (other) =>
                other.claim !== item.claim &&
                location(other) === label &&
                other.source.kind === "git" &&
                item.source.kind === "git" &&
                item.source.sha === other.source.sha,
            );
            return (
              <li
                className="space-y-1 py-2 text-xs wrap-anywhere"
                key={JSON.stringify([item.attemptId, label, item.claim])}
              >
                <Pin item={item} thread={thread} />
                <p>{item.claim}</p>
                <p className="text-2xs text-muted-foreground">
                  {label}
                  {item.source.kind === "git" ? " · " + item.source.sha.slice(0, 10) : ""} ·{" "}
                  {item.observedAt}
                </p>
                {disputed && (
                  <p className="text-warning-foreground">{gt`Different claims cite the same line`}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
