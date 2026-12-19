import { Graph, layout, type GraphLabel, type NodeLabel } from "@dagrejs/dagre";
import type { TeamDagNode } from "@t3tools/contracts";
import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useGT } from "gt-react";
import { createContext, use, useId, useState } from "react";
import { useRenderedAppearance } from "../../../hooks/useTheme";
import { usePanelAnimationSettings } from "../../../panelAnimations";
import { Button } from "../../ui/button";
import { NodeCard } from "./TeamStageView";
import type { Studio } from "./teamStudio";

type Direction = "LR" | "TB";
type Relation = "dependency" | "source" | "rework";
type Connection = Edge<{ relation: Relation }, "relation">;
const StudioContext = createContext<Studio | null>(null);
const width = 240,
  height = 166;
const stroke = {
  dependency: "var(--muted-foreground)",
  source: "var(--info)",
  rework: "var(--warning)",
};

function GraphNode({ id, sourcePosition, targetPosition }: NodeProps) {
  const studio = use(StudioContext);
  const node = studio?.nodes.find((n) => n.id === id);
  if (!studio || !node) return null;
  const returnSide = sourcePosition === Position.Right ? Position.Top : Position.Right;
  return (
    <>
      <Handle
        id="forward-in"
        type="target"
        position={targetPosition ?? Position.Left}
        isConnectable={false}
      />
      <Handle
        id="return-in"
        type="target"
        className="opacity-0"
        position={returnSide}
        isConnectable={false}
      />
      <Handle
        id="return-out"
        type="source"
        className="opacity-0"
        position={returnSide}
        isConnectable={false}
      />
      <NodeCard studio={studio} node={node} graph />
      <Handle
        id="forward-out"
        type="source"
        position={sourcePosition ?? Position.Right}
        isConnectable={false}
      />
    </>
  );
}

function returnPath({ sourceX, sourceY, targetX, targetY, sourcePosition }: EdgeProps<Connection>) {
  // Route rework outside both cards, including when the forward dependency is a straight line.
  const top = Math.min(sourceY, targetY) - 38;
  const right = Math.max(sourceX, targetX) + 38;
  const controls =
    sourcePosition === Position.Top
      ? `${sourceX},${top} ${targetX},${top}`
      : `${right},${sourceY} ${right},${targetY}`;
  return `M${sourceX},${sourceY} C${controls} ${targetX},${targetY}`;
}
function GraphEdge(props: EdgeProps<Connection>) {
  const relation = props.data?.relation ?? "dependency";
  const path = relation === "rework" ? returnPath(props) : getBezierPath(props)[0];
  return (
    <>
      <BaseEdge
        path={path}
        {...(props.markerEnd ? { markerEnd: props.markerEnd } : {})}
        style={{
          stroke: stroke[relation],
          strokeWidth: relation === "source" ? 5 : 1.8,
          strokeDasharray: relation === "rework" ? "6 5" : undefined,
        }}
      />
      {relation === "source" && (
        <path
          d={path}
          fill="none"
          stroke="var(--background)"
          strokeWidth={1.6}
          pointerEvents="none"
        />
      )}
    </>
  );
}
const nodeTypes = { agent: GraphNode, gate: GraphNode };
const edgeTypes = { relation: GraphEdge };

function connect(source: string, target: string, relation: Relation): Connection {
  return {
    id: [source, target, relation].join(":"),
    source,
    target,
    type: "relation",
    sourceHandle: relation === "rework" ? "return-out" : "forward-out",
    targetHandle: relation === "rework" ? "return-in" : "forward-in",
    data: { relation },
    markerEnd: {
      type: MarkerType.ArrowClosed,
      color: stroke[relation],
      markerUnits: "userSpaceOnUse",
      width: 14,
      height: 14,
    },
  };
}
function arrange(nodes: readonly TeamDagNode[], direction: Direction) {
  const graph = new Graph<GraphLabel, NodeLabel>();
  graph.setGraph({ rankdir: direction, nodesep: 22, ranksep: 76, marginx: 12, marginy: 12 });
  const edges: Connection[] = [];
  for (const node of nodes) graph.setNode(node.id, { width, height });
  for (const node of nodes) {
    const sources = new Set(node.kind === "agent" ? node.sourceDependsOn : []);
    for (const source of new Set([...node.dependsOn, ...sources])) {
      graph.setEdge(source, node.id, {});
      edges.push(connect(source, node.id, sources.has(source) ? "source" : "dependency"));
    }
  }
  layout(graph);
  const positions: Node[] = nodes.map((node) => {
    const center = graph.node(node.id);
    return {
      id: node.id,
      type: node.kind,
      data: {},
      width,
      height,
      position: { x: center.x! - width / 2, y: center.y! - height / 2 },
      sourcePosition: direction === "LR" ? Position.Right : Position.Bottom,
      targetPosition: direction === "LR" ? Position.Left : Position.Top,
    };
  });
  return { positions, edges };
}
function EdgeInspector({ edge, studio }: { edge: Connection; studio: Studio }) {
  const gt = useGT();
  const { nodes, memory } = studio;
  const upstream = nodes.find((node) => node.id === edge.source);
  const downstream = nodes.find((node) => node.id === edge.target);
  const committed = memory.filter((entry) => entry.producers.includes(edge.source));
  const shared = committed.filter((entry) => entry.readers.includes(edge.target));
  const reads = downstream?.kind === "agent" ? downstream.reads : undefined;
  return (
    <div className="space-y-1 border-t bg-card px-3 py-2 text-xs wrap-anywhere" aria-live="polite">
      <h4 className="font-medium">
        {upstream?.title} → {downstream?.title}
      </h4>
      <p className="text-success-foreground">
        {gt`Committed facts and artifacts`} ·{" "}
        {committed.map((item) => item.key).join(", ") || gt`None`}
      </p>
      <p className="text-info-foreground">
        {gt`Declared reads`} · {reads?.join(", ") || gt`None`}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {gt`Shared keys`}
        {shared.length
          ? shared.map((item) => (
              <code className="rounded border bg-muted px-1" key={item.key}>
                {item.key} · {item.value}
              </code>
            ))
          : gt`None`}
      </div>
    </div>
  );
}

function Canvas({ studio, direction }: { studio: Studio; direction: Direction }) {
  const gt = useGT();
  const id = useId();
  const theme = useRenderedAppearance();
  const motion = usePanelAnimationSettings();
  // React Flow 13 uses pixels for numeric padding. Keep the footer clear of the controls and minimap.
  const fit = {
    padding: { left: 10, right: 10, top: 32, bottom: direction === "TB" ? 68 : 90 },
    maxZoom: 1.1,
  };
  const [graph] = useState(() => arrange(studio.nodes, direction));
  const [hovered, setHovered] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const {
    ui,
    nodes,
    controls: { run },
  } = studio;
  const rework = nodes.flatMap((node) => {
    if (node.kind !== "gate" || !node.onFailure) return [];
    const state = run.nodeStates[node.id];
    return node.onFailure.rework.flatMap((target) =>
      state?.status === "failed" ||
      state?.status === "blocked" ||
      ui.selectedNodeId === node.id ||
      ui.selectedNodeId === target
        ? [connect(node.id, target, "rework")]
        : [],
    );
  });
  const edges = [...graph.edges, ...rework];
  const inspected = edges.find((edge) => edge.id === (hovered ?? pinned));
  return (
    <StudioContext value={studio}>
      <div className="min-h-60 flex-1">
        <ReactFlow<Node, Connection>
          id={id}
          nodes={graph.positions}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          nodesConnectable={false}
          nodesDraggable={false}
          nodesFocusable={false}
          edgesReconnectable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          panActivationKeyCode={null}
          zoomActivationKeyCode={null}
          fitView
          fitViewOptions={{ ...fit, minZoom: 0.25 }}
          minZoom={0.08}
          maxZoom={2}
          forceColorMode={theme}
          onNodeMouseEnter={() => setHovered(null)}
          onEdgeMouseEnter={(_, edge) => setHovered(edge.id)}
          onEdgeMouseLeave={() => setHovered(null)}
          onEdgeClick={(_, edge) => setPinned(pinned === edge.id ? null : edge.id)}
          onPaneClick={() => setPinned(null)}
          ariaLabelConfig={{
            "controls.zoomIn.ariaLabel": gt`Zoom in`,
            "controls.zoomOut.ariaLabel": gt`Zoom out`,
            "controls.fitView.ariaLabel": gt`Fit view`,
          }}
        >
          <Background gap={18} size={1} color="var(--border)" />
          <Controls
            orientation="horizontal"
            fitViewOptions={{ ...fit, duration: motion.active ? motion.durationMs : 0 }}
            showInteractive={false}
            aria-label={gt`Dependency graph`}
          />
          <MiniMap
            width={direction === "TB" ? 74 : 110}
            height={direction === "TB" ? 48 : 70}
            pannable
            zoomable
            position="bottom-right"
            nodeColor="var(--info)"
            bgColor="var(--card)"
            aria-label={gt`Dependency graph`}
          />
        </ReactFlow>
      </div>
      {inspected && <EdgeInspector edge={inspected} studio={studio} />}
    </StudioContext>
  );
}
export default function TeamGraphView({ studio }: { studio: Studio }) {
  const gt = useGT();
  // Read the initial panel size once. Resizing or streaming updates must preserve the canvas viewport.
  const [direction, setDirection] = useState<Direction | null>(null);
  function measure(panel: HTMLDivElement | null) {
    if (panel && !direction) setDirection(panel.clientWidth < 620 ? "TB" : "LR");
  }
  const topology = JSON.stringify(
    studio.nodes.map((n) => [
      n.id,
      n.kind,
      n.dependsOn,
      n.kind === "agent" ? n.sourceDependsOn : null,
    ]),
  );
  return (
    <div ref={measure} className="flex min-h-72 flex-1 flex-col overflow-hidden rounded-xl border">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-card px-2 py-1.5 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="w-5 border-t border-current" />
          {gt`Depends on`}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-5 border-t-4 border-double border-info" />
          {gt`Code inheritance`}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-5 border-t border-dashed border-warning" />
          {gt`Rework`}
        </span>
        <div className="ms-auto flex gap-0.5">
          {(["LR", "TB"] as const).map((dir) => (
            <Button
              key={dir}
              size="xs"
              variant={direction === dir ? "outline" : "ghost-muted"}
              aria-pressed={direction === dir}
              aria-label={dir === "LR" ? gt`Left to right` : gt`Top to bottom`}
              onClick={() => setDirection(dir)}
            >
              {dir}
            </Button>
          ))}
        </div>
      </div>
      {direction && <Canvas key={direction + topology} direction={direction} studio={studio} />}
    </div>
  );
}
