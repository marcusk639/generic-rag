data "azurerm_resource_group" "this" {
  name = var.resource_group_name
}

data "azurerm_client_config" "current" {}

data "azurerm_subscription" "current" {}

locals {
  # Lowercase hex, stable per resource group and salt.
  uniq     = substr(sha256("${data.azurerm_resource_group.this.id}/${var.name_salt}"), 0, 6)
  uniq8    = substr(sha256("${data.azurerm_resource_group.this.id}/${var.name_salt}"), 0, 8)
  rg_name  = data.azurerm_resource_group.this.name
  location = var.location

  role_ids = {
    acr_pull           = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d"
    acr_push           = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/8311e382-0749-4cb8-b61a-304f252e45ec"
    kv_secrets_user    = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6"
    kv_secrets_officer = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
    openai_user        = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/5e0bd9bd-7b93-4f28-af87-19fc36ad61bd"
    blob_contributor   = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/ba92f5b4-2d11-453d-a403-e96b0029c9fe"
    blob_delegator     = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/db58b8e5-c6ad-4a2a-8342-4190687cbf4a"
  }
}
