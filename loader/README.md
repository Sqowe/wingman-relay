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
