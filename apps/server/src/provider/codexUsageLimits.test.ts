import * as DateTime from "effect/DateTime";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  codexMessageResetAt,
  codexRateLimitsToLimits,
  codexRateLimitsToUpdate,
  mergeCodexRateLimits,
} from "./codexUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";

describe("codexRateLimitsToLimits", () => {
  it("keeps a seat-based workspace with a zero credit cap usable while its plan windows have room", () => {
    const usageLimits = codexRateLimitsToLimits({
      checkedAt,
      snapshot: {
        limitId: "codex",
        planType: "team",
        rateLimitReachedType: null,
        primary: { usedPercent: 0, resetsAt: 1_784_000_000, windowDurationMins: 300 },
        secondary: { usedPercent: 14, resetsAt: 1_784_500_000, windowDurationMins: 10080 },
        individualLimit: { remainingPercent: 0, resetsAt: 1_796_083_200 },
      },
    });
    expect(
      exhaustedUsageWindow(
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt,
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits,
        },
        Date.parse(checkedAt),
        "gpt-6.1-sol",
      ),
    ).toBeUndefined();
  });

  it("maps primary and secondary onto the session and weekly windows", () => {
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: {
          planType: "plus",
          primary: { usedPercent: 12, resetsAt: 1_784_000_000, windowDurationMins: 300 },
          secondary: { usedPercent: 47, resetsAt: 1_784_500_000, windowDurationMins: 10080 },
        },
      }),
    ).toEqual({
      checkedAt,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 47,
          windowDurationMins: 10080,
          resetsAt: "2026-07-19T22:26:40.000Z",
        },
      ],
    });
  });

  it("selects the main Codex allowance and leaves Spark out", () => {
    const spark = {
      limitId: "codex_bengalfox",
      individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
      primary: { usedPercent: 0, windowDurationMins: 300 },
      secondary: { usedPercent: 90, windowDurationMins: 10080 },
    };
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: spark,
        rateLimitsByLimitId: {
          codex_bengalfox: spark,
          codex: { secondary: { usedPercent: 42, windowDurationMins: 10080 } },
        },
      }).windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });

  it("uses the main allowance's credits, falling back to the snapshot when they are absent", () => {
    const snapshot = {
      limitId: "codex",
      credits: { hasCredits: true, unlimited: false, balance: " 123.4500 " },
      individualLimit: {
        remainingPercent: 75,
        resetsAt: 1_787_000_000,
        used: "25.00",
        limit: "100.00",
      },
    };
    const main = {
      credits: { hasCredits: true, unlimited: false, balance: " 53096.0039175000 " },
      individualLimit: snapshot.individualLimit,
    };
    const preferred = codexRateLimitsToLimits({
      checkedAt,
      snapshot,
      rateLimitsByLimitId: { codex: main },
    });
    expect(preferred.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      balance: "53096.0039175000",
    });
    expect(preferred.windows).toContainEqual({
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: 25,
      resetsAt: "2026-08-17T20:53:20.000Z",
      used: "25.00",
      limit: "100.00",
    });
    for (const credits of [undefined, null]) {
      expect(
        codexRateLimitsToLimits({
          checkedAt,
          snapshot,
          rateLimitsByLimitId: { codex: { ...main, credits } },
        }).credits,
      ).toEqual({ hasCredits: true, unlimited: false, balance: "123.4500" });
    }
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot: { credits: { hasCredits: true, unlimited: false, balance: "  " } },
      }).credits,
    ).toEqual({ hasCredits: true, unlimited: false });
  });

  it("does not use model-specific credits as the main Codex balance", () => {
    const snapshot = {
      limitId: "codex_bengalfox",
      credits: { hasCredits: true, unlimited: true, balance: "999" },
    };
    expect(codexRateLimitsToLimits({ checkedAt, snapshot }).credits).toBeUndefined();
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot,
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 20 } } },
      }).credits,
    ).toBeUndefined();
    expect(
      codexRateLimitsToLimits({
        checkedAt,
        snapshot,
        rateLimitsByLimitId: {
          codex: { credits: { hasCredits: true, unlimited: false, balance: "10" } },
        },
      }).credits,
    ).toEqual({ hasCredits: true, unlimited: false, balance: "10" });
  });
});

describe("codexRateLimitsToUpdate", () => {
  it("emits credits-only changes and authoritative clears, but not repeated or model-specific credits", () => {
    const primary = { usedPercent: 19, windowDurationMins: 300 };
    const previous = { primary, credits: { hasCredits: true, unlimited: false, balance: "10" } };
    const changed = { primary, credits: { hasCredits: true, unlimited: false, balance: " 9.50 " } };
    expect(codexRateLimitsToUpdate(changed, previous)).toEqual({
      windows: [],
      credits: { hasCredits: true, unlimited: false, balance: "9.50" },
    });
    expect(codexRateLimitsToUpdate({ credits: null }, previous)).toBeUndefined();
    expect(codexRateLimitsToUpdate({}, previous)).toBeUndefined();
    expect(codexRateLimitsToUpdate({ credits: null }, previous, { authoritative: true })).toEqual({
      windows: [],
      credits: null,
    });
    expect(
      codexRateLimitsToUpdate({ credits: null }, { credits: null }, { authoritative: true }),
    ).toBeUndefined();
    expect(
      codexRateLimitsToUpdate(
        { primary: { ...primary, usedPercent: 20 }, credits: null },
        previous,
      ),
    ).toEqual({
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          windowDurationMins: 300,
        },
      ],
    });
    expect(codexRateLimitsToUpdate(previous, { ...previous, credits: null })).toEqual({
      windows: [],
      credits: previous.credits,
    });
    expect(codexRateLimitsToUpdate(previous, previous)).toBeUndefined();
    expect(
      codexRateLimitsToUpdate(
        { credits: { hasCredits: false, unlimited: false, balance: "10" } },
        previous,
      ),
    ).toEqual({ windows: [], credits: { hasCredits: false, unlimited: false, balance: "10" } });
    expect(
      codexRateLimitsToUpdate(
        { credits: { hasCredits: true, unlimited: true, balance: "10" } },
        previous,
      ),
    ).toEqual({ windows: [], credits: { hasCredits: true, unlimited: true, balance: "10" } });
    expect(
      codexRateLimitsToUpdate({ ...changed, limitId: "codex_bengalfox" }, previous),
    ).toBeUndefined();
  });

  it("reports individual amounts that change even when the percentage does not", () => {
    const previous = {
      individualLimit: { remainingPercent: 75, resetsAt: 1_787_000_000, used: "25", limit: "100" },
    };
    expect(
      codexRateLimitsToUpdate(
        { individualLimit: { ...previous.individualLimit, used: "25.50" } },
        previous,
      )?.windows[0],
    ).toMatchObject({ id: "individual", usedPercent: 25, used: "25.50", limit: "100" });
  });

  it("carries only the windows the notification names", () => {
    expect(
      codexRateLimitsToUpdate({
        secondary: { usedPercent: 51, windowDurationMins: 10080 },
      }),
    ).toEqual({
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 51,
          windowDurationMins: 10080,
        },
      ],
    });
    expect(codexRateLimitsToUpdate({ planType: "plus" })).toBeUndefined();
  });

  it("ignores Spark notifications so they cannot overwrite the main allowance", () => {
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex_bengalfox",
        individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
        primary: { usedPercent: 0, windowDurationMins: 300 },
        secondary: { usedPercent: 90, windowDurationMins: 10080 },
      }),
    ).toBeUndefined();
    expect(
      codexRateLimitsToUpdate({
        limitId: "codex",
        secondary: { usedPercent: 42, windowDurationMins: 10080 },
      })?.windows,
    ).toEqual([
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 42,
        windowDurationMins: 10080,
      },
    ]);
  });
});

describe("mergeCodexRateLimits", () => {
  it("retains sparse notification credits and permits an authoritative clear", () => {
    expect(mergeCodexRateLimits(undefined, { credits: null })).toEqual({});
    const previous = {
      primary: { usedPercent: 25 },
      credits: { hasCredits: true, unlimited: false, balance: "10" },
    };
    const replacement = { hasCredits: true, unlimited: true };
    expect(mergeCodexRateLimits(previous, { credits: undefined })).toEqual(previous);
    const changed = mergeCodexRateLimits(previous, { credits: replacement });
    expect(changed?.credits).toEqual(replacement);
    const serdeNotification = {
      limitId: "codex",
      primary: null,
      secondary: null,
      credits: null,
      individualLimit: null,
      planType: null,
      rateLimitReachedType: null,
    };
    const retained = mergeCodexRateLimits(changed, serdeNotification);
    expect(retained?.credits).toEqual(replacement);
    expect(codexRateLimitsToUpdate(serdeNotification, changed)).toBeUndefined();
    expect(codexRateLimitsToUpdate({ credits: replacement }, retained)).toBeUndefined();
    const cleared = mergeCodexRateLimits(retained, { credits: null }, { authoritative: true });
    expect(cleared?.credits).toBeNull();
    expect(codexRateLimitsToUpdate({ credits: replacement }, cleared)).toEqual({
      windows: [],
      credits: replacement,
    });
  });

  it("updates monthly credit usage, retains it when omitted, and clears an explicit null", () => {
    const snapshot = {
      limitId: "codex",
      primary: { usedPercent: 12 },
      individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
    };
    const individualLimit = { remainingPercent: 75, resetsAt: 1_787_000_000 };
    const changed = mergeCodexRateLimits(snapshot, { individualLimit });
    expect(changed).toEqual({ ...snapshot, individualLimit });
    expect(codexRateLimitsToUpdate(changed!)).toEqual({
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 12,
          windowDurationMins: 300,
        },
        {
          id: "individual",
          kind: "monthly",
          label: "Monthly credit limit",
          usedPercent: 25,
          resetsAt: "2026-08-17T20:53:20.000Z",
        },
      ],
    });

    const retained = mergeCodexRateLimits(changed, { primary: null });
    expect(retained).toEqual({ ...snapshot, primary: null, individualLimit });
    const cleared = mergeCodexRateLimits(retained, { individualLimit: null });
    expect(cleared).toEqual({ ...snapshot, primary: null, individualLimit: null });
    expect(codexRateLimitsToLimits({ checkedAt, snapshot: cleared! }).windows).toEqual([]);
  });

  it("ignores a model-specific snapshot so it cannot replace the main allowance", () => {
    const main = {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: 1_800_000_000, windowDurationMins: 300 },
    };
    expect(
      mergeCodexRateLimits(main, {
        limitId: "spark",
        individualLimit: { remainingPercent: 99, resetsAt: 1_784_500_000 },
        primary: { usedPercent: 3, resetsAt: 1_800_000_000, windowDurationMins: 300 },
      }),
    ).toBe(main);
  });
});

import { codexUsageLimitResetAt } from "./codexUsageLimits.ts";

describe("codexUsageLimitResetAt", () => {
  it("waits for every exhausted window and never invents an unknown reset", () => {
    expect(
      codexUsageLimitResetAt({
        primary: { usedPercent: 100, resetsAt: 2000000000 },
        secondary: { usedPercent: 100, resetsAt: 2000100000 },
      }),
    ).toBe("2033-05-19T07:20:00.000Z");
    expect(codexUsageLimitResetAt({ primary: { usedPercent: 100 } })).toBeNull();
    expect(
      codexUsageLimitResetAt({ primary: { usedPercent: 50, resetsAt: 2000000000 } }),
    ).toBeNull();
  });
});

describe("codexMessageResetAt", () => {
  const dhaka = DateTime.zoneMakeNamedUnsafe("Asia/Dhaka");
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const failedAt = at("2026-11-07T03:00:00Z"); // 09:00 in Dhaka

  // Codex prints local time without seconds, so the parsed reset is the minute after.
  it("reads Codex's same-day and dated reset text in Codex's zone", () => {
    expect(
      codexMessageResetAt("You’ve hit your usage limit. Try again at 3:37 PM.", failedAt, dhaka),
    ).toBe("2026-11-07T09:38:00.000Z");
    expect(
      codexMessageResetAt("Upgrade, or try again at Dec 1st, 2026 12:05 AM.", failedAt, dhaka),
    ).toBe("2026-11-30T18:06:00.000Z");
    expect(codexMessageResetAt("Try again at 12:30 PM.", failedAt, dhaka)).toBe(
      "2026-11-07T06:31:00.000Z",
    );
  });

  it("reads the UTC retry time Codex adds after giving up on 429s", () => {
    const message = "exceeded retry limit, last status: 429 Too Many Requests. Try again at";
    expect(codexMessageResetAt(`${message} 2026-11-07 06:00:05 UTC.`, failedAt, dhaka)).toBe(
      "2026-11-07T06:00:05.000Z",
    );
    expect(codexMessageResetAt(`${message} 2026-11-07 03:00:00 UTC.`, failedAt, dhaka)).toBeNull();
  });

  it("takes the later instant of a repeated DST hour", () => {
    // 1:30 AM occurs twice in New York on Nov 1st, 2026: 05:30Z (EDT) and 06:30Z (EST).
    const newYork = DateTime.zoneMakeNamedUnsafe("America/New_York");
    for (const iso of ["2026-11-01T05:15:00Z", "2026-11-01T06:15:00Z"]) {
      expect(codexMessageResetAt("Try again at 1:30 AM.", at(iso), newYork)).toBe(
        "2026-11-01T06:31:00.000Z",
      );
    }
  });
});
