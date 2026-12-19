import { useGT } from "gt-react";
import { RouteIcon, MessageCircleQuestionIcon, PencilLineIcon } from "lucide-react";
import type { ChatComposerProps } from "../chat/ChatComposer";
import { Button } from "../ui/button";

export default function TeamMessageIntent({
  value,
  onChange,
}: NonNullable<ChatComposerProps["teamIntent"]>) {
  const gt = useGT();
  const entries = {
    auto: [RouteIcon, gt`Auto`, gt`Let the team identify your intent.`],
    question: [MessageCircleQuestionIcon, gt`Question`, gt`Ask without changing the requirements.`],
    update: [PencilLineIcon, gt`Update`, gt`Send a change to the team’s requirements.`],
  } as const;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-2 text-xs text-muted-foreground">
      <div
        className="inline-flex items-center gap-0.5 rounded-lg border bg-muted/40 p-0.5"
        role="group"
        aria-label={gt`Team message intent`}
      >
        {(["auto", "question", "update"] as const).map((key) => {
          const [Icon, label, hint] = entries[key];
          return (
            <Button
              key={key}
              type="button"
              size="xs"
              aria-description={hint}
              variant={key === value ? "outline" : "ghost-muted"}
              aria-pressed={key === value}
              onClick={() => onChange(key)}
            >
              <Icon />
              {label}
            </Button>
          );
        })}
      </div>
      {entries[value][2]}
    </div>
  );
}
