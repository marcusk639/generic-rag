# The Bot Framework service calls this endpoint from the internet, so the
# teams-bot app has public ingress; Azure Bot has no private endpoint for
# channel traffic. The OAuth connection setting is a runbook step.
resource "azurerm_bot_service_azure_bot" "this" {
  count = var.teams_bot_enabled ? 1 : 0

  name                    = "bot-rag-${var.name}-${local.uniq}" # bot handles are unique across Azure
  location                = "global"
  resource_group_name     = local.rg_name
  sku                     = "F0" # Teams is a standard channel
  microsoft_app_type      = "SingleTenant"
  microsoft_app_id        = var.bot_app_id
  microsoft_app_tenant_id = var.tenant_id
  endpoint                = "https://rag-teams-bot.${azurerm_container_app_environment.this.default_domain}/api/messages"

  lifecycle {
    precondition {
      condition     = var.bot_app_id != "" && var.tenant_id != ""
      error_message = "bot_app_id and tenant_id must be set when teams_bot_enabled is true."
    }
  }
}

resource "azurerm_bot_channel_ms_teams" "this" {
  count = var.teams_bot_enabled ? 1 : 0

  bot_name            = azurerm_bot_service_azure_bot.this[0].name
  location            = azurerm_bot_service_azure_bot.this[0].location
  resource_group_name = local.rg_name
}
