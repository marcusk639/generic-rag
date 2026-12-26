output "id" {
  value = azurerm_private_endpoint.this.id
}

output "target_resource_id" {
  value = var.target_resource_id
}

output "subresource_name" {
  value = var.subresource_name
}

output "private_dns_zone_ids" {
  value = var.private_dns_zone_ids
}
