locals {
  private_dns_zones_by_environment = {
    public = {
      openai   = "privatelink.openai.azure.com"
      blob     = "privatelink.blob.core.windows.net"
      vault    = "privatelink.vaultcore.azure.net"
      postgres = "privatelink.postgres.database.azure.com"
      registry = "privatelink.azurecr.io"
      monitor  = "privatelink.monitor.azure.com"
      oms      = "privatelink.oms.opinsights.azure.com"
      ods      = "privatelink.ods.opinsights.azure.com"
      agentsvc = "privatelink.agentsvc.azure-automation.net"
    }
    # Microsoft lists no privatelink.openai.azure.us zone; the Azure OpenAI
    # endpoint uses the cognitiveservices zone in Government (UNVERIFIED until
    # a Government sandbox deploy resolves the endpoint through it).
    usgovernment = {
      openai   = "privatelink.cognitiveservices.azure.us"
      blob     = "privatelink.blob.core.usgovcloudapi.net"
      vault    = "privatelink.vaultcore.usgovcloudapi.net"
      postgres = "privatelink.postgres.database.usgovcloudapi.net"
      registry = "privatelink.azurecr.us"
      monitor  = "privatelink.monitor.azure.us"
      oms      = "privatelink.oms.opinsights.azure.us"
      ods      = "privatelink.ods.opinsights.azure.us"
      agentsvc = "privatelink.agentsvc.azure-automation.us"
    }
  }
  private_dns_zones = local.private_dns_zones_by_environment[var.environment]

  storage_suffix = {
    public       = "core.windows.net"
    usgovernment = "core.usgovcloudapi.net"
  }[var.environment]
}

resource "azurerm_virtual_network" "this" {
  name                = "vnet-rag-${var.name}"
  location            = local.location
  resource_group_name = local.rg_name
  address_space       = [var.address_space]
}

resource "azurerm_subnet" "aca" {
  name                 = "snet-aca"
  resource_group_name  = local.rg_name
  virtual_network_name = azurerm_virtual_network.this.name
  address_prefixes     = [cidrsubnet(var.address_space, 7, 0)]

  delegation {
    name = "aca"

    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "pe" {
  name                              = "snet-pe"
  resource_group_name               = local.rg_name
  virtual_network_name              = azurerm_virtual_network.this.name
  address_prefixes                  = [cidrsubnet(var.address_space, 8, 2)]
  private_endpoint_network_policies = "Disabled"
}

resource "azurerm_private_dns_zone" "this" {
  for_each            = local.private_dns_zones
  name                = each.value
  resource_group_name = local.rg_name
}

resource "azurerm_private_dns_zone_virtual_network_link" "this" {
  for_each            = local.private_dns_zones
  name                = "link-${each.key}"
  private_dns_zone_id = azurerm_private_dns_zone.this[each.key].id
  virtual_network_id  = azurerm_virtual_network.this.id
}
