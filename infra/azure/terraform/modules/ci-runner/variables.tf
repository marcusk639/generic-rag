variable "name" {
  description = "Environment name; prefixes the identity."
  type        = string
}

variable "location" {
  type = string
}

variable "resource_group_id" {
  description = "Scope of the ci identity's Contributor and constrained role-assignment grants."
  type        = string
}

variable "resource_group_name" {
  type = string
}

variable "subscription_id" {
  description = "/subscriptions/<id>, for built-in role definition ids."
  type        = string
}

variable "container_app_environment_id" {
  description = "The VNet-integrated Container Apps environment (apps subnet)."
  type        = string
}

variable "registry_id" {
  type = string
}

variable "registry_login_server" {
  type = string
}

variable "key_vault_id" {
  type = string
}

variable "key_vault_uri" {
  description = "Ends in \"/\"."
  type        = string
}

variable "image_tag" {
  description = "Tag of rag-ci-runner in the registry."
  type        = string
}

variable "github_repo" {
  description = "<owner>/<name>."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$", var.github_repo))
    error_message = "github_repo must be <owner>/<name>."
  }
}

variable "github_app_id" {
  type = string
}

variable "github_installation_id" {
  type = string
}

variable "assignable_role_ids" {
  description = "Role definition ids (full ARM ids) the ci identity may assign and remove: the roles Terraform itself assigns."
  type        = list(string)

  validation {
    condition     = length(var.assignable_role_ids) > 0
    error_message = "assignable_role_ids must not be empty."
  }
}

variable "max_executions" {
  description = "Concurrent runner executions (one workflow job each)."
  type        = number
  default     = 4
}

variable "replica_timeout_seconds" {
  description = "Longer than the longest workflow job (apps: 300 minutes)."
  type        = number
  default     = 19800
}

variable "cpu" {
  type    = number
  default = 2
}

variable "memory" {
  type    = string
  default = "4Gi"
}
