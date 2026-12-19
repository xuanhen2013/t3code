import { assert, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeThread, TEST_PROVIDER_INSTANCE_ID } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { rebuildMessageSearch } from "./messageSearchIndex.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect.each(["teamWorker", "workbenchWorker"] as const)(
  "excludes %s from title search and both message indexes, including after rebuild",
  (workerKind) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const projectId = ProjectId.make("project:team-search");
      const visible = ThreadId.make("thread:team-search-visible");
      const worker = ThreadId.make("thread:team-search-worker");
      const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make("event:team-search-project"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: DateTime.formatIso(now),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      });
      for (const threadId of [visible, worker]) {
        yield* projections.apply({
          id: EventId.make(`event:team-search:${threadId}`),
          type: "thread.created",
          threadId,
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: makeThread(threadId, now, {
            projectId,
            title: "Pelican rollout",
            ...(threadId === worker
              ? {
                  createdBy: "system" as const,
                  creationSource: "server" as const,
                  lineage: {
                    parentThreadId: visible,
                    rootThreadId: visible,
                    relationshipToParent: null,
                    [workerKind]: true,
                  },
                }
              : {}),
          }),
        });
        yield* projections.apply({
          id: EventId.make(`event:team-search-message:${threadId}`),
          type: "message.updated",
          threadId,
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:team-search:${threadId}`),
            threadId,
            runId: null,
            nodeId: null,
            role: "assistant",
            createdBy: "agent",
            creationSource: "provider",
            text: "pelican 部署 ready",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const indexed = Effect.gen(function* () {
        const trigram = yield* sql<{ thread_id: string }>`
        SELECT m.thread_id FROM orchestration_v2_message_search AS f
        JOIN orchestration_v2_projection_messages AS m ON m.rowid = f.rowid
        WHERE orchestration_v2_message_search MATCH 'pelican'
      `;
        const cjk = yield* sql<{ thread_id: string }>`
        SELECT m.thread_id FROM orchestration_v2_message_cjk_search AS f
        JOIN orchestration_v2_projection_messages AS m ON m.rowid = f.rowid
        WHERE orchestration_v2_message_cjk_search MATCH '部署'
      `;
        return {
          trigram: trigram.map((row) => row.thread_id),
          cjk: cjk.map((row) => row.thread_id),
        };
      });
      assert.deepEqual(
        (yield* search.search({ query: "pelican" })).matches.map((hit) => hit.threadId),
        [visible],
      );
      assert.deepEqual(
        (yield* search.searchThreads({ query: "pelican" })).matches.map((hit) => hit.threadId),
        [visible],
      );
      assert.deepEqual(yield* indexed, { trigram: [visible], cjk: [visible] });

      yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, ${`$.lineage.${workerKind}`}, 1)
      WHERE thread_id = ${visible}`;
      assert.deepEqual(yield* indexed, { trigram: [], cjk: [] });
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* indexed, { trigram: [], cjk: [] });
      yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, ${`$.lineage.${workerKind}`})
      WHERE thread_id = ${visible}`;
      assert.deepEqual(yield* indexed, { trigram: [visible], cjk: [visible] });
    }).pipe(Effect.provide(layerTest)),
);
