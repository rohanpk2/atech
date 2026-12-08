// EspNowPair: the smallest two-board application on the Atech connectivity SDK over ESP-NOW. The core
// (identity, the application task, the LED) and the sync module are started here; the application lives
// in app.cpp and talks through atech::sync only. No Wi-Fi network, no Bluetooth: EspNowLink keeps the
// Wi-Fi driver in station mode by itself and the boards pair by a serial code ("sync code" on one,
// "sync pair <code>" on the other). A short BOOT press toggles the shared boolean.
#include <Arduino.h>
#include <AtechCore.h>
#include <AtechSync.h>

constexpr int LED_PIN = 48;      // the DevKitC's RGB LED (38 on some boards)
constexpr int BUTTON_PIN = 0;    // BOOT
constexpr char FIRMWARE_INFO[] = "AtechSync example / EspNowPair";

AtechSync boardSync;
bool buttonWasDown = false;
uint32_t lastPressMs = 0;

bool noOta() { return false; }   // this example has no OTA transport that could own flash

void setup() {
  Serial.begin(115200);
  AtechCoreConfig core = {};
  core.demo = 1;
  core.board = "esp32-s3-devkitc-1";
  core.variant = "N16R8";
  core.firmwareInfo = FIRMWARE_INFO;
  core.buildId = "example";
  core.appName = "EspNowPair";
  core.appVersion = 1;
  core.targetDeviceId = "";
  core.ledPin = LED_PIN;
  core.autoConfirmMs = 20000;
  core.otaBusy = noOta;
  core.deferApp = true;   // appSetup() runs after the sync module has begun
  if (!atech::coreBegin(core)) Serial.println("core failed");

  AtechSyncConfig syncConfig = {};
  syncConfig.server = nullptr;            // no Bluetooth at all in this example
  syncConfig.lan = nullptr;               // EspNowLink starts the Wi-Fi driver in station mode itself
  syncConfig.otaBusy = noOta;
  syncConfig.preferencesNamespace = "atech_sync";
  syncConfig.serialConsole = true;
  syncConfig.transport = "espnow";
  syncConfig.transportMarker = "ATECH-TRANSPORT:espnow";
  if (!boardSync.begin(syncConfig)) Serial.printf("sync failed: %s\n", boardSync.lastError().c_str());
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  Serial.printf("%s ready on %s. Serial: \"sync code\" here, then \"sync pair <code>\" on the other board.\n", FIRMWARE_INFO, atech::deviceId());
  atech::coreStartApp();
}

void loop() {
  boardSync.loop();
  atech::coreLoop();
  const bool down = digitalRead(BUTTON_PIN) == LOW;
  if (down && !buttonWasDown && millis() - lastPressMs > 300) {   // a short press toggles the shared value
    lastPressMs = millis();
    boardSync.command("op=toggle&key=example.power", true);
  }
  buttonWasDown = down;
  delay(20);
}
