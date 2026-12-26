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
  name                            = "test"
  name_salt                       = ""
  location                        = "eastus2"
  resource_group_name             = "rg-rag-test"
  address_space                   = "10.40.0.0/16"
  deployer_principal_id           = "00000000-0000-0000-0000-000000000001"
  app_insights_enabled            = true
  openai_sku_name                 = "DataZoneStandard"
  embedding_capacity_k            = 100
  generation_enabled              = true
  generation_model                = "gpt-5-mini"
  generation_version              = "2025-08-07"
  generation_capacity_k           = 100
  generation_sku_name             = "GlobalStandard"
  postgres_sku_name               = "GP_Standard_D2ds_v5"
  postgres_storage_mb             = 131072
  postgres_high_availability      = false
  postgres_geo_redundant_backup   = false
  postgres_admin_password_version = 1
  postgres_admin_password         = "Aa1-test-password-not-real"
  teams_bot_enabled               = false
  tenant_id                       = ""
  bot_app_id                      = ""
}

run "the_openai_account_disables_keys_and_public_access" {
  command = plan

  assert {
    condition     = azurerm_cognitive_account.openai.kind == "OpenAI" && azurerm_cognitive_account.openai.sku_name == "S0"
    error_message = "the account must be an OpenAI S0 account"
  }

  assert {
    condition     = azurerm_cognitive_account.openai.local_auth_enabled == false && azurerm_cognitive_account.openai.public_network_access_enabled == false
    error_message = "key auth and public network access must be off"
  }

  assert {
    condition     = azurerm_cognitive_account.openai.custom_subdomain_name == azurerm_cognitive_account.openai.name
    error_message = "the custom subdomain (required for Entra auth) must equal the account name"
  }

  assert {
    condition     = azurerm_cognitive_account.openai.network_acls[0].default_action == "Deny"
    error_message = "network ACLs must default to Deny"
  }

  assert {
    condition     = azurerm_cognitive_account.openai.name == "oai-rag-test-${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/"), 0, 6)}"
    error_message = "account name must be oai-rag-<name>-<uniq6>"
  }
}

run "the_embedding_deployment_is_text_embedding_3_large_version_1" {
  command = plan

  assert {
    condition     = azurerm_cognitive_deployment.embedding.name == "text-embedding-3-large"
    error_message = "embedding deployment name"
  }

  assert {
    condition     = azurerm_cognitive_deployment.embedding.model[0].format == "OpenAI" && azurerm_cognitive_deployment.embedding.model[0].name == "text-embedding-3-large" && azurerm_cognitive_deployment.embedding.model[0].version == "1"
    error_message = "embedding model must be OpenAI text-embedding-3-large version 1"
  }

  assert {
    condition     = azurerm_cognitive_deployment.embedding.sku[0].name == "DataZoneStandard" && azurerm_cognitive_deployment.embedding.sku[0].capacity == 100
    error_message = "embedding SKU must follow openai_sku_name and embedding_capacity_k"
  }

  assert {
    condition     = azurerm_cognitive_deployment.embedding.version_upgrade_option == "NoAutoUpgrade" && azurerm_cognitive_deployment.generation[0].version_upgrade_option == "NoAutoUpgrade"
    error_message = "deployments must pin their model version (NoAutoUpgrade)"
  }

  assert {
    condition     = length(azurerm_cognitive_deployment.generation) == 1 && azurerm_cognitive_deployment.generation[0].name == "gpt-5-mini" && azurerm_cognitive_deployment.generation[0].model[0].version == "2025-08-07"
    error_message = "the generation deployment must follow the generation_* variables"
  }

  assert {
    condition     = azurerm_cognitive_deployment.generation[0].sku[0].name == "GlobalStandard" && azurerm_cognitive_deployment.generation[0].sku[0].capacity == 100
    error_message = "generation SKU must follow generation_sku_name, independent of the embedding's openai_sku_name"
  }
}

run "search_only_settings_create_no_generation_deployment" {
  command = plan

  variables {
    generation_enabled    = false
    generation_model      = ""
    generation_version    = ""
    generation_capacity_k = 0
  }

  assert {
    condition     = length(azurerm_cognitive_deployment.generation) == 0
    error_message = "no generation deployment when generation is disabled"
  }

  assert {
    condition     = output.openai_generation_deployment == ""
    error_message = "the generation output must be empty when search-only"
  }
}

run "postgres_16_allow_lists_vector_pg_trgm_and_uuid_ossp" {
  command = plan

  assert {
    condition     = azurerm_postgresql_flexible_server.this.version == "16"
    error_message = "Postgres major version must be 16"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server_configuration.extensions.name == "azure.extensions" && azurerm_postgresql_flexible_server_configuration.extensions.value == "VECTOR,PG_TRGM,UUID-OSSP"
    error_message = "azure.extensions must allow-list VECTOR,PG_TRGM,UUID-OSSP"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server_configuration.secure_transport.name == "require_secure_transport" && azurerm_postgresql_flexible_server_configuration.secure_transport.value == "ON"
    error_message = "require_secure_transport must be ON"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server_database.rag.name == "rag" && azurerm_postgresql_flexible_server_database.rag.charset == "UTF8" && azurerm_postgresql_flexible_server_database.rag.collation == "en_US.utf8"
    error_message = "database rag must be UTF8 en_US.utf8"
  }
}

run "postgres_keeps_35_days_of_backups_no_public_access_and_takes_the_password_write_only" {
  command = plan

  assert {
    condition     = azurerm_postgresql_flexible_server.this.backup_retention_days == 35 && azurerm_postgresql_flexible_server.this.public_network_access_enabled == false
    error_message = "35-day backups and no public network access"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this.administrator_password_wo_version == 1
    error_message = "administrator_password_wo_version must follow postgres_admin_password_version"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this.administrator_password == null
    error_message = "the plan must hold no administrator_password"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this.administrator_login == "ragadmin" && azurerm_postgresql_flexible_server.this.authentication[0].password_auth_enabled == true
    error_message = "admin login ragadmin with password auth"
  }

  assert {
    condition     = length(azurerm_postgresql_flexible_server.this.high_availability) == 0
    error_message = "no HA block when highAvailability is off"
  }
}

run "postgres_high_availability_adds_a_zone_redundant_block" {
  command = plan

  variables {
    postgres_high_availability = true
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this.high_availability[0].mode == "ZoneRedundant"
    error_message = "HA must be ZoneRedundant"
  }
}

run "storage_refuses_shared_keys_public_blobs_and_public_network_access" {
  command = plan

  assert {
    condition     = azapi_resource.storage.body.properties.allowSharedKeyAccess == false && azapi_resource.storage.body.properties.allowBlobPublicAccess == false && azapi_resource.storage.body.properties.publicNetworkAccess == "Disabled"
    error_message = "shared keys, public blobs and public network access must be off"
  }

  assert {
    condition     = azapi_resource.storage.body.properties.minimumTlsVersion == "TLS1_2" && azapi_resource.storage.body.properties.supportsHttpsTrafficOnly == true && azapi_resource.storage.body.kind == "StorageV2" && azapi_resource.storage.body.sku.name == "Standard_ZRS"
    error_message = "StorageV2 ZRS, HTTPS only, TLS 1.2"
  }

  assert {
    condition     = azapi_resource.storage.body.properties.networkAcls.defaultAction == "Deny" && azapi_resource.storage.body.properties.networkAcls.bypass == "AzureServices"
    error_message = "network rules must default to Deny and bypass AzureServices"
  }

  assert {
    condition     = azapi_update_resource.blob_service.body.properties.isVersioningEnabled == true && azapi_update_resource.blob_service.body.properties.deleteRetentionPolicy.days == 30 && azapi_update_resource.blob_service.body.properties.containerDeleteRetentionPolicy.days == 30
    error_message = "versioning on, 30-day blob and container delete retention"
  }

  assert {
    condition     = azapi_resource.storage.name == "stragtest${substr(sha256("/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/"), 0, 8)}"
    error_message = "storage name must be strag<name><uniq8>"
  }

  assert {
    condition     = azapi_resource.originals.name == "originals" && azapi_resource.originals.body.properties.publicAccess == "None"
    error_message = "private container originals"
  }

  assert {
    condition     = output.blob_account_url == "https://${azapi_resource.storage.name}.blob.core.windows.net"
    error_message = "blob_account_url must be https://<name>.blob.core.windows.net with no trailing slash"
  }
}

run "private_endpoints_exist_for_account_postgresqlserver_and_blob" {
  command = plan

  assert {
    condition     = module.openai_endpoint.subresource_name == "account" && module.postgres_endpoint.subresource_name == "postgresqlServer" && module.blob_endpoint.subresource_name == "blob"
    error_message = "endpoints must target account, postgresqlServer and blob"
  }

  assert {
    condition     = azurerm_private_dns_zone.this["openai"].name == "privatelink.openai.azure.com" && azurerm_private_dns_zone.this["postgres"].name == "privatelink.postgres.database.azure.com" && azurerm_private_dns_zone.this["blob"].name == "privatelink.blob.core.windows.net"
    error_message = "the endpoints' zones must be the openai, postgres and blob privatelink zones"
  }

  assert {
    condition     = length(module.openai_endpoint.private_dns_zone_ids) == 1 && length(module.postgres_endpoint.private_dns_zone_ids) == 1 && length(module.blob_endpoint.private_dns_zone_ids) == 1
    error_message = "each endpoint must register in exactly one private DNS zone"
  }
}

run "the_core_identity_gets_openai_user_blob_data_contributor_and_blob_delegator" {
  command = plan

  assert {
    condition = alltrue([
      for guid in [
        "5e0bd9bd-7b93-4f28-af87-19fc36ad61bd",
        "ba92f5b4-2d11-453d-a403-e96b0029c9fe",
        "db58b8e5-c6ad-4a2a-8342-4190687cbf4a",
      ] :
      anytrue([
        for ra in [
          azurerm_role_assignment.openai_user,
          azurerm_role_assignment.blob_contributor,
          azurerm_role_assignment.blob_delegator,
        ] : endswith(ra.role_definition_id, guid)
      ])
    ])
    error_message = "each role GUID must end some role_definition_id"
  }

  assert {
    condition     = alltrue([for v in values(local.role_ids) : startswith(v, "/subscriptions/00000000-0000-0000-0000-000000000000/providers/")])
    error_message = "role definition ids must be subscription-qualified"
  }
}

run "postgres_password_only_by_default" {

  command = plan



  assert {

    condition = azurerm_postgresql_flexible_server.this.authentication[0].active_directory_auth_enabled == false

    error_message = "Entra auth must stay off unless postgres_entra_auth is set"

  }



  assert {

    condition = length(azurerm_postgresql_flexible_server_active_directory_administrator.core) == 0

    error_message = "no Entra administrator without Entra auth"

  }

}



run "postgres_entra_auth_makes_the_core_identity_the_entra_admin" {

  command = plan



  variables {

    postgres_entra_auth = true

    postgres_password_auth = false

  }



  assert {

    condition = azurerm_postgresql_flexible_server.this.authentication[0].active_directory_auth_enabled && !azurerm_postgresql_flexible_server.this.authentication[0].password_auth_enabled

    error_message = "Entra auth on and password auth off after cutover"

  }

  assert {
    condition     = local.postgres_admin_login == null
    error_message = "no administrator login with password auth off: azurerm refuses one at creation, and null is a no-op on an existing server"
  }



  assert {

    condition = azurerm_postgresql_flexible_server_active_directory_administrator.core[0].principal_name == "id-rag-test-core" && azurerm_postgresql_flexible_server_active_directory_administrator.core[0].principal_type == "ServicePrincipal"

    error_message = "the core identity must be the Entra administrator"

  }

}
