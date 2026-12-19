import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";

const teamId = "artifact-team";

const layerTest = TeamArtifacts.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-artifacts-" })),
  Layer.provideMerge(NodeServices.layer),
);

describe("TeamArtifacts", () => {
  it.effect("appends live gate logs and pages and tails them on UTF-8 boundaries", () =>
    Effect.gen(function* () {
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      const artifactId = "build-log";
      const first = "head-汉";
      const appended = "🙂-tail\n";
      const text = first + appended;
      const encoder = new TextEncoder();
      const firstBytes = encoder.encode(first).length;
      const totalBytes = encoder.encode(text).length;

      yield* artifacts.write({ teamId, artifactId, kind: "gates", text: first });
      expect(yield* artifacts.read({ teamId, artifactId })).toMatchObject({
        teamId,
        artifactId,
        kind: "gates",
        text: first,
        byteOffset: 0,
        nextByteOffset: firstBytes,
        totalBytes: firstBytes,
        eof: true,
      });
      yield* artifacts
        .write({ teamId, artifactId, kind: "gates", text: "replacement" })
        .pipe(Effect.flip);
      yield* artifacts.append({ teamId, artifactId, text: appended });
      expect(yield* artifacts.read({ teamId, artifactId, byteOffset: firstBytes })).toMatchObject({
        text: appended,
        byteOffset: firstBytes,
        nextByteOffset: totalBytes,
        totalBytes,
        eof: true,
      });

      let offset = 0;
      let reconstructed = "";
      for (let page = 0; page < totalBytes && offset < totalBytes; page++) {
        const part = yield* artifacts.read({
          teamId,
          artifactId,
          byteOffset: offset,
          byteLimit: 6,
        });
        assert.equal(part.byteOffset, offset);
        assert.notInclude(part.text, "\uFFFD");
        assert.isAbove(part.nextByteOffset, offset);
        assert.equal(part.nextByteOffset, offset + encoder.encode(part.text).length);
        assert.isAtMost(part.nextByteOffset - offset, 6);
        assert.equal(part.totalBytes, totalBytes);
        assert.equal(part.eof, part.nextByteOffset === totalBytes);
        offset = part.nextByteOffset;
        reconstructed += part.text;
      }
      assert.equal(offset, totalBytes);
      assert.equal(reconstructed, text);
      expect(yield* artifacts.read({ teamId, artifactId, byteOffset: totalBytes })).toMatchObject({
        text: "",
        byteOffset: totalBytes,
        nextByteOffset: totalBytes,
        totalBytes,
        eof: true,
      });

      const tail = yield* artifacts.tail({ teamId, artifactId, byteLimit: 8 });
      assert.notInclude(tail.text, "\uFFFD");
      assert.isTrue(tail.text.endsWith("-tail\n"));
      assert.isAtMost(encoder.encode(tail.text).length, 8);
      assert.equal(tail.byteOffset, totalBytes - encoder.encode(tail.text).length);
      assert.equal(tail.nextByteOffset, totalBytes);
      assert.equal(tail.totalBytes, totalBytes);
      assert.isTrue(tail.eof);
      expect(yield* artifacts.tail({ teamId, artifactId, byteLimit: 100 })).toMatchObject({
        text,
        byteOffset: 0,
        nextByteOffset: totalBytes,
        totalBytes,
        eof: true,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps artifact indexes isolated and readable after the service restarts", () =>
    Effect.gen(function* () {
      const artifactId = "report";
      yield* Effect.gen(function* () {
        const artifacts = yield* TeamArtifacts.TeamArtifacts;
        yield* artifacts.write({ teamId, artifactId, kind: "reports", text: "first" });
        yield* artifacts.write({
          teamId: "other-team",
          artifactId,
          kind: "reports",
          text: "second",
        });
        yield* artifacts
          .write({ teamId, artifactId, kind: "gates", text: "collision" })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(Layer.fresh(TeamArtifacts.layer)));
      yield* Effect.gen(function* () {
        const artifacts = yield* TeamArtifacts.TeamArtifacts;
        expect(yield* artifacts.read({ teamId, artifactId })).toMatchObject({
          kind: "reports",
          text: "first",
        });
        expect(yield* artifacts.read({ teamId: "other-team", artifactId })).toMatchObject({
          kind: "reports",
          text: "second",
        });
      }).pipe(Effect.provide(Layer.fresh(TeamArtifacts.layer)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-artifacts-restart-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("keeps non-log artifacts immutable and isolates them by team", () =>
    Effect.gen(function* () {
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      yield* artifacts.write({ teamId, artifactId: "report", kind: "reports", text: "original" });
      yield* artifacts
        .write({ teamId, artifactId: "report", kind: "reports", text: "replacement" })
        .pipe(Effect.flip);
      yield* artifacts.append({ teamId, artifactId: "report", text: "changed" }).pipe(Effect.flip);
      expect(yield* artifacts.read({ teamId, artifactId: "report" })).toMatchObject({
        kind: "reports",
        text: "original",
        totalBytes: 8,
      });
      yield* artifacts.read({ teamId: "other-team", artifactId: "report" }).pipe(Effect.flip);
      yield* artifacts.read({ teamId, artifactId: "unknown" }).pipe(Effect.flip);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects traversal and symlinks on both reads and writes", () =>
    Effect.gen(function* () {
      const artifacts = yield* TeamArtifacts.TeamArtifacts;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = path.join(config.baseDir, "outside");
      const secret = path.join(outside, "secret.txt");
      yield* fs.makeDirectory(outside, { recursive: true });
      yield* fs.writeFileString(secret, "private");

      for (const artifactId of ["../escape", "../../outside/secret.txt", secret]) {
        yield* artifacts
          .write({ teamId, artifactId, kind: "reports", text: "overwrite" })
          .pipe(Effect.flip);
        yield* artifacts.read({ teamId, artifactId }).pipe(Effect.flip);
      }
      yield* artifacts
        .write({
          teamId: "../outside",
          artifactId: "secret.txt",
          kind: "reports",
          text: "overwrite",
        })
        .pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(secret), "private");

      yield* artifacts.write({ teamId, artifactId: "gate", kind: "gates", text: "safe log" });
      const gatesDir = path.join(config.stateDir, "team-runs", "artifacts", teamId, "gates");
      const gateFiles = yield* fs.readDirectory(gatesDir);
      assert.lengthOf(gateFiles, 1);
      const gateFileName = gateFiles[0];
      if (gateFileName === undefined) throw new Error("Expected a gate artifact file");
      const gateFile = path.join(gatesDir, gateFileName);
      yield* fs.remove(gateFile);
      yield* fs.symlink(secret, gateFile);
      yield* artifacts.read({ teamId, artifactId: "gate" }).pipe(Effect.flip);
      yield* artifacts.append({ teamId, artifactId: "gate", text: "overwrite" }).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(secret), "private");

      yield* artifacts.write({ teamId, artifactId: "report", kind: "reports", text: "safe" });
      const reportsDir = path.join(config.stateDir, "team-runs", "artifacts", teamId, "reports");
      const reportFiles = yield* fs.readDirectory(reportsDir);
      assert.lengthOf(reportFiles, 1);
      const reportFileName = reportFiles[0];
      if (reportFileName === undefined) throw new Error("Expected a report artifact file");
      const exposedReport = path.join(outside, reportFileName);
      yield* fs.writeFileString(exposedReport, "external report");
      yield* fs.remove(reportsDir, { recursive: true });
      yield* fs.symlink(outside, reportsDir);
      yield* artifacts.read({ teamId, artifactId: "report" }).pipe(Effect.flip);
      yield* artifacts
        .write({ teamId, artifactId: "new-report", kind: "reports", text: "overwrite" })
        .pipe(Effect.flip);
      assert.sameMembers(yield* fs.readDirectory(outside), ["secret.txt", reportFileName]);
      assert.equal(yield* fs.readFileString(secret), "private");
      assert.equal(yield* fs.readFileString(exposedReport), "external report");
    }).pipe(Effect.provide(layerTest)),
  );
});
