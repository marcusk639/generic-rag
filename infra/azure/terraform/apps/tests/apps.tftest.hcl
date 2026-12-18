mock_provider "azurerm" {}

variables {
  location                      = "eastus2"
  container_apps_environment_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.App/managedEnvironments/cae-rag-test"
  acr_login_server              = "acrragtest.azurecr.io"
  key_vault_uri                 = "https://kv-rag-test.vault.azure.net/"
  core_identity_id              = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-core"
  edge_identity_id              = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-test/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-edge"

  apps = [
    {
      kind         = "app"
      name         = "rag-parser"
      image        = "acrragtest.azurecr.io/rag-parser:abc"
      identity     = "edge"
      cpu          = "2"
      memory       = "4Gi"
      min_replicas = 1
      max_replicas = 2
      ingress      = { external = false, target_port = 8000, allow_insecure = true }
      probe_path   = "/health"
      env          = [{ name = "PARSER_SECRET", secret_ref = "parser-secret" }]
      secrets      = [{ name = "parser-secret" }]
      volumes      = []
    },
    {
      kind         = "app"
      name         = "rag-api"
      image        = "acrragtest.azurecr.io/rag-api:abc"
      identity     = "core"
      cpu          = "1"
      memory       = "2Gi"
      min_replicas = 1
      max_replicas = 3
      ingress      = { external = true, target_port = 3000, allow_insecure = false }
      probe_path   = "/health"
      env = [
        { name = "NODE_ENV", value = "production" },
        { name = "DATABASE_URL", secret_ref = "database-url" },
      ]
      secrets = [
        { name = "database-url" },
        { name = "compliance-vendor-dpa-azure-openai" },
        { name = "compliance-vendor-azure-openai" },
      ]
      volumes = [{
        name       = "compliance"
        mount_path = "/app/docs/compliance"
        files = [
          { secret_ref = "compliance-vendor-dpa-azure-openai", path = "vendor-dpa-azure-openai.md" },
          { secret_ref = "compliance-vendor-azure-openai", path = "vendor-azure-openai.json" },
        ]
      }]
    },
    {
      kind                    = "job"
      name                    = "rag-migrate"
      image                   = "acrragtest.azurecr.io/rag-worker:abc"
      identity                = "core"
      cpu                     = "0.5"
      memory                  = "1Gi"
      min_replicas            = 1
      max_replicas            = 1
      env                     = [{ name = "DATABASE_URL", secret_ref = "database-url" }]
      secrets                 = [{ name = "database-url" }]
      volumes                 = []
      command                 = ["node", "node_modules/@rag/db/dist/migrate.js"]
      replica_timeout_seconds = 1800
    },
  ]
}

run "container_apps_run_in_single_revision_mode" {
  command = plan

  assert {
    condition     = alltrue([for a in azurerm_container_app.app : a.revision_mode == "Single" && a.workload_profile_name == "Consumption"])
    error_message = "every container app must be single-revision on the Consumption profile"
  }

  assert {
    condition     = length(azurerm_container_app.app) == 2 && length(azurerm_container_app_job.job) == 1
    error_message = "apps and jobs must be split by kind"
  }
}

run "internal_ingress_allows_insecure_connections_and_external_ingress_does_not" {
  command = plan

  assert {
    condition = (
      one(azurerm_container_app.app["rag-parser"].ingress).allow_insecure_connections == true &&
      one(azurerm_container_app.app["rag-parser"].ingress).external_enabled == false &&
      one(azurerm_container_app.app["rag-api"].ingress).allow_insecure_connections == false &&
      one(azurerm_container_app.app["rag-api"].ingress).external_enabled == true
    )
    error_message = "ingress flags must follow the spec"
  }
}

run "every_secret_is_a_versionless_key_vault_reference_read_with_the_apps_identity" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for a in azurerm_container_app.app : [
        for s in a.secret : (
          s.key_vault_secret_id == "https://kv-rag-test.vault.azure.net/secrets/${s.name}" &&
          contains(one(a.identity).identity_ids, s.identity) &&
          s.value == null
        )
      ]
    ]))
    error_message = "secrets must be versionless Key Vault references using the app identity"
  }

  assert {
    condition = (
      contains(one(azurerm_container_app.app["rag-parser"].identity).identity_ids, var.edge_identity_id) &&
      contains(one(azurerm_container_app.app["rag-api"].identity).identity_ids, var.core_identity_id) &&
      one(azurerm_container_app.app["rag-api"].registry).identity == var.core_identity_id
    )
    error_message = "each app must use the identity its spec names"
  }
}

run "each_compliance_file_is_mounted_by_sub_path_at_its_expected_filename" {
  command = plan

  assert {
    condition = (
      length(one(azurerm_container_app.app["rag-api"].template).container[0].volume_mounts) == 2 &&
      contains([for m in one(azurerm_container_app.app["rag-api"].template).container[0].volume_mounts : "${m.path}=${m.sub_path}"], "/app/docs/compliance/vendor-dpa-azure-openai.md=compliance-vendor-dpa-azure-openai") &&
      contains([for m in one(azurerm_container_app.app["rag-api"].template).container[0].volume_mounts : "${m.path}=${m.sub_path}"], "/app/docs/compliance/vendor-azure-openai.json=compliance-vendor-azure-openai")
    )
    error_message = "each file must be a sub_path mount at <mount_path>/<file>"
  }

  assert {
    condition     = one(one(azurerm_container_app.app["rag-api"].template).volume).storage_type == "Secret"
    error_message = "the compliance volume must be a Secret volume"
  }
}

run "probes_tolerate_cpu_bound_parsing" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for a in azurerm_container_app.app : [
        for p in concat(one(a.template).container[0].liveness_probe, one(a.template).container[0].readiness_probe) : (
          p.timeout == 5 &&
          p.failure_count_threshold == 5 &&
          p.initial_delay == 30 &&
          p.interval_seconds == 15 &&
          p.path == "/health"
        )
      ]
    ]))
    error_message = "every probe must use the compose timings (30s start, 15s interval, 5s timeout, 5 failures)"
  }

  assert {
    condition     = length(one(azurerm_container_app.app["rag-parser"].template).container[0].liveness_probe) == 1
    error_message = "the parser must have a liveness probe"
  }
}

run "the_migrate_job_is_manual_with_no_retries" {
  command = plan

  assert {
    condition = (
      azurerm_container_app_job.job["rag-migrate"].replica_retry_limit == 0 &&
      azurerm_container_app_job.job["rag-migrate"].replica_timeout_in_seconds == 1800 &&
      one(azurerm_container_app_job.job["rag-migrate"].manual_trigger_config).parallelism == 1 &&
      length(azurerm_container_app_job.job["rag-migrate"].schedule_trigger_config) == 0
    )
    error_message = "the job must be manual with no retries"
  }

  assert {
    condition     = one(one(azurerm_container_app_job.job["rag-migrate"].template).container).command[1] == "node_modules/@rag/db/dist/migrate.js"
    error_message = "the job must run the migrate entrypoint"
  }
}

run "an_empty_stage_plans_nothing" {
  command = plan

  variables {
    apps = []
  }

  assert {
    condition     = length(azurerm_container_app.app) == 0 && length(azurerm_container_app_job.job) == 0
    error_message = "an empty spec list must plan no resources"
  }
}
