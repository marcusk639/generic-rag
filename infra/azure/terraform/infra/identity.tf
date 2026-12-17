locals {
  identities = toset(["core", "edge"])
}

resource "azurerm_user_assigned_identity" "this" {
  for_each            = local.identities
  name                = "id-rag-${var.name}-${each.key}"
  location            = local.location
  resource_group_name = local.rg_name
}
