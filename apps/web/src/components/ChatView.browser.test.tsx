import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  AuthStandardClientScopes,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  sessionGrantsScope,
  WorkbenchRpcError,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
  type WorkbenchFrame,
  type WorkbenchGetResult,
  type WorkbenchSubscribeInput,
  type WorkbenchResolveActionInput,
  type WorkbenchStartWaveInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import appCss from "~/index.css?inline";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import {
  DraftId,
  partializeComposerDraftStoreState,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { environmentSession } from "~/state/session";
import { getRouter } from "~/router";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  answerRpc,
  answerVcsStatus,
  dispatchedCommands,
  installFakeEnvironment,
  projectionOf,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";
import {
  workbenchArenaAttempts,
  workbenchArenaState,
  workbenchBuildAttempts,
  workbenchBuildState,
  workbenchSnapshot,
  workbenchTime,
  workbenchWave,
} from "../../test/workbenchFixtures";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

function installAppStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function runningSliceAttempts() {
  return workbenchBuildAttempts()
    .filter((attempt) => attempt.stage === "slice")
    .map((attempt) => {
      if (attempt.slotId !== "slice-ui") return attempt;
      const { completedAt: _completedAt, ...running } = attempt;
      return { ...running, status: "running" as const };
    });
}

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

function answerWorkbenchSubscriptions(
  snapshot: WorkbenchGetResult | null,
  subscriptions: WorkbenchSubscribeInput[],
): Disposable {
  return answerRpc(WS_METHODS.workbenchSubscribe, (input: WorkbenchSubscribeInput) => {
    subscriptions.push(input);
    const frame: WorkbenchFrame = input.threadId
      ? { type: "snapshot", state: snapshot! }
      : {
          type: "index",
          seq: 1,
          entries: snapshot
            ? [
                {
                  threadId: snapshot.threadId,
                  hasSpec: snapshot.spec !== null,
                  activeWaveCount: snapshot.waves.length,
                  pendingActionCount: snapshot.actions.length,
                  updatedAt: workbenchTime,
                },
              ]
            : [],
        };
    return input.threadId && !snapshot
      ? Stream.never
      : Stream.concat(Stream.make(frame), Stream.never);
  });
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("keeps ordinary chat free of Spec reads, creation, and an automatic panel", async () => {
  const thread = threadWithHistory("workbench-empty", 1);
  using _environment = installFakeEnvironment([thread], {
    workbenchProtocolVersion: 1,
    acceptCommands: true,
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
  const calls: string[] = [];
  using _get = answerRpc(WS_METHODS.workbenchGet, () => {
    calls.push("get");
    return Effect.never;
  });
  using _patch = answerRpc(WS_METHODS.workbenchPatchSpec, () => {
    calls.push("patch");
    return Effect.never;
  });
  using _start = answerRpc(WS_METHODS.workbenchStartWave, () => {
    calls.push("start");
    return Effect.never;
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Inspect /build.sh before changing it");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "Inspect /build.sh before changing it",
      }),
    ),
  );
  expect(subscriptions.filter((input) => input.threadId)).toEqual([]);
  expect(calls).toEqual([]);
  const panel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(ENVIRONMENT_ID, thread.id),
  );
  expect(panel.isOpen).toBe(false);
  expect(panel.surfaces.some((surface) => surface.kind === "spec")).toBe(false);
});

it.each(["council", "build", "arena"] as const)(
  "sends a normal chat message while a %s wave is running",
  async (kind) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1400, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const thread = threadWithHistory("workbench-running-" + kind, 1);
    using _environment = installFakeEnvironment([thread], {
      workbenchProtocolVersion: 1,
      acceptCommands: true,
    });
    const base = workbenchSnapshot(thread.id);
    const {
      audit: _audit,
      candidateId: _candidateId,
      ...building
    } = workbenchBuildState({
      candidates: [],
      gate: { command: { executable: "npm", args: ["test"] }, status: "pending" },
      fixRound: 0,
    });
    const arena = workbenchArenaState();
    const arenaParticipants = arena.participants.slice(0, 2).map((participant, index) => {
      if (index === 0) return participant;
      const { candidateId: _candidateId, ...pending } = participant;
      return { ...pending, gate: { ...pending.gate, status: "pending" as const } };
    });
    const arenaAttempts = workbenchArenaAttempts()
      .slice(0, 2)
      .map((attempt, index) => {
        if (index === 0) return attempt;
        const { completedAt: _completedAt, candidateId: _candidateId, ...running } = attempt;
        return { ...running, status: "running" as const };
      });
    const wave =
      kind === "build"
        ? workbenchWave(thread.id, { kind, build: building })
        : kind === "arena"
          ? {
              ...workbenchWave(thread.id, { kind }),
              arena: {
                ...arena,
                participants: arenaParticipants,
                candidates: arena.candidates.slice(0, 1),
              },
            }
          : workbenchWave(thread.id, { kind });
    const laterBuild = workbenchWave(thread.id, {
      id: "later-build",
      kind: "build",
      intent: "A different build",
      build: building,
    });
    const snapshot = workbenchSnapshot(thread.id, {
      spec: { ...base.spec!, projectId: PROJECT_ID },
      waves: kind === "arena" ? [wave, laterBuild] : [wave],
      attempts: kind === "build" ? runningSliceAttempts() : kind === "arena" ? arenaAttempts : [],
    });
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
    const waveCommands: string[] = [];
    using _control = answerRpc(WS_METHODS.workbenchControl, () => {
      waveCommands.push("control");
      return Effect.never;
    });
    using _start = answerRpc(WS_METHODS.workbenchStartWave, () => {
      waveCommands.push("start");
      return Effect.never;
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() =>
      expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
    );
    if (kind === "build" || kind === "arena") {
      const line = await vi.waitFor(() => {
        const found = Array.from(
          document.querySelectorAll<HTMLElement>("[data-thread-now-line]"),
        ).find((element) => new RegExp(kind, "i").test(element.textContent ?? ""));
        expect(found).toBeDefined();
        expect(found?.textContent).toMatch(/1\s*\/\s*2|1 of 2/i);
        return found!;
      });
      await page
        .elementLocator(line)
        .getByRole("button", { name: /view|inspect|open/i })
        .click();
      await expect.element(page.getByText("Ship the feature safely")).toBeVisible();
      if (kind === "arena") {
        const panel = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        );
        expect(panel.selectedSpecSession).toBe(wave.id);
        await expect.element(page.getByRole("region", { name: "Arena" })).toBeVisible();
      }
    }
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("Keep the chat moving");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: "Keep the chat moving" }),
      ),
    );
    expect(waveCommands).toEqual([]);
  },
);

it("opens a slice worker in the side pane and returns to its Spec", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("build-worker-parent", 1);
  const worker = { ...threadWithHistory("thread-slice-api", 1), workbenchWorkerOf: thread.id };
  using _environment = installFakeEnvironment([thread, worker], { workbenchProtocolVersion: 1 });
  const base = workbenchSnapshot(thread.id);
  const snapshot = workbenchSnapshot(thread.id, {
    spec: { ...base.spec!, projectId: PROJECT_ID },
    waves: [workbenchWave(thread.id, { kind: "build", build: workbenchBuildState() })],
    attempts: workbenchBuildAttempts(),
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() =>
    expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
  );
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page
    .getByRole("button", { name: /Implement API/i })
    .first()
    .click();
  await page
    .getByRole("complementary", { name: /slice details/i })
    .getByRole("button", { name: /open child thread/i })
    .click();
  const side = page.getByTestId("side-thread-pane");
  await expect.element(side).toBeVisible();
  await expect.element(side.getByText(`Answer 0 for ${worker.id}.`)).toBeVisible();
  await side.getByRole("button", { name: /living spec/i }).click();
  await expect.element(page.getByText("Ship the feature safely")).toBeVisible();
  expect(
    selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      scopeThreadRef(ENVIRONMENT_ID, thread.id),
    ).activeSurfaceId,
  ).toBe("spec");
});

it.each(["council", "build", "arena"] as const)(
  "opens the Spec sheet on a phone with a %s wave",
  async (kind) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(390, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    using _styles = kind === "arena" ? installAppStyles() : null;
    const thread = threadWithHistory("workbench-phone-" + kind, 1);
    using _environment = installFakeEnvironment([thread], { workbenchProtocolVersion: 1 });
    const base = workbenchSnapshot(thread.id);
    const build = workbenchBuildState();
    const ready = {
      ...build,
      gate: { ...build.gate, status: "passed" as const, exitCode: 0 },
      audit: { ...build.audit!, blocking: 0 },
    };
    const arena = workbenchArenaState();
    const snapshot = workbenchSnapshot(thread.id, {
      spec: { ...base.spec!, projectId: PROJECT_ID },
      waves: [
        workbenchWave(
          thread.id,
          kind === "build"
            ? { kind, build: ready, status: "waiting", waitReasons: ["approval"] }
            : kind === "arena"
              ? {
                  kind,
                  arena,
                  status: "waiting",
                  waitReasons: ["user_decision"],
                }
              : { kind },
        ),
      ],
      attempts:
        kind === "build"
          ? workbenchBuildAttempts()
          : kind === "arena"
            ? workbenchArenaAttempts()
            : [],
      actions:
        kind === "build"
          ? [
              {
                actionId: "phone-publish",
                kind: "publish_checkout",
                waveId: "wave-1",
                digest: "f".repeat(64),
              },
            ]
          : kind === "arena"
            ? arena.candidates.map((candidate, index) => ({
                actionId: `phone-choose-${index + 1}`,
                kind: "choose_candidate" as const,
                candidateId: candidate.id,
                waveId: "wave-1",
                digest: ["d", "e", "f"][index]!.repeat(64),
              }))
            : [],
    });
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() =>
      expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
    );
    if (kind === "build" || kind === "arena") {
      const line = await vi.waitFor(() => {
        const found = Array.from(
          document.querySelectorAll<HTMLElement>("[data-thread-now-line]"),
        ).find((element) => new RegExp(kind, "i").test(element.textContent ?? ""));
        expect(found).toBeDefined();
        return found!;
      });
      if (kind === "build") {
        expect(line.textContent).toMatch(/ready to merge/i);
        expect(line.textContent).toMatch(/\+14/);
        expect(line.textContent).toMatch(/[-−]3/);
      }
      const action = page.elementLocator(line).getByRole("button", {
        name: kind === "build" ? /view and merge/i : /view|open|comparison/i,
      });
      await expect.element(action).toBeVisible();
      const bounds = action.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(390);
    }
    expect(page.getByRole("dialog").query()).toBeNull();
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen).toBe(
      false,
    );
    if (kind === "build") await page.getByRole("button", { name: /view and merge/i }).click();
    else if (kind === "arena") {
      const line = Array.from(
        document.querySelectorAll<HTMLElement>("[data-thread-now-line]"),
      ).find((element) => /arena/i.test(element.textContent ?? ""))!;
      await page
        .elementLocator(line)
        .getByRole("button", { name: /view|open|comparison/i })
        .click();
    } else await page.getByRole("button", { name: /(?:living )?spec/i }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    if (kind === "arena") {
      const choose = page
        .getByRole("dialog")
        .getByRole("button", { name: "Choose and merge" })
        .first();
      await expect.element(choose).toBeVisible();
      const bounds = choose.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(390);
    } else await expect.element(page.getByText("Ship the feature safely")).toBeVisible();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
    ).toBe("spec");
  },
);

it("keeps editor focus and the active Diff when a Spec arrives", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("workbench-focus", 1);
  using _environment = installFakeEnvironment([thread], { workbenchProtocolVersion: 1 });
  const base = workbenchSnapshot(thread.id);
  const snapshot = workbenchSnapshot(thread.id, { spec: { ...base.spec!, projectId: PROJECT_ID } });
  let showSpec = (_frame: WorkbenchFrame) => {};
  const next = new Promise<WorkbenchFrame>((resolve) => {
    showSpec = resolve;
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerRpc(
    WS_METHODS.workbenchSubscribe,
    (input: WorkbenchSubscribeInput) => {
      subscriptions.push(input);
      if (input.threadId)
        return Stream.concat(
          Stream.make({ type: "snapshot", state: snapshot } satisfies WorkbenchFrame),
          Stream.never,
        );
      return Stream.concat(
        Stream.make({ type: "index", seq: 1, entries: [] } satisfies WorkbenchFrame),
        Stream.concat(Stream.fromEffect(Effect.promise(() => next)), Stream.never),
      );
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await act(() => useRightPanelStore.getState().open(ref, "diff"));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await expect.element(editor).toHaveFocus();
  showSpec({
    type: "index_delta",
    seq: 2,
    entry: {
      threadId: thread.id,
      hasSpec: true,
      activeWaveCount: 0,
      pendingActionCount: 0,
      updatedAt: workbenchTime,
    },
  });
  await vi.waitFor(() => {
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panel.activeSurfaceId).toBe("diff");
    expect(panel.surfaces.map((surface) => surface.id)).toEqual(["spec", "diff"]);
  });
  await expect.element(editor).toHaveFocus();
});

it.each(["council", "probe", "spec"] as const)(
  "promotes a project draft to an idle thread for /%s without sending a provider message",
  async (command) => {
    using _environment = installFakeEnvironment([], {
      workbenchProtocolVersion: 1,
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      acceptCommands: true,
    });
    const draftId = DraftId.make("draft-workbench-" + command);
    const threadId = ThreadId.make("thread-workbench-" + command);
    const ref = scopeThreadRef(ENVIRONMENT_ID, threadId);
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
    const starts: WorkbenchStartWaveInput[] = [];
    using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
      expect(useComposerDraftStore.getState().getPromotedDraftRedirect(draftId)).toEqual(ref);
      starts.push(input);
      return Effect.succeed({ seq: 1, specRevision: 1 });
    });
    using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const editor = page.getByTestId("composer-editor");
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
    await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
    await userEvent.click(editor);
    if (command === "probe") {
      await insertText("/probe Inspect this project");
      await userEvent.keyboard("{Enter}");
    } else {
      await insertText("/" + command);
      await page.getByRole("option", { name: new RegExp("/" + command) }).click();
      if (command === "council") {
        await expect.element(page.getByRole("combobox", { name: "Challenge model" })).toBeVisible();
        await userEvent.click(editor);
        await insertText("Inspect this project");
        await userEvent.keyboard("{Enter}");
      }
    }
    await vi.waitFor(() =>
      expect(useComposerDraftStore.getState().getPromotedDraftRedirect(draftId)).toEqual(ref),
    );
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threadId}`),
    );
    const creates = dispatchedCommands().filter((c) => c.type === "thread.create");
    expect(creates).toMatchObject([{ threadId, projectId: PROJECT_ID }]);
    expect(creates[0]).not.toHaveProperty("initialMessage");
    if (command === "spec") {
      await expect
        .element(page.getByRole("button", { name: "Living Spec", exact: true }).first())
        .toBeVisible();
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen,
      ).toBe(true);
      expect(starts).toEqual([]);
    } else {
      await vi.waitFor(() =>
        expect(starts).toMatchObject([{ threadId, kind: command, intent: "Inspect this project" }]),
      );
      await vi.waitFor(() => expect(readComposerDraftPrompt(ref)).toBe(""));
      await expect
        .element(page.getByRole("combobox", { name: "Challenge model" }))
        .not.toBeInTheDocument();
    }
    expect(dispatchedCommands().filter((c) => c.type === "message.dispatch")).toEqual([]);
    expect(launch.calls).toEqual([]);
  },
);

it("prepares /build on a project draft and starts it only after confirmation", async () => {
  using _environment = installFakeEnvironment([], {
    workbenchProtocolVersion: 1,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  const draftId = DraftId.make("draft-workbench-build");
  const threadId = ThreadId.make("thread-workbench-build");
  const ref = scopeThreadRef(ENVIRONMENT_ID, threadId);
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    starts.push(input);
    return Effect.succeed({ seq: 1, specRevision: 1 });
  });
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/build Ship the login flow");
  await userEvent.keyboard("{Enter}");

  const start = page.getByRole("button", { name: /start.*build|start.*↵|start now|run build/i });
  await expect.element(start).toBeVisible();
  expect(starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).toContain("Ship the login flow");
  await userEvent.click(editor);
  await insertText("Can we review this?");
  await expect.element(editor).toHaveTextContent("Can we review this?");
  await expect.element(editor).toHaveFocus();
  await start.click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(starts[0]).toMatchObject({
    threadId,
    requestId: expect.any(String),
    kind: "build",
    intent: "Ship the login flow",
    overrides: {
      slices: [{ title: expect.any(String), task: "Ship the login flow", dependsOn: [] }],
      gate: { executable: expect.any(String), args: expect.any(Array) },
    },
  });
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getPromotedDraftRedirect(draftId)).toEqual(ref),
  );
  await vi.waitFor(() => expect(readComposerDraftPrompt(ref)).toBe("Can we review this?"));
  expect(dispatchedCommands().filter((command) => command.type === "thread.create")).toMatchObject([
    { threadId, projectId: PROJECT_ID },
  ]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  expect(launch.calls).toEqual([]);
});

it("prepares an Arena on a project draft and preserves new chat input when it starts", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  using _styles = installAppStyles();
  using _environment = installFakeEnvironment([], {
    workbenchProtocolVersion: 1,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
    workspaceRoot: "/workspace/arena-dirty",
  });
  const localStatus = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  };
  using statusUpdates = answerVcsStatus({ _tag: "snapshot", local: localStatus, remote: null });
  const draftId = DraftId.make("draft-workbench-arena");
  const threadId = ThreadId.make("thread-workbench-arena");
  const ref = scopeThreadRef(ENVIRONMENT_ID, threadId);
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    expect(useComposerDraftStore.getState().getPromotedDraftRedirect(draftId)).toEqual(ref);
    starts.push(input);
    return Effect.succeed({ seq: 1, specRevision: 1 });
  });
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/arena Ship the login flow");
  await userEvent.keyboard("{Enter}");

  const start = page.getByRole("button", { name: "Start Arena" });
  await expect.element(start).toBeVisible();
  expect(starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).toContain("Ship the login flow");

  await page.getByRole("button", { name: "Add third model" }).click();
  await expect.element(page.getByRole("button", { name: "Remove third model" })).toBeVisible();
  await page.getByRole("button", { name: "Remove third model" }).click();
  await expect.element(page.getByRole("button", { name: "Add third model" })).toBeVisible();
  await page.getByRole("button", { name: "Add third model" }).click();
  await page.viewport(390, 844);
  await expect.element(start).toBeVisible();
  const startBounds = start.element().getBoundingClientRect();
  expect(startBounds.left).toBeGreaterThanOrEqual(0);
  expect(startBounds.right).toBeLessThanOrEqual(390);
  for (const [index, model] of ["gpt-5.4", "gpt-5.5", "claude-opus-4-6"].entries()) {
    await page.getByRole("combobox", { name: `Model ${index + 1}` }).click();
    await page.getByRole("option", { name: new RegExp(model.replaceAll(".", "\\.")) }).click();
  }
  await page.viewport(1400, 900);
  const includeDirty = page.getByRole("checkbox", { name: "Include uncommitted changes" });
  await expect.element(includeDirty).not.toBeInTheDocument();
  statusUpdates.update({
    _tag: "localUpdated",
    local: {
      ...localStatus,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [],
        filesOmitted: true,
        fileCount: 1,
        insertions: 1,
        deletions: 0,
      },
    },
  });
  await expect.element(includeDirty).toBeVisible();
  await includeDirty.click();
  await userEvent.click(editor);
  await insertText("Can we review this?");
  await expect.element(editor).toHaveTextContent("Can we review this?");
  await start.click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(starts[0]).toMatchObject({
    threadId,
    requestId: expect.any(String),
    kind: "arena",
    intent: "Ship the login flow",
    overrides: {
      includeDirty: true,
      participants: [
        { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.4" },
        { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" },
        { instanceId: CLAUDE_PROVIDER.instanceId, model: "claude-opus-4-6" },
      ],
    },
  });
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getPromotedDraftRedirect(draftId)).toEqual(ref),
  );
  await vi.waitFor(() => expect(readComposerDraftPrompt(ref)).toBe("Can we review this?"));
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threadId}`),
  );
  await expect.element(page.getByRole("button", { name: "Start Arena" })).not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getComposerDraft(ref)?.waveDraft?.arena).toBeUndefined();
  expect(dispatchedCommands().filter((command) => command.type === "thread.create")).toMatchObject([
    { threadId, projectId: PROJECT_ID },
  ]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  expect(launch.calls).toEqual([]);
});

it("still launches a native multi-model draft as separate worktree threads", async () => {
  using _environment = installFakeEnvironment([], {
    workbenchProtocolVersion: 1,
    capabilities: { requiredWorktreeBootstrap: true },
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 1,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launches.push(input);
      const launched = threadWithHistory(input.threadId!, 0, input.modelSelection);
      return Effect.succeed({
        threadId: input.threadId!,
        projection: projectionOf(launched),
        resumed: false,
      });
    },
  );
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    starts.push(input);
    return Effect.succeed({ seq: 1, specRevision: 1 });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-native-multimodel-after-arena");
  const threadId = ThreadId.make("thread-native-multimodel-after-arena");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  store.setDraftThreadContext(draftId, { branch: "main", envMode: "worktree" });
  const selectionAtom = draftFanoutSelectionsAtom(
    scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId)),
  );
  appAtomRegistry.set(selectionAtom, [
    { instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId), model: "gpt-5.4" },
    { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId), model: "claude-opus-4-6" },
  ]);
  using _selection = { [Symbol.dispose]: () => appAtomRegistry.set(selectionAtom, null) };
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Compare two ordinary answers");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launches).toHaveLength(2));
  expect(launches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        modelSelection: expect.objectContaining({
          instanceId: CODEX_PROVIDER.instanceId,
          model: "gpt-5.4",
        }),
        initialMessage: expect.objectContaining({ text: "Compare two ordinary answers" }),
        workspaceStrategy: expect.objectContaining({ type: "worktree", baseRef: "main" }),
      }),
      expect.objectContaining({
        modelSelection: expect.objectContaining({
          instanceId: CLAUDE_PROVIDER.instanceId,
          model: "claude-opus-4-6",
        }),
        initialMessage: expect.objectContaining({ text: "Compare two ordinary answers" }),
        workspaceStrategy: expect.objectContaining({ type: "worktree", baseRef: "main" }),
      }),
    ]),
  );
  expect(new Set(launches.map((input) => input.threadId)).size).toBe(2);
  expect(starts).toEqual([]);
  await expect.element(page.getByText("Started 2 threads in background")).toBeVisible();
});

it("requires confirmation of an agent-proposed build before accepting its capability request", async () => {
  const thread = threadWithHistory("proposed-build", 1);
  using _environment = installFakeEnvironment([thread], {
    workbenchProtocolVersion: 1,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  const base = workbenchSnapshot(thread.id);
  const {
    audit: _audit,
    candidateId: _candidateId,
    ...build
  } = workbenchBuildState({
    candidates: [],
    gate: { command: { executable: "npm", args: ["test"] }, status: "pending" },
    fixRound: 0,
  });
  const wave = workbenchWave(thread.id, {
    kind: "build",
    status: "waiting",
    waitReasons: ["approval"],
    build,
  });
  const action = {
    actionId: "proposed-build-approval",
    waveId: wave.id,
    kind: "request_capability" as const,
    digest: "e".repeat(64),
  };
  const snapshot = workbenchSnapshot(thread.id, {
    spec: { ...base.spec!, projectId: PROJECT_ID },
    waves: [wave],
    actions: [action],
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
  const resolutions: WorkbenchResolveActionInput[] = [];
  using _resolve = answerRpc(
    WS_METHODS.workbenchResolveAction,
    (input: WorkbenchResolveActionInput) => {
      resolutions.push(input);
      return Effect.succeed({ seq: 2, specRevision: 2 });
    },
  );
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    starts.push(input);
    return Effect.succeed({ seq: 2, specRevision: 2 });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() =>
    expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
  );
  const confirm = page.getByRole("button", {
    name: /start.*build|start.*↵|start now|run build/i,
  });
  await expect.element(confirm).toBeVisible();
  expect(resolutions).toEqual([]);
  expect(starts).toEqual([]);
  await confirm.click();
  await vi.waitFor(() => expect(resolutions).toHaveLength(1));
  expect(resolutions[0]).toMatchObject({
    threadId: thread.id,
    requestId: expect.any(String),
    ...action,
    decision: "accept",
  });
  expect(starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});

it.each([
  { decision: "accept", revokeRead: false },
  { decision: "accept", revokeRead: true },
  { decision: "reject", revokeRead: false },
] as const)(
  "$decision an agent-proposed Arena only after an explicit decision (revoke read: $revokeRead)",
  async ({ decision, revokeRead }) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1400, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    using _styles = installAppStyles();
    const thread = threadWithHistory(`proposed-arena-${decision}-${revokeRead}`, 1);
    const options = {
      workbenchProtocolVersion: 1,
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      acceptCommands: true,
      scopes: [...AuthStandardClientScopes],
      workspaceRoot: `/workspace/proposed-arena-${decision}-${revokeRead}`,
    };
    using _environment = installFakeEnvironment([thread], options);
    using _status = answerVcsStatus({
      _tag: "snapshot",
      local: {
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: true,
        refName: "main",
        hasWorkingTreeChanges: true,
        workingTree: { files: [], filesOmitted: true, fileCount: 1, insertions: 1, deletions: 0 },
      },
      remote: null,
    });
    const base = workbenchSnapshot(thread.id);
    const arena = workbenchArenaState();
    const wave = workbenchWave(thread.id, {
      kind: "arena",
      intent: "Harden authentication",
      status: "waiting",
      waitReasons: ["approval"],
      arena: {
        ...arena,
        candidates: [],
        participants: arena.participants.slice(0, 2).map((participant, index) => {
          const { candidateId: _candidateId, ...pending } = participant;
          return {
            ...pending,
            model:
              index === 0
                ? {
                    instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
                    model: "gpt-5.4",
                  }
                : {
                    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
                    model: "claude-opus-4-6",
                  },
            gate: { ...pending.gate, status: "pending" as const },
          };
        }),
      },
    });
    const action = {
      actionId: "proposed-arena-approval",
      waveId: wave.id,
      kind: "request_capability" as const,
      digest: "f".repeat(64),
    };
    const snapshot = workbenchSnapshot(thread.id, {
      spec: { ...base.spec!, projectId: PROJECT_ID },
      waves: [wave],
      actions: [action],
    });
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
    const resolutions: WorkbenchResolveActionInput[] = [];
    using _resolve = answerRpc(
      WS_METHODS.workbenchResolveAction,
      (input: WorkbenchResolveActionInput) => {
        resolutions.push(input);
        return Effect.succeed({ seq: 2, specRevision: 2 });
      },
    );
    const starts: WorkbenchStartWaveInput[] = [];
    using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
      starts.push(input);
      return Effect.succeed({ seq: 2, specRevision: 2 });
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() =>
      expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
    );
    const start = page.getByRole("button", { name: "Start Arena" });
    await expect.element(start).toBeVisible();
    expect(resolutions).toEqual([]);
    expect(starts).toEqual([]);

    if (decision === "accept") {
      await page.getByRole("combobox", { name: "Model 1" }).click();
      await page.getByRole("option", { name: /gpt-5\.5/i }).click();
      const includeDirty = page.getByRole("checkbox", { name: "Include uncommitted changes" });
      await expect.element(includeDirty).toBeVisible();
      await includeDirty.click();

      if (revokeRead) {
        options.scopes = options.scopes.filter((scope) => scope !== AuthFilesystemReadScope);
        const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
        appAtomRegistry.refresh(session);
        await vi.waitFor(() => {
          const result = appAtomRegistry.get(session);
          expect(result._tag).toBe("Success");
          if (result._tag === "Success")
            expect(sessionGrantsScope(result.value, AuthFilesystemReadScope)).toBe(false);
        });
        await expect.element(includeDirty).not.toBeInTheDocument();
      }
      await start.click();
    } else {
      const controls = page.elementLocator(start.element().parentElement!);
      await controls.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    await vi.waitFor(() => expect(resolutions).toHaveLength(1));
    expect(resolutions[0]).toMatchObject({
      threadId: thread.id,
      requestId: expect.any(String),
      ...action,
      decision,
      ...(decision === "accept"
        ? {
            arena: {
              participants: [
                { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.5" },
                { instanceId: CLAUDE_PROVIDER.instanceId, model: "claude-opus-4-6" },
              ],
              includeDirty: !revokeRead,
            },
          }
        : {}),
    });
    if (decision === "reject") expect(resolutions[0]).not.toHaveProperty("arena");
    expect(starts).toEqual([]);
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );

    if (revokeRead) {
      options.scopes = [...AuthStandardClientScopes];
      const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
      appAtomRegistry.refresh(session);
      await vi.waitFor(() => {
        const result = appAtomRegistry.get(session);
        expect(result._tag).toBe("Success");
        if (result._tag === "Success")
          expect(sessionGrantsScope(result.value, AuthFilesystemReadScope)).toBe(true);
      });
    }
  },
);

it.each(["Spec button", "empty /build", "Spec Arena"])(
  "prepares work from Spec slices via %s",
  async (entry) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1400, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const thread = threadWithHistory(`spec-build-${entry.replaceAll(/\W+/g, "-")}`, 1);
    using _environment = installFakeEnvironment([thread], {
      workbenchProtocolVersion: 1,
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      acceptCommands: true,
    });
    const base = workbenchSnapshot(thread.id);
    const snapshot = workbenchSnapshot(thread.id, {
      spec: {
        ...base.spec!,
        projectId: PROJECT_ID,
        blocks: [
          ...base.spec!.blocks,
          {
            kind: "slice",
            blockId: "slice-api",
            blockVersion: 1,
            lockedByHuman: false,
            order: 1,
            createdAt: workbenchTime,
            updatedAt: workbenchTime,
            content: {
              title: "Implement API",
              task: "Build the API",
              dependsOn: [],
              allowedPaths: ["apps/server/**"],
            },
          },
          {
            kind: "slice",
            blockId: "slice-ui",
            blockVersion: 1,
            lockedByHuman: false,
            order: 2,
            createdAt: workbenchTime,
            updatedAt: workbenchTime,
            content: { title: "Build interface", task: "Use the API", dependsOn: ["slice-api"] },
          },
        ],
      },
    });
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(snapshot, subscriptions);
    const starts: WorkbenchStartWaveInput[] = [];
    using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
      starts.push(input);
      return Effect.succeed({ seq: 2, specRevision: 2 });
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() =>
      expect(subscriptions.some((input) => input.threadId === thread.id)).toBe(true),
    );
    if (entry === "Spec button" || entry === "Spec Arena") {
      await page
        .getByRole("button", { name: /(?:living )?spec/i })
        .first()
        .click();
      if (entry === "Spec Arena") {
        const slice = page.getByText("Implement API", { exact: true }).element().closest(".group");
        expect(slice).not.toBeNull();
        await page
          .elementLocator(slice!)
          .getByRole("button", { name: "Arena", exact: true })
          .click();
      } else {
        await page.getByRole("button", { name: /build.*2|build.*parallel|build slices/i }).click();
      }
    } else {
      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      await insertText("/build ");
      await userEvent.keyboard("{Enter}");
    }
    const start = page.getByRole("button", {
      name: entry === "Spec Arena" ? "Start Arena" : /start.*build|start.*↵|start now|run build/i,
    });
    await expect.element(start).toBeVisible();
    expect(starts).toEqual([]);
    await start.click();
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    if (entry === "Spec Arena") {
      expect(starts[0]).toMatchObject({
        threadId: thread.id,
        kind: "arena",
        intent: "Build the API",
        target: { kind: "block", blockId: "slice-api" },
        overrides: { includeDirty: false, participants: expect.any(Array) },
      });
      expect(starts[0]?.overrides?.participants).toHaveLength(2);
    } else {
      expect(starts[0]).toMatchObject({
        threadId: thread.id,
        kind: "build",
        intent: "Feature plan",
        target: { kind: "spec" },
        overrides: {
          slices: [
            {
              id: "slice-api",
              title: "Implement API",
              task: "Build the API",
              dependsOn: [],
              allowedPaths: ["apps/server/**"],
            },
            {
              id: "slice-ui",
              title: "Build interface",
              task: "Use the API",
              dependsOn: ["slice-api"],
            },
          ],
          gate: { executable: expect.any(String), args: expect.any(Array) },
        },
      });
    }
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );
  },
);

it.each(["council", "probe", "build", "arena", "spec", "saved choice"])(
  "intercepts %s when the server lacks workbench support",
  async (command) => {
    const thread = threadWithHistory("unavailable-" + command.replaceAll(" ", "-"), 1);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    const saved = command === "saved choice";
    if (saved)
      useComposerDraftStore
        .getState()
        .setWaveDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id), { kind: "council" });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    const text = (saved ? "" : "/" + command + " ") + "Inspect this project";
    await insertText(text);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(/This command needs a project/).first()).toBeVisible();
    if (saved) {
      const choice = page.getByRole("combobox", { name: "Challenge model" });
      await expect.element(choice).toBeDisabled();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await expect.element(choice).not.toBeInTheDocument();
    }
    await expect.element(editor).toHaveTextContent(text);
    expect(dispatchedCommands().filter((c) => c.type === "message.dispatch")).toEqual([]);
  },
);

it.each(["codex", "pi"])(
  "pairs a manual /council challenge with a read-only lead on %s threads",
  async (driver) => {
    const buildOnly = { instanceId: ProviderInstanceId.make("pi"), model: "build-model" };
    const thread = threadWithHistory(
      "council-composer-" + driver,
      1,
      driver === "pi" ? buildOnly : undefined,
    );
    const challenge = { instanceId: "antigravity_ios", model: "gemini-4-carbon" };
    using _environment = installFakeEnvironment([thread], {
      workbenchProtocolVersion: 1,
      settings: {
        providerInstances: {
          pi: { driver: "pi", enabled: true },
          antigravity_ios: { driver: "antigravity", enabled: true },
        },
      },
      providers: [
        CODEX_PROVIDER,
        ...[buildOnly, challenge].map(({ instanceId, model }) => ({
          ...CODEX_PROVIDER,
          instanceId,
          driver: instanceId === "pi" ? "pi" : "antigravity",
          models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        })),
      ],
      acceptCommands: true,
    });
    const subscriptions: WorkbenchSubscribeInput[] = [];
    using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
    const starts: WorkbenchStartWaveInput[] = [];
    using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
      starts.push(input);
      return Effect.succeed({ seq: 1, specRevision: 1 });
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("/");
    for (const [command, icon] of [
      ["council", "landmark"],
      ["probe", "scan-search"],
      ["spec", "clipboard-list"],
    ] as const) {
      const option = page.getByRole("option", { name: new RegExp(`/${command}`) });
      await expect.element(option).toBeVisible();
      expect(option.element().querySelector(`svg.lucide-${icon}`)).not.toBeNull();
    }
    await expect.element(page.getByRole("option", { name: /\/build/ })).toBeVisible();
    await page.getByRole("option", { name: /\/council/ }).click();
    const choice = page.getByRole("combobox", { name: "Challenge model" });
    await expect.element(choice).toBeVisible();
    await expect.element(editor).toHaveTextContent("");
    await choice.click();
    await expect.element(page.getByRole("option", { name: /gemini-4-carbon/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /build-model/ })).not.toBeInTheDocument();
    await page.getByRole("option", { name: /gemini-4-carbon/ }).click();
    await userEvent.click(editor);
    await insertText("Review this design");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toMatchObject({
      threadId: thread.id,
      requestId: expect.any(String),
      kind: "council",
      intent: "Review this design",
      overrides: {
        participants: [{ instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.4" }, challenge],
      },
    });
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );
    await expect.element(choice).not.toBeInTheDocument();
  },
);

it("allows a build-only model for execution but not for the independent audit", async () => {
  const buildOnly = { instanceId: ProviderInstanceId.make("pi"), model: "build-model" };
  const thread = threadWithHistory("build-model-choice", 1);
  using _environment = installFakeEnvironment([thread], {
    workbenchProtocolVersion: 1,
    settings: { providerInstances: { pi: { driver: "pi", enabled: true } } },
    providers: [
      CODEX_PROVIDER,
      CLAUDE_PROVIDER,
      {
        ...CODEX_PROVIDER,
        instanceId: buildOnly.instanceId,
        driver: "pi",
        models: [
          { slug: buildOnly.model, name: buildOnly.model, isCustom: false, capabilities: null },
        ],
      },
    ],
    acceptCommands: true,
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    starts.push(input);
    return Effect.succeed({ seq: 1, specRevision: 1 });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/build");
  await page.getByRole("option", { name: /\/build/ }).click();
  const execution = page.getByRole("combobox", { name: "Execution model" });
  await execution.click();
  await page.getByRole("option", { name: /build-model/ }).click();
  await userEvent.click(editor);
  await insertText("Implement the login flow");
  await userEvent.keyboard("{Enter}");

  const audit = page.getByRole("combobox", { name: "Audit model" });
  await audit.click();
  await expect.element(page.getByRole("option", { name: /build-model/ })).not.toBeInTheDocument();
  await page.getByRole("option", { name: /claude-opus-4-6/ }).click();
  await page.getByRole("button", { name: "Start build" }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(starts[0]?.overrides).toMatchObject({
    participants: [buildOnly],
    challenge: { instanceId: CLAUDE_PROVIDER.instanceId, model: "claude-opus-4-6" },
  });
});

it("keeps a Council draft and its model override when starting the wave fails", async () => {
  const thread = threadWithHistory("council-retry", 1);
  using _environment = installFakeEnvironment([thread], {
    workbenchProtocolVersion: 1,
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  const subscriptions: WorkbenchSubscribeInput[] = [];
  using _subscriptions = answerWorkbenchSubscriptions(null, subscriptions);
  const starts: WorkbenchStartWaveInput[] = [];
  using _start = answerRpc(WS_METHODS.workbenchStartWave, (input: WorkbenchStartWaveInput) => {
    starts.push(input);
    return starts.length === 1
      ? Effect.fail(new WorkbenchRpcError({ code: "unavailable", message: "Council unavailable" }))
      : Effect.succeed({ seq: 1, specRevision: 1 });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(subscriptions.some((input) => !input.threadId)).toBe(true));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/council");
  await page.getByRole("option", { name: /\/council/ }).click();
  const choice = page.getByRole("combobox", { name: "Challenge model" });
  await choice.click();
  await page.getByRole("option", { name: /claude-opus-4-6/ }).click();
  await userEvent.click(editor);
  await insertText("Keep this review request");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Council unavailable")).toBeVisible();
  await expect.element(editor).toHaveTextContent("Keep this review request");
  await expect.element(choice).toHaveTextContent("claude-opus-4-6");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[1]).toMatchObject({
    kind: "council",
    intent: "Keep this review request",
    overrides: {
      participants: [
        { instanceId: CODEX_PROVIDER.instanceId, model: "gpt-5.4" },
        { instanceId: CLAUDE_PROVIDER.instanceId, model: "claude-opus-4-6" },
      ],
    },
  });
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  await expect.element(choice).not.toBeInTheDocument();
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("a sent message keeps its prompt in the saved draft until its file finishes uploading", async () => {
  const thread = threadWithHistory("thread-56383", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  const files = new DataTransfer();
  files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByText("build.log").first()).toBeVisible();

  await userEvent.click(editor);
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending…").first()).toBeVisible();

  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  expect(readComposerDraftPrompt(threadRef)).toBe("");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${beta.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});
