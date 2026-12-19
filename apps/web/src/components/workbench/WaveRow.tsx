import type { EnvironmentId, WaveSummary } from "@t3tools/contracts";
import { CouncilCard } from "./CouncilCard";
import { ProbeSummaryRow } from "./ProbeSummaryRow";

export interface WaveRowProps {
  environmentId: EnvironmentId;
  wave: WaveSummary;
}

export default function WaveRow(props: WaveRowProps) {
  const { kind, round } = props.wave;
  if (kind === "council") return <CouncilCard key={round} {...props} />;
  if (kind === "probe") return <ProbeSummaryRow {...props} />;
  return null;
}
