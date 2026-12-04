-- Plaintext passwords were historically copied into users.metadata. Keep the
-- password hash in users.password and remove the obsolete JSON field.
UPDATE "users"
SET "metadata" = "metadata" - 'password'
WHERE jsonb_typeof("metadata") = 'object'
  AND "metadata" ? 'password';
