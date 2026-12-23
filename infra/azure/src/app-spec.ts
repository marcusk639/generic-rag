/** One container env var: exactly one of `value` / `secretRef`. */
export interface EnvVar {
  name: string;
  value?: string;
  secretRef?: string;
}

/** A file mounted from a Key Vault secret (`secretRef`) at `<mountPath>/<path>`. */
export interface VolumeFile {
  secretRef: string;
  path: string;
}

export interface AppVolume {
  name: string;
  mountPath: string;
  files: VolumeFile[];
}

/** What one Container App or job runs with. Terraform maps it; it holds no rules. */
export interface AppSpec {
  kind: "app" | "job";
  name: string;
  image: string; // `${acrLoginServer}/${repo}:${tag}`
  identity: "core" | "edge";
  cpu: "0.5" | "1" | "2" | "4";
  memory: "1Gi" | "2Gi" | "4Gi" | "8Gi"; // 2 x cpu
  minReplicas: number;
  maxReplicas: number;
  ingress: {
    external: boolean;
    targetPort: number;
    allowInsecure: boolean;
  } | null;
  probePath: string | null; // HTTP GET on ingress.targetPort
  env: EnvVar[];
  secrets: { name: string }[]; // every secretRef used by env and volumes, deduped
  volumes: AppVolume[];
  command: string[] | null;
  replicaTimeoutSeconds: number | null; // jobs only
}
