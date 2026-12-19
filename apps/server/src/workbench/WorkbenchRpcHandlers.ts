import {
  WS_METHODS,
  type WorkbenchControlInput,
  type WorkbenchStartWaveInput,
  type WorkbenchPatchSpecInput,
} from "@t3tools/contracts";
import type { WorkbenchService } from "./WorkbenchService.ts";

export function make(service: WorkbenchService["Service"]) {
  return {
    [WS_METHODS.workbenchGet]: service.get,
    [WS_METHODS.workbenchSubscribe]: service.subscribe,
    [WS_METHODS.workbenchPatchSpec]: (input: WorkbenchPatchSpecInput) => service.patchSpec(input),
    [WS_METHODS.workbenchStartWave]: (input: WorkbenchStartWaveInput) => service.startWave(input),
    [WS_METHODS.workbenchControl]: (input: WorkbenchControlInput) => service.control(input),
    [WS_METHODS.workbenchResolveAction]: service.resolveAction,
    [WS_METHODS.workbenchReadArtifact]: service.readArtifact,
  };
}
