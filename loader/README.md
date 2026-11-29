# The loader's static files.
#
# The relay serves the phone's page — the loader, the web app manifest, the
# service worker and the icons. Those files are *built* in the Sqowe Wingman
# repository (the phone UI is a second build of the extension's webview) and
# copied here when the loader changes.
#
# The copy is rare on purpose: the relay is the one part of the system that
# lags behind, and the phone's UI never does — the extension delivers it
# through the encrypted channel, so the phone always runs the UI of the
# installed extension.
#
# See docs/protocol.md.

# The built files land here:
#   index.html
#   loader.js
#   manifest.webmanifest
#   sw.js
#   icon-192.png
#   icon-512.png

## How the files get here

The Sqowe Wingman repository builds them; this repository only serves them.
The copy is a command, not a ritual:

```
npm run copy:loader
```

It takes the built loader from `../sqowe-wingman/dist/remote-loader` — the
path the extension's build writes — and installs it here. Point it elsewhere
with `--from`:

```
npm run copy:loader -- --from ../sqowe-wingman/dist/remote-loader
npm run copy:loader -- --from ~/Downloads/wingman-loader --version 1.2.0
```

What it does:

- **Refuses an incomplete loader.** Every file has to be there and none of
  them may be empty. A loader installed half-way would break the phone's
  page, and the relay would say nothing about it.
- **Stages the installation** and swaps it into place, so a failure leaves
  the relay serving the loader it served before — never half of one loader
  and half of another.
- **Recovers an interrupted installation.** If a copy was cut short, the
  previous loader is put back before anything else. The lock of the
  installation that was cut short is *not* taken over — the command says
  which process it belonged to and how to remove it, because taking a lock
  over would leave the path free for a second installer.
- **Copies exactly the loader's files.** A stray file in the source is not
  copied, and a file of an older loader is removed: the relay serves
  everything in this directory, so a stray file would become a URL on the
  relay's public interface. This `README.md` is the one file that stays.
- **Writes `VERSION`**: which loader was installed and when. The operator
  needs it when the phone says "update your relay" — that notice means the
  loader served here is older than the extension expects.

The loader installed here is the one `VERSION` names. If this directory ever
loses `index.html`, the relay itself keeps routing, but the phone cannot open
its page or pair; the Node target says so at `/pair`.
