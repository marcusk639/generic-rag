terraform {
  required_version = ">= 1.11"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.14"
    }
  }

  # Partial configuration: the CLI supplies resource group, storage account,
  # container, key and `use_azuread_auth = true` at `terraform init`.
  backend "azurerm" {}
}

# The CLI sets ARM_SUBSCRIPTION_ID. Shared keys are off on the state storage
# account, so data-plane calls use Entra auth.
provider "azurerm" {
  features {}
  storage_use_azuread = true
  environment         = var.environment
}

provider "azapi" {
  environment = var.environment
}
