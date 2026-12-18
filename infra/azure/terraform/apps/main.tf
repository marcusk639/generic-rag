locals {
  # /subscriptions/<id>/resourceGroups/<name>/providers/...
  resource_group_name = split("/", var.container_apps_environment_id)[4]

  identity_ids = {
    core = var.core_identity_id
    edge = var.edge_identity_id
  }

  apps = { for a in var.apps : a.name => a if a.kind == "app" }
  jobs = { for a in var.apps : a.name => a if a.kind == "job" }
}

resource "azurerm_container_app" "app" {
  for_each = local.apps

  name                         = each.key
  resource_group_name          = local.resource_group_name
  container_app_environment_id = var.container_apps_environment_id
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"

  identity {
    type         = "UserAssigned"
    identity_ids = [local.identity_ids[each.value.identity]]
  }

  registry {
    server   = var.acr_login_server
    identity = local.identity_ids[each.value.identity]
  }

  # Versionless Key Vault references: a new secret version reaches the next revision.
  dynamic "secret" {
    for_each = each.value.secrets
    content {
      name                = secret.value.name
      identity            = local.identity_ids[each.value.identity]
      key_vault_secret_id = "${var.key_vault_uri}secrets/${secret.value.name}"
    }
  }

  dynamic "ingress" {
    for_each = each.value.ingress == null ? [] : [each.value.ingress]
    content {
      external_enabled           = ingress.value.external
      target_port                = ingress.value.target_port
      allow_insecure_connections = ingress.value.allow_insecure

      traffic_weight {
        latest_revision = true
        percentage      = 100
      }
    }
  }

  template {
    min_replicas = each.value.min_replicas
    max_replicas = each.value.max_replicas

    container {
      name    = each.key
      image   = each.value.image
      cpu     = tonumber(each.value.cpu)
      memory  = each.value.memory
      command = each.value.command

      dynamic "env" {
        for_each = each.value.env
        content {
          name        = env.value.name
          value       = env.value.value
          secret_name = env.value.secret_ref
        }
      }

      # Timings mirror compose (30s start period, 15s interval, 5s timeout, 5
      # retries). The parser answers /health on the threadpool that parses, so
      # the provider's 1s timeout would restart a replica mid-parse.
      dynamic "liveness_probe" {
        for_each = each.value.probe_path != null && each.value.ingress != null ? [1] : []
        content {
          transport               = "HTTP"
          path                    = each.value.probe_path
          port                    = each.value.ingress.target_port
          initial_delay           = 30
          interval_seconds        = 15
          timeout                 = 5
          failure_count_threshold = 5
        }
      }

      dynamic "readiness_probe" {
        for_each = each.value.probe_path != null && each.value.ingress != null ? [1] : []
        content {
          transport               = "HTTP"
          path                    = each.value.probe_path
          port                    = each.value.ingress.target_port
          initial_delay           = 30
          interval_seconds        = 15
          timeout                 = 5
          failure_count_threshold = 5
        }
      }

      # The Secret volume exposes every app secret as a file named after it;
      # sub_path mounts exactly one of them at the expected filename.
      dynamic "volume_mounts" {
        for_each = flatten([
          for v in each.value.volumes : [
            for f in v.files : {
              name     = v.name
              path     = "${v.mount_path}/${f.path}"
              sub_path = f.secret_ref
            }
          ]
        ])
        content {
          name     = volume_mounts.value.name
          path     = volume_mounts.value.path
          sub_path = volume_mounts.value.sub_path
        }
      }
    }

    dynamic "volume" {
      for_each = each.value.volumes
      content {
        name         = volume.value.name
        storage_type = "Secret"
      }
    }
  }
}

resource "azurerm_container_app_job" "job" {
  for_each = local.jobs

  name                         = each.key
  location                     = var.location
  resource_group_name          = local.resource_group_name
  container_app_environment_id = var.container_apps_environment_id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = each.value.replica_timeout_seconds
  replica_retry_limit          = 0

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [local.identity_ids[each.value.identity]]
  }

  registry {
    server   = var.acr_login_server
    identity = local.identity_ids[each.value.identity]
  }

  dynamic "secret" {
    for_each = each.value.secrets
    content {
      name                = secret.value.name
      identity            = local.identity_ids[each.value.identity]
      key_vault_secret_id = "${var.key_vault_uri}secrets/${secret.value.name}"
    }
  }

  template {
    container {
      name    = each.key
      image   = each.value.image
      cpu     = tonumber(each.value.cpu)
      memory  = each.value.memory
      command = each.value.command

      dynamic "env" {
        for_each = each.value.env
        content {
          name        = env.value.name
          value       = env.value.value
          secret_name = env.value.secret_ref
        }
      }

      dynamic "volume_mounts" {
        for_each = flatten([
          for v in each.value.volumes : [
            for f in v.files : {
              name     = v.name
              path     = "${v.mount_path}/${f.path}"
              sub_path = f.secret_ref
            }
          ]
        ])
        content {
          name     = volume_mounts.value.name
          path     = volume_mounts.value.path
          sub_path = volume_mounts.value.sub_path
        }
      }
    }

    dynamic "volume" {
      for_each = each.value.volumes
      content {
        name         = volume.value.name
        storage_type = "Secret"
      }
    }
  }
}
