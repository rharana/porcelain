terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4"
    }
  }

  # State backend: local by default (nothing to configure). For a free-tier
  # S3 backend with DynamoDB locking, copy backend-s3.tf.example to
  # backend-s3.tf and fill in the bucket created by your bootstrap.
}

provider "aws" {
  region = var.region

  default_tags {
    tags = var.tags
  }
}
