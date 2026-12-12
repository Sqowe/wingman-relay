/**
 * The loader's own version — the number it sends in `hello`, and the one the
 * host compares with what it needs (`REMOTE_LOADER_MIN_VERSION` of
 * `@sqowe/remote-protocol/host`). The build writes it into `version.txt`,
 * which the relay's install command records in its `VERSION` file.
 *
 * Raise it when the loader changes in a way the host has to know about; the
 * host then asks a relay with an older loader to be updated.
 *
 * Version 2 keeps a pairing for every computer the phone is paired with, and
 * reads the hosts' `waiting` counts (`REMOTE_LOADER_WAITING_VERSION`).
 *
 * Version 3 reads the notice that a computer closed a session
 * (`sessionClosed`, `REMOTE_LOADER_CLOSED_VERSION`): until then the page was
 * not told, and waited until its own connection to the relay dropped.
 */
export const LOADER_VERSION = '3';
