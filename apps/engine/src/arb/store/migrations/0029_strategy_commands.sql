-- #86: the engine keeps no risk limits and no trading state of its own for hosted and remote
-- strategies; every order still waits for a human's passkey at the signer. A strategy extends
-- the platform with commands instead (contracts/schemas/panel.schema.json).
-- The limits, closes and risk files of before stay, with their rows, as history: nothing new
-- lands in them and nothing changes them. Whoever could read them still can; removing the data
-- is a human's separate decision.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON strategy_limits, strategy_close_requests, risk_files
    FROM arb_supervisor, arb_strategy, arb_console;
REVOKE USAGE ON SEQUENCE strategy_close_requests_id_seq FROM arb_supervisor;

-- What a strategy shows on its run page: its commands, in Telegram's shape, and a few status
-- lines. Its warden writes the strategy's own row from what its code declared; the console
-- only reads it. Display only: a press names a command, and the strategy decides what it means.
CREATE TABLE strategy_panels (
    strategy    text PRIMARY KEY REFERENCES strategies (id),
    panel       jsonb NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON strategy_panels FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON strategy_panels TO arb_strategy;
GRANT SELECT ON strategy_panels TO arb_console;

-- A human's press of a command, after the supervisor verified its passkey and held it
-- (command_request.schema.json). The strategy's warden hands it to the code, which answers.
CREATE TABLE strategy_commands (
    pos         bigserial UNIQUE,
    request     char(64) PRIMARY KEY CHECK (request ~ '^[0-9a-f]{64}$'),
    strategy    text NOT NULL REFERENCES strategies (id),
    command     text NOT NULL CHECK (command ~ '^[a-z0-9_]{1,32}$'),
    data        text CHECK (octet_length(data) <= 64),
    pressed_at  timestamptz NOT NULL DEFAULT now(),
    taken_at    timestamptz,
    reply       jsonb,
    answered_at timestamptz
);
REVOKE ALL ON strategy_commands FROM PUBLIC;
GRANT SELECT, INSERT ON strategy_commands TO arb_supervisor;
GRANT USAGE ON SEQUENCE strategy_commands_pos_seq TO arb_supervisor;
-- A warden only marks a press taken and writes the code's answer: it may not change the press.
GRANT SELECT ON strategy_commands TO arb_strategy;
GRANT UPDATE (taken_at, reply, answered_at) ON strategy_commands TO arb_strategy;
GRANT SELECT ON strategy_commands TO arb_console;
