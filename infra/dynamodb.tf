# Single-table design (docs/03-data-model.md). Provisioned 5/5 + GSI 5/5 sits
# well inside the permanently free 25 RCU/WCU; TTL deletion is free and keeps
# the audit log bounded.

resource "aws_dynamodb_table" "mirror" {
  name         = local.table_name
  billing_mode = var.dynamodb_billing_mode

  read_capacity  = var.dynamodb_billing_mode == "PROVISIONED" ? var.dynamodb_table_rcu : null
  write_capacity = var.dynamodb_billing_mode == "PROVISIONED" ? var.dynamodb_table_wcu : null

  hash_key  = "pk"
  range_key = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "gsi1pk"
    type = "S"
  }

  attribute {
    name = "gsi1sk"
    type = "S"
  }

  global_secondary_index {
    name            = "gsi1"
    hash_key        = "gsi1pk"
    range_key       = "gsi1sk"
    projection_type = "ALL"
    read_capacity   = var.dynamodb_billing_mode == "PROVISIONED" ? var.dynamodb_gsi_rcu : null
    write_capacity  = var.dynamodb_billing_mode == "PROVISIONED" ? var.dynamodb_gsi_wcu : null
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = false # PITR is billed; the mirror can always be rebuilt by backfill
  }
}
