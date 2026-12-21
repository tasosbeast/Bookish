CREATE TABLE "book_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "author" VARCHAR(200) NOT NULL,
    "isbn" VARCHAR(13),
    "request_key" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "book_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "book_requests_user_id_request_key_key" ON "book_requests"("user_id", "request_key");
CREATE INDEX "book_requests_user_id_created_at_id_idx" ON "book_requests"("user_id", "created_at" DESC, "id");
ALTER TABLE "book_requests" ADD CONSTRAINT "book_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
