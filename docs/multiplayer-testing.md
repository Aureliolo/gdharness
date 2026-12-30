# Test a multiplayer Godot game on one PC

Your agent can start a host and a client on one PC, with delay and packet loss between them. It
needs no administrator rights and changes no system setting.

## Start the host, then the client

Start the host as usual. Then start the client with a save folder of its own, a port argument your
game reads, and `network`:

```text
editor_run {"op": "start", "projectPath": "/games/arena",
  "savesIn": "/tmp/arena-client",
  "args": ["--port={relayPort}"],
  "network": {"hostPort": 7000, "delayMs": 80, "loss": 0.05}}
```

The server opens a relay on `127.0.0.1` that forwards to the host's port. Its port goes where
`{relayPort}` stands, and the client connects to that port on `127.0.0.1`.

- `delayMs` is added each way. `loss` is the share lost each way.
- `protocol` is `udp` for ENet, which is the default, or `tcp` for WebSocket.
- Over TCP nothing can be lost. A loss holds that data back as a resend would.

## See what the network did

`start`, `editor_output`, `wait` and `stop` answer with the relay's counts:

```json
"network": {"relayPort": 58126, "hostPort": 54247, "protocol": "udp",
  "delayMs": 100, "loss": 0, "listening": false,
  "toHost": {"passed": 1, "held": 0, "dropped": 0},
  "toClient": {"passed": 1, "held": 0, "dropped": 0}}
```

Then use the [runtime tools](running-games.md) on each game: read the screen, call a method, take a
picture. With two games running, name one by its process id.

## Limits

Both games run on your PC. WebRTC and Steam networking are not relayed. The relay goes when the
client's run ends.
