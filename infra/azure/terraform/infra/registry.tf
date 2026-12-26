resource "azurerm_container_registry" "this" {
  name                          = "acrrag${var.name}${local.uniq}"
  location                      = local.location
  resource_group_name           = local.rg_name
  sku                           = "Premium"
  admin_enabled                 = false
  public_network_access_enabled = false
  network_rule_bypass_option    = "AzureServices"
  data_endpoint_enabled         = true
  # D-44: ACR Tasks run on the agent pool in the VNet (build-pool.tf), never
  # through the tasks network bypass.
  network_rule_bypass_for_tasks_enabled = false

  network_rule_set {
    default_action = "Deny"
  }

  # The just-in-time firewall owns these while a lease is open.
  lifecycle {
    ignore_changes = [public_network_access_enabled, network_rule_set, tags]
  }
}

module "registry_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-acr"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azurerm_container_registry.this.id
  subresource_name     = "registry"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["registry"].id]
}

resource "azurerm_role_assignment" "acr_pull" {
  for_each           = azurerm_user_assigned_identity.this
  scope              = azurerm_container_registry.this.id
  role_definition_id = local.role_ids.acr_pull
  principal_id       = each.value.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "acr_push" {
  scope              = azurerm_container_registry.this.id
  role_definition_id = local.role_ids.acr_push
  principal_id       = var.deployer_principal_id
}

# No principal_type: an operator may be a user or a group.
resource "azurerm_role_assignment" "acr_push_operator" {
  for_each           = toset(var.operator_principal_ids)
  scope              = azurerm_container_registry.this.id
  role_definition_id = local.role_ids.acr_push
  principal_id       = each.value
}
