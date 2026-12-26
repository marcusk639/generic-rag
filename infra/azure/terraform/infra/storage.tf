# Created through azapi so the storage account keys and connection strings never
# enter Terraform state (azurerm_storage_account lists keys on every read).
resource "azapi_resource" "storage" {
  type      = "Microsoft.Storage/storageAccounts@2023-05-01"
  name      = "strag${var.name}${local.uniq8}"
  location  = local.location
  parent_id = data.azurerm_resource_group.this.id

  body = {
    kind = "StorageV2"
    sku  = { name = "Standard_ZRS" }
    properties = {
      allowSharedKeyAccess     = false
      allowBlobPublicAccess    = false
      minimumTlsVersion        = "TLS1_2"
      publicNetworkAccess      = "Disabled"
      supportsHttpsTrafficOnly = true
      networkAcls = {
        defaultAction = "Deny"
        bypass        = "AzureServices"
      }
    }
  }

  response_export_values = []

  # The just-in-time firewall owns these while a lease is open.
  lifecycle {
    ignore_changes = [body.properties.publicNetworkAccess, body.properties.networkAcls, tags]
  }
}

# Azure creates blobServices/default with the account, so it is updated, not created
# (azapi_resource fails with "Resource already exists").
resource "azapi_update_resource" "blob_service" {
  type      = "Microsoft.Storage/storageAccounts/blobServices@2023-05-01"
  name      = "default"
  parent_id = azapi_resource.storage.id

  body = {
    properties = {
      isVersioningEnabled            = true
      deleteRetentionPolicy          = { enabled = true, days = 30 }
      containerDeleteRetentionPolicy = { enabled = true, days = 30 }
    }
  }

  response_export_values = []
}

resource "azapi_resource" "originals" {
  type      = "Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01"
  name      = "originals"
  parent_id = "${azapi_resource.storage.id}/blobServices/default"

  body = {
    properties = {
      publicAccess = "None"
    }
  }

  response_export_values = []

  depends_on = [azapi_update_resource.blob_service]
}

# Chain: account, blob service, containers (and the bot state lifecycle policy), then the private endpoint, so the
# endpoint never races other operations on the account.
module "blob_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-blob"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azapi_resource.storage.id
  subresource_name     = "blob"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["blob"].id]

  depends_on = [azapi_resource.originals, azapi_resource.teams_bot_state, azapi_resource.blob_lifecycle]
}

resource "azurerm_role_assignment" "blob_contributor" {
  scope              = azapi_resource.storage.id
  role_definition_id = local.role_ids.blob_contributor
  principal_id       = azurerm_user_assigned_identity.this["core"].principal_id
  principal_type     = "ServicePrincipal"
}

# Required for user-delegation SAS.
resource "azurerm_role_assignment" "blob_delegator" {
  scope              = azapi_resource.storage.id
  role_definition_id = local.role_ids.blob_delegator
  principal_id       = azurerm_user_assigned_identity.this["core"].principal_id
  principal_type     = "ServicePrincipal"
}
