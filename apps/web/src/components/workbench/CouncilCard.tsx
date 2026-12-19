import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { Opinion, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Pin } from "./EvidencePins";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  LandmarkIcon,
  MessageSquareIcon,
  PinIcon,
  RotateCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { cn, newMessageId } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useWorkbench } from "./useWorkbench";
import { WaveControls, currentParticipants } from "./WaveControls";
import type { WaveRowProps } from "./WaveRow";

const decodeOpinion = Schema.decodeUnknownOption(Schema.fromJsonString(Opinion));

function Critique({ text, thread }: { text: string; thread: ScopedThreadRef }) {
  const decoded = decodeOpinion(text);
  if (decoded._tag === "None")
    return (
      <pre className="mt-1 whitespace-pre-wrap text-muted-foreground wrap-anywhere">{text}</pre>
    );
  const { option, rationale, claims, openQuestions } = decoded.value;
  return (
    <div className="mt-1 space-y-1.5 whitespace-pre-wrap text-muted-foreground wrap-anywhere">
      <h4 className="font-medium text-foreground">{option}</h4>
      <p>{rationale}</p>
      {claims.map(({ claim, stance, source }) => (
        <div
          key={JSON.stringify([claim, stance, source])}
          className={cn(
            "space-y-1 border-s-2 ps-2",
            stance === "support" ? "border-success/60" : "border-warning/60",
          )}
        >
          <p>
            {stance === "support" ? "+ " : stance === "oppose" ? "− " : "⚠ "}
            {claim}
          </p>
          {source && <Pin item={{ source }} thread={thread} />}
        </div>
      ))}
      {openQuestions.map((question) => (
        <p key={question}>{question}</p>
      ))}
    </div>
  );
}

function Opinions({
  thread,
  refs,
  model,
}: {
  thread: ScopedThreadRef;
  refs: readonly string[];
  model: (ref: string) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  const canRead = useAtomValue(
    serverEnvironment.workbench.readArtifact.permissionAtom(thread.environmentId),
  );
  const read = useAtomCommand(serverEnvironment.workbench.readArtifact, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opinions, setOpinions] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setOpen(!open);
    if (open || busy) return;
    setError(null);
    setBusy(true);
    for (const artifactId of refs) {
      if (Object.hasOwn(opinions, artifactId)) continue;
      let byteOffset = 0;
      let text = "";
      while (true) {
        const result = await read({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.threadId,
            artifactId,
            kind: "opinion",
            byteOffset,
            byteLimit: 65536,
          },
        });
        if (result._tag === "Failure") {
          setError(atomCommandFailureMessage(result, m));
          break;
        }
        const page = result.value;
        text += page.text;
        if (page.eof) {
          const full = text;
          setOpinions((previous) => ({ ...previous, [artifactId]: full }));
          break;
        }
        if (page.nextByteOffset <= byteOffset) {
          setError(gt`Incomplete response`);
          break;
        }
        byteOffset = page.nextByteOffset;
      }
    }
    setBusy(false);
  };
  if (!refs.length || !canRead) return null;
  return (
    <div>
      <Button variant="ghost-muted" size="xs" aria-expanded={open} onClick={() => void toggle()}>
        {gt`Read full critiques`}
        <ChevronDownIcon className={cn(open && "rotate-180")} />
      </Button>
      {open && (
        <div className="max-h-80 space-y-2 overflow-y-auto p-2">
          {refs.map(
            (ref) =>
              Object.hasOwn(opinions, ref) && (
                <div key={ref}>
                  <p className="font-medium">{model(ref)}</p>
                  <Critique text={opinions[ref]!} thread={thread} />
                </div>
              ),
          )}
          {busy && <span>{gt`Loading…`}</span>}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function CouncilCard({ environmentId, wave }: WaveRowProps) {
  const gt = useGT();
  const thread = { environmentId, threadId: wave.parentThreadId };
  const editor = useWorkbench(thread);
  const { snapshot, canEdit, canResolve, canControl, error, pending, change } = editor;
  const [expanded, setExpanded] = useState(false);
  const [custom, setCustom] = useState<string | null>(null);
  const { summary } = wave;
  const attempts = snapshot?.attempts.filter((a) => a.waveId === wave.id) ?? [];
  const rows = currentParticipants(wave, attempts);
  const controls = (
    <WaveControls wave={wave} rows={rows} attemptCount={attempts.length} editor={editor} />
  );
  const diversity = wave.diversityUnverified && (
    <p className="text-muted-foreground">{gt`Could not verify that the models come from different publishers or families.`}</p>
  );
  const model = (ref: string) => {
    const participant = summary?.participants.find((p) => p.opinionRef === ref);
    return (
      rows.find((a) => a.resultRef === ref || a.id === participant?.attemptId)?.model?.model ??
      participant?.slotId ??
      ref
    );
  };
  const action = snapshot?.actions.find(
    (a) => a.waveId === wave.id && a.kind === "resolve_decision",
  );
  const status = {
    queued: gt`Queued`,
    running: gt`Running`,
    waiting: gt`Waiting`,
    cancelled: gt`Cancelled`,
    failed: gt`Failed`,
    succeeded: gt`Completed`,
    stale: gt`Stale`,
  };
  const badges = rows.map((a) => (
    <span
      key={a.id}
      aria-label={(a.model?.model ?? a.slotId) + " · " + status[a.status]}
      className="inline-flex min-w-0 items-center gap-1 rounded-md border border-current/10 bg-background/60 px-1.5 py-0.5"
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          a.status === "succeeded"
            ? "bg-success"
            : a.status === "failed"
              ? "bg-destructive"
              : "bg-info",
        )}
      />
      <span className="truncate">{a.model?.model ?? a.slotId}</span>
    </span>
  ));
  if (!summary)
    return (
      <section className="space-y-1 rounded-lg border bg-muted/20 p-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <LandmarkIcon className="size-4" />
          <strong>{gt`Council`}</strong>
          <span className="me-1 text-muted-foreground">
            {status[wave.status]} · {rows.filter((a) => a.status === "succeeded").length}/
            {rows.length}
          </span>
          {badges}
          {controls}
        </div>
        <SharedTooltipTrigger
          label={wave.intent}
          render={<p className="truncate text-muted-foreground" />}
        >
          {wave.intent}
        </SharedTooltipTrigger>
        {diversity}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {rows.map(
          (a) =>
            a.error && (
              <p key={a.id} className="text-destructive">
                {a.error}
              </p>
            ),
        )}
      </section>
    );
  const missing = summary.participants.filter((p) => p.status === "missing");
  const complete = summary.participants.length - missing.length;
  const warnings = [
    ...new Set(
      summary.blindSpots.map((text) => text.replace(/[\r\n]+/g, " ").trim()).filter(Boolean),
    ),
  ];
  const guardrails = new Set(
    snapshot?.spec?.blocks.flatMap((b) => (b.kind === "goal" ? [b.content] : [])),
  );
  const pin = (text: string) => {
    if (!canEdit) return null;
    const pinned = guardrails.has(text);
    return (
      <SharedTooltipTrigger
        label={text}
        render={
          <Button
            variant="ghost"
            size="xs"
            disabled={pending || pinned}
            onClick={() =>
              void change({
                patch: {
                  blockId: newMessageId(),
                  expectedBlockVersion: 0,
                  value: { kind: "goal", content: text },
                },
              })
            }
          />
        }
      >
        {pinned ? <CheckIcon /> : <PinIcon />}
        {pinned ? gt`Pinned` : gt`Pin to guardrails`}
      </SharedTooltipTrigger>
    );
  };
  const refs = summary.options.flatMap((o) => o.opinionRefs);
  const questions = summary.openQuestions.filter(
    (q) => !summary.options.some((option) => option.objections?.includes(q)),
  );
  const unanimous = summary.unanimous;
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border text-xs wrap-anywhere">
      {unanimous && (
        <div className="flex h-11 items-center gap-1 bg-success/10 px-2.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <LandmarkIcon className="size-4 shrink-0 text-success-foreground" />
            <span className="truncate">
              <strong>{gt`Council agreed`}</strong> · {refs.map(model).join(" · ")}
            </span>
            <ChevronDownIcon className={cn("size-3 shrink-0", expanded && "rotate-180")} />
          </button>
          {warnings[0] && pin(warnings[0])}
        </div>
      )}
      {(!unanimous || expanded) && (
        <div className="space-y-3 p-3">
          <header className="flex items-center gap-1.5">
            <LandmarkIcon className="size-4 shrink-0" />
            <SharedTooltipTrigger
              label={wave.intent}
              render={<h3 className="min-w-0 flex-1 truncate font-semibold" />}
            >
              {wave.intent}
            </SharedTooltipTrigger>
            <span className="shrink-0 text-muted-foreground">
              {status[wave.status]} · {complete}/{summary.participants.length}
            </span>
            {controls}
          </header>
          {missing.length > 0 && (
            <p className="text-warning-foreground">
              {gt`Missing responses`} ·{" "}
              {missing
                .map((p) => rows.find((a) => a.id === p.attemptId)?.model?.model ?? p.slotId)
                .join(", ")}
            </p>
          )}
          {diversity}
          {unanimous && !warnings.length && (
            <p className="text-warning-foreground">{gt`All participants agreed. Check for assumptions they may have missed.`}</p>
          )}
          {warnings.map((warning) => (
            <div
              key={warning}
              className="flex flex-wrap items-center gap-2 rounded-md bg-warning/10 px-2 py-1.5 text-warning-foreground"
            >
              <TriangleAlertIcon className="size-3.5" />
              <span className="min-w-32 flex-1">{warning}</span>
              {(!unanimous || warning !== warnings[0]) && pin(warning)}
            </div>
          ))}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-2">
            {summary.options.map((option) => (
              <div
                key={option.option}
                className="flex min-w-0 flex-col gap-2 rounded-lg border bg-muted/20 p-2.5"
              >
                <h4 className="font-semibold">{option.option}</h4>
                <div className="flex flex-wrap items-center gap-1">
                  {option.opinionRefs.map((ref) => (
                    <span
                      key={ref}
                      className="rounded-md border bg-background px-1.5 py-0.5 text-2xs"
                    >
                      {model(ref)}
                    </span>
                  ))}
                  {option.opinionRefs.some((ref) => summary.minorityRefs.includes(ref)) && (
                    <span className="text-warning-foreground">{gt`Dissenting view`}</span>
                  )}
                </div>
                {option.reasons.map((reason) => (
                  <p key={reason} className="text-muted-foreground">
                    {reason}
                  </p>
                ))}
                {option.objections?.map((reason) => (
                  <p key={reason} className="border-s-2 border-warning ps-2">
                    {reason}
                  </p>
                ))}
                {action && canResolve && (
                  <Button
                    className="mt-auto"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      void change({
                        resolve: { ...action, decision: "accept", option: option.option },
                      })
                    }
                  >
                    <CheckIcon />
                    {gt`Lock decision in Spec`}
                  </Button>
                )}
              </div>
            ))}
          </div>
          {questions.map((question) => (
            <p className="border-s-2 border-warning ps-2" key={question}>
              {question}
            </p>
          ))}
          {action && (
            <div className="flex flex-wrap items-center gap-1.5">
              {canResolve &&
                (custom === null ? (
                  <Button variant="outline" size="xs" onClick={() => setCustom("")}>
                    <MessageSquareIcon />
                    {gt`Custom decision…`}
                  </Button>
                ) : (
                  <form
                    className="flex min-w-40 flex-1 gap-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (custom.trim() && !pending)
                        void change({
                          resolve: { ...action, decision: "accept", customDecision: custom.trim() },
                        });
                    }}
                  >
                    <Input
                      size="compact"
                      autoFocus
                      maxLength={8192}
                      aria-label={gt`Custom decision…`}
                      value={custom}
                      onChange={(e) => setCustom(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !e.nativeEvent.isComposing) setCustom(null);
                      }}
                    />
                    <Button
                      type="submit"
                      size="xs"
                      disabled={!custom.trim() || pending}
                    >{gt`Lock`}</Button>
                  </form>
                ))}
              {canControl &&
                wave.round < wave.budget.maxRounds &&
                attempts.length + rows.length <= wave.budget.maxAttempts && (
                  <Button
                    variant="ghost-muted"
                    size="xs"
                    disabled={pending}
                    onClick={() =>
                      void change({
                        control: {
                          waveId: wave.id,
                          expectedRevision: wave.revision,
                          command: "next_round",
                        },
                      })
                    }
                  >
                    <RotateCwIcon />
                    {gt`Another round`}
                  </Button>
                )}
              {canResolve && (
                <Button
                  variant="ghost-muted"
                  size="xs"
                  disabled={pending}
                  onClick={() => void change({ resolve: { ...action, decision: "reject" } })}
                >
                  {gt`Dismiss without updating Spec`}
                </Button>
              )}
            </div>
          )}
          <Opinions thread={thread} refs={refs} model={model} />
        </div>
      )}
      {error && (
        <p role="alert" className="px-3 py-1.5 text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
