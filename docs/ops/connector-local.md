# Run the connector reference against the simulator (#213)

This is a local rehearsal only. It does not open a Worker route, a Durable
Object binding, or any path off the machine.

The reference process is `tools/connector/run-reference.mjs`. It dials the
platform over one outbound TCP connection and serves reads from exactly one
local node through the scoped HTTPS adapter. Both addresses must be loopback.
The private key is read from a file, never from argv or the environment, and
is not logged.

```
node tools/connector/run-reference.mjs \
  --endpoint-id ep-x \
  --platform 127.0.0.1:PORT \
  --node-url http://127.0.0.1:PORT/ \
  --key-file /path/connector.pkcs8.b64 \
  --platform-public <base64 raw Ed25519> \
  --expected-network eip155:31337 \
  --expected-genesis 0x…
```

Exit 0 after the platform closes the session. Exit 2 refuses a bad option,
including a non-loopback address.

The nine walk-throughs in `docs/architecture/node-connector.md` §9 are
asserted by `node test/connector.mjs`, with outbound network disabled.
A real host, TLS name and key store stay on the #202 register
(`connector-network-path`, `production-credentials`).
