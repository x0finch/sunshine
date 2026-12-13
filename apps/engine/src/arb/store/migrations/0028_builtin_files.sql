-- What a strategy's code refers to without carrying it: the engine's own modules and its
-- strategy settings files, as the supervisor found them in the release when it started. The
-- console shows the ones a version names to the human reviewing it.
CREATE TABLE builtin_files (
    name        text PRIMARY KEY
                CHECK (name ~ '^(arb/[a-z0-9_/]{1,120}\.py|config/strategy\.[a-z0-9_-]{1,48}\.yaml)$'),
    text        text NOT NULL,
    hash        text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
    written_at  timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON builtin_files FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON builtin_files TO arb_supervisor;
GRANT SELECT ON builtin_files TO arb_console;
