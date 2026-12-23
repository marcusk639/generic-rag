resource "azurerm_cognitive_account" "openai" {
  name                          = "oai-rag-${var.name}-${local.uniq}"
  location                      = local.location
  resource_group_name           = local.rg_name
  kind                          = "OpenAI"
  sku_name                      = "S0"
  custom_subdomain_name         = "oai-rag-${var.name}-${local.uniq}"
  local_auth_enabled            = false
  public_network_access_enabled = false

  network_acls {
    default_action = "Deny"
  }

  # The just-in-time firewall owns these while a lease is open.
  lifecycle {
    ignore_changes = [public_network_access_enabled, network_acls, tags]
  }
}

resource "azurerm_cognitive_deployment" "embedding" {
  name                   = "text-embedding-3-large"
  cognitive_account_id   = azurerm_cognitive_account.openai.id
  version_upgrade_option = "NoAutoUpgrade"

  # The service returns 409 while another operation is in progress on the account.
  depends_on = [module.openai_endpoint]

  model {
    format  = "OpenAI"
    name    = "text-embedding-3-large"
    version = "1"
  }

  sku {
    name     = var.openai_sku_name
    capacity = var.embedding_capacity_k
  }
}

resource "azurerm_cognitive_deployment" "generation" {
  count                  = var.generation_enabled ? 1 : 0
  name                   = var.generation_model
  cognitive_account_id   = azurerm_cognitive_account.openai.id
  version_upgrade_option = "NoAutoUpgrade"

  model {
    format  = "OpenAI"
    name    = var.generation_model
    version = var.generation_version
  }

  sku {
    name     = var.generation_sku_name
    capacity = var.generation_capacity_k
  }

  # The service rejects concurrent deployment operations on one account.
  depends_on = [azurerm_cognitive_deployment.embedding]
}

module "openai_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-openai"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azurerm_cognitive_account.openai.id
  subresource_name     = "account"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["openai"].id]
}

resource "azurerm_role_assignment" "openai_user" {
  scope              = azurerm_cognitive_account.openai.id
  role_definition_id = local.role_ids.openai_user
  principal_id       = azurerm_user_assigned_identity.this["core"].principal_id
  principal_type     = "ServicePrincipal"
}
