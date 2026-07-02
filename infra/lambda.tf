# Two arm64 functions behind Lambda Function URLs: no API Gateway, no VPC,
# nothing with a fixed monthly cost.

resource "aws_cloudwatch_log_group" "webhook" {
  name              = "/aws/lambda/${var.name_prefix}-webhook"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "mcp" {
  name              = "/aws/lambda/${var.name_prefix}-mcp"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "webhook" {
  function_name = "${var.name_prefix}-webhook"
  role          = aws_iam_role.webhook.arn

  filename         = data.archive_file.webhook.output_path
  source_code_hash = data.archive_file.webhook.output_base64sha256
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  architectures    = [var.lambda_architecture]
  memory_size      = var.lambda_memory_mb
  timeout          = var.lambda_timeout_webhook_s

  environment {
    variables = local.lambda_env
  }

  depends_on = [aws_cloudwatch_log_group.webhook]
}

resource "aws_lambda_function" "mcp" {
  function_name = "${var.name_prefix}-mcp"
  role          = aws_iam_role.mcp.arn

  filename         = data.archive_file.mcp.output_path
  source_code_hash = data.archive_file.mcp.output_base64sha256
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  architectures    = [var.lambda_architecture]
  memory_size      = var.lambda_memory_mb
  timeout          = var.lambda_timeout_mcp_s

  environment {
    variables = local.lambda_env
  }

  depends_on = [aws_cloudwatch_log_group.mcp]
}

# Function URLs: auth NONE by design. The webhook authenticates every request
# by HMAC signature; the MCP endpoint by API key (docs/05-security.md).

resource "aws_lambda_function_url" "webhook" {
  function_name      = aws_lambda_function.webhook.function_name
  authorization_type = "NONE"
}

resource "aws_lambda_function_url" "mcp" {
  function_name      = aws_lambda_function.mcp.function_name
  authorization_type = "NONE"

  dynamic "cors" {
    for_each = length(var.mcp_cors_origins) > 0 ? [1] : []
    content {
      allow_origins = var.mcp_cors_origins
      allow_methods = ["POST"]
      allow_headers = ["authorization", "content-type", "mcp-protocol-version", "x-porcelain-key"]
      max_age       = 3600
    }
  }
}
