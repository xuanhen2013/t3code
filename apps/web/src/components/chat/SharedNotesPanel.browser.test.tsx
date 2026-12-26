import "~/index.css";

import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type MemoryBlock,
  type ThreadMemoryChange,
  type ThreadMemorySnapshot,
} from "@t3tools/contracts/threadMemory";
import * as DateTime from "effect/DateTime";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { SharedNotesPanel } from "./SharedNotesPanel";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const createdAt = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const block = (text: string, author: string, revision: number): MemoryBlock => ({
  id: `block-${revision}`,
  text,
  author,
  createdAt,
  revision,
  ...(author === "Astra"
    ? { sourceThreadId: ThreadId.make("agent-thread"), sourceTaskId: NodeId.make("agent-task") }
    : {}),
});

function fixture(input: { blocks?: readonly MemoryBlock[]; writable?: boolean } = {}) {
  const listeners = new Set<() => void>();
  let snapshot: ThreadMemorySnapshot = {
    revision: input.blocks?.length ? Math.max(...input.blocks.map((entry) => entry.revision)) : 0,
    blocks: input.blocks ?? [],
    canUndo: false,
  };
  let previous = snapshot;
  const publish = (next: ThreadMemorySnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const update = vi.fn(async (change: ThreadMemoryChange) => {
    if (change.kind !== "append" && change.expectedRevision !== snapshot.revision) return false;
    const old = snapshot;
    const revision = snapshot.revision + 1;
    let blocks: readonly MemoryBlock[];
    if (change.kind === "append")
      blocks = [...snapshot.blocks, block(change.text, "user", revision)];
    else if (change.kind === "replace") blocks = [block(change.text, "user", revision)];
    else if (change.kind === "clear") blocks = [];
    else blocks = previous.blocks;
    previous = old;
    publish({ revision, blocks, canUndo: true });
    return true;
  });
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const getSnapshot = () => snapshot;
  function Notes() {
    const current = useSyncExternalStore(subscribe, getSnapshot);
    return (
      <SharedNotesPanel
        threadRef={threadRef}
        cwd={undefined}
        snapshot={current}
        writable={input.writable ?? true}
        update={update}
      />
    );
  }
  return {
    Notes,
    update,
    snapshot: getSnapshot,
    appendFromAgent(text: string) {
      previous = snapshot;
      const revision = snapshot.revision + 1;
      publish({
        revision,
        blocks: [...snapshot.blocks, block(text, "Astra", revision)],
        canUndo: true,
      });
    },
  };
}

it("starts an empty note, saves it with the keyboard, and undoes the change", async () => {
  const notes = fixture();
  await using screen = await render(<notes.Notes />);
  await screen.getByRole("button", { name: /start writing/i }).click();
  await screen.getByRole("textbox").fill("A durable note");
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(screen.getByText("A durable note")).toBeVisible();
  expect(notes.update.mock.calls[0]?.[0]).toMatchObject({ kind: "replace", expectedRevision: 0 });
  await screen.getByRole("button", { name: /undo/i }).click();
  await vi.waitFor(() => expect(notes.snapshot().blocks).toEqual([]));
});

it("discards on Escape and saves the next edit on blur", async () => {
  const notes = fixture({ blocks: [block("Original", "user", 1)] });
  await using screen = await render(<notes.Notes />);
  await screen.getByRole("button", { name: /^Edit$/i }).click();
  await screen.getByRole("textbox").fill("Discarded draft");
  await userEvent.keyboard("{Escape}");
  expect(notes.update).not.toHaveBeenCalled();
  await expect.element(screen.getByText("Original")).toBeVisible();
  await screen.getByRole("button", { name: /^Edit$/i }).click();
  await screen.getByRole("textbox").fill("Saved on blur");
  await userEvent.tab();
  await vi.waitFor(() => {
    expect(notes.snapshot().blocks.map((entry) => entry.text)).toEqual(["Saved on blur"]);
  });
});

it("keeps a focused draft and merges an agent append without losing either", async () => {
  const notes = fixture({ blocks: [block("Original", "user", 1)] });
  await using screen = await render(<notes.Notes />);
  await screen.getByRole("button", { name: /^Edit$/i }).click();
  const editor = screen.getByRole("textbox");
  await editor.fill("My unsaved draft");
  await act(() => notes.appendFromAgent("Agent finding"));
  expect(editor.element()).toBe(document.activeElement);
  expect((editor.element() as HTMLTextAreaElement).value).toBe("My unsaved draft");

  await screen.getByRole("button", { name: /keep my draft and append changes/i }).click();
  if (screen.container.querySelector("textarea")) {
    await screen.getByRole("textbox").click();
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  }
  await vi.waitFor(() => {
    const text = notes
      .snapshot()
      .blocks.map((entry) => entry.text)
      .join("\n");
    expect(text).toContain("My unsaved draft");
    expect(text).toContain("Agent finding");
  });
  expect(notes.update.mock.calls.at(-1)?.[0]).toMatchObject({
    kind: "replace",
    expectedRevision: 2,
  });
});

it("shows agent provenance while hiding write controls from read-only visitors", async () => {
  const notes = fixture({
    writable: false,
    blocks: [block("Agent finding\n\n- [ ] Review", "Astra", 1)],
  });
  await using screen = await render(<notes.Notes />);
  await expect.element(screen.getByText("Agent finding")).toBeVisible();
  await expect.element(screen.getByText(/@Astra/).first()).toBeVisible();
  expect(screen.getByText("Agent finding").element().textContent).toBe("Agent finding");
  expect(screen.getByRole("button", { name: /^(Edit|Undo|Start)/i }).all()).toHaveLength(0);
  await expect.element(screen.getByRole("checkbox")).toBeDisabled();
  expect(notes.update).not.toHaveBeenCalled();
});

it("checks the correct Markdown task after file-and-line links", async () => {
  const text = "See [src/index.ts:12] and [src/app.ts:9]\n\n- [ ] Review";
  const notes = fixture({ blocks: [block(text, "user", 1)] });
  await using screen = await render(<notes.Notes />);
  await screen.getByRole("checkbox").click();
  await vi.waitFor(() => {
    expect(notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "replace",
        expectedRevision: 1,
        text: "See [src/index.ts:12] and [src/app.ts:9]\n\n- [x] Review",
      }),
    );
  });
});
