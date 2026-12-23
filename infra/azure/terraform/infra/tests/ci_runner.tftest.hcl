# The in-VNet GitHub Actions runner (D-43, Task F1): an event-triggered
# Container Apps job with the KEDA github-runner scaler, a `ci` identity, and a
# private endpoint on the Terraform state account.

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

override_resource {
  target          = azurerm_container_registry.this
  override_during = plan
  values = {
    id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.ContainerRegistry/registries/acrragtest"
    login_server = "acrragtest.azurecr.io"
  }
}

override_resource {
  target          = azurerm_key_vault.this
  override_during = plan
  values = {
    id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.KeyVault/vaults/kv-rag-test"
    vault_uri = "https://kv-rag-test.vault.azure.net/"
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

  terraform_state_account_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-tfstate/providers/Microsoft.Storage/storageAccounts/stragtfstatetest"
  ci_github_repo             = "example-org/rag-system"
}

run "github_hosted_creates_no_runner_and_no_state_endpoint" {
  command = plan

  assert {
    condition     = length(module.ci_runner) == 0 && length(module.state_endpoint) == 0
    error_message = "the default GitHub-hosted runner must create neither the runner job nor the state endpoint"
  }

  assert {
    condition     = output.ci_runner_job_name == "" && output.ci_identity_client_id == ""
    error_message = "without the in-VNet runner the ci outputs are empty"
  }
}

run "runner_job_has_no_ingress" {
  command = plan

  variables {
    ci_runner                 = "vnet"
    ci_github_app_id          = "123456"
    ci_github_installation_id = "7890123"
    ci_runner_image_tag       = "2026-12-23"
  }

  # A Container Apps job has no ingress at all (the source test in
  # test/terraform.test.ts checks the module declares no container app and no
  # ingress block); here: it is an event-triggered job, never manual or
  # scheduled, pulling its image from the environment's private registry.
  assert {
    condition     = module.ci_runner[0].job_name == "rag-ci-runner"
    error_message = "the runner job must be named rag-ci-runner"
  }

  assert {
    condition     = module.ci_runner[0].trigger_type == "Event"
    error_message = "the runner must be an event-triggered job"
  }

  assert {
    condition     = module.ci_runner[0].image == "acrragtest.azurecr.io/rag-ci-runner:2026-12-23"
    error_message = "the runner image must come from the environment's registry at the pinned tag"
  }

  assert {
    condition     = module.ci_runner[0].container_app_environment_id == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.App/managedEnvironments/cae-rag-test"
    error_message = "the runner must run in the VNet-integrated Container Apps environment (the apps subnet)"
  }

  assert {
    condition     = module.ci_runner[0].env["RAG_RUNNER_IN_VNET"] == "1"
    error_message = "the runner must set RAG_RUNNER_IN_VNET=1 (Task F2 skips leases on it)"
  }
}

run "scale_rule_type_is_github_runner_with_labels_rag_vnet" {
  command = plan

  variables {
    ci_runner                 = "vnet"
    ci_github_app_id          = "123456"
    ci_github_installation_id = "7890123"
    ci_runner_image_tag       = "2026-12-23"
  }

  assert {
    condition     = length(module.ci_runner[0].scale_rules) == 1 && module.ci_runner[0].scale_rules[0].custom_rule_type == "github-runner"
    error_message = "the job must have exactly one github-runner scale rule"
  }

  assert {
    condition = module.ci_runner[0].scale_rules[0].metadata == tomap({
      owner                     = "example-org"
      repos                     = "rag-system"
      runnerScope               = "repo"
      labels                    = "self-hosted,rag-vnet"
      targetWorkflowQueueLength = "1"
      applicationID             = "123456"
      installationID            = "7890123"
    })
    error_message = "the scale rule metadata must use the KEDA github-runner GitHub App keys and the labels self-hosted,rag-vnet"
  }

  assert {
    condition = (
      length(module.ci_runner[0].scale_rules[0].authentication) == 1 &&
      module.ci_runner[0].scale_rules[0].authentication[0].trigger_parameter == "appKey" &&
      module.ci_runner[0].scale_rules[0].authentication[0].secret_name == "github-app-key"
    )
    error_message = "the scaler must authenticate with the GitHub App key (appKey from secret github-app-key), never a PAT"
  }

  assert {
    condition     = module.ci_runner[0].key_vault_secret_ids["github-app-key"] == "https://kv-rag-test.vault.azure.net/secrets/github-app-key"
    error_message = "github-app-key must be a versionless Key Vault reference, read with the job's identity"
  }
}

run "state_account_gets_a_private_endpoint_when_ci_runner_is_vnet" {
  command = plan

  variables {
    ci_runner                 = "vnet"
    ci_github_app_id          = "123456"
    ci_github_installation_id = "7890123"
    ci_runner_image_tag       = "2026-12-23"
  }

  assert {
    condition     = length(module.state_endpoint) == 1 && module.state_endpoint[0].subresource_name == "blob"
    error_message = "the Terraform state account must get one blob private endpoint"
  }

  assert {
    condition     = module.state_endpoint[0].target_resource_id == var.terraform_state_account_id
    error_message = "the endpoint must target the Terraform state account"
  }
}

run "ci_identity_can_assign_only_the_roles_terraform_assigns" {
  command = plan

  variables {
    ci_runner                 = "vnet"
    ci_github_app_id          = "123456"
    ci_github_installation_id = "7890123"
    ci_runner_image_tag       = "2026-12-23"
  }

  assert {
    condition = alltrue([for g in [
      "7f951dda-4ed3-4680-a7ca-43fe172d538d", # AcrPull
      "8311e382-0749-4cb8-b61a-304f252e45ec", # AcrPush
      "4633458b-17de-408a-b874-0445c86b69e6", # Key Vault Secrets User
      "b86a8fe4-44ce-4948-aee5-eccb2c155cd7", # Key Vault Secrets Officer
      "5e0bd9bd-7b93-4f28-af87-19fc36ad61bd", # Cognitive Services OpenAI User
      "ba92f5b4-2d11-453d-a403-e96b0029c9fe", # Storage Blob Data Contributor
      "db58b8e5-c6ad-4a2a-8342-4190687cbf4a", # Storage Blob Delegator
    ] : strcontains(module.ci_runner[0].role_assignment_condition, g)])
    error_message = "the ci identity's role-assignment condition must allow every role Terraform assigns"
  }

  assert {
    condition = !anytrue([for g in [
      "8e3af657-a8ff-443c-a75c-2fe8c4bcb635", # Owner
      "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9", # User Access Administrator
      "f58310d9-a9f6-439a-9e8d-f62e7b41a168", # Role Based Access Control Administrator
      "b24988ac-6180-42a0-ab88-20f7382dd24c", # Contributor
    ] : strcontains(module.ci_runner[0].role_assignment_condition, g)])
    error_message = "the ci identity must not be able to grant privileged roles (no self-escalation)"
  }
}

run "vnet_requires_the_state_account_id" {
  command = plan

  variables {
    ci_runner                  = "vnet"
    ci_github_app_id           = "123456"
    ci_github_installation_id  = "7890123"
    ci_runner_image_tag        = "2026-12-23"
    terraform_state_account_id = ""
  }

  expect_failures = [var.terraform_state_account_id]
}

run "vnet_requires_the_github_app_ids" {
  command = plan

  variables {
    ci_runner           = "vnet"
    ci_runner_image_tag = "2026-12-23"
  }

  expect_failures = [var.ci_github_app_id, var.ci_github_installation_id]
}
