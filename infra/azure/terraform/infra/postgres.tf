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

  administrator_login               = "ragadmin"
  administrator_password_wo         = var.postgres_admin_password
  administrator_password_wo_version = var.postgres_admin_password_version

  authentication {
    password_auth_enabled = true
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
