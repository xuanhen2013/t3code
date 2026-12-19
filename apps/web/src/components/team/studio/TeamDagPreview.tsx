import { Graph, layout, type GraphLabel, type NodeLabel } from "@dagrejs/dagre";
import type { TeamDagNode } from "@t3tools/contracts";
import { getBezierPath, Position } from "@xyflow/react";
import { useGT } from "gt-react";
import { useState } from "react";

const width = 160;
const height = 44;

function arrange(nodes: readonly TeamDagNode[]) {
  const graph = new Graph<GraphLabel, NodeLabel>();
  graph.setGraph({ rankdir: "TB", nodesep: 16, ranksep: 32, marginx: 8, marginy: 8 });
  for (const node of nodes) graph.setNode(node.id, { width, height });
  for (const node of nodes) {
    for (const source of node.dependsOn) graph.setEdge(source, node.id, {});
    if (node.kind === "agent") {
      for (const source of node.sourceDependsOn ?? []) graph.setEdge(source, node.id, {});
    }
  }
  layout(graph);
  return graph;
}

// Only use React Flow's pure geometry here. The preview also renders in a detached window.
export default function TeamDagPreview({ nodes }: { nodes: readonly TeamDagNode[] }) {
  const gt = useGT();
  const [graph] = useState(() => arrange(nodes));
  const bounds = graph.graph();
  return (
    <div
      role="group"
      aria-label={gt`Dependency graph`}
      className="max-h-64 overflow-auto rounded-md border bg-muted/30 scrollbar-gutter-both"
    >
      <div className="relative mx-auto" style={{ width: bounds.width, height: bounds.height }}>
        <svg aria-hidden="true" width={bounds.width} height={bounds.height}>
          {graph.edges().map(({ v, w }) => {
            const from = graph.node(v);
            const to = graph.node(w);
            const [path] = getBezierPath({
              sourceX: from.x!,
              sourceY: from.y! + height / 2,
              sourcePosition: Position.Bottom,
              targetX: to.x!,
              targetY: to.y! - height / 2,
              targetPosition: Position.Top,
            });
            return (
              <path key={v + ":" + w} d={path} fill="none" className="stroke-muted-foreground" />
            );
          })}
        </svg>
        {nodes.map((node) => {
          const point = graph.node(node.id);
          return (
            <div
              key={node.id}
              className="absolute grid place-items-center rounded-md border bg-background px-2 text-center"
              style={{ width, height, left: point.x! - width / 2, top: point.y! - height / 2 }}
            >
              <span className="line-clamp-2 wrap-anywhere">{node.title}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
