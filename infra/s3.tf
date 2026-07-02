# Mirrored images. The only knowingly non-free resource in the stack
# (cents per month at project scale); var.enable_image_bucket = false
# removes it and the runtime skips mirroring.

resource "aws_s3_bucket" "images" {
  count  = var.enable_image_bucket ? 1 : 0
  bucket = local.bucket_name
}

resource "aws_s3_bucket_public_access_block" "images" {
  count  = var.enable_image_bucket ? 1 : 0
  bucket = aws_s3_bucket.images[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "images" {
  count  = var.enable_image_bucket ? 1 : 0
  bucket = aws_s3_bucket.images[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "images" {
  count  = var.enable_image_bucket ? 1 : 0
  bucket = aws_s3_bucket.images[0].id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  dynamic "rule" {
    for_each = var.image_expiration_days > 0 ? [1] : []
    content {
      id     = "expire-images"
      status = "Enabled"

      filter {}

      expiration {
        days = var.image_expiration_days
      }
    }
  }
}
