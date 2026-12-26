output "job_id" {
  value = azurerm_container_app_job.runner.id
}

output "job_name" {
  value = azurerm_container_app_job.runner.name
}

output "container_app_environment_id" {
  value = azurerm_container_app_job.runner.container_app_environment_id
}

# "Event" only when the job has an event trigger and neither a manual nor a schedule trigger.
output "trigger_type" {
  value = (
    length(azurerm_container_app_job.runner.event_trigger_config) == 1 &&
    length(azurerm_container_app_job.runner.manual_trigger_config) == 0 &&
    length(azurerm_container_app_job.runner.schedule_trigger_config) == 0
  ) ? "Event" : "other"
}

output "scale_rules" {
  value = azurerm_container_app_job.runner.event_trigger_config[0].scale[0].rules
}

output "image" {
  value = azurerm_container_app_job.runner.template[0].container[0].image
}

# Plain (non-secret) environment of the runner container.
output "env" {
  value = {
    for e in azurerm_container_app_job.runner.template[0].container[0].env : e.name => e.value
    if e.secret_name == null || e.secret_name == ""
  }
}

output "key_vault_secret_ids" {
  value = { for s in azurerm_container_app_job.runner.secret : s.name => s.key_vault_secret_id }
}

output "role_assignment_condition" {
  value = azurerm_role_assignment.role_assignments.condition
}

output "acr_push_scope" {
  value = azurerm_role_assignment.acr_push.scope
}

output "identity_id" {
  value = azurerm_user_assigned_identity.ci.id
}

output "identity_client_id" {
  value = azurerm_user_assigned_identity.ci.client_id
}

output "identity_principal_id" {
  value = azurerm_user_assigned_identity.ci.principal_id
}
