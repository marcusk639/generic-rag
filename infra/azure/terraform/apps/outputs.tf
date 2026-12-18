output "app_names" {
  description = "Names of the apps and jobs in this state."
  value = concat(
    [for a in azurerm_container_app.app : a.name],
    [for j in azurerm_container_app_job.job : j.name],
  )
}
