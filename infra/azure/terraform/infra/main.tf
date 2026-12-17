data "azurerm_resource_group" "this" {
  name = var.resource_group_name
}

data "azurerm_client_config" "current" {}

data "azurerm_subscription" "current" {}

locals {
  # Lowercase hex, stable per resource group and salt.
  uniq     = substr(sha256("${data.azurerm_resource_group.this.id}/${var.name_salt}"), 0, 6)
  rg_name  = data.azurerm_resource_group.this.name
  location = var.location

  role_ids = {
    acr_pull           = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d"
    acr_push           = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/8311e382-0749-4cb8-b61a-304f252e45ec"
    kv_secrets_user    = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6"
    kv_secrets_officer = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
  }
}
