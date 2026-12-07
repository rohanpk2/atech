# atech — AI firmware builder for ESP32-S3

Describe what a board should do in plain language. The builder writes the firmware app code, and signed over-the-air updates deliver it to the board over the cloud, the local network, or the board's own hotspot.

## What's inside

- **ESP32-BLE-Blinky** — PlatformIO firmware project: the protected Atech core (Bluetooth Low Energy, Wi-Fi portal, device identity, crash recovery) plus one-time Wi-Fi setup over BLE.
- **atech-ble-ota-demos** — the AI firmware builder and web dashboards. The builder turns a plain-language description into `src/app/user_app.cpp` against a strict contract (NeoPixel LED + guarded GPIO on its own FreeRTOS task), then compiles and ships the image.
- **Signed OTA everywhere** — every firmware image carries an ECDSA P-256 signature over a manifest (build id, demo, size, SHA-256, app version, target device). The board refuses unsigned images, images meant for another board, and downgrades the owner didn't allow. Delivery paths: cloud pull, LAN push, or upload on the board's own hotspot page.
- **Wi-Fi for real networks** — personal WPA2/WPA3 and WPA2-Enterprise (PEAP, EAP-TTLS, EAP-TLS) with server certificate validation, captive-portal detection, and a hotspot fallback that starts when the board loses the cloud and closes when it's back.

## Stack

C++ on ESP32-S3 (PlatformIO, FreeRTOS) · Node.js builder with an LLM writing the app file · vanilla JS dashboards with jsdom tests · optional Docker deploy.

## Status

Verified end to end against simulated boards; automated suites pass (258 of 261 builder tests, 3 skipped). The physical ESP32-S3 hardware run is the next step — see `atech-ble-ota-demos/UNIVERSAL_WIFI_OTA.md` sections 6–7.

## Docs

- `atech-ble-ota-demos/UNIVERSAL_WIFI_OTA.md` — signed OTA design and current status
- `atech-ble-ota-demos/WIFI_OTA_TESTING.md` — how to run the OTA tests
- `atech-ble-ota-demos/docs/superpowers/` — design specs and plans

## License

MIT
