import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { LandmarkIcon, ScanSearchIcon, XIcon } from "lucide-react";
import type { WaveDraft } from "../../composerDraftStore";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ModelChoice } from "./ModelChoice";
import { readyModels, isReadOnlyModel } from "./modelPool";

export default function WaveChip({
  wave,
  environmentId,
  projectId,
  disabled,
  onChange,
}: {
  wave: WaveDraft;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  disabled: boolean;
  onChange: (next: WaveDraft | null) => void;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const pool = config ? readyModels(config, projectId).filter(isReadOnlyModel) : [];
  const { kind } = wave;
  return (
    <div className="mx-3 mb-2 flex w-fit max-w-[90%] items-center gap-1 rounded-full border bg-muted/40 ps-2.5 pe-1 text-xs">
      {kind === "council" ? (
        <>
          <LandmarkIcon className="size-3.5" />
          {gt`Council`}
        </>
      ) : (
        <>
          <ScanSearchIcon className="size-3.5" />
          {gt`Probe`}
        </>
      )}
      <div className="min-w-0 max-w-48 truncate">
        <ModelChoice
          compact
          pool={pool}
          label={kind === "council" ? gt`Challenge model` : gt`Explore model`}
          value={wave.model ?? null}
          disabled={disabled || !config}
          onChange={(model) => onChange(model ? { kind, model } : { kind })}
        />
      </div>
      <Button
        size="icon-xs-pill"
        variant="ghost-muted"
        aria-label={gt`Remove`}
        onClick={() => onChange(null)}
      >
        <XIcon />
      </Button>
    </div>
  );
}
