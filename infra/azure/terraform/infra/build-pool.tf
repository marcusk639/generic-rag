# D-44 (Task F3): with the in-VNet runner, images are built by ACR Tasks on a
# dedicated agent pool in this VNet (`az acr build --agent-pool ragbuild` in
# .github/workflows/azure-deploy.yml). The pool reaches the registry over its
# private endpoint, so the registry stays closed to the public and to the ACR
# Tasks network bypass, and the build opens no lease.
#
# Agent pools are a preview feature of the Premium tier, available in the
# USGov Arizona, Texas and Virginia regions among others
# (learn.microsoft.com/azure/container-registry/tasks-agent-pools).

# Its own undelegated subnet: snet-aca is delegated to Container Apps.
resource "azurerm_subnet" "acr_tasks" {
  count                = local.ci_vnet ? 1 : 0
  name                 = "snet-acr-tasks"
  resource_group_name  = local.rg_name
  virtual_network_name = azurerm_virtual_network.this.name
  address_prefixes     = [cidrsubnet(var.address_space, 8, 3)]

  # The pool pulls base images (Docker Hub, GHCR) and the scan model from the
  # internet: explicit outbound through the NAT gateway below, never the
  # retiring default outbound access.
  default_outbound_access_enabled = false
}

# Outbound hardening. The builds need the registry (private endpoint) and
# arbitrary public package sources (Docker Hub, GHCR, npm, OS mirrors, model
# hosts) on 80/443, which no service tag enumerates, so Internet egress stays
# open: residual risk is a build step reaching any public host. What is
# closed is the lateral path: the pool may reach the private-endpoint subnet
# on 443 only (the registry; Postgres 5432 and the Container Apps subnet are
# unreachable) and Azure DNS. The platform address 168.63.129.16 is DNS, so
# it needs UDP/TCP 53; everything else in the VNet is denied.
resource "azurerm_network_security_group" "acr_tasks" {
  count               = local.ci_vnet ? 1 : 0
  name                = "nsg-rag-${var.name}-acr-tasks"
  location            = local.location
  resource_group_name = local.rg_name

  security_rule {
    name                       = "allow-azure-dns"
    priority                   = 100
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "53"
    source_address_prefix      = "*"
    destination_address_prefix = "168.63.129.16"
  }

  # The host's WireServer and guest-agent ports on the same platform address;
  # the VirtualNetwork deny below would otherwise cover them.
  security_rule {
    name                       = "allow-azure-platform-agent"
    priority                   = 105
    direction                  = "Outbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_ranges    = ["80", "32526"]
    source_address_prefix      = "*"
    destination_address_prefix = "168.63.129.16"
  }

  security_rule {
    name                         = "allow-private-endpoints-https"
    priority                     = 110
    direction                    = "Outbound"
    access                       = "Allow"
    protocol                     = "Tcp"
    source_port_range            = "*"
    destination_port_range       = "443"
    source_address_prefix        = "*"
    destination_address_prefixes = azurerm_subnet.pe.address_prefixes
  }

  security_rule {
    name                       = "deny-rest-of-vnet"
    priority                   = 200
    direction                  = "Outbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "VirtualNetwork"
  }
}

resource "azurerm_subnet_network_security_group_association" "acr_tasks" {
  count                     = local.ci_vnet ? 1 : 0
  subnet_id                 = azurerm_subnet.acr_tasks[0].id
  network_security_group_id = azurerm_network_security_group.acr_tasks[0].id

  # The agents start only behind the rules.
  depends_on = [azurerm_subnet_nat_gateway_association.acr_tasks]
}

resource "azurerm_public_ip" "acr_tasks_nat" {
  count               = local.ci_vnet ? 1 : 0
  name                = "pip-rag-${var.name}-acr-tasks-nat"
  location            = local.location
  resource_group_name = local.rg_name
  sku                 = "Standard"
  allocation_method   = "Static"
}

resource "azurerm_nat_gateway" "acr_tasks" {
  count               = local.ci_vnet ? 1 : 0
  name                = "ng-rag-${var.name}-acr-tasks"
  location            = local.location
  resource_group_name = local.rg_name
  sku_name            = "Standard"
}

resource "azurerm_nat_gateway_public_ip_association" "acr_tasks" {
  count                = local.ci_vnet ? 1 : 0
  nat_gateway_id       = azurerm_nat_gateway.acr_tasks[0].id
  public_ip_address_id = azurerm_public_ip.acr_tasks_nat[0].id
}

resource "azurerm_subnet_nat_gateway_association" "acr_tasks" {
  count          = local.ci_vnet ? 1 : 0
  subnet_id      = azurerm_subnet.acr_tasks[0].id
  nat_gateway_id = azurerm_nat_gateway.acr_tasks[0].id
}

# One S2 instance (4 vCPU, 8 GB), billed while allocated. A pool needs at
# least one instance to run a task. The name is pinned by src/workflow.test.ts.
resource "azurerm_container_registry_agent_pool" "build" {
  count                     = local.ci_vnet ? 1 : 0
  name                      = "ragbuild"
  container_registry_name   = azurerm_container_registry.this.name
  resource_group_name       = local.rg_name
  location                  = local.location
  tier                      = "S2"
  instance_count            = 1
  virtual_network_subnet_id = azurerm_subnet.acr_tasks[0].id

  # Its outbound route and rules exist before the pool's agents start.
  depends_on = [
    azurerm_subnet_nat_gateway_association.acr_tasks,
    azurerm_subnet_network_security_group_association.acr_tasks,
  ]
}
