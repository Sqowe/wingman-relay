/**
 * The relay's entry point.
 *
 * Reads its configuration from the environment, starts the relay, and prints
 * where to point a host app. Nothing else: the relay has no configuration file,
 * no database and no admin UI — it is a dumb pipe, and the only thing its
 * owner has to think about is the token.
 *
 * | Variable      | Meaning                                        | Default |
 * |---------------|------------------------------------------------|---------|
 * | `RELAY_TOKEN` | The token the host app presents. Required.      | —       |
 * | `RELAY_PORT`  | The port to listen on.                          | `8080`  |
 * | `RELAY_HOST`  | The address to bind.                           | `0.0.0.0` |
 * | `RELAY_TRUST_PROXY` | Believe `X-Forwarded-For` for the rate limit. | `false` |
 * | `RELAY_PING_INTERVAL_MS` | How often to ping a connection, in milliseconds. `0` turns the keep-alive off. | `30000` |
 */

import { RelayServer } from './server.js';
import { RELAY_VERSION } from '../core/version.js';

async function main(): Promise<void> {
  const token = process.env['RELAY_TOKEN'];
  if (!token) {
    console.error(
      'wingman-relay: RELAY_TOKEN is not set.\n' +
        '  Generate one with:  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"\n' +
        '  and pass it to the container as an environment variable.',
    );
    process.exit(1);
  }

  const port = Number.parseInt(process.env['RELAY_PORT'] ?? '8080', 10);
  const host = process.env['RELAY_HOST'] ?? '0.0.0.0';

  const relay = await RelayServer.start({
    port,
    host,
    token,
    onLog: (message) => console.log(`[relay] ${message}`),
  });

  console.log(`wingman-relay ${RELAY_VERSION} listening on ${host}:${relay.port}`);
  console.log(`  app:       point your Sqowe app at https://<your-address>`);
  console.log(`             (Sqowe Wingman: the "sqoweWingman.remote.relayUrl" setting)`);
  console.log(`  phone:     open https://<your-address>/pair#… on the device that will pair`);

  const shutdown = (): void => {
    console.log('\nwingman-relay: shutting down');
    void relay.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((err: unknown) => {
  console.error('wingman-relay: failed to start:', String(err));
  process.exit(1);
});
