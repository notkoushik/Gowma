-- Manager provisioning details belong to the user record, outside the Gaushala directory.
UPDATE "gosalas"
SET "metadata" = "metadata" - ARRAY['newManager', 'password', 'metadata']
WHERE jsonb_typeof("metadata") = 'object'
  AND "metadata" ?| ARRAY['newManager', 'password', 'metadata'];
