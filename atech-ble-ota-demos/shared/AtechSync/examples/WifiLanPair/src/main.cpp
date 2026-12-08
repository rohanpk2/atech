// WifiLanPair: two boards on the Atech connectivity SDK over the Wi-Fi network they are joined to
// (WifiLink: UDP datagrams on the local network). AtechWifiLan owns the station and its credentials,
// taken from the EXAMPLE_WIFI_SSID / EXAMPLE_WIFI_PASS build flags at the first boot and kept in NVS;
// the link only reads whether the station is joined and what its address is. The application lives in
// app.cpp and talks through atech::sync only. Pair by serial code; a short BOOT press toggles the value.
#include <Arduino.h>
#include <AtechCore.h>
#include <AtechSync.h>
#include <AtechWifiLan.h>

#ifndef EXAMPLE_WIFI_SSID
#define EXAMPLE_WIFI_SSID ""
#endif
#ifndef EXAMPLE_WIFI_PASS
#define EXAMPLE_WIFI_PASS ""
#endif

constexpr int LED_PIN = 48;
constexpr int BUTTON_PIN = 0;
constexpr char FIRMWARE_INFO[] = "AtechSync example / WifiLanPair";

AtechWifiLan wifiLan;
AtechSync boardSync;
bool buttonWasDown = false;
uint32_t lastPressMs = 0;

bool noOta() { return false; }
String noToken() { return String("example-no-ota"); }   // the LAN service's OTA route stays unusable without the real token

void setup() {
  Serial.begin(115200);
  AtechCoreConfig core = {};
  core.demo = 1;
  core.board = "esp32-s3-devkitc-1";
  core.variant = "N16R8";
  core.firmwareInfo = FIRMWARE_INFO;
  core.buildId = "example";
  core.appName = "WifiLanPair";
  core.appVersion = 1;
  core.targetDeviceId = "";
  core.ledPin = LED_PIN;
  core.autoConfirmMs = 20000;
  core.otaBusy = noOta;
  core.deferApp = true;
  if (!atech::coreBegin(core)) Serial.println("core failed");

  // The station: joins the stored network (or the one from the build flags) and serves the identity.
  AtechWifiLanConfig lanConfig = {};
  lanConfig.demo = 1;
  lanConfig.imageIdentity = "ATECH-SYNC-EXAMPLE";
  lanConfig.preferencesNamespace = "atech_wifi";
  lanConfig.firmwareVersion = FIRMWARE_INFO;
  lanConfig.hostnamePrefix = "atech";
  lanConfig.port = 8080;
  lanConfig.rebootDelayMs = 1500;
  lanConfig.authToken = noToken;
  lanConfig.otherOtaBusy = noOta;
  if (!wifiLan.begin(lanConfig)) Serial.printf("Wi-Fi failed: %s\n", wifiLan.lastError().c_str());
  if (!wifiLan.hasCredentials() && EXAMPLE_WIFI_SSID[0]) wifiLan.saveCredentials(EXAMPLE_WIFI_SSID, EXAMPLE_WIFI_PASS);

  AtechSyncConfig syncConfig = {};
  syncConfig.server = nullptr;
  syncConfig.lan = &wifiLan;              // WifiLink reads the station facts from here and changes none of them
  syncConfig.otaBusy = noOta;
  syncConfig.preferencesNamespace = "atech_sync";
  syncConfig.serialConsole = true;
  syncConfig.transport = "wifi";
  syncConfig.transportMarker = "ATECH-TRANSPORT:wifi";
  if (!boardSync.begin(syncConfig)) Serial.printf("sync failed: %s\n", boardSync.lastError().c_str());
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  Serial.printf("%s ready on %s. Both boards on one Wi-Fi network; serial: \"sync code\" / \"sync pair <code>\".\n", FIRMWARE_INFO, atech::deviceId());
  atech::coreStartApp();
}

void loop() {
  wifiLan.loop();
  boardSync.loop();
  atech::coreLoop();
  const bool down = digitalRead(BUTTON_PIN) == LOW;
  if (down && !buttonWasDown && millis() - lastPressMs > 300) {
    lastPressMs = millis();
    boardSync.command("op=toggle&key=example.power", true);
  }
  buttonWasDown = down;
  delay(20);
}
