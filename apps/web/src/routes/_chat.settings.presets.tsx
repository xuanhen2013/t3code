import { createFileRoute } from "@tanstack/react-router";
import { ModelPresetsSettings } from "../components/settings/ModelPresetsSettings";

export const Route = createFileRoute("/_chat/settings/presets")({
  component: ModelPresetsSettings,
});
