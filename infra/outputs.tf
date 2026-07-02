output "webhook_url" {
  description = "Configure this as the GitHub webhook URL (content type application/json)."
  value       = aws_lambda_function_url.webhook.function_url
}

output "mcp_url" {
  description = "MCP Streamable HTTP endpoint for clients."
  value       = aws_lambda_function_url.mcp.function_url
}

output "table_name" {
  value = aws_dynamodb_table.mirror.name
}

output "image_bucket" {
  value = var.enable_image_bucket ? aws_s3_bucket.images[0].bucket : null
}

output "config_ssm_parameter" {
  value = local.config_param_name
}

output "backfill_command" {
  description = "Invoke to bootstrap a project after configuring it."
  value       = "aws lambda invoke --function-name ${aws_lambda_function.webhook.function_name} --payload '{\"action\":\"backfill\",\"projectId\":\"<id>\"}' --cli-binary-format raw-in-base64-out /dev/stdout"
}
