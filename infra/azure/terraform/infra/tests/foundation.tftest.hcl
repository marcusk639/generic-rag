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
    id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.App/managedEnvironments/cae-rag-test"
  }
}

variables {
  name                  = "test"
  name_salt             = ""
  location              = "eastus2"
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

run "the_container_apps_subnet_is_delegated_and_the_endpoint_subnet_allows_private_endpoints" {
  command = plan

  assert {
    condition     = azurerm_subnet.aca.address_prefixes[0] == "10.40.0.0/23"
    error_message = "snet-aca must be cidrsubnet(address_space, 7, 0)"
  }

  assert {
    condition     = azurerm_subnet.aca.delegation[0].service_delegation[0].name == "Microsoft.App/environments"
    error_message = "snet-aca must be delegated to Microsoft.App/environments"
  }

  assert {
    condition     = azurerm_subnet.pe.address_prefixes[0] == "10.40.2.0/24"
    error_message = "snet-pe must be cidrsubnet(address_space, 8, 2)"
  }

  assert {
    condition     = azurerm_subnet.pe.private_endpoint_network_policies == "Disabled"
    error_message = "snet-pe must disable private endpoint network policies"
  }
}

run "all_nine_private_dns_zones_exist_and_are_linked_to_the_vnet" {
  command = plan

  assert {
    condition = toset([for z in azurerm_private_dns_zone.this : z.name]) == toset([
      "privatelink.openai.azure.com",
      "privatelink.blob.core.windows.net",
      "privatelink.vaultcore.azure.net",
      "privatelink.postgres.database.azure.com",
      "privatelink.azurecr.io",
      "privatelink.monitor.azure.com",
      "privatelink.oms.opinsights.azure.com",
      "privatelink.ods.opinsights.azure.com",
      "privatelink.agentsvc.azure-automation.net",
    ])
    error_message = "the nine private DNS zones must exist with their literal names"
  }

  assert {
    condition     = length(azurerm_private_dns_zone_virtual_network_link.this) == 9
    error_message = "every zone must be linked to the VNet"
  }
}

run "key_vault_uses_rbac_purge_protection_and_no_public_network_access" {
  command = plan

  assert {
    condition     = azurerm_key_vault.this.rbac_authorization_enabled == true
    error_message = "Key Vault must use RBAC authorization"
  }

  assert {
    condition     = azurerm_key_vault.this.purge_protection_enabled == true
    error_message = "Key Vault must have purge protection"
  }

  assert {
    condition     = azurerm_key_vault.this.soft_delete_retention_days == 90
    error_message = "Key Vault soft delete must be 90 days"
  }

  assert {
    condition     = azurerm_key_vault.this.public_network_access_enabled == false
    error_message = "Key Vault must not allow public network access"
  }

  assert {
    condition     = azurerm_key_vault.this.network_acls[0].default_action == "Deny" && azurerm_key_vault.this.network_acls[0].bypass == "AzureServices" && length(azurerm_key_vault.this.network_acls[0].ip_rules) == 0
    error_message = "Key Vault ACLs must default-deny with no standing IP rules"
  }
}

run "the_registry_is_premium_with_no_admin_user_and_no_public_network_access" {
  command = plan

  assert {
    condition     = azurerm_container_registry.this.sku == "Premium"
    error_message = "ACR must be Premium for private endpoints"
  }

  assert {
    condition     = azurerm_container_registry.this.admin_enabled == false
    error_message = "ACR admin user must be off"
  }

  assert {
    condition     = azurerm_container_registry.this.public_network_access_enabled == false
    error_message = "ACR must not allow public network access"
  }

  assert {
    condition     = azurerm_container_registry.this.network_rule_set[0].default_action == "Deny" && azurerm_container_registry.this.network_rule_bypass_option == "AzureServices" && azurerm_container_registry.this.data_endpoint_enabled == true
    error_message = "ACR must default-deny, bypass AzureServices and enable data endpoints"
  }

  # D-44: ACR Tasks never bypass the network rules; the in-VNet build runs on
  # an agent pool inside the VNet instead.
  assert {
    condition     = azurerm_container_registry.this.network_rule_bypass_for_tasks_enabled == false
    error_message = "ACR must not let ACR Tasks bypass its network rules"
  }
}

run "key_vault_and_the_registry_have_private_endpoints_for_vault_and_registry" {
  command = plan

  assert {
    condition     = module.key_vault_endpoint.subresource_name == "vault" && module.registry_endpoint.subresource_name == "registry"
    error_message = "endpoints must target the vault and registry subresources"
  }
}

run "role_assignments_grant_acrpull_acrpush_key_vault_secrets_user_and_secrets_officer" {
  command = plan

  assert {
    condition = alltrue([
      for guid in [
        "7f951dda-4ed3-4680-a7ca-43fe172d538d",
        "8311e382-0749-4cb8-b61a-304f252e45ec",
        "4633458b-17de-408a-b874-0445c86b69e6",
        "b86a8fe4-44ce-4948-aee5-eccb2c155cd7",
      ] :
      anytrue([
        for ra in concat(
          values(azurerm_role_assignment.acr_pull),
          [azurerm_role_assignment.acr_push],
          values(azurerm_role_assignment.kv_secrets_user),
          [azurerm_role_assignment.kv_secrets_officer],
        ) : endswith(ra.role_definition_id, guid)
      ])
    ])
    error_message = "each role GUID must end some role_definition_id"
  }

  assert {
    condition     = length(azurerm_role_assignment.acr_pull) == 2 && length(azurerm_role_assignment.kv_secrets_user) == 2
    error_message = "core and edge identities each get AcrPull and Secrets User"
  }
}

run "operators_get_key_vault_secrets_officer_and_acrpush_like_the_deployer" {
  command = plan

  variables {
    operator_principal_ids = [
      "00000000-0000-0000-0000-0000000000a1",
      "00000000-0000-0000-0000-0000000000a2",
    ]
  }

  assert {
    condition     = length(azurerm_role_assignment.kv_secrets_officer_operator) == 2 && length(azurerm_role_assignment.acr_push_operator) == 2
    error_message = "each operator gets one Secrets Officer and one AcrPush assignment"
  }

  assert {
    condition = alltrue([
      for id in ["00000000-0000-0000-0000-0000000000a1", "00000000-0000-0000-0000-0000000000a2"] :
      azurerm_role_assignment.kv_secrets_officer_operator[id].principal_id == id &&
      azurerm_role_assignment.kv_secrets_officer_operator[id].role_definition_id == local.role_ids.kv_secrets_officer &&
      azurerm_role_assignment.acr_push_operator[id].principal_id == id &&
      azurerm_role_assignment.acr_push_operator[id].role_definition_id == local.role_ids.acr_push
    ])
    error_message = "operator assignments must use the subscription-qualified Secrets Officer and AcrPush role ids"
  }
}

run "no_operator_assignments_by_default" {
  command = plan

  assert {
    condition     = length(azurerm_role_assignment.kv_secrets_officer_operator) == 0 && length(azurerm_role_assignment.acr_push_operator) == 0
    error_message = "operator_principal_ids defaults to none"
  }
}

run "operator_principal_ids_must_be_uuids" {
  command = plan

  variables {
    operator_principal_ids = ["alice@example.com"]
  }

  expect_failures = [var.operator_principal_ids]
}

run "the_environment_encrypts_peer_traffic" {
  command = plan

  assert {
    condition     = azurerm_container_app_environment.this.mutual_tls_enabled == true
    error_message = "peer-traffic encryption must be on"
  }

  assert {
    condition     = azurerm_container_app_environment.this.internal_load_balancer_enabled == false && azurerm_container_app_environment.this.logs_destination == "azure-monitor"
    error_message = "external ingress and azure-monitor logs expected (no workspace shared key)"
  }

  assert {
    condition     = azurerm_container_app_environment.this.infrastructure_resource_group_name == "ME_cae-rag-test-${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/"), 0, 6)}"
    error_message = "the infrastructure resource group name must be explicit and unique"
  }

  assert {
    condition     = azurerm_monitor_diagnostic_setting.environment.target_resource_id == azurerm_container_app_environment.this.id && azurerm_monitor_diagnostic_setting.environment.log_analytics_workspace_id == azapi_resource.log_analytics.id
    error_message = "the diagnostic setting must send environment logs to the workspace"
  }
}

run "the_workspace_is_azapi_with_local_auth_disabled" {
  command = plan

  assert {
    condition     = azapi_resource.log_analytics.type == "Microsoft.OperationalInsights/workspaces@2023-09-01" && azapi_resource.log_analytics.body.properties.features.disableLocalAuth == true && azapi_resource.log_analytics.body.properties.sku.name == "PerGB2018"
    error_message = "workspace must be azapi with disableLocalAuth"
  }

  assert {
    condition     = alltrue([for v in values(local.role_ids) : startswith(v, "/subscriptions/00000000-0000-0000-0000-000000000000/providers/")])
    error_message = "role definition ids must be subscription-qualified"
  }
}

run "app_insights_ingests_only_through_the_private_link_scope_when_enabled" {
  command = plan

  variables {
    app_insights_enabled = true
  }

  assert {
    condition     = azurerm_monitor_private_link_scope.this[0].ingestion_access_mode == "PrivateOnly" && azurerm_monitor_private_link_scope.this[0].query_access_mode == "Open"
    error_message = "AMPLS must be PrivateOnly for ingestion and Open for query"
  }

  assert {
    condition     = azurerm_application_insights.this[0].internet_ingestion_enabled == false
    error_message = "App Insights must refuse public ingestion"
  }

  assert {
    condition     = module.monitor_endpoint[0].subresource_name == "azuremonitor"
    error_message = "an azuremonitor private endpoint is required"
  }

  assert {
    condition     = length(module.monitor_endpoint[0].private_dns_zone_ids) == 5
    error_message = "the monitor endpoint DNS group lists monitor, oms, ods, agentsvc and blob zones"
  }
}

run "app_insights_resources_are_absent_when_disabled" {
  command = plan

  variables {
    app_insights_enabled = false
  }

  assert {
    condition     = length(azurerm_monitor_private_link_scope.this) == 0 && length(azurerm_application_insights.this) == 0
    error_message = "no AMPLS or component when disabled"
  }

  assert {
    condition     = output.app_insights_connection_string == ""
    error_message = "connection string output must be empty when disabled"
  }
}

run "unique_names_baseline" {
  command = plan

  variables {
    name_salt = "aaaa"
  }

  assert {
    condition     = can(regex("^kv-rag-test-[0-9a-f]{6}$", azurerm_key_vault.this.name))
    error_message = "Key Vault name must be kv-rag-<name>-<uniq6>"
  }
}

run "globally_unique_names_change_with_name_salt" {
  command = plan

  variables {
    name_salt = "bbbb"
  }

  assert {
    condition     = azurerm_key_vault.this.name != run.unique_names_baseline.key_vault_name
    error_message = "a different name_salt must change the Key Vault name"
  }
}
