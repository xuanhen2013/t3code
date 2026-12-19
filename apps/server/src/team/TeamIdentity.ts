// oxlint-disable-next-line effecttsgo/node-builtin-import -- Approval checks and idempotency keys use the same synchronous SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";

export const uniqueId = Effect.sync(() => NodeCrypto.randomUUID());
export const digestText = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");
