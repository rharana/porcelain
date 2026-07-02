# Standard-tier parameters are permanently free. SecureString uses the
# AWS-managed aws/ssm key; decryption goes through the SSM service, so the
# roles only need ssm:GetParameter. Values reach Terraform exclusively
# through sensitive variables and never appear in names, tags or outputs.
# Note: standard parameters cap at 4 KB; keep config_json under that.

resource "aws_ssm_parameter" "config" {
  count = var.create_config_param ? 1 : 0

  name  = "${var.ssm_prefix}/config"
  type  = "SecureString"
  value = var.config_json
}

resource "aws_ssm_parameter" "webhook_secret" {
  count = var.create_webhook_secret_param ? 1 : 0

  name  = "${var.ssm_prefix}/webhook-secret"
  type  = "SecureString"
  value = var.webhook_secret
}

resource "aws_ssm_parameter" "github_token" {
  count = var.create_github_token_param ? 1 : 0

  name  = "${var.ssm_prefix}/github-token"
  type  = "SecureString"
  value = var.github_token
}

resource "aws_ssm_parameter" "github_app_key" {
  count = var.create_github_app_key_param ? 1 : 0

  name  = "${var.ssm_prefix}/github-app-key"
  type  = "SecureString"
  value = var.github_app_private_key
}
