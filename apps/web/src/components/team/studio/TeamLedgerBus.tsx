import { msg, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  DatabaseIcon,
  FileCheck2Icon,
  FilesIcon,
  ListChecksIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "../../../lib/utils";
import { sections, type Studio } from "./teamStudio";

const groups = {
  constraints: [ListChecksIcon, msg("Constraints")],
  contracts: [FileCheck2Icon, msg("Contracts")],
  facts: [BookOpenIcon, msg("Facts")],
  stepArtifacts: [FilesIcon, msg("Artifacts")],
} as const;

export function TeamLedgerBus({ studio }: { studio: Studio }) {
  const {
    memory,
    nodes,
    ui,
    controls: { run },
  } = studio;
  const [open, setOpen] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const version = [1, ...run.ledger.amendments.map((item) => item.reqVersion)];
  const selected = ui.hoveredNodeId ?? ui.selectedNodeId;
  const grouped = sections.map((section) => ({
    section,
    entries: memory.filter((item) => item.section === section),
  }));
  return (
    <section className="rounded-xl border bg-card">
      <button
        type="button"
        className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-3 py-2.5 text-start hover:bg-muted/40"
        aria-expanded={open}
        aria-label={gt`Shared memory`}
        onClick={() => {
          setOpen(!open);
          ui.hoverMemory(null);
        }}
      >
        <span className="flex items-center gap-1.5 font-medium">
          <DatabaseIcon className="size-3.5 text-info-foreground" />
          {gt`Shared memory`}
        </span>
        <span className="flex gap-2.5 tabular-nums text-muted-foreground">
          {grouped.map(({ section, entries }) => {
            const [Icon, title] = groups[section];
            return (
              <span key={section} aria-label={m(title)} className="flex items-center gap-1">
                <Icon className="size-3.5" />
                <span className="hidden @[720px]:inline">{m(title)}</span>
                {section === "stepArtifacts"
                  ? entries.reduce((sum, entry) => sum + entry.count, 0)
                  : entries.length}
              </span>
            );
          })}
        </span>
        <span className="ms-auto flex min-w-0 items-center gap-1 text-muted-foreground">
          <span className="max-w-40 truncate">
            {Array.from(new Set([...version, run.reqVersion]))
              .map((v) => "V" + v)
              .join(" → ")}
          </span>
          <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t bg-muted/15 p-2.5">
          {run.ledger.amendments.length > 0 && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 border-s-2 border-info/40 ps-2 text-muted-foreground">
              <span>V1 · {gt`Initial requirements`}</span>
              {run.ledger.amendments.map((change) => (
                <span className="wrap-anywhere" key={change.reqVersion}>
                  V{change.reqVersion} · {change.summary}
                </span>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
            {grouped.map(({ section, entries }) => {
              const [Icon, title] = groups[section];
              return (
                <section
                  key={section}
                  className="min-w-0 space-y-1 rounded-lg border bg-background/70 p-2"
                >
                  <h4 className="flex items-center gap-1.5 font-medium">
                    <Icon className="size-3.5 text-muted-foreground" />
                    {m(title)}
                    <span className="ms-auto text-muted-foreground">V{run.reqVersion}</span>
                  </h4>
                  {entries.length ? (
                    entries.map((item) => {
                      const produced = selected && item.producers.includes(selected);
                      const read = selected && item.readers.includes(selected);
                      const count = item.readers.length;
                      const highlight = !!(produced || read || ui.hoveredMemoryKey === item.key);
                      return (
                        <button
                          key={item.key}
                          type="button"
                          data-memory-key={item.key}
                          data-highlighted={highlight}
                          aria-label={item.key}
                          onMouseEnter={() => ui.hoverMemory(item.key)}
                          onMouseLeave={() => ui.hoverMemory(null)}
                          onFocus={() => ui.hoverMemory(item.key)}
                          onBlur={() => ui.hoverMemory(null)}
                          onClick={() => ui.hoverMemory(item.key)}
                          className={cn(
                            "grid w-full cursor-pointer gap-1 rounded-md border border-transparent p-1.5 text-start wrap-anywhere hover:bg-muted",
                            highlight &&
                              (produced
                                ? "border-success/60 bg-success/5"
                                : "border-info/60 bg-info/5"),
                          )}
                        >
                          <code className="font-medium text-info-foreground">{item.name}</code>
                          <span className="whitespace-pre-wrap">{item.value}</span>
                          <span className="flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
                            {item.producers.map((id) => {
                              const source = nodes.find((node) => node.id === id);
                              return (
                                source && (
                                  <span className="text-success-foreground" key={id}>
                                    {source.title}
                                  </span>
                                )
                              );
                            })}
                            <span>
                              {gt`Nodes declaring this read`} · {count}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  ) : (
                    <span className="text-muted-foreground">0</span>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
