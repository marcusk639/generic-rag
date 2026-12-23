# Created through azapi so the workspace shared keys never enter Terraform
# state (azurerm_log_analytics_workspace exports them). Ingestion stays public:
# the Container Apps platform ships console logs from outside the VNet.
resource "azapi_resource" "log_analytics" {
  type      = "Microsoft.OperationalInsights/workspaces@2023-09-01"
  name      = "log-rag-${var.name}"
  location  = local.location
  parent_id = data.azurerm_resource_group.this.id

  body = {
    properties = {
      sku             = { name = "PerGB2018" }
      retentionInDays = 30
      features        = { disableLocalAuth = true }
    }
  }

  response_export_values = []
}

resource "azurerm_application_insights" "this" {
  count = var.app_insights_enabled ? 1 : 0

  name                       = "appi-rag-${var.name}"
  location                   = local.location
  resource_group_name        = local.rg_name
  workspace_id               = azapi_resource.log_analytics.id
  application_type           = "web"
  internet_ingestion_enabled = false
  internet_query_enabled     = true
}

resource "azurerm_monitor_private_link_scope" "this" {
  count = var.app_insights_enabled ? 1 : 0

  name                  = "ampls-rag-${var.name}"
  resource_group_name   = local.rg_name
  ingestion_access_mode = "PrivateOnly"
  query_access_mode     = "Open"
}

resource "azurerm_monitor_private_link_scoped_service" "app_insights" {
  count = var.app_insights_enabled ? 1 : 0

  name                = "amplsss-rag-${var.name}-appi"
  resource_group_name = local.rg_name
  scope_name          = azurerm_monitor_private_link_scope.this[0].name
  linked_resource_id  = azurerm_application_insights.this[0].id
}

module "monitor_endpoint" {
  count  = var.app_insights_enabled ? 1 : 0
  source = "../modules/private-endpoint"

  name                = "pe-rag-${var.name}-monitor"
  location            = local.location
  resource_group_name = local.rg_name
  subnet_id           = azurerm_subnet.pe.id
  target_resource_id  = azurerm_monitor_private_link_scope.this[0].id
  subresource_name    = "azuremonitor"
  private_dns_zone_ids = [
    azurerm_private_dns_zone.this["monitor"].id,
    azurerm_private_dns_zone.this["oms"].id,
    azurerm_private_dns_zone.this["ods"].id,
    azurerm_private_dns_zone.this["agentsvc"].id,
    azurerm_private_dns_zone.this["blob"].id,
  ]

  depends_on = [azurerm_monitor_private_link_scoped_service.app_insights]
}
