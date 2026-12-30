import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { type ServerProvider } from "@t3tools/contracts/server";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";

import "~/index.css";

import { render } from "../../../test/render";
import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { LimitWindows } from "./UsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

it("localizes the credit balance and the individual usage tooltip", async () => {
  await using screen = await render(
    <LimitWindows
      driver={ProviderDriverKind.make("codex")}
      windows={[
        {
          id: "individual",
          kind: "monthly",
          label: "Monthly",
          usedPercent: 25,
          used: "25.00",
          limit: "100.00",
        },
      ]}
      credits={{ hasCredits: true, unlimited: false, balance: "53096.0039175000" }}
      now={Date.parse(checkedAt)}
    />,
    { locale: "zh" },
  );
  await expect.element(screen.getByText("点数余额 – 53,096")).toBeVisible();
  await screen.getByRole("img", { name: /已用点数 – 25 \/ 100/ }).hover();
  await expect.element(page.getByText("已用点数 – 25 / 100")).toBeVisible();
});

it("shows and clears credit-only balances in the regular usage display and /usage banner", async () => {
  const credits = { hasCredits: true, unlimited: false, balance: "123.4500" };
  const driver = ProviderDriverKind.make("codex");
  await using screen = await render(
    <LimitWindows driver={driver} windows={[]} credits={credits} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText(/123\.45/)).toBeVisible();

  await screen.rerender(
    <LimitWindows
      driver={driver}
      windows={[]}
      credits={{ hasCredits: true, unlimited: true }}
      now={Date.parse(checkedAt)}
    />,
  );
  await expect.element(screen.getByText(/Unlimited/)).toBeVisible();
  await screen.rerender(
    <LimitWindows
      driver={driver}
      windows={[]}
      credits={{ hasCredits: false, unlimited: false, balance: "10" }}
      now={Date.parse(checkedAt)}
    />,
  );
  await expect.element(screen.getByText("Credit balance – 10")).toBeVisible();
  await screen.rerender(<LimitWindows driver={driver} windows={[]} now={Date.parse(checkedAt)} />);
  await expect.element(screen.getByText(/Credit balance|Credits/)).not.toBeInTheDocument();

  const report = {
    createdAt: checkedAt,
    accounts: [
      {
        id: "codex",
        driver,
        label: "Codex",
        instanceId: ProviderInstanceId.make("codex"),
        limits: { checkedAt, windows: [], credits },
      },
    ],
    notices: [],
  };
  const banner = usageLimitsBannerItem("usage", report, EnvironmentId.make("desk"), () => {});
  await screen.rerender(<>{banner.children}</>);
  await expect.element(screen.getByText(/123\.45/)).toBeVisible();
  await expect.element(screen.getByText("No limits reported.")).not.toBeInTheDocument();
});

it("shows credit-only native and hub accounts in pooled usage", async () => {
  const native = {
    ...managedChatGpt("codex", "Native"),
    auth: { status: "authenticated" as const },
    usageLimits: {
      checkedAt,
      windows: [],
      credits: { hasCredits: true, unlimited: false, balance: "53096.0039175000" },
    },
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [native],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("hub"),
              kind: "cliproxy" as const,
              label: "Hub",
              checkedAt,
              accounts: [
                {
                  id: "hub-account",
                  driver: ProviderDriverKind.make("codex"),
                  usageLimits: {
                    checkedAt,
                    windows: [],
                    credits: { hasCredits: true, unlimited: true },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText(/53,096/)).toBeVisible();
  await expect.element(screen.getByText(/Unlimited/)).toBeVisible();
});

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated", subscriptionSharing: true },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
          externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByRole("button", { name: /Work: 80% left/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Personal: 40% left/ })).toBeVisible();
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

it("keeps the same Antigravity model's quota attached to each account", async () => {
  const account = (
    instanceId: string,
    displayName: string,
    usedPercent: number,
    resetsAt: string,
  ): ServerProvider => ({
    ...claude(instanceId, usedPercent, resetsAt),
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    models: [
      { slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt,
          windowDurationMins: 5 * 60,
        },
      ],
    },
  });
  const providers = [
    account("antigravity_work", "Antigravity Work", 20, "2026-01-01T02:00:00.000Z"),
    account("antigravity_personal", "Antigravity Personal", 80, "2026-01-01T04:00:00.000Z"),
  ];
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("50%", { exact: true })).toBeVisible();
  const work = screen.getByRole("button", { name: /Antigravity Work: 80% left/ });
  const personal = screen.getByRole("button", { name: /Antigravity Personal: 20% left/ });
  await expect.element(work).toBeVisible();
  await expect.element(personal).toBeVisible();

  const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
  await work.hover();
  await expect.poll(() => panel()?.textContent).toContain("Antigravity Work");
  expect(panel()?.textContent).toContain("80%");
  expect(panel()?.textContent).toContain("in 2h");
  expect(panel()?.textContent).not.toContain("Antigravity Personal");

  await personal.hover();
  await expect.poll(() => panel()?.textContent).toContain("Antigravity Personal");
  expect(panel()?.textContent).toContain("20%");
  expect(panel()?.textContent).toContain("in 4h");
  expect(panel()?.textContent).not.toContain("Antigravity Work");
});
