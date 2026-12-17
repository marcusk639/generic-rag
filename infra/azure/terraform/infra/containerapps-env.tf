resource "azurerm_container_app_environment" "this" {
  name                               = "cae-rag-${var.name}"
  location                           = local.location
  resource_group_name                = local.rg_name
  logs_destination                   = "azure-monitor"
  infrastructure_resource_group_name = "ME_cae-rag-${var.name}-${local.uniq}"
  infrastructure_subnet_id           = azurerm_subnet.aca.id
  internal_load_balancer_enabled     = false # web, teams-bot and an external MCP need public ingress
  mutual_tls_enabled                 = true  # peer-traffic encryption

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

resource "azurerm_monitor_diagnostic_setting" "environment" {
  name                       = "to-log-analytics"
  target_resource_id         = azurerm_container_app_environment.this.id
  log_analytics_workspace_id = azapi_resource.log_analytics.id

  enabled_log {
    category_group = "allLogs"
  }
}
