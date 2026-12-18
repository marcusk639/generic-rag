resource "azurerm_key_vault" "this" {
  name                          = "kv-rag-${var.name}-${local.uniq}"
  location                      = local.location
  resource_group_name           = local.rg_name
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = true
  soft_delete_retention_days    = 90
  public_network_access_enabled = false

  network_acls {
    default_action = "Deny"
    bypass         = "AzureServices"
    ip_rules       = []
  }

  # The just-in-time firewall owns these while a lease is open.
  lifecycle {
    ignore_changes = [public_network_access_enabled, network_acls, tags]
  }
}

module "key_vault_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-kv"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azurerm_key_vault.this.id
  subresource_name     = "vault"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["vault"].id]
}

resource "azurerm_role_assignment" "kv_secrets_user" {
  for_each           = azurerm_user_assigned_identity.this
  scope              = azurerm_key_vault.this.id
  role_definition_id = local.role_ids.kv_secrets_user
  principal_id       = each.value.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "kv_secrets_officer" {
  scope              = azurerm_key_vault.this.id
  role_definition_id = local.role_ids.kv_secrets_officer
  principal_id       = var.deployer_principal_id
}

# No principal_type: an operator may be a user or a group.
resource "azurerm_role_assignment" "kv_secrets_officer_operator" {
  for_each           = toset(var.operator_principal_ids)
  scope              = azurerm_key_vault.this.id
  role_definition_id = local.role_ids.kv_secrets_officer
  principal_id       = each.value
}
