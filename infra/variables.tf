variable "region" {
  description = "AWS region for the whole stack."
  type        = string
  default     = "eu-west-1"
}

variable "name_prefix" {
  description = "Prefix for every resource name."
  type        = string
  default     = "porcelain"
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default = {
    project    = "porcelain"
    managed-by = "terraform"
  }
}

# ---------------------------------------------------------------------------
# DynamoDB. Provisioned capacity is the permanently free allocation
# (25 RCU/WCU account-wide); on-demand is billed per request.
# ---------------------------------------------------------------------------

variable "table_name" {
  description = "DynamoDB table name. Empty derives <name_prefix>-mirror."
  type        = string
  default     = ""
}

variable "dynamodb_billing_mode" {
  description = "PROVISIONED (free tier) or PAY_PER_REQUEST."
  type        = string
  default     = "PROVISIONED"

  validation {
    condition     = contains(["PROVISIONED", "PAY_PER_REQUEST"], var.dynamodb_billing_mode)
    error_message = "Must be PROVISIONED or PAY_PER_REQUEST."
  }
}

variable "dynamodb_table_rcu" {
  description = "Read capacity units for the table (PROVISIONED mode)."
  type        = number
  default     = 5
}

variable "dynamodb_table_wcu" {
  description = "Write capacity units for the table (PROVISIONED mode)."
  type        = number
  default     = 5
}

variable "dynamodb_gsi_rcu" {
  description = "Read capacity units for GSI1 (PROVISIONED mode)."
  type        = number
  default     = 5
}

variable "dynamodb_gsi_wcu" {
  description = "Write capacity units for GSI1 (PROVISIONED mode)."
  type        = number
  default     = 5
}

# ---------------------------------------------------------------------------
# Lambda
# ---------------------------------------------------------------------------

variable "lambda_memory_mb" {
  description = "Memory for both functions."
  type        = number
  default     = 256
}

variable "lambda_timeout_webhook_s" {
  description = "Timeout for the ingest function (image mirroring included)."
  type        = number
  default     = 120
}

variable "lambda_timeout_mcp_s" {
  description = "Timeout for the MCP function."
  type        = number
  default     = 30
}

variable "lambda_architecture" {
  description = "arm64 stretches the free GB-seconds roughly 20 percent further."
  type        = string
  default     = "arm64"
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention for both functions."
  type        = number
  default     = 14
}

variable "log_level" {
  description = "Runtime log level: debug, info, warn, error."
  type        = string
  default     = "info"
}

variable "mcp_cors_origins" {
  description = "Allowed origins for the MCP Function URL (browser clients). Empty list disables CORS."
  type        = list(string)
  default     = []
}

# ---------------------------------------------------------------------------
# Images bucket (the only knowingly non-free component; cents per month at
# project scale). Disable to run strictly at zero cost.
# ---------------------------------------------------------------------------

variable "enable_image_bucket" {
  description = "Create the S3 bucket for mirrored images."
  type        = bool
  default     = true
}

variable "image_bucket_name" {
  description = "Bucket name. Empty derives <name_prefix>-images-<account_id>."
  type        = string
  default     = ""
}

variable "image_expiration_days" {
  description = "Expire mirrored images after N days. 0 keeps them forever."
  type        = number
  default     = 0
}

# ---------------------------------------------------------------------------
# Configuration and secrets (SSM Parameter Store, standard tier, free).
# Terraform only ever writes these into SecureString parameters.
# ---------------------------------------------------------------------------

variable "ssm_prefix" {
  description = "Prefix for every SSM parameter."
  type        = string
  default     = "/porcelain"
}

variable "create_config_param" {
  description = "Write config_json into an SSM parameter and point the Lambdas at it."
  type        = bool
  default     = true
}

variable "config_json" {
  description = "Full porcelain configuration JSON (see config.example.json). Secret refs inside it should use ssm: refs created here. Standard-tier parameters cap at 4 KB."
  type        = string
  default     = ""
  sensitive   = true
}

variable "existing_config_ssm_param" {
  description = "Name of a pre-existing SSM parameter with the configuration (used when create_config_param is false)."
  type        = string
  default     = ""
}

variable "create_webhook_secret_param" {
  description = "Store webhook_secret in SSM."
  type        = bool
  default     = true
}

variable "webhook_secret" {
  description = "GitHub webhook secret (HMAC). Reference it from config as ssm:<ssm_prefix>/webhook-secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "create_github_token_param" {
  description = "Store github_token in SSM (PAT auth for backfill)."
  type        = bool
  default     = false
}

variable "github_token" {
  description = "GitHub token. Reference it from config as ssm:<ssm_prefix>/github-token."
  type        = string
  default     = ""
  sensitive   = true
}

variable "create_github_app_key_param" {
  description = "Store github_app_private_key in SSM (GitHub App auth)."
  type        = bool
  default     = false
}

variable "github_app_private_key" {
  description = "GitHub App private key PEM. Reference it from config as ssm:<ssm_prefix>/github-app-key."
  type        = string
  default     = ""
  sensitive   = true
}
