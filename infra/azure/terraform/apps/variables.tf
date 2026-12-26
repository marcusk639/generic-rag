variable "environment" {
  type        = string
  description = "Azure cloud (AZURE_CLOUD): public or usgovernment."
  default     = "public"

  validation {
    condition     = contains(["public", "usgovernment"], var.environment)
    error_message = "environment must be public or usgovernment."
  }
}

variable "location" {
  type        = string
  description = "Azure region; the jobs need it explicitly."
}

variable "container_apps_environment_id" {
  type        = string
  description = "Resource id of the Container Apps environment from the infra root."
}

variable "acr_login_server" {
  type        = string
  description = "Registry the apps pull from, by managed identity."
}

variable "key_vault_uri" {
  type        = string
  description = "Key Vault URI ending in a slash; secrets are referenced versionless."

  validation {
    condition     = endswith(var.key_vault_uri, "/")
    error_message = "key_vault_uri must end with a slash."
  }
}

variable "core_identity_id" {
  type        = string
  description = "User-assigned identity for api, mcp, worker and migrate."
}

variable "edge_identity_id" {
  type        = string
  description = "User-assigned identity for parser, web, teams-bot and the scanner."
}

# Computed by infra/azure/src/app-specs; this module only maps them to resources.
variable "apps" {
  description = "Container Apps and jobs of one rollout stage (any subset, including none)."
  type = list(object({
    kind     = string
    name     = string
    image    = string
    identity = string
    cpu      = string
    memory   = string

    min_replicas = number
    max_replicas = number

    ingress = optional(object({
      external       = bool
      target_port    = number
      allow_insecure = bool
    }))
    probe_path = optional(string)

    env = list(object({
      name       = string
      value      = optional(string)
      secret_ref = optional(string)
    }))
    secrets = list(object({
      name = string
    }))
    volumes = list(object({
      name       = string
      mount_path = string
      files = list(object({
        secret_ref = string
        path       = string
      }))
    }))

    command                 = optional(list(string))
    replica_timeout_seconds = optional(number)
  }))
  default = []

  validation {
    condition     = alltrue([for a in var.apps : contains(["app", "job"], a.kind)])
    error_message = "kind must be \"app\" or \"job\"."
  }

  validation {
    condition     = alltrue([for a in var.apps : contains(["core", "edge"], a.identity)])
    error_message = "identity must be \"core\" or \"edge\"."
  }
}
