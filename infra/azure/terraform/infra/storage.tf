resource "azurerm_storage_account" "this" {
  name                            = "strag${var.name}${local.uniq8}"
  location                        = local.location
  resource_group_name             = local.rg_name
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false
  min_tls_version                 = "TLS1_2"
  public_network_access_enabled   = false

  network_rules {
    default_action = "Deny"
    bypass         = ["AzureServices"]
  }

  blob_properties {
    versioning_enabled = true

    delete_retention_policy {
      days = 30
    }

    container_delete_retention_policy {
      days = 30
    }
  }

  # The just-in-time firewall owns these while a lease is open.
  lifecycle {
    ignore_changes = [public_network_access_enabled, network_rules]
  }
}

# Management plane, so it needs no data-plane access through the firewall.
resource "azurerm_storage_container" "originals" {
  name                  = "originals"
  storage_account_id    = azurerm_storage_account.this.id
  container_access_type = "private"
}

module "blob_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-blob"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azurerm_storage_account.this.id
  subresource_name     = "blob"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["blob"].id]
}

resource "azurerm_role_assignment" "blob_contributor" {
  scope              = azurerm_storage_account.this.id
  role_definition_id = local.role_ids.blob_contributor
  principal_id       = azurerm_user_assigned_identity.this["core"].principal_id
  principal_type     = "ServicePrincipal"
}

# Required for user-delegation SAS.
resource "azurerm_role_assignment" "blob_delegator" {
  scope              = azurerm_storage_account.this.id
  role_definition_id = local.role_ids.blob_delegator
  principal_id       = azurerm_user_assigned_identity.this["core"].principal_id
  principal_type     = "ServicePrincipal"
}
