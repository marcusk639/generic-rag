mock_provider "azurerm" {}
mock_provider "azapi" {}

override_data {
  target = data.azurerm_resource_group.this
  values = {
    id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test"
    name     = "rg-rag-test"
    location = "usgovvirginia"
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
    id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.App/managedEnvironments/cae-rag-test"
  }
}

variables {
  environment           = "usgovernment"
  name                  = "test"
  name_salt             = ""
  location              = "usgovvirginia"
  resource_group_name   = "rg-rag-test"
  address_space         = "10.40.0.0/16"
  deployer_principal_id = "00000000-0000-0000-0000-000000000001"
  app_insights_enabled  = true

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
  postgres_admin_password       = "Aa1-test-password-not-real"
  teams_bot_enabled             = false
  tenant_id                     = ""
  bot_app_id                    = ""
}

run "gov_zones" {
  command = plan

  assert {
    condition = toset([for z in azurerm_private_dns_zone.this : z.name]) == toset([
      "privatelink.cognitiveservices.azure.us",
      "privatelink.blob.core.usgovcloudapi.net",
      "privatelink.vaultcore.usgovcloudapi.net",
      "privatelink.postgres.database.usgovcloudapi.net",
      "privatelink.azurecr.us",
      "privatelink.monitor.azure.us",
      "privatelink.oms.opinsights.azure.us",
      "privatelink.ods.opinsights.azure.us",
      "privatelink.agentsvc.azure-automation.us",
    ])
    error_message = "the nine Azure Government private DNS zones must exist with their literal names"
  }

  assert {
    condition     = endswith(output.blob_account_url, ".blob.core.usgovcloudapi.net")
    error_message = "the blob URL must use the Government storage suffix"
  }
}

run "gov_refuses_global_standard" {
  command = plan

  variables {
    openai_sku_name = "GlobalStandard"
  }

  expect_failures = [var.openai_sku_name]
}

run "gov_refuses_global_standard_for_generation" {
  command = plan

  variables {
    generation_sku_name = "GlobalStandard"
  }

  expect_failures = [var.generation_sku_name]
}

# The Teams bot is unverified in GCC High (Task E3): Terraform refuses the Azure
# Bot in usgovernment unless the operator acknowledges it (bot_gov_acceptance,
# from settings auth.bot.govAcceptance).
run "gov_refuses_the_bot_without_the_acceptance_acknowledgement" {
  command = plan

  variables {
    teams_bot_enabled = true
    tenant_id         = "00000000-0000-0000-0000-000000000002"
    bot_app_id        = "00000000-0000-0000-0000-000000000006"
  }

  expect_failures = [azurerm_bot_service_azure_bot.this]
}

run "gov_plans_the_bot_once_acknowledged" {
  command = plan

  variables {
    teams_bot_enabled  = true
    tenant_id          = "00000000-0000-0000-0000-000000000002"
    bot_app_id         = "00000000-0000-0000-0000-000000000006"
    bot_gov_acceptance = true
  }

  assert {
    condition     = length(azurerm_bot_service_azure_bot.this) == 1 && length(azurerm_bot_channel_ms_teams.this) == 1
    error_message = "an acknowledged Government bot is planned with its Teams channel"
  }
}
