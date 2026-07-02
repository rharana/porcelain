data "aws_caller_identity" "current" {}

locals {
  table_name  = var.table_name != "" ? var.table_name : "${var.name_prefix}-mirror"
  bucket_name = var.image_bucket_name != "" ? var.image_bucket_name : "${var.name_prefix}-images-${data.aws_caller_identity.current.account_id}"

  config_param_name = var.create_config_param ? "${var.ssm_prefix}/config" : var.existing_config_ssm_param

  # Built by `npm run build:lambda` before terraform apply.
  webhook_src = "${path.module}/../dist/lambda/webhook"
  mcp_src     = "${path.module}/../dist/lambda/mcp"

  lambda_env = merge(
    {
      PORCELAIN_CONFIG_SSM = local.config_param_name
      PORCELAIN_TABLE      = local.table_name
      PORCELAIN_LOG_LEVEL  = var.log_level
    },
    var.enable_image_bucket ? { PORCELAIN_BLOB_BUCKET = aws_s3_bucket.images[0].bucket } : {},
  )
}

data "archive_file" "webhook" {
  type        = "zip"
  source_dir  = local.webhook_src
  output_path = "${path.module}/lambda-webhook.zip"
}

data "archive_file" "mcp" {
  type        = "zip"
  source_dir  = local.mcp_src
  output_path = "${path.module}/lambda-mcp.zip"
}
