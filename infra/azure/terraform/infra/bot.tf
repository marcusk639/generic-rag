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
    # Task E3: the Agents SDK bot and the Azure Bot resource are unverified in
    # Azure Government / GCC High until the runbook acceptance check passes.
    precondition {
      condition     = var.environment != "usgovernment" || var.bot_gov_acceptance
      error_message = "The Teams bot is unverified in Azure Government: set auth.bot.govAcceptance (bot_gov_acceptance) and run the GCC High acceptance check in AZURE-DEPLOYMENT.md section 13."
    }
  }
}

resource "azurerm_bot_channel_ms_teams" "this" {
  count = var.teams_bot_enabled ? 1 : 0

  bot_name            = azurerm_bot_service_azure_bot.this[0].name
  location            = azurerm_bot_service_azure_bot.this[0].location
  resource_group_name = local.rg_name
}

# Bot state (E2): the SDK sign-in state, conversation history and token-exchange
# claims, shared by every rag-teams-bot replica (BOT_STATE_CONTAINER_URL; the
# app spec names the same container). The edge identity may read and write this
# container only; the originals container stays core-only.
resource "azapi_resource" "teams_bot_state" {
  count = var.teams_bot_enabled ? 1 : 0

  type      = "Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01"
  name      = "teams-bot-state"
  parent_id = "${azapi_resource.storage.id}/blobServices/default"

  body = {
    properties = {
      publicAccess = "None"
    }
  }

  response_export_values = []

  depends_on = [azapi_update_resource.blob_service]
}

resource "azurerm_role_assignment" "bot_state_contributor" {
  count = var.teams_bot_enabled ? 1 : 0

  scope              = "${azapi_resource.storage.id}/blobServices/default/containers/${azapi_resource.teams_bot_state[0].name}"
  role_definition_id = local.role_ids.blob_contributor
  principal_id       = azurerm_user_assigned_identity.this["edge"].principal_id
  principal_type     = "ServicePrincipal"
}

# Blob versioning is on for the whole account, so every history write keeps the
# previous copy. History is ephemeral (decision B0): superseded versions go after
# a day and state untouched for 30 days goes too. The rule matches only the bot
# state container. An account has one management policy; a later rule for
# another container belongs in this resource.
resource "azapi_resource" "blob_lifecycle" {
  count = var.teams_bot_enabled ? 1 : 0

  type      = "Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01"
  name      = "default"
  parent_id = azapi_resource.storage.id

  body = {
    properties = {
      policy = {
        rules = [{
          enabled = true
          name    = "teams-bot-state-expiry"
          type    = "Lifecycle"
          definition = {
            filters = {
              blobTypes   = ["blockBlob"]
              prefixMatch = ["teams-bot-state/"]
            }
            actions = {
              baseBlob = { delete = { daysAfterModificationGreaterThan = 30 } }
              version  = { delete = { daysAfterCreationGreaterThan = 1 } }
            }
          }
        }]
      }
    }
  }

  response_export_values = []

  depends_on = [azapi_resource.teams_bot_state]
}
