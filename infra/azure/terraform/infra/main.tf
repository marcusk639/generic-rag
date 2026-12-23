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

  ci_vnet = var.ci_runner == "vnet"
}

# D-43: the in-VNet GitHub Actions runner. Its `ci` identity holds what the
# deployer holds today, narrowed (modules/ci-runner/main.tf). It can assign only
# the roles in local.role_ids, which are every role this root and apps assign.
module "ci_runner" {
  source = "../modules/ci-runner"
  count  = local.ci_vnet ? 1 : 0

  name                         = var.name
  location                     = local.location
  resource_group_id            = data.azurerm_resource_group.this.id
  resource_group_name          = local.rg_name
  subscription_id              = data.azurerm_subscription.current.id
  container_app_environment_id = azurerm_container_app_environment.this.id
  registry_id                  = azurerm_container_registry.this.id
  registry_login_server        = azurerm_container_registry.this.login_server
  key_vault_id                 = azurerm_key_vault.this.id
  key_vault_uri                = azurerm_key_vault.this.vault_uri
  image_tag                    = var.ci_runner_image_tag
  github_repo                  = var.ci_github_repo
  github_app_id                = var.ci_github_app_id
  github_installation_id       = var.ci_github_installation_id
  assignable_role_ids          = values(local.role_ids)
}

# The state account predates the VNet and is closed to the public (runbook
# section 2). The in-VNet runner reaches it here instead of through a lease.
module "state_endpoint" {
  source = "../modules/private-endpoint"
  count  = local.ci_vnet ? 1 : 0

  name                 = "pe-rag-${var.name}-tfstate"
  location             = local.location
  resource_group_name  = local.rg_name
  subnet_id            = azurerm_subnet.pe.id
  target_resource_id   = var.terraform_state_account_id
  subresource_name     = "blob"
  private_dns_zone_ids = [azurerm_private_dns_zone.this["blob"].id]
}
