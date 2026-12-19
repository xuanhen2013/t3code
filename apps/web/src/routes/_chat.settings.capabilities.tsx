import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { TeamCapabilitiesSettingsPanel } from "../components/settings/TeamCapabilitiesSettingsPanel";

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
    environment.serverConfig?.teamProtocolVersion === undefined ||
    ((scope.kind === "project" || scope.kind === "checkout") && !projects.length)
  ) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {gt`Connect to an environment that supports team runs to edit capabilities.`}
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <TeamCapabilitiesSettingsPanel
      key={JSON.stringify([environment.environmentId, ...projects.map((project) => project.id)])}
      environmentId={environment.environmentId}
      projectIds={projects.map((member) => member.id)}
      workspaceRoot={projects[0]?.workspaceRoot ?? null}
    />
  );
}
export const Route = createFileRoute("/_chat/settings/capabilities")({
  component: SettingsCapabilitiesRoute,
});
