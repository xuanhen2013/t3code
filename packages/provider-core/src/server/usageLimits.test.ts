import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("publishes a credits-only update and clear without losing windows", () => {
    const initial = {
      ...published,
      credits: { hasCredits: true, unlimited: false, balance: "10" },
    };
    const later = "2026-09-03T12:00:05.000Z";
    const updated = applyUsageLimitsUpdate({
      previous: initial,
      checkedAt: later,
      update: { windows: [], credits: { hasCredits: true, unlimited: false, balance: "9.50" } },
    });
    expect(updated).toMatchObject({
      checkedAt: later,
      windows: initial.windows,
      credits: { hasCredits: true, unlimited: false, balance: "9.50" },
    });
    const windowOnly = applyUsageLimitsUpdate({
      previous: updated,
      checkedAt: later,
      update: { windows: [{ ...session, usedPercent: 45 }] },
    });
    expect(windowOnly?.credits).toEqual(updated?.credits);
    expect(windowOnly?.windows[0]?.usedPercent).toBe(45);
    expect(
      applyUsageLimitsUpdate({
        previous: updated,
        checkedAt: later,
        update: { windows: [], credits: { hasCredits: true, unlimited: false, balance: "9.50" } },
      }),
    ).toBe(updated);
    const cleared = applyUsageLimitsUpdate({
      previous: updated,
      checkedAt: "2026-09-03T12:00:06.000Z",
      update: { windows: [], credits: null },
    });
    expect(cleared?.windows).toEqual(initial.windows);
    expect(cleared?.credits).toBeUndefined();
    expect(
      applyUsageLimitsUpdate({ previous: cleared, checkedAt: later, update: { windows: [] } }),
    ).toBe(cleared);
  });

  it("updates the individual amounts without a percentage change", () => {
    const individual = {
      id: "individual",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 25,
      used: "25",
      limit: "100",
    } as const;
    const previous = { checkedAt, windows: [individual] };
    const next = applyUsageLimitsUpdate({
      previous,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...individual, used: "25.50" }] },
    });
    expect(next).not.toBe(previous);
    expect(next?.windows[0]).toMatchObject({ usedPercent: 25, used: "25.50", limit: "100" });
  });

  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it.each([
    [
      { hasCredits: true, unlimited: false, balance: "9" },
      { hasCredits: true, unlimited: false, balance: "9" },
    ],
    [null, undefined],
  ])(
    "keeps a newer streamed credit change (%s) when an older probe completes",
    (credits, expected) => {
      const base = {
        ...published,
        credits: { hasCredits: true, unlimited: false, balance: "10" },
      };
      const live = applyUsageLimitsUpdate({
        previous: base,
        checkedAt: "2026-09-03T12:00:05.000Z",
        update: { windows: [], credits },
      });
      const olderProbe = {
        ...base,
        checkedAt: "2026-09-03T12:00:03.000Z",
        credits: { hasCredits: true, unlimited: false, balance: "11" },
      };
      const resolved = resolveUsageLimitsAfterProbe({ published: live, probed: olderProbe });
      expect(resolved?.credits).toEqual(expected);
      expect(Object.hasOwn(resolved!, "credits")).toBe(expected !== undefined);
      expect(resolved?.windows).toEqual(olderProbe.windows);
    },
  );

  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });
    expect(
      Object.hasOwn(resolveUsageLimitsAfterProbe({ published: live, probed })!, "credits"),
    ).toBe(false);

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it.each(["2026-09-03T12:00:00Z", "2026-09-03T14:00:00+02:00"])(
    "compares actual instants when a stream and a probe use different ISO offsets (base %s)",
    (baseTime) => {
      const base = {
        checkedAt: baseTime,
        windows: [session, weekly],
        credits: { hasCredits: true, unlimited: false, balance: "10" },
      };
      const live = applyUsageLimitsUpdate({
        previous: base,
        checkedAt: "2026-09-03T07:00:05-05:00",
        update: {
          windows: [{ ...session, usedPercent: 95 }],
          credits: { hasCredits: true, unlimited: false, balance: "9" },
        },
      });
      const probed = {
        ...base,
        checkedAt: "2026-09-03T12:00:03Z",
        windows: [
          { ...session, usedPercent: 10 },
          { ...weekly, usedPercent: 62 },
        ],
        credits: { hasCredits: true, unlimited: false, balance: "11" },
      };
      const resolved = resolveUsageLimitsAfterProbe({ published: live, probed });
      expect(resolved?.windows).toEqual([
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 62 },
      ]);
      expect(resolved?.credits?.balance).toBe("9");
    },
  );

  it("keeps the last good windows or a bare unsupported through a failed probe", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
    expect(resolveUsageLimitsAfterProbe({ published: unsupported, probed: failed })).toBe(
      unsupported,
    );
    const signIn = {
      ...unsupported,
      unavailable: { ...unsupported.unavailable, message: "Sign in" },
    };
    expect(resolveUsageLimitsAfterProbe({ published: signIn, probed: failed })).toBe(failed);
  });
});
