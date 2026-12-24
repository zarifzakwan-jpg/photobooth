# Jauh Booth

A photobooth for two people in different places. One person takes six photos and sends a link. The other opens it, poses next to them, and both can save the finished print or scan its QR code.

- `docs/` is the page, served by GitHub Pages at https://zarifzakwan-jpg.github.io/photobooth/
- `src/worker.js` is a Cloudflare Worker that keeps the photos for 7 days, then deletes them

People are cut out of their room in the browser with [MediaPipe](https://ai.google.dev/edge/mediapipe) (Apache 2.0, in `docs/vendor`), so the room behind them is not uploaded. The QR code comes from [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT).

## Run it

    npx wrangler dev

## Publish the photo storage

    npx wrangler login
    npx wrangler deploy

If the address changes, update `STORAGE_FOR_GITHUB` in `docs/app.js` and `connect-src` in `docs/index.html`.
