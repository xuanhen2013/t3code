import { recordServerClock } from "@t3tools/client-runtime/clock";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { FeedbackRequestItem } from "@t3tools/client-runtime/feedback-request";
import { AuthSettingsWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { type ModelPreset, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopSnapShot,
  DesktopSnapShotEvent,
  DesktopSnapShotId,
} from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { createModelCapabilities } from "@t3tools/shared/model";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { matchModelPresetMentions } from "@t3tools/shared/modelPresets";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";

import { environmentSession, readEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { environmentCatalog } from "~/connection/catalog";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  coldClaudeThread,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, fakeTimers, stubGlobal } from "../../test/render";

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

const machineMentionFixture = vi.hoisted(() => ({ enabled: false }));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const offered = Atom.make(true);
  let linked: ReadonlyMap<EnvironmentId, string> | undefined;
  return {
    ...actual,
    useLinkedEnvironments: (...args: Parameters<typeof actual.useLinkedEnvironments>) =>
      machineMentionFixture.enabled
        ? (linked ??= new Map([[EnvironmentId.make("environment-macbook"), "macbook.local"]]))
        : actual.useLinkedEnvironments(...args),
    offersLinkedEnvironmentsAtom: (id: EnvironmentId) =>
      machineMentionFixture.enabled ? offered : actual.offersLinkedEnvironmentsAtom(id),
  };
});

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

const upstreamFeedbackHost = vi.hoisted(() => ({ enabled: false }));

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const upstream = (config: ServerConfig): ServerConfig =>
    upstreamFeedbackHost.enabled
      ? {
          ...config,
          environment: {
            ...config.environment,
            capabilities: { ...config.environment.capabilities, agentFeedback: true },
          },
          observability: {
            ...config.observability,
            telemetry: {
              configuredTier: "off",
              effectiveTier: "off",
              lockedBy: "environment",
              lockDetail: "DO_NOT_TRACK",
            },
          },
        }
      : config;
  const driver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.map((lease) => ({
          ...lease,
          session: {
            ...lease.session,
            initialConfig: Effect.map(lease.session.initialConfig, upstream),
            subscribeServerConfig: (input) =>
              lease.session
                .subscribeServerConfig(input)
                .pipe(
                  Stream.map((event) =>
                    event.type === "snapshot"
                      ? { ...event, config: upstream(event.config) }
                      : event,
                  ),
                ),
          },
        })),
      ),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driver) };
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
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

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
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  using _hostClock = hostClockAhead(120_000);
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
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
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
    await using _app = await openApp(`/draft/${draftId}`);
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
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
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
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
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
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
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

it("a message sends in browsers without Promise.withResolvers, such as Safari before 17.4", async () => {
  const thread = threadWithHistory("send-old-safari", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Hi?");

  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers")!;
  using _oldSafari = {
    [Symbol.dispose]: () => Object.defineProperty(Promise, "withResolvers", withResolvers),
  };
  Reflect.deleteProperty(Promise, "withResolvers");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(editor).not.toHaveTextContent("Hi?");
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer dismisses usage limits before stopping the turn", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
        },
      },
    ],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await insertText("/usage-limits");
  await userEvent.keyboard("{Enter}");
  const dismissUsage = page.getByRole("button", { name: "Dismiss usage limits" });
  await expect.element(dismissUsage).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dismissUsage).not.toBeInTheDocument();
  expect(
    dispatchedCommands().some(({ type }) => /^(thread\.stop|run\.interrupt)$/.test(type)),
  ).toBe(false);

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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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

it.each([
  { available: true, sameNamedSkill: true },
  { available: true, sameNamedSkill: false },
  { available: false, sameNamedSkill: false },
])(
  "offers /usage ahead of skills only when limits are available ($available, skill $sameNamedSkill)",
  async ({ available, sameNamedSkill }) => {
    const thread = threadWithHistory(`usage-menu-${available}-${sameNamedSkill}`, 1);
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      providers: [
        {
          ...CODEX_PROVIDER,
          slashCommands: [
            { name: "usage", description: "Provider usage command" },
            { name: "usage-limits", description: "Show limits" },
          ],
          skills: [
            ...(sameNamedSkill
              ? [{ name: "usage", path: "/skills/usage/SKILL.md", enabled: true }]
              : []),
            { name: "usage-api", path: "/skills/usage-api/SKILL.md", enabled: true },
          ],
          ...(available
            ? {
                usageLimits: {
                  checkedAt: "2026-09-03T12:00:00.000Z",
                  windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 20 }],
                  credits: { hasCredits: true, unlimited: false, balance: "53096" },
                },
              }
            : {}),
        },
      ],
    });
    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();
    await userEvent.click(editor);
    await insertText("/usage");
    const menu = page.getByRole("listbox", { name: "Commands" });
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      const ids = Array.from(menu.element().querySelectorAll("[data-composer-item-id]"), (item) =>
        item.getAttribute("data-composer-item-id"),
      );
      expect(ids[0]).toBe(available ? "slash:usage" : "provider-slash-command:codex:usage");
      expect(ids).toContain("skill:codex:usage-api");
      if (available) {
        if (sameNamedSkill) expect(ids).toContain("skill:codex:usage");
        expect(ids).not.toContain("provider-slash-command:codex:usage");
        expect(ids).toContain("provider-slash-command:codex:usage-limits");
      }
    });
    if (available) {
      const commandsBefore = [...dispatchedCommands()];
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Credit balance · 53,096")).toBeVisible();
      expect(dispatchedCommands()).toEqual(commandsBefore);
    }
  },
);

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("picks the highlighted suggestion by keyboard and pointer, and forgets the highlight when the search changes", async () => {
  const thread = threadWithHistory("file-suggestions", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const answerQuery = Promise.withResolvers<void>();
  using _search = answerRpc(WS_METHODS.projectsSearchEntries, ({ query }: { query: string }) =>
    Effect.promise(async () => {
      if (query) await answerQuery.promise;
      const paths = query ? ["c.ts", "d.ts"] : ["a.ts", "b.ts", "c.ts", "d.ts"];
      return { entries: paths.map((path) => ({ path, kind: "file" })), truncated: false };
    }),
  );
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  // Enter inserts the row the editor names, so it must be the one shown as selected.
  const expectHighlighted = (file: string) =>
    vi.waitFor(() => {
      const named = editor.element().getAttribute("aria-activedescendant");
      const selected = document.querySelectorAll(
        '[data-composer-command-drawer] [role="option"][aria-selected="true"]',
      );
      expect([...selected].map((row) => [row.id, row.textContent])).toEqual([[named, file]]);
    });

  await insertText("@");
  await expectHighlighted("a.ts");
  await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowDown}{ArrowUp}");
  await expectHighlighted("c.ts");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe("[c.ts](c.ts) "));

  await insertText("@");
  await expectHighlighted("a.ts");
  await page.getByRole("option", { name: "c.ts" }).hover();
  await expectHighlighted("c.ts");
  // The old results stay up until the new search answers.
  await insertText("t");
  await expectHighlighted("a.ts");
  await userEvent.keyboard("{Backspace}");
  await expectHighlighted("a.ts");
  await insertText("t");
  answerQuery.resolve();
  await expectHighlighted("c.ts");
  await page.getByRole("option", { name: "d.ts" }).click();
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toBe("[c.ts](c.ts) [d.ts](d.ts) "),
  );
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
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
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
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
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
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
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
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
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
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

const presetSettingsProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-03T00:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "Alpha model",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "serviceTier",
            label: "Service tier",
            type: "select",
            options: [
              { id: "standard", label: "Standard" },
              { id: "priority", label: "Priority" },
            ],
          },
        ],
      }),
    },
    {
      slug: "gpt-5.5",
      name: "Beta model",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ],
      }),
    },
  ],
  slashCommands: [],
  skills: [],
};

const savedPreset: ModelPreset = {
  id: "stable-id",
  alias: "Astra",
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ],
};

async function mountPresetSettings(
  options: {
    presets?: readonly ModelPreset[];
    lagSettingsStream?: boolean;
    readOnly?: boolean;
  } = {},
) {
  await import("~/index.css");
  await using stack = new AsyncDisposableStack();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  stack.defer(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(1400, 900);
  const environmentFixtures = stack.use(new DisposableStack());
  let settings = { ...DEFAULT_SERVER_SETTINGS, modelPresets: options.presets ?? [] };
  const partnerWrites: Array<NonNullable<ServerSettingsPatch["taskLoopDefaults"]>> = [];
  const publish = () =>
    environmentFixtures.use(
      installFakeEnvironment([], {
        providers: [presetSettingsProvider],
        settings: {
          modelPresets: settings.modelPresets,
          taskLoopDefaults: settings.taskLoopDefaults,
        },
      }),
    );
  publish();
  const writes: Array<readonly ModelPreset[]> = [];
  stack.use(
    answerRpc(WS_METHODS.serverUpdateSettings, ({ patch }: { patch: ServerSettingsPatch }) =>
      Effect.sync(() => {
        settings = applyServerSettingsPatch(settings, patch);
        if (patch.modelPresets) writes.push(settings.modelPresets);
        if (patch.taskLoopDefaults) partnerWrites.push(patch.taskLoopDefaults);
        if (!options.lagSettingsStream) publish();
        return settings;
      }),
    ),
  );
  if (options.readOnly) {
    const fetchEnvironment = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await fetchEnvironment(input, init);
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (url.pathname !== "/api/auth/session") return response;
      const permissions = AuthStandardClientScopes.filter(
        (scope) => scope !== AuthSettingsWriteScope,
      );
      return Response.json({
        ...(await response.json()),
        scopes: permissions,
        permissions,
      });
    };
    stack.defer(async () => {
      globalThis.fetch = fetchEnvironment;
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      await vi.waitFor(() =>
        expect(readEnvironmentScope(ENVIRONMENT_ID, AuthSettingsWriteScope)).toBe(true),
      );
    });
  }
  const screen = stack.use(await openApp("/settings/presets"));
  await expect.element(page.getByRole("heading", { name: "Model presets" }).first()).toBeVisible();
  if (options.readOnly) {
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
    await vi.waitFor(() =>
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthSettingsWriteScope)).toBe(false),
    );
  }
  const resources = stack.move();
  return { screen, writes, partnerWrites, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

it("ModelPresetsSettings saves independent partners, allows related models and resets deleted choices", async () => {
  const other = { ...savedPreset, id: "beta", alias: "Beta", model: "gpt-5.5" };
  const different = {
    ...savedPreset,
    id: "other",
    alias: "Other",
    model: "claude-opus-4-6",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  };
  const sameModel = { ...different, id: "mirror", alias: "Mirror", model: savedPreset.model };
  await using app = await mountPresetSettings({
    presets: [savedPreset, other, different, sameModel],
  });
  const developer = page.getByRole("combobox", { name: "Developer" });
  const reviewer = page.getByRole("combobox", { name: "Reviewer" });
  const hint = page.getByText(
    "For a second opinion, try a reviewer from a different model family.",
  );
  const sameModelHint = page.getByText(
    "The developer model helps review the plan but skips code review.",
  );
  const automatic = page.getByRole("radio", { name: /Fix automatically/ });
  const manual = page.getByRole("radio", { name: /Let me choose fixes/ });
  await expect.element(automatic).toBeChecked();
  await expect.element(developer).toHaveTextContent("Auto (current chat model)");
  await developer.click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await expect.element(developer).toHaveTextContent("@Astra");
  await expect.element(hint).not.toBeInTheDocument();
  await reviewer.click();
  await page.getByRole("option", { name: /@Beta/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(hint).toBeVisible();
  await expect.element(sameModelHint).not.toBeInTheDocument();
  await manual.click();
  await expect.element(manual).toBeChecked();
  expect(app.partnerWrites).toEqual([
    { developerPresetId: savedPreset.id },
    { reviewerPresetId: other.id, reviewerPresetIds: [other.id] },
    { reviewMode: "manual" },
  ]);
  await reviewer.click();
  await page.getByRole("option", { name: /@Other/ }).click();
  await page.getByRole("option", { name: /@Mirror/ }).click();
  await expect.element(page.getByRole("option", { name: /@Astra/ })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Move @Other up" }).click();
  await expect.element(reviewer).toHaveAttribute("title", "@Other, @Beta, @Mirror");
  expect([...reviewer.element().querySelectorAll("bdi")].map((node) => node.textContent)).toEqual([
    "@Other",
    "@Beta",
    "@Mirror",
  ]);
  await expect.element(sameModelHint).toBeVisible();
  expect(app.partnerWrites.at(-1)).toEqual({
    reviewerPresetId: different.id,
    reviewerPresetIds: [different.id, other.id, sameModel.id],
  });
  await reviewer.click();
  await page.getByRole("option", { name: /@Beta/ }).click();
  await expect.element(sameModelHint).toBeVisible();
  await page.getByRole("option", { name: /@Mirror/ }).click();
  await expect.element(sameModelHint).not.toBeInTheDocument();
  await expect.element(hint).not.toBeInTheDocument();
  await page.getByRole("option", { name: /Auto \(prefer/ }).click();
  await expect.element(hint).not.toBeInTheDocument();
  expect(app.partnerWrites.at(-1)).toEqual({ reviewerPresetId: null, reviewerPresetIds: [] });
  await page.getByRole("option", { name: /@Astra/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(sameModelHint).toBeVisible();
  await page.getByRole("button", { name: "Delete preset" }).first().click();
  await expect.element(developer).toHaveTextContent("Auto (current chat model)");
  await expect.element(reviewer).toHaveTextContent("Auto (prefer a different model family)");
  await expect.element(hint).not.toBeInTheDocument();
  await expect.element(sameModelHint).not.toBeInTheDocument();
  await expect.element(manual).toBeChecked();
});

it("creates, renames and deletes model presets without changing their stable IDs", async () => {
  await using app = await mountPresetSettings();
  await expect.element(page.getByRole("combobox", { name: "Developer" })).toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "Reviewer" })).toBeDisabled();
  await page.getByRole("button", { name: "Add preset" }).click();
  const alias = page.getByRole("textbox", { name: "Alias" });
  await alias.fill("Astra");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.writes.at(-1)).toHaveLength(1));
  const id = app.writes.at(-1)![0]!.id;
  expect(id).toBeTruthy();
  await alias.fill("Reviewer");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(app.writes.at(-1)).toEqual([expect.objectContaining({ id, alias: "Reviewer" })]),
  );

  await page.getByRole("button", { name: "Add preset" }).click();
  const secondAlias = page.getByRole("textbox", { name: "Alias" }).nth(1);
  await secondAlias.fill("reviewer");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(app.writes.at(-1)).toHaveLength(1);
  await secondAlias.fill("Coder");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.writes.at(-1)).toHaveLength(2));
  await page.getByRole("button", { name: "Delete preset" }).nth(1).click();
  await vi.waitFor(() => expect(app.writes.at(-1)).toHaveLength(1));
  expect(app.writes.at(-1)![0]).toMatchObject({ id, alias: "Reviewer" });
  await page.getByRole("button", { name: "Delete preset" }).click();
  await vi.waitFor(() => expect(app.writes.at(-1)).toEqual([]));
});

it("rejects invalid preset aliases in settings before sending a write", async () => {
  await using app = await mountPresetSettings();
  await page.getByRole("button", { name: "Add preset" }).click();
  const alias = page.getByRole("textbox", { name: "Alias" });
  for (const invalid of [
    " ",
    " Astra",
    "Astra ",
    "Astra\u00a0",
    "Astra name",
    "Astra.name",
    "Astra/path",
    "Astra\\path",
    "@Astra",
    "＠Astra",
    'Astra"name',
    "Astra:name",
    "*Astra*",
    "㍻".repeat(13),
  ]) {
    await alias.fill(invalid);
    await userEvent.keyboard("{Enter}");
    await expect.element(alias).toHaveAttribute("aria-invalid", "true");
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(app.writes).toEqual([]);
  }
  await alias.fill("安全审查");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.writes.at(-1)?.[0]?.alias).toBe("安全审查"));
});

it("preserves compatible preset options when the model changes", async () => {
  await using app = await mountPresetSettings({ presets: [savedPreset] });
  await page.getByRole("button", { name: "Model: Alpha model", exact: true }).click();
  await page.getByRole("option", { name: /Beta model/ }).click();
  await vi.waitFor(() =>
    expect(app.writes.at(-1)?.[0]).toMatchObject({
      id: savedPreset.id,
      alias: savedPreset.alias,
      model: "gpt-5.5",
      options: [{ id: "reasoningEffort", value: "high" }],
    }),
  );
});

it("does not overwrite an acknowledged preset edit when the settings stream lags", async () => {
  await using app = await mountPresetSettings({ presets: [savedPreset], lagSettingsStream: true });
  await page.getByRole("textbox", { name: "Alias" }).fill("Reviewer");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.writes).toHaveLength(1));
  expect(app.writes[0]![0]).toMatchObject({ id: savedPreset.id, alias: "Reviewer" });
  await page.getByRole("button", { name: "Model: Alpha model", exact: true }).click();
  await page.getByRole("option", { name: /Beta model/ }).click();
  await vi.waitFor(() => expect(app.writes).toHaveLength(2));
  expect(app.writes[1]![0]).toMatchObject({
    id: savedPreset.id,
    alias: "Reviewer",
    model: "gpt-5.5",
  });
});

it("keeps unavailable presets intact and hides edits without settings permission", async () => {
  const retired = { ...savedPreset, model: "retired-model" };
  {
    await using app = await mountPresetSettings({ presets: [retired] });
    await expect.element(page.getByText("Unavailable · retired-model")).toBeVisible();
    await page.getByRole("textbox", { name: "Alias" }).fill("Retired");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(app.writes.at(-1)).toEqual([{ ...retired, alias: "Retired" }]));
  }
  {
    await using app = await mountPresetSettings({ presets: [retired], readOnly: true });
    await expect.element(page.getByRole("combobox", { name: "Developer" })).toBeDisabled();
    await expect.element(page.getByRole("radio", { name: /Fix automatically/ })).toBeDisabled();
    await expect.element(page.getByText("@Astra")).toBeVisible();
    await expect.element(page.getByText("Unavailable · retired-model")).toBeVisible();
    await expect.element(page.getByText("Read only", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Alias" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add preset" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Delete preset" }))
      .not.toBeInTheDocument();
    expect(app.writes).toEqual([]);
  }
});

it("keeps file mentions and preset mentions distinct in the composer", async () => {
  await import("~/index.css");
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  // Keep the cached file search separate from the keyboard navigation fixture.
  const worktreePath = "/workspace/preset-mentions";
  const thread = { ...threadWithHistory("preset-mentions", 1), worktreePath };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const presets: readonly ModelPreset[] = [
    {
      id: "one",
      alias: "Astra",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [],
    },
    {
      id: "two",
      alias: "Sage",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.5",
      options: [],
    },
  ];
  using _environment = installFakeEnvironment([thread], {
    settings: { modelPresets: presets },
  });
  const searched: string[] = [];
  using _search = answerRpc(WS_METHODS.projectsSearchEntries, (input: { query: string }) => {
    searched.push(input.query);
    const entries = [
      { path: "README.md", kind: "file" as const },
      { path: "Astra", kind: "file" as const },
      { path: "src/index.ts", kind: "file" as const },
      { path: "package.json", kind: "file" as const },
    ];
    return Effect.succeed({
      entries: entries.filter(({ path }) => path.toLowerCase().includes(input.query.toLowerCase())),
      truncated: false,
    });
  });
  using _metadata = answerRpc(
    WS_METHODS.filesystemGetMetadata,
    (input: { paths: readonly string[] }) =>
      Effect.succeed({
        entries: input.paths.map((path) =>
          path === `${worktreePath}/Astra` ? { kind: "file" as const, byteLength: 1 } : null,
        ),
      }),
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await expect.element(editor).toBeVisible();
  const menu = () => document.querySelector<HTMLElement>('[data-composer-command-drawer="true"]');
  const options = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const clear = async () => {
    await act(() => useComposerDraftStore.getState().clearComposerContent(threadRef));
    await userEvent.click(editor);
  };

  await userEvent.click(editor);
  await userEvent.keyboard("@");
  await vi.waitFor(() => expect(searched).toContain(""));
  await vi.waitFor(() => expect(options()[0]?.textContent).toContain("README.md"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Model presets"));
  expect(menu()!.textContent!.indexOf("Files and folders")).toBeLessThan(
    menu()!.textContent!.indexOf("Model presets"),
  );

  await userEvent.keyboard("as");
  await vi.waitFor(() => expect(searched).toContain("as"));
  await vi.waitFor(() => expect(options()[0]?.textContent).toContain("@Astra"));

  await clear();
  await userEvent.keyboard("@src/");
  await vi.waitFor(() => expect(searched).toContain("src/"));
  await vi.waitFor(() => expect(options()[0]?.textContent).toContain("index.ts"));
  expect(menu()?.textContent).not.toContain("Model presets");
  expect(options().every((option) => option.dataset.composerItemId?.startsWith("path:"))).toBe(
    true,
  );

  await clear();
  await userEvent.keyboard("@package.json");
  await vi.waitFor(() => expect(searched).toContain("package.json"));
  await vi.waitFor(() =>
    expect(options().some((option) => option.textContent?.includes("package.json"))).toBe(true),
  );
  expect(menu()?.textContent).not.toContain("Model presets");

  await clear();
  await userEvent.keyboard("@as");
  await vi.waitFor(() => expect(options()[0]?.textContent).toContain("@Astra"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe("preset:Astra "));
  await vi.waitFor(() => expect(editor.element().textContent).toContain("@Astra"));

  await clear();
  await userEvent.keyboard("@Sage");
  await vi.waitFor(() => expect(searched).toContain("Sage"));
  await userEvent.keyboard(" ");
  await vi.waitFor(() =>
    expect(editor.element().querySelector('[contenteditable="false"]')?.textContent).toContain(
      "@Sage",
    ),
  );
  expect(["@Sage ", "preset:Sage "]).toContain(readComposerDraftPrompt(threadRef));
  expect(matchModelPresetMentions(readComposerDraftPrompt(threadRef) ?? "", presets)).toEqual([
    presets[1],
  ]);
  expect(editor.element().querySelector('[data-composer-mention-chip="true"]')).toBeNull();

  await clear();
  await userEvent.keyboard("@Astra");
  await vi.waitFor(() => expect(searched).toContain("Astra"));
  await userEvent.keyboard(" ");
  await vi.waitFor(() =>
    expect(editor.element().querySelector('[data-composer-mention-chip="true"]')).not.toBeNull(),
  );
  expect(readComposerDraftPrompt(threadRef)).not.toContain("preset:");
  expect(matchModelPresetMentions(readComposerDraftPrompt(threadRef) ?? "", presets)).toEqual([]);

  await clear();
  await act(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Ask @Sage ");
    editor
      .element()
      .dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  await vi.waitFor(() =>
    expect(editor.element().querySelector('[contenteditable="false"]')?.textContent).toContain(
      "@Sage",
    ),
  );
  expect(["Ask @Sage ", "Ask preset:Sage "]).toContain(readComposerDraftPrompt(threadRef));
  expect(matchModelPresetMentions(readComposerDraftPrompt(threadRef) ?? "", presets)).toEqual([
    presets[1],
  ]);
});

it("offers to save a model preset without an empty preset group", async () => {
  await import("~/index.css");
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  const history = threadWithHistory("no-preset-mentions", 1);
  const thread = {
    ...history,
    items: history.items.map((item) =>
      item.type === "user_message" ? { ...item, text: "请用 preset:旧别名 检查。" } : item,
    ),
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  machineMentionFixture.enabled = true;
  using _machine = {
    [Symbol.dispose]: () => {
      machineMentionFixture.enabled = false;
    },
  };
  using _environment = installFakeEnvironment([thread], {
    providers: [CODEX_PROVIDER, { ...CODEX_PROVIDER, instanceId: "opencode", driver: "opencode" }],
    settings: {
      modelPresets: [],
      providerInstances: { opencode: { driver: "opencode", enabled: true } },
    },
  });
  using _search = answerRpc(WS_METHODS.projectsSearchEntries, () =>
    Effect.succeed({ entries: [], truncated: false }),
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const sent = document.querySelector(".user-message-markdown");
  const sentChip = sent?.querySelector('[data-slot="context-chip"]');
  expect(sent?.textContent).toBe("请用 @旧别名 检查。");
  expect(sentChip?.textContent).toBe("@旧别名");
  expect(sentChip?.matches("button, a, [tabindex]")).toBe(false);
  expect(sentChip?.querySelector("button, a, [tabindex]")).toBeNull();
  expect(sent?.textContent).not.toContain("preset:");
  await userEvent.click(editor);
  await userEvent.keyboard("@");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-composer-command-drawer="true"]')).not.toBeNull(),
  );
  expect(
    document.querySelector('[data-composer-command-drawer="true"]')?.textContent,
  ).not.toContain("Model presets");

  const ids = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '[data-composer-command-drawer="true"] [role="option"]',
      ),
    ].map((item) => item.dataset.composerItemId);
  await userEvent.keyboard("gpt-5.4");
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe("@gpt-5.4"));
  await vi.waitFor(() => expect(ids()).toContain("model:codex:gpt-5.4"));
  expect(ids()).toContain("model:opencode:gpt-5.4");
  expect(ids()).toContain("save-preset");
  await expect.element(page.getByText(/Save a model preset/)).toBeVisible();
  expect(
    document.querySelector('[data-composer-command-drawer="true"]')?.textContent,
  ).not.toContain("Model presets");

  const enterQuery = async (query: string) => {
    await act(() => useComposerDraftStore.getState().clearComposerContent(threadRef));
    await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef) ?? "").toBe(""));
    await userEvent.click(editor);
    await userEvent.keyboard(query);
    await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(query));
  };
  await enterQuery("@opencode/gpt");
  await vi.waitFor(() => expect(ids()).toContain("model:opencode:gpt-5.4"));
  expect(ids()).toContain("save-preset");
  expect(
    document.querySelector('[data-composer-command-drawer="true"]')?.textContent,
  ).not.toContain("Model presets");

  await enterQuery("@macbook.local");
  await vi.waitFor(() => expect(ids()).toContain("environment:environment-macbook"));
});

it("ThreadSubagentsPanel keeps delegated, native, remote, historical and workflow rows in the same list", async () => {
  await import("~/index.css");
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  const parent = threadWithHistory("panel-parent", 2);
  const child = threadWithHistory("panel-child", 1);
  const now = parent.items[0]!.updatedAt;
  const delegated: OrchestrationV2Subagent = {
    id: NodeId.make("delegated"),
    threadId: parent.id,
    runId: parent.runs[1]!.id,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: child.id,
    nativeTaskRef: null,
    prompt: "Review the change",
    title: "Review task",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  const native: OrchestrationV2Subagent = {
    ...delegated,
    id: NodeId.make("native"),
    childThreadId: null,
    origin: "provider_native",
    title: "Native check",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: "task",
      strength: "strong",
    },
  };
  const subagents: OrchestrationV2Subagent[] = [
    delegated,
    native,
    {
      ...native,
      id: NodeId.make("older"),
      nativeTaskRef: null,
      title: "Earlier check",
      runId: parent.runs[0]!.id,
      status: "completed",
      completedAt: now,
    },
    {
      ...delegated,
      id: NodeId.make("remote"),
      title: "Remote check",
      childThreadId: null,
      remoteChild: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("remote"),
        label: "Other machine",
      },
    },
    {
      ...native,
      id: NodeId.make("workflow"),
      nativeTaskRef: null,
      title: "Release checks",
      status: "completed",
      completedAt: now,
      workflow: {
        name: "Release checks",
        phases: [],
        agents: [{ index: 0, label: "Verify build", state: "completed" }],
      },
    },
  ];
  using _environment = installFakeEnvironment(
    [
      { ...parent, subagents },
      {
        ...child,
        title: "Local check",
        delegatedTaskOf: parent.id,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval"),
          kind: "command",
          createdAt: now,
        },
      },
    ],
    { acceptCommands: true, providers: [CODEX_PROVIDER, CLAUDE_PROVIDER] },
  );
  using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ subagents }),
  );
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  await using app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /^Agents\b/ }).click();
  const list = page.getByTestId("thread-subagents-panel").getByRole("list", { name: "Subagents" });
  for (const text of [
    "Local check",
    "Needs approval",
    "Earlier check",
    "Remote check",
    "Native check",
    "Release checks",
  ]) {
    await expect.element(list.getByText(text, { exact: true })).toBeVisible();
  }
  await list.getByRole("button", { name: "Expand Release checks" }).click();
  await expect.element(list.getByText("Verify build")).toBeVisible();
  await list.getByText("Native check", { exact: true }).hover();
  await list.getByRole("button", { name: "Stop subagent Native check" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "subagent.stop",
        threadId: parent.id,
        subagentId: native.id,
      }),
    ),
  );
  await list.getByText("Local check", { exact: true }).hover();
  await list.getByRole("button", { name: "Open in main view" }).click();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${child.id}`),
  );
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a quote a fork inherited from a side chat opens on the reply in the fork", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-quoted", 1);
  const history = threadWithHistory("side-quoted", 2);
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: history.id,
    messageId: MessageId.make("side-quoted-assistant-0"),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: " for side-quoted.",
  });
  const sideChat = {
    ...history,
    sideChatOf: parent.id,
    items: history.items.map((item) =>
      item.id === "side-quoted-user-1" && item.type === "user_message"
        ? { ...item, text: `${quote} Explain this part` }
        : item,
    ),
  };
  const fork = { ...threadWithHistory("fork-quoted", 0), items: sideChat.items };
  using _environment = installFakeEnvironment([parent, sideChat, fork]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${fork.id}`);

  await userEvent.click(page.getByRole("link", { name: "Go to quoted response: Answer 0" }));

  await vi.waitFor(() => expect(app.router.state.location.hash).toContain("assistant-citation="));
  expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${fork.id}`);
  await vi.waitFor(() =>
    expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
      "Answer 0 for side-quoted.",
    ),
  );
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

it("the context meter drops Claude's limit when Codex is picked, before any message is sent", async () => {
  const thread = coldClaudeThread("thread-context-meter");
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  // This checks popover dismissal; a wider canvas shows the details inline by default.
  await page.viewport(1024, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      threadDetailsItems: { context: true },
    }),
  );
  const toggleDetails = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggleDetails.click();
  const claudeContext = page.getByText("250k / 1m", { exact: true });
  await expect.element(claudeContext).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  // Using the picker dismissed the details popover.
  await userEvent.keyboard("{Escape}");
  await expect.element(toggleDetails).toHaveAttribute("aria-pressed", "false");
  await toggleDetails.click();
  await expect.element(page.getByText("Local checkout", { exact: true })).toBeVisible();
  await expect.element(claudeContext).not.toBeInTheDocument();
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = {
    ...history,
    runs: [run],
    pendingBackgroundTasks: [
      {
        kind: "monitor" as const,
        taskId: "pull-request-watch:github.com/example/repo#1",
        description: "Watching pull request #1",
      },
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByText(/Watching pull request #1/)).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  const search = page.getByPlaceholder("Search models...");
  const beforeFocus = document.activeElement;
  await userEvent.hover(trigger);
  await expect.element(search).toBeInTheDocument();
  await expect.element(search).not.toBeVisible();
  expect(isModelPickerOpen()).toBe(false);
  expect(document.activeElement).toBe(beforeFocus);
  const preparedInput = search.element();
  await commands.pointerDown();
  try {
    await expect.element(search).toBeVisible();
    expect(search.element()).toBe(preparedInput);
    // In a short window the menu can open under the mouse before release.
    await page.getByRole("option").first().hover({ force: true });
  } finally {
    await commands.pointerUp();
  }
  await expect.element(search).toHaveFocus();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

it("does not send feedback to a host without the no-telemetry lock", async () => {
  upstreamFeedbackHost.enabled = true;
  using _host = {
    [Symbol.dispose]: () => {
      upstreamFeedbackHost.enabled = false;
    },
  };
  const history = threadWithHistory("upstream-feedback", 1);
  const now = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const feedback: FeedbackRequestItem = {
    id: TurnItemId.make("feedback-1"),
    threadId: history.id,
    runId: history.runs[0]!.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "feedback_request",
    feedbackStatus: "pending",
    preview: {
      kind: "bug",
      subject: "Sample report",
      expected: "Expected behavior",
      actual: "Actual behavior",
      workaround: "",
      trace: null,
    },
    conversationTrace: {
      turns: 1,
      textTurns: 1,
      truncated: false,
      entries: [{ turn: 1, type: "user", text: "Private conversation" }],
    },
  };
  using _environment = installFakeEnvironment([
    { ...history, items: [...history.items, feedback] },
  ]);
  const answers: unknown[] = [];
  using _answer = answerRpc(WS_METHODS.agentFeedbackAnswerRequest, (input: unknown) =>
    Effect.sync(() => void answers.push(input)),
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${history.id}`);

  await expect.element(page.getByText("Sample report")).toBeVisible();
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))).toMatchObject({
      environment: { capabilities: { agentFeedback: true } },
      observability: {
        telemetry: { effectiveTier: "off", lockedBy: "environment", lockDetail: "DO_NOT_TRACK" },
      },
    }),
  );
  const save = page.getByRole("button", { name: "Save", exact: true });
  const decline = page.getByRole("button", { name: "Decline", exact: true });
  await expect.element(save).toBeDisabled();
  await expect.element(decline).toBeEnabled();
  await expect
    .element(page.getByText("This host does not support local-only feedback."))
    .toBeVisible();
  await expect.element(page.getByText("Include the conversation")).not.toBeInTheDocument();
  expect(save.element()).toBeInstanceOf(HTMLButtonElement);
  (save.element() as HTMLButtonElement).click();
  expect(answers).toEqual([]);

  await userEvent.click(decline);
  await vi.waitFor(() =>
    expect(answers).toEqual([
      {
        threadId: history.id,
        turnItemId: feedback.id,
        answer: "decline",
        includeConversation: false,
      },
    ]),
  );
});

it("offers Cite after a touch long press and follows selection handle changes", async () => {
  await page.viewport(1100, 780);
  const thread = threadWithHistory("touch-selection", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = page.getByText("Answer 0 for touch-selection.");
  await expect.element(answer).toBeVisible();
  const reply = answer.element();
  const selection = window.getSelection()!;
  const touch = { pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true };
  reply.dispatchEvent(new PointerEvent("pointerdown", touch));
  selection.setBaseAndExtent(reply.firstChild!, 0, reply.firstChild!, 6);
  const menu = new PointerEvent("contextmenu", touch);
  reply.dispatchEvent(menu);
  reply.dispatchEvent(new PointerEvent("pointercancel", touch));
  // Android Chrome shows its Copy bar only when the page leaves this event alone.
  expect(menu.defaultPrevented).toBe(false);
  const cite = page.getByRole("button", { name: "Cite selection in composer" });
  await expect.element(cite).toBeVisible();

  // Chromium moves the selection handles without delivering mouseup.
  const changed = new Promise<void>((resolve) => {
    document.addEventListener("selectionchange", () => resolve(), { once: true });
  });
  selection.extend(reply.firstChild!, 12);
  await changed;
  // Android Chrome sends another contextmenu when the handle is let go.
  reply.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true }));
  await expect.element(cite).toBeVisible();
  await userEvent.click(cite);
  await expect.element(page.getByLabelText("Comment on selected text")).toHaveFocus();
  await expect.element(page.getByText("Answer 0 for", { exact: true })).toBeVisible();
});

it("the Cite shortcut quotes HTML preview text when the last input in the chat was a click", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("cite-preview", 1);
  const reply = thread.items[1]!;
  const html =
    injectHtmlRenderBootstrap(`<!doctype html><html><body style="margin:0;font:20px sans-serif"><span>Revenue</span><script>
    parent.postMessage({ loaded: true }, "*");
    addEventListener("message", ({ data }) => {
      if (data.params?.shortcuts?.some(({ key }) => key === "u")) parent.postMessage({ canCite: true }, "*");
    });
  </script></body></html>`);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({
      // The open comment swallows the query the app adds to the URL.
      relativeUrl: `data:text/html,${encodeURIComponent(`${html}${HTML_RENDER_SELECTION_SCRIPT}<!--`)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: [
          thread.items[0]!,
          {
            id: TurnItemId.make("cite-preview-render"),
            threadId: thread.id,
            runId: reply.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: reply.startedAt,
            completedAt: reply.completedAt,
            updatedAt: reply.updatedAt,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__html_render",
            input: { title: "Chart", height: 200 },
            output: {
              structuredContent: {
                htmlRender: { attachmentId: "cite-preview.html", title: "Chart", height: 200 },
              },
              content: [],
            },
          },
          { ...reply, ordinal: 2 },
        ],
      },
    ],
    {
      keybindings: [
        ...DEFAULT_RESOLVED_KEYBINDINGS,
        {
          command: "chat.citeSelection",
          shortcut: {
            key: "u",
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            modKey: false,
          },
        },
      ],
    },
  );
  let loaded = false;
  let canCite = false;
  const listener = new AbortController();
  using _listener = { [Symbol.dispose]: () => listener.abort() };
  window.addEventListener(
    "message",
    ({ data }) => {
      loaded ||= data?.loaded === true;
      canCite ||= data?.canCite === true;
    },
    { signal: listener.signal },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const chart = page.getByTitle("Chart");
  await expect.element(chart).toBeInTheDocument();
  // The frame loads lazily, once it is on screen.
  chart.element().scrollIntoView();
  await vi.waitFor(() => expect(loaded).toBe(true));
  await userEvent.click(page.getByText("ran the tests"));
  await userEvent.dblClick(chart, { position: { x: 20, y: 10 } });
  await expect
    .element(page.getByRole("button", { name: "Cite selection in composer" }))
    .toBeVisible();
  await vi.waitFor(() => expect(canCite).toBe(true));

  const windowFocused = new Promise((resolve) =>
    window.addEventListener("focus", resolve, { once: true }),
  );
  const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
  {
    using _timers = fakeTimers();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await windowFocused;
    // ChatView refocuses the composer two frames after window focus.
    await act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
  }

  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Revenue");
  // regression: #67468
  await expect.element(page.getByPlaceholder("Add an optional comment...")).toBeVisible();
});

it("keeps an unused side chat with an unsent draft when closing its tab", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-draft", 1);
  const sideChat = { ...threadWithHistory("side-draft", 0), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  const pane = page.getByTestId("side-thread-pane");
  await userEvent.click(pane.getByTestId("composer-editor"));
  await insertText("unfinished notes");
  await vi.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe("unfinished notes"));
  await userEvent.click(page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }));
  await expect.element(pane).not.toBeInTheDocument();
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}t{/Shift}{/ControlOrMeta}");
  // regression: #69750
  await expect.element(pane.getByTestId("composer-editor")).toHaveTextContent("unfinished notes");

  await userEvent.click(pane.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(readComposerDraftPrompt(sideChatRef)).toBe(""));
  await userEvent.click(page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.delete"),
  );
});

it("attaches a desktop SnapShot to the chat in use, beside or over the main one", async () => {
  await page.viewport(1400, 900);
  using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
  const parent = threadWithHistory("parent-snapshot", 1);
  const sideChat = { ...threadWithHistory("side-snapshot", 0), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();

  let pending: DesktopSnapShot[] = [];
  let reading: Promise<void> | undefined;
  let receive: ((event: DesktopSnapShotEvent) => void) | undefined;
  const acknowledgeSnapShot = vi.fn(async (_id: string) => {
    pending = [];
  });
  using _bridge = stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    onWindowFullscreenStateChange: () => () => {},
    onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
      receive = listener;
      return () => {};
    },
    listPendingSnapShots: async () => pending,
    readSnapShot: async () => {
      await reading;
      return pending[0];
    },
    acknowledgeSnapShot,
    dismissSnapShotAnimation: async () => undefined,
  });
  await act(() =>
    updateClientSettings({
      snapShotEnabled: true,
      snapShotAnimations: false,
      snapShotPlaySound: false,
    }),
  );
  await vi.waitFor(() => expect(receive).toBeDefined());
  const startSnapShot = async (name: string, id: string) => {
    await act(async () => receive?.({ type: "requested", id }));
    pending = [
      {
        id: id as DesktopSnapShotId,
        name,
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
        mimeType: "image/png",
        sizeBytes: 68,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-09-01T00:00:00.000Z",
          appName: "Editor",
          windowTitle: name,
        },
      },
    ];
    await act(async () => receive?.({ type: "ready", id }));
  };
  const takeSnapShot = async (name: string, id: string) => {
    await startSnapShot(name, id);
    await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(id));
  };
  const imageNames = (threadRef: typeof parentRef) =>
    useComposerDraftStore
      .getState()
      .getComposerDraft(threadRef)
      ?.images.map(({ name }) => name) ?? [];

  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  const mainEditor = page.getByTestId("composer-editor").first();

  // Closing the tab of an unused side chat deletes it, unless a SnapShot is on its way there.
  const read = Promise.withResolvers<void>();
  reading = read.promise;
  await userEvent.click(sideEditor);
  await startSnapShot("closed.png", "12345678-1234-1234-1234-123456789ad0");
  await userEvent.click(page.getByRole("button", { name: `Close ${sideChat.title}`, exact: true }));
  await expect.element(sideEditor).not.toBeInTheDocument();
  read.resolve();
  await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledOnce());
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.delete");
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));

  await userEvent.click(sideEditor);
  await takeSnapShot("side.png", "12345678-1234-1234-1234-123456789ad1");
  await expect.element(sideEditor).toHaveFocus();

  await userEvent.click(mainEditor);
  await takeSnapShot("main.png", "12345678-1234-1234-1234-123456789ad2");
  await expect.element(mainEditor).toHaveFocus();

  await userEvent.click(page.getByRole("button", { name: "Maximize panel" }));
  await takeSnapShot("maximized.png", "12345678-1234-1234-1234-123456789ad3");
  await expect.element(sideEditor).toHaveFocus();

  expect(imageNames(sideChatRef)).toEqual(["closed.png", "side.png", "maximized.png"]);
  expect(imageNames(parentRef)).toEqual(["main.png"]);
});
