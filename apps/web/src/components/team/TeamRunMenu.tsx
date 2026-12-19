import { useGT } from "gt-react";
import { EllipsisIcon, PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Button } from "../ui/button";
import type { TeamControls } from "./teamControls";

export function TeamRunMenu({ run, onCommand, canOperate }: TeamControls) {
  const gt = useGT();
  if (!canOperate) return null;
  const paused = run.status === "paused";
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Team controls`} />}
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {paused || !run.status.startsWith("paused") ? (
          <MenuItem onClick={() => onCommand({ type: paused ? "resume" : "pause" })}>
            {paused ? <PlayIcon /> : <PauseIcon />}
            {paused ? gt`Resume` : gt`Pause`}
          </MenuItem>
        ) : null}
        <MenuItem variant="destructive" onClick={() => onCommand({ type: "cancel" })}>
          <SquareIcon />
          {gt`Stop entire team`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
