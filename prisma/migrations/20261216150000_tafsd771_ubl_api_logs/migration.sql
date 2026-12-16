-- TAFSD-771: log of every request UBL makes to the bill inquiry / payment API.
CREATE TABLE "ubl_api_logs" (
    "id" SERIAL NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" VARCHAR(10) NOT NULL,
    "endpoint" VARCHAR(40) NOT NULL,
    "client_ip" VARCHAR(64),
    "consumer_number" VARCHAR(40),
    "transaction_id" VARCHAR(100),
    "http_status" INTEGER NOT NULL,
    "response_code" VARCHAR(10),
    "response_desc" VARCHAR(300),
    "credentials_sent" BOOLEAN NOT NULL DEFAULT false,
    "duration_ms" INTEGER NOT NULL,
    "request" JSONB NOT NULL,
    "response" JSONB,

    CONSTRAINT "ubl_api_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ubl_api_logs_created_at_idx" ON "ubl_api_logs"("created_at");
CREATE INDEX "ubl_api_logs_consumer_number_idx" ON "ubl_api_logs"("consumer_number");
CREATE INDEX "ubl_api_logs_transaction_id_idx" ON "ubl_api_logs"("transaction_id");
CREATE INDEX "ubl_api_logs_response_code_idx" ON "ubl_api_logs"("response_code");
