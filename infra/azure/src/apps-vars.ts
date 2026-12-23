import type { AppSpec } from "./app-spec.js";
import type { InfraOutputs } from "./infra-outputs.js";

/** The `apps` root variables as one JSON var file (snake_case, no secret values). */
export function buildAppsVars(
  specs: AppSpec[],
  outputs: InfraOutputs,
  location: string,
  environment: "public" | "usgovernment",
): Record<string, unknown> {
  return {
    environment,
    location,
    container_apps_environment_id: outputs.containerAppsEnvironmentId,
    acr_login_server: outputs.acrLoginServer,
    key_vault_uri: outputs.keyVaultUri,
    core_identity_id: outputs.coreIdentityId,
    edge_identity_id: outputs.edgeIdentityId,
    apps: specs.map((s) => ({
      kind: s.kind,
      name: s.name,
      image: s.image,
      identity: s.identity,
      cpu: s.cpu,
      memory: s.memory,
      min_replicas: s.minReplicas,
      max_replicas: s.maxReplicas,
      ingress: s.ingress && {
        external: s.ingress.external,
        target_port: s.ingress.targetPort,
        allow_insecure: s.ingress.allowInsecure,
      },
      probe_path: s.probePath,
      env: s.env.map((e) => ({
        name: e.name,
        value: e.value ?? null,
        secret_ref: e.secretRef ?? null,
      })),
      secrets: s.secrets.map((x) => ({ name: x.name })),
      volumes: s.volumes.map((v) => ({
        name: v.name,
        mount_path: v.mountPath,
        files: v.files.map((f) => ({ secret_ref: f.secretRef, path: f.path })),
      })),
      command: s.command,
      replica_timeout_seconds: s.replicaTimeoutSeconds,
    })),
  };
}
