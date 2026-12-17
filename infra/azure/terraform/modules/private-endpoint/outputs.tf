output "id" {
  value = azurerm_private_endpoint.this.id
}

output "subresource_name" {
  value = var.subresource_name
}

output "private_dns_zone_ids" {
  value = var.private_dns_zone_ids
}
