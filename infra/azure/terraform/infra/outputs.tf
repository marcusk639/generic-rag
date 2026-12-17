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
