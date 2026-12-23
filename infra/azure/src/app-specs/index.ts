import type { AppSpec } from "../app-spec.js";
import type { InfraOutputs } from "../infra-outputs.js";
import type { DeploySettings } from "../settings.js";
import { buildCoreSpecs } from "./core.js";
import { buildEdgeSpecs } from "./edge.js";

export { NOT_ON_AZURE, SCANNER_APP, SECRET_ENV_KEYS } from "./shared.js";

/** Every Container App and job for the deployment. */
export function buildAppSpecs(
  settings: DeploySettings,
  outputs: InfraOutputs,
  imageTag: string,
): AppSpec[] {
  return [
    ...buildCoreSpecs(settings, outputs, imageTag),
    ...buildEdgeSpecs(settings, outputs, imageTag),
  ];
}
