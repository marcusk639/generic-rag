output "acr_login_server" {
  value = azurerm_container_registry.this.login_server
}

output "acr_name" {
  value = azurerm_container_registry.this.name
}

output "key_vault_name" {
  value = azurerm_key_vault.this.name
}

output "key_vault_uri" {
  value = azurerm_key_vault.this.vault_uri
}

output "core_identity_id" {
  value = azurerm_user_assigned_identity.this["core"].id
}

output "core_identity_client_id" {
  value = azurerm_user_assigned_identity.this["core"].client_id
}

output "core_identity_principal_id" {
  value = azurerm_user_assigned_identity.this["core"].principal_id
}

output "edge_identity_principal_id" {
  value = azurerm_user_assigned_identity.this["edge"].principal_id
}

output "edge_identity_id" {
  value = azurerm_user_assigned_identity.this["edge"].id
}

output "edge_identity_client_id" {
  value = azurerm_user_assigned_identity.this["edge"].client_id
}

output "container_apps_environment_id" {
  value = azurerm_container_app_environment.this.id
}

output "container_apps_default_domain" {
  value = azurerm_container_app_environment.this.default_domain
}

output "app_insights_connection_string" {
  value     = var.app_insights_enabled ? azurerm_application_insights.this[0].connection_string : ""
  sensitive = true
}

output "openai_endpoint" {
  value = trimsuffix(azurerm_cognitive_account.openai.endpoint, "/")
}

output "openai_account_name" {
  value = azurerm_cognitive_account.openai.name
}

output "openai_embedding_deployment" {
  value = azurerm_cognitive_deployment.embedding.name
}

output "openai_generation_deployment" {
  value = var.generation_enabled ? azurerm_cognitive_deployment.generation[0].name : ""
}

output "postgres_fqdn" {
  value = azurerm_postgresql_flexible_server.this.fqdn
}

output "postgres_server_name" {
  value = azurerm_postgresql_flexible_server.this.name
}

output "postgres_admin_user" {
  # "" for a server created with password auth off (no administrator login).
  value = try(coalesce(azurerm_postgresql_flexible_server.this.administrator_login), "")
}

output "postgres_database" {
  value = azurerm_postgresql_flexible_server_database.rag.name
}

output "blob_account_url" {
  value = "https://${azapi_resource.storage.name}.blob.${local.storage_suffix}"
}

output "blob_account_name" {
  value = azapi_resource.storage.name
}

output "blob_container" {
  value = azapi_resource.originals.name
}

output "ci_runner_job_name" {
  value = local.ci_vnet ? module.ci_runner[0].job_name : ""
}

output "ci_identity_client_id" {
  value = local.ci_vnet ? module.ci_runner[0].identity_client_id : ""
}

output "ci_identity_principal_id" {
  value = local.ci_vnet ? module.ci_runner[0].identity_principal_id : ""
}

output "bot_name" {
  value = var.teams_bot_enabled ? azurerm_bot_service_azure_bot.this[0].name : ""
}
