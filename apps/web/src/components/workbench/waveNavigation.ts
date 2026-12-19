import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRightPanelStore } from "../../rightPanelStore";

const timelines = new Map<string, (id: string) => void>();
export function registerWaveNavigation(key: string, scroll: (id: string) => void) {
  timelines.set(key, scroll);
  return () => {
    if (timelines.get(key) === scroll) timelines.delete(key);
  };
}
export function showWave(ref: ScopedThreadRef, id: string, view: Window) {
  const panel = useRightPanelStore.getState();
  if (view.innerWidth <= 980) panel.close(ref);
  else panel.setMaximized(ref, false);
  timelines.get(scopedThreadKey(ref))?.(id);
}
