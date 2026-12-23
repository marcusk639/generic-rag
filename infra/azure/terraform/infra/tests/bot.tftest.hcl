mock_provider "azurerm" {}
mock_provider "azapi" {}

override_data {
  target = data.azurerm_resource_group.this
  values = {
    id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test"
    name     = "rg-rag-test"
    location = "eastus2"
  }
}

override_data {
  target = data.azurerm_client_config.current
  values = {
    tenant_id = "00000000-0000-0000-0000-0000000000aa"
  }
}

override_data {
  target = data.azurerm_subscription.current
  values = {
    id = "/subscriptions/00000000-0000-0000-0000-000000000000"
  }
}

override_resource {
  target          = azapi_resource.log_analytics
  override_during = plan
  values = {
    id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.OperationalInsights/workspaces/log-rag-test"
  }
}

override_resource {
  target          = azurerm_container_app_environment.this
  override_during = plan
  values = {
    id             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.App/managedEnvironments/cae-rag-test"
    default_domain = "test.eastus2.azurecontainerapps.io"
  }
}

variables {
  name                          = "test"
  name_salt                     = ""
  location                      = "eastus2"
  resource_group_name           = "rg-rag-test"
  address_space                 = "10.40.0.0/16"
  deployer_principal_id         = "00000000-0000-0000-0000-000000000001"
  app_insights_enabled          = true
  openai_sku_name               = "DataZoneStandard"
  embedding_capacity_k          = 100
  generation_enabled            = true
  generation_model              = "gpt-5-mini"
  generation_version            = "2025-08-07"
  generation_capacity_k         = 100
  generation_sku_name           = "DataZoneStandard"
  postgres_sku_name             = "GP_Standard_D2ds_v5"
  postgres_storage_mb           = 131072
  postgres_high_availability    = false
  postgres_geo_redundant_backup = false
  postgres_admin_password       = "Aa1-test-only-value"
  teams_bot_enabled             = true
  tenant_id                     = "00000000-0000-0000-0000-000000000002"
  bot_app_id                    = "00000000-0000-0000-0000-000000000006"
}

run "the_bot_is_single_tenant_with_the_teams_channel_and_the_api_messages_endpoint" {
  command = plan

  assert {
    condition     = length(azurerm_bot_service_azure_bot.this) == 1
    error_message = "one Azure Bot is created when teams_bot_enabled is true"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].name == "bot-rag-test-${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/"), 0, 6)}"
    error_message = "the bot is named bot-rag-<name>-<uniq> from the resource group id and salt"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].location == "global" && azurerm_bot_service_azure_bot.this[0].sku == "F0"
    error_message = "the bot is global, F0"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].microsoft_app_type == "SingleTenant"
    error_message = "the bot is single-tenant"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].microsoft_app_id == "00000000-0000-0000-0000-000000000006" && azurerm_bot_service_azure_bot.this[0].microsoft_app_tenant_id == "00000000-0000-0000-0000-000000000002"
    error_message = "the bot uses bot_app_id and tenant_id"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].endpoint == "https://rag-teams-bot.test.eastus2.azurecontainerapps.io/api/messages"
    error_message = "the endpoint is the teams-bot FQDN on the environment default domain plus /api/messages"
  }

  assert {
    condition     = length(azurerm_bot_channel_ms_teams.this) == 1 && azurerm_bot_channel_ms_teams.this[0].bot_name == azurerm_bot_service_azure_bot.this[0].name
    error_message = "the Teams channel is enabled on that bot"
  }
}

run "a_different_name_salt_changes_the_bot_name" {
  command = plan

  variables {
    name_salt = "b"
  }

  assert {
    condition     = azurerm_bot_service_azure_bot.this[0].name == "bot-rag-test-${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/b"), 0, 6)}" && azurerm_bot_service_azure_bot.this[0].name != "bot-rag-test-${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/"), 0, 6)}"
    error_message = "name_salt changes the globally unique bot name"
  }
}

run "an_enabled_bot_without_an_app_id_or_tenant_is_refused" {
  command = plan

  variables {
    bot_app_id = ""
  }

  expect_failures = [azurerm_bot_service_azure_bot.this]
}

run "no_bot_exists_when_teams_bot_enabled_is_false" {
  command = plan

  variables {
    teams_bot_enabled = false
    tenant_id         = ""
    bot_app_id        = ""
  }

  assert {
    condition     = length(azurerm_bot_service_azure_bot.this) == 0 && length(azurerm_bot_channel_ms_teams.this) == 0
    error_message = "no bot resources when teams_bot_enabled is false"
  }

  assert {
    condition     = output.bot_name == ""
    error_message = "bot_name is empty when the bot is off"
  }
}
