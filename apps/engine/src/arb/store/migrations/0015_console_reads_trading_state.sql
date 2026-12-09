-- The console shows a halted or reducing strategy with its reason and offers a passkey-signed
-- resume (issue #48 A4); it reads the state and never writes it.
GRANT SELECT ON trading_state TO arb_console;
