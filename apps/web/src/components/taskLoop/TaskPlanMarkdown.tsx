import { taskPlanQuote } from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT } from "gt-react";
import { ArrowRightIcon, MessageSquarePlusIcon, QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  intersectSelectionRects,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "~/lib/selectionActions";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { usePortalContainer } from "../ui/portal-container";
import type { TaskPlan } from "./TaskLoopPlanState";

interface Excerpt {
  text: string;
  headingBottom: number;
  placement: Pick<
    Parameters<typeof resolveSelectionToolbarPosition>[0],
    "bounds" | "selection" | "anchorLeft"
  >;
  sheet: HTMLElement | null;
  note?: string;
}

export function TaskPlanMarkdown({ plan, text }: { plan: TaskPlan; text: string }) {
  const gt = useGT();
  const view = useOwnerWindow();
  const portal = usePortalContainer();
  const body = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [excerpt, setExcerpt] = useState<Excerpt | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track native selections only within this copy of the Markdown, including in a thread pop-out.
  useEffect(() => {
    const element = body.current;
    if (!element) return;
    const doc = element.ownerDocument;
    const clear = () => setExcerpt(null);
    const actions = observeSelectionActions({
      element,
      getActionElement: () => toolbar.current,
      immediateMultiClick: true,
      onDismiss: clear,
      onSelection: () => {
        const selection = doc.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return clear();
        const range = selection.getRangeAt(0);
        if (!element.contains(range.commonAncestorContainer)) return clear();
        const text = selection.toString().trim();
        if (!text) return clear();
        const bounds = intersectSelectionRects(
          { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight },
          selectionClipRects(element),
        );
        const rect = range.getBoundingClientRect();
        if (!isSelectionRectVisible(rect, [bounds])) return clear();
        // Keep the preceding heading clear in both toolbar layouts when room allows. ChatMarkdown
        // offsets heading levels by two, so Markdown h1–h4 can render as h3–h6.
        let headingBottom = bounds.top;
        for (const heading of element.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
          const { bottom } = heading.getBoundingClientRect();
          if (bottom > rect.top) break;
          headingBottom = Math.max(headingBottom, bottom);
        }
        setExcerpt({
          text,
          headingBottom,
          placement: { bounds, selection: rect, anchorLeft: rect.left },
          sheet: element.closest<HTMLElement>('[data-slot="sheet-popup"]'),
        });
      },
    });
    const onScroll = (event: Event) => {
      if (toolbar.current && (event.target as Node).contains(element)) {
        actions.cancel();
        clear();
      }
    };
    doc.addEventListener("scroll", onScroll, true);
    doc.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
    };
  }, [view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure both toolbar layouts in their own containing block before paint.
  useLayoutEffect(() => {
    const node = toolbar.current;
    if (!node || !excerpt) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    node.style.left = node.style.top = "0px";
    node.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: excerpt.placement.bounds, viewport })}px`;
    const origin = node.getBoundingClientRect();
    let { x, y } = resolveSelectionToolbarPosition({
      ...excerpt.placement,
      bounds: { ...excerpt.placement.bounds, top: excerpt.headingBottom },
      size: origin,
      viewport,
    });
    const maxTop = Math.min(excerpt.placement.bounds.bottom, viewport.height) - 8 - origin.height;
    const coversSelection =
      y < excerpt.placement.selection.bottom && y + origin.height > excerpt.placement.selection.top;
    if (y > maxTop || coversSelection) {
      ({ x, y } = resolveSelectionToolbarPosition({
        ...excerpt.placement,
        size: origin,
        viewport,
      }));
      y = Math.max(8, Math.min(y, viewport.height - 8 - origin.height));
    }
    node.style.left = `${x - origin.left}px`;
    node.style.top = `${y - origin.top}px`;
  }, [excerpt, view]);

  const quote = () => {
    if (!excerpt || !plan.onQuote(taskPlanQuote(excerpt.text, excerpt.note ?? ""))) return;
    view.getSelection()?.removeAllRanges();
    setExcerpt(null);
  };
  return (
    <div ref={body} data-testid="task-loop-markdown" className="min-w-0 select-text wrap-anywhere">
      <ChatMarkdown
        text={text}
        cwd={plan.cwd}
        environmentId={plan.threadRef.environmentId}
        threadRef={plan.threadRef}
        isStreaming={false}
        headingLevelOffset={2}
      />
      {excerpt &&
        createPortal(
          <div
            role="toolbar"
            aria-label={gt`Selection actions`}
            ref={toolbar}
            className="fixed z-50 flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
          >
            {excerpt.note === undefined ? (
              <>
                <Button
                  size="compact"
                  variant="ghost"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={quote}
                >
                  <QuoteIcon />
                  {gt`Quote in chat`}
                </Button>
                <Button
                  size="compact"
                  variant="ghost"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setExcerpt({ ...excerpt, note: "" })}
                >
                  <MessageSquarePlusIcon />
                  {gt`Ask about this`}
                </Button>
              </>
            ) : (
              <div className="flex w-72 max-w-full items-center gap-1">
                <Input
                  autoFocus
                  size="compact"
                  placeholder={gt`Question or suggested change`}
                  aria-label={gt`Question or suggested change`}
                  value={excerpt.note}
                  onChange={(event) => setExcerpt({ ...excerpt, note: event.currentTarget.value })}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    ) {
                      event.preventDefault();
                      if (excerpt.note?.trim()) quote();
                    }
                  }}
                />
                <Button
                  size="icon-xs"
                  disabled={!excerpt.note.trim()}
                  aria-label={gt`Add to chat`}
                  onClick={quote}
                >
                  <ArrowRightIcon />
                </Button>
              </div>
            )}
          </div>,
          excerpt.sheet ?? portal ?? view.document.body,
        )}
    </div>
  );
}
