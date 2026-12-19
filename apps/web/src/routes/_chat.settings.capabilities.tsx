import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { OrchestrationSettingsPanel } from "../components/settings/OrchestrationSettingsPanel";

function SettingsCapabilitiesRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const projects =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environment?.environmentId)
      : [];
  if (
    !environment ||
    environment.connection.phase !== "connected" ||
    environment.serverConfig?.workbenchProtocolVersion !== 1 ||
    ((scope.kind === "project" || scope.kind === "checkout") && !projects.length)
  ) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {gt`Connect to an environment that supports Living Spec.`}
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <OrchestrationSettingsPanel
      key={JSON.stringify([environment.environmentId, ...projects.map((project) => project.id)])}
      environmentId={environment.environmentId}
      projectIds={projects.map((member) => member.id)}
    />
  );
}
export const Route = createFileRoute("/_chat/settings/capabilities")({
  component: SettingsCapabilitiesRoute,
});
