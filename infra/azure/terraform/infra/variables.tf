variable "environment" {
  description = "Azure cloud (AZURE_CLOUD): public or usgovernment. Picks the provider endpoints, private DNS zones and the storage suffix."
  type        = string
  default     = "public"

  validation {
    condition     = contains(["public", "usgovernment"], var.environment)
    error_message = "environment must be public or usgovernment."
  }
}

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

variable "operator_principal_ids" {
  description = "Object ids of people or groups who also run the deploy CLI; each gets the deployer's Key Vault Secrets Officer and AcrPush."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for id in var.operator_principal_ids : can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", id))])
    error_message = "operator_principal_ids must be object ids (uuids)."
  }
}

variable "app_insights_enabled" {
  description = "Create Application Insights behind an Azure Monitor Private Link Scope."
  type        = bool
}

variable "openai_sku_name" {
  description = "Embedding deployment SKU: Standard, DataZoneStandard or GlobalStandard."
  type        = string

  validation {
    condition     = contains(["Standard", "DataZoneStandard", "GlobalStandard"], var.openai_sku_name)
    error_message = "openai_sku_name must be Standard, DataZoneStandard or GlobalStandard."
  }

  # Azure Government offers Standard and DataZoneStandard (and provisioned
  # types), never GlobalStandard.
  validation {
    condition     = !(var.environment == "usgovernment" && var.openai_sku_name == "GlobalStandard")
    error_message = "GlobalStandard is not offered in Azure Government."
  }
}

variable "generation_sku_name" {
  description = "Generation deployment SKU: Standard, DataZoneStandard or GlobalStandard. Can differ from openai_sku_name when quota exists for one SKU but not the other."
  type        = string

  validation {
    condition     = contains(["Standard", "DataZoneStandard", "GlobalStandard"], var.generation_sku_name)
    error_message = "generation_sku_name must be Standard, DataZoneStandard or GlobalStandard."
  }

  validation {
    condition     = !(var.environment == "usgovernment" && var.generation_sku_name == "GlobalStandard")
    error_message = "GlobalStandard is not offered in Azure Government."
  }
}

variable "embedding_capacity_k" {
  description = "text-embedding-3-large capacity in thousands of tokens per minute."
  type        = number
}

variable "generation_enabled" {
  description = "Create the generation deployment (false for search-only)."
  type        = bool
}

variable "generation_model" {
  description = "Generation model and deployment name; empty when generation is disabled."
  type        = string
}

variable "generation_version" {
  description = "Generation model version; empty when generation is disabled."
  type        = string
}

variable "generation_capacity_k" {
  description = "Generation capacity in thousands of tokens per minute; 0 when disabled."
  type        = number
}

variable "postgres_sku_name" {
  description = "azurerm Flexible Server SKU, for example GP_Standard_D2ds_v5."
  type        = string
}

variable "postgres_storage_mb" {
  description = "Postgres storage in MB."
  type        = number
}

variable "postgres_high_availability" {
  description = "Zone-redundant high availability."
  type        = bool
}

variable "postgres_geo_redundant_backup" {
  description = "Geo-redundant backups."
  type        = bool
}

variable "postgres_admin_password_version" {
  description = "Bump to rotate the write-only administrator password."
  type        = number
  default     = 1
}

variable "postgres_entra_auth" {
  description = "Microsoft Entra authentication on the server (D-41), with the core identity as Entra administrator."
  type        = bool
  default     = false
}

variable "postgres_password_auth" {
  description = "Password authentication. Stays on for the first Entra apply; turn it off after the apps cut over."
  type        = bool
  default     = true

  validation {
    condition     = var.postgres_password_auth || var.postgres_entra_auth
    error_message = "turning password auth off needs postgres_entra_auth, or nothing can log in."
  }
}

variable "postgres_admin_password" {
  description = "Postgres administrator password; write-only, never stored in state."
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "teams_bot_enabled" {
  description = "Create the Azure Bot and its Teams channel."
  type        = bool
}

variable "tenant_id" {
  description = "Entra tenant of the bot app registration; empty when the bot is off."
  type        = string
}

variable "bot_app_id" {
  description = "Client id of the bot's single-tenant app registration; empty when the bot is off."
  type        = string
}

variable "bot_gov_acceptance" {
  description = "Settings auth.bot.govAcceptance: the operator acknowledges that the Teams bot is unverified in GCC High and will run the runbook acceptance check (AZURE-DEPLOYMENT.md section 13). Required for the bot in usgovernment."
  type        = bool
  default     = false
}
