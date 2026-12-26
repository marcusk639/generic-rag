terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
  }
}

# D-43: GitHub Actions runs inside the VNet on an event-triggered Container Apps
# job. The KEDA github-runner scaler polls the repository's queue with the
# GitHub App key and starts one ephemeral runner per queued job whose labels
# match. A job has no ingress; it only makes outbound calls (GitHub, ARM, the
# private endpoints).
locals {
  app_key_secret = "github-app-key" # GITHUB_APP_KEY_SECRET in src/secrets.ts
  owner          = split("/", var.github_repo)[0]
  repo           = split("/", var.github_repo)[1]
  image          = "${var.registry_login_server}/rag-ci-runner:${var.image_tag}"
  # Final review #2: one label per deployment. The workflows request
  # rag-vnet-<inputs.environment>, so a job for one environment never runs on
  # another environment's runner (and its ci identity).
  label = "rag-vnet-${var.name}"

  role_ids = {
    contributor   = "${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c"
    rbac_admin    = "${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/f58310d9-a9f6-439a-9e8d-f62e7b41a168"
    acr_pull      = "${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d"
    acr_push      = "${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/8311e382-0749-4cb8-b61a-304f252e45ec"
    kv_secrets_of = "${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
  }

  # "Constrain roles" (Azure RBAC delegation with conditions): the identity may
  # add and remove assignments of these roles only, so it can apply this
  # Terraform but cannot grant itself or anyone Owner, User Access
  # Administrator, Role Based Access Control Administrator or Contributor.
  assignable_guids = join(", ", sort(distinct([
    for id in var.assignable_role_ids : element(split("/", id), length(split("/", id)) - 1)
  ])))
  role_assignment_condition = join(" AND ", [
    "((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.assignable_guids}}))",
    "((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.assignable_guids}}))",
  ])

  env = {
    # Task F2: the deploy CLI opens no leases on this runner.
    RAG_RUNNER_IN_VNET = "1"
    # Final review #1: the image's job-started hook refuses every job but
    # azure-deploy.yml on main (infra/azure/runner/job-started.sh). Set here,
    # never by a workflow; the entrypoint will not start without it.
    ACTIONS_RUNNER_HOOK_JOB_STARTED = "/opt/rag-runner/job-started.sh"
    AZURE_CLIENT_ID                 = azurerm_user_assigned_identity.ci.client_id
    GITHUB_APP_ID                   = var.github_app_id
    GITHUB_INSTALLATION_ID          = var.github_installation_id
    RUNNER_REPOSITORY               = var.github_repo
    # config.sh adds self-hosted, Linux and X64 itself.
    RUNNER_LABELS = local.label
  }
}

resource "azurerm_user_assigned_identity" "ci" {
  name                = "id-rag-${var.name}-ci"
  location            = var.location
  resource_group_name = var.resource_group_name
}

# The deployer's resource-group role today is Owner, or Contributor plus User
# Access Administrator (runbook section 2). The ci identity gets Contributor and
# a role-assignment grant constrained to the roles Terraform assigns.
resource "azurerm_role_assignment" "contributor" {
  scope              = var.resource_group_id
  role_definition_id = local.role_ids.contributor
  principal_id       = azurerm_user_assigned_identity.ci.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "role_assignments" {
  scope              = var.resource_group_id
  role_definition_id = local.role_ids.rbac_admin
  principal_id       = azurerm_user_assigned_identity.ci.principal_id
  principal_type     = "ServicePrincipal"
  condition          = local.role_assignment_condition
  condition_version  = "2.0"
}

# As for the deployer: the CLI seeds and reads Key Vault secrets. It also lets
# the platform resolve github-app-key with this identity.
#
# Not narrowed to exclude github-app-key, on purpose: an ABAC condition or a
# secret-scope assignment would not be a boundary. The deploy needs vault-wide
# list/get/set, and this same identity (a) is the job's secret identity, so the
# platform and the runner process resolve the key with it, and (b) holds
# resource-group Contributor, which includes Microsoft.App/jobs/listSecrets
# and can assign Key Vault Secrets User to itself under the constrained
# role-assignment grant. Residual risk: a job running as ci can read the key.
# It is contained by the job-started hook (azure-deploy.yml on main only) and
# the per-environment runner label; the key's blast radius is runner
# registration for this one repository.
resource "azurerm_role_assignment" "kv_secrets_officer" {
  scope              = var.key_vault_id
  role_definition_id = local.role_ids.kv_secrets_of
  principal_id       = azurerm_user_assigned_identity.ci.principal_id
  principal_type     = "ServicePrincipal"
}

# Pulls the runner image.
resource "azurerm_role_assignment" "acr_pull" {
  scope              = var.registry_id
  role_definition_id = local.role_ids.acr_pull
  principal_id       = azurerm_user_assigned_identity.ci.principal_id
  principal_type     = "ServicePrincipal"
}

# D-44 (Task F3): the build job runs as this identity and queues `az acr build`
# on the registry's agent pool. Queuing needs only the Tasks actions its
# resource-group Contributor already holds, and the run pushes with its own
# registry token; AcrPush is the explicit data-plane grant for the identity
# that now owns the image build, scoped to the registry, never the group.
resource "azurerm_role_assignment" "acr_push" {
  scope              = var.registry_id
  role_definition_id = local.role_ids.acr_push
  principal_id       = azurerm_user_assigned_identity.ci.principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_container_app_job" "runner" {
  name                         = "rag-ci-runner"
  location                     = var.location
  resource_group_name          = var.resource_group_name
  container_app_environment_id = var.container_app_environment_id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = var.replica_timeout_seconds
  replica_retry_limit          = 0

  event_trigger_config {
    parallelism              = 1
    replica_completion_count = 1

    scale {
      min_executions              = 0
      max_executions              = var.max_executions
      polling_interval_in_seconds = 30

      # Metadata keys from the KEDA github-runner scaler docs
      # (keda.sh/docs/2.22/scalers/github-runner): GitHub App auth is
      # applicationID + installationID + the appKey parameter. githubApiURL
      # is left at its default, https://api.github.com.
      rules {
        name             = "github-runner"
        custom_rule_type = "github-runner"
        metadata = {
          owner                     = local.owner
          repos                     = local.repo
          runnerScope               = "repo"
          labels                    = "self-hosted,${local.label}"
          targetWorkflowQueueLength = "1"
          applicationID             = var.github_app_id
          installationID            = var.github_installation_id
        }

        authentication {
          secret_name       = local.app_key_secret
          trigger_parameter = "appKey"
        }
      }
    }
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.ci.id]
  }

  registry {
    server   = var.registry_login_server
    identity = azurerm_user_assigned_identity.ci.id
  }

  # Versionless Key Vault reference, resolved with the ci identity.
  secret {
    name                = local.app_key_secret
    identity            = azurerm_user_assigned_identity.ci.id
    key_vault_secret_id = "${var.key_vault_uri}secrets/${local.app_key_secret}"
  }

  template {
    container {
      name   = "runner"
      image  = local.image
      cpu    = var.cpu
      memory = var.memory

      dynamic "env" {
        for_each = local.env
        content {
          name  = env.key
          value = env.value
        }
      }

      # Read once by the entrypoint to mint a registration token, then
      # removed from the environment before the runner starts.
      env {
        name        = "GITHUB_APP_KEY"
        secret_name = local.app_key_secret
      }
    }
  }

  # The platform pulls the image and resolves the secret with the identity at
  # creation, so the grants come first.
  depends_on = [
    azurerm_role_assignment.acr_pull,
    azurerm_role_assignment.kv_secrets_officer,
  ]
}
