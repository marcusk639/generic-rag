variable "name" {
  description = "Environment name (2-8 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{2,8}$", var.name))
    error_message = "name must be 2-8 lowercase alphanumerics."
  }
}

variable "name_salt" {
  description = "Changes globally unique names; needed to recreate an environment (Key Vault purge protection)."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^[a-z0-9]{0,4}$", var.name_salt))
    error_message = "name_salt must be at most 4 lowercase alphanumerics."
  }
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Existing resource group; never created here."
  type        = string
}

variable "address_space" {
  description = "VNet address space, an IPv4 /16."
  type        = string

  validation {
    condition     = can(regex("^(\\d{1,3}\\.){3}\\d{1,3}/16$", var.address_space))
    error_message = "address_space must be an IPv4 CIDR with a /16 prefix."
  }
}

variable "deployer_principal_id" {
  description = "Object id of the principal that deploys (Key Vault Secrets Officer, AcrPush)."
  type        = string
}

variable "app_insights_enabled" {
  description = "Create Application Insights behind an Azure Monitor Private Link Scope."
  type        = bool
}
