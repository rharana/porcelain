# Least-privilege roles, one per function (docs/05-security.md). The MCP
# role cannot write to the table or the bucket.

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# --------------------------- ingest (webhook) ------------------------------

resource "aws_iam_role" "webhook" {
  name               = "${var.name_prefix}-webhook"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "webhook" {
  statement {
    sid = "TableReadWrite"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:BatchWriteItem",
    ]
    resources = [
      aws_dynamodb_table.mirror.arn,
      "${aws_dynamodb_table.mirror.arn}/index/*",
    ]
  }

  statement {
    sid       = "ReadParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${var.ssm_prefix}/*"]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.webhook.arn}:*"]
  }

  dynamic "statement" {
    for_each = var.enable_image_bucket ? [1] : []
    content {
      sid       = "ImagesReadWrite"
      actions   = ["s3:PutObject", "s3:GetObject", "s3:HeadObject"]
      resources = ["${aws_s3_bucket.images[0].arn}/*"]
    }
  }
}

resource "aws_iam_role_policy" "webhook" {
  name   = "${var.name_prefix}-webhook"
  role   = aws_iam_role.webhook.id
  policy = data.aws_iam_policy_document.webhook.json
}

# ------------------------------- MCP (read) --------------------------------

resource "aws_iam_role" "mcp" {
  name               = "${var.name_prefix}-mcp"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "mcp" {
  statement {
    sid     = "TableReadOnly"
    actions = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [
      aws_dynamodb_table.mirror.arn,
      "${aws_dynamodb_table.mirror.arn}/index/*",
    ]
  }

  statement {
    sid       = "ReadParameters"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${var.ssm_prefix}/*"]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.mcp.arn}:*"]
  }

  dynamic "statement" {
    for_each = var.enable_image_bucket ? [1] : []
    content {
      sid       = "ImagesReadOnly"
      actions   = ["s3:GetObject"]
      resources = ["${aws_s3_bucket.images[0].arn}/*"]
    }
  }
}

resource "aws_iam_role_policy" "mcp" {
  name   = "${var.name_prefix}-mcp"
  role   = aws_iam_role.mcp.id
  policy = data.aws_iam_policy_document.mcp.json
}
