resource "azurerm_postgresql_flexible_server" "this" {
  name                          = "psql-rag-${var.name}-${local.uniq}"
  location                      = local.location
  resource_group_name           = local.rg_name
  version                       = "16"
  sku_name                      = var.postgres_sku_name
  storage_mb                    = var.postgres_storage_mb
  auto_grow_enabled             = true
  backup_retention_days         = 35
  geo_redundant_backup_enabled  = var.postgres_geo_redundant_backup
  public_network_access_enabled = false

  # Only with password auth on. azurerm refuses a login or password at
  # creation when password_auth_enabled is false, and on an existing server
  # null is a no-op: administrator_login is computed, so the provider keeps
  # the stored value rather than replacing the server (provider docs for
  # azurerm_postgresql_flexible_server; r_create.go).
  administrator_login               = local.postgres_admin_login
  administrator_password_wo         = var.postgres_password_auth ? var.postgres_admin_password : null
  administrator_password_wo_version = var.postgres_password_auth ? var.postgres_admin_password_version : null

  authentication {
    active_directory_auth_enabled = var.postgres_entra_auth
    password_auth_enabled         = var.postgres_password_auth
    tenant_id                     = var.postgres_entra_auth ? data.azurerm_client_config.current.tenant_id : null
  }

  dynamic "high_availability" {
    for_each = var.postgres_high_availability ? [1] : []

    content {
      mode = "ZoneRedundant"
    }
  }

  # Azure picks the zones; the just-in-time firewall owns public access.
  lifecycle {
    ignore_changes = [zone, high_availability[0].standby_availability_zone, public_network_access_enabled, tags]
  }
}

# The core identity (api, mcp, worker, migrate) administers Entra roles; the
# migrate job creates the edge identity's login role (DATABASE_ENTRA_ROLES).
resource "azurerm_postgresql_flexible_server_active_directory_administrator" "core" {
  count               = var.postgres_entra_auth ? 1 : 0
  server_name         = azurerm_postgresql_flexible_server.this.name
  resource_group_name = local.rg_name
  tenant_id           = data.azurerm_client_config.current.tenant_id
  object_id           = azurerm_user_assigned_identity.this["core"].principal_id
  principal_name      = azurerm_user_assigned_identity.this["core"].name
  principal_type      = "ServicePrincipal"
}

module "postgres_endpoint" {
  source = "../modules/private-endpoint"

  name                 = "pe-rag-${var.name}-postgres"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = azurerm_postgresql_flexible_server.this.id
  subresource_name     = "postgresqlServer"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["postgres"].id]
}

resource "azurerm_postgresql_flexible_server_configuration" "extensions" {
  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.this.id
  value     = "VECTOR,PG_TRGM,UUID-OSSP"

  # The server returns 409 while another operation is in progress.
  depends_on = [module.postgres_endpoint]
}

# Concurrent configuration updates on one server conflict, so chain them.
resource "azurerm_postgresql_flexible_server_configuration" "secure_transport" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.this.id
  value     = "ON"

  depends_on = [azurerm_postgresql_flexible_server_configuration.extensions]
}

resource "azurerm_postgresql_flexible_server_database" "rag" {
  name      = "rag"
  server_id = azurerm_postgresql_flexible_server.this.id
  charset   = "UTF8"
  collation = "en_US.utf8"

  depends_on = [azurerm_postgresql_flexible_server_configuration.secure_transport]
}

locals {
  # Null with password auth off; see administrator_login above.
  postgres_admin_login = var.postgres_password_auth ? "ragadmin" : null
}
