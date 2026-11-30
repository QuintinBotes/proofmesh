resource "aws_lambda_function" "api" {
  function_name = "api"
  environment {
    variables = {
      DATABASE_URL = var.database_url
      QUEUE_NAME   = "orders"
    }
  }
}

variable "database_url" {
  type = string
}
