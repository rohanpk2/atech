// BlePair: two boards on the Atech connectivity SDK over Bluetooth LE (EspBleLink on the NimBLE host).
// The main initializes the Bluetooth host and one GATT server, as any Bluetooth application would, and
// hands the server to the sync module: the link adds its own service to it, composes the advertisement
// (the board's address as manufacturer data) and connects to the other board as a central when its
// address is the lower one. No Wi-Fi network is needed. The application lives in app.cpp and talks
// through atech::sync only. Pair by serial code; a short BOOT press toggles the shared value.
#include <Arduino.h>
#include <AtechCore.h>
#include <AtechSync.h>
#include <BLEDevice.h>
#include <BLEServer.h>

constexpr int LED_PIN = 48;
constexpr int BUTTON_PIN = 0;
constexpr char FIRMWARE_INFO[] = "AtechSync example / BlePair";

BLEServer *server = nullptr;
AtechSync boardSync;
bool buttonWasDown = false;
uint32_t lastPressMs = 0;

bool noOta() { return false; }

void setup() {
  Serial.begin(115200);
  AtechCoreConfig core = {};
  core.demo = 1;
  core.board = "esp32-s3-devkitc-1";
  core.variant = "N16R8";
  core.firmwareInfo = FIRMWARE_INFO;
  core.buildId = "example";
  core.appName = "BlePair";
  core.appVersion = 1;
  core.targetDeviceId = "";
  core.ledPin = LED_PIN;
  core.autoConfirmMs = 20000;
  core.otaBusy = noOta;
  core.deferApp = true;
  if (!atech::coreBegin(core)) Serial.println("core failed");

  // The Bluetooth host and the one server every service shares; the identity service goes on it too.
  BLEDevice::init(atech::bleName("Atech-BlePair"));
  BLEDevice::setMTU(247);
  server = BLEDevice::createServer();
  atech::coreAttachBle(server);

  AtechSyncConfig syncConfig = {};
  syncConfig.server = server;             // the Bluetooth link needs the server: its service and the advertisement go there
  syncConfig.lan = nullptr;
  syncConfig.otaBusy = noOta;
  syncConfig.preferencesNamespace = "atech_sync";
  syncConfig.serialConsole = true;
  syncConfig.transport = "ble";
  syncConfig.transportMarker = "ATECH-TRANSPORT:ble";
  syncConfig.bleAdvertisedService = nullptr;   // no service of the main's own to repeat in the advertisement
  if (!boardSync.begin(syncConfig)) Serial.printf("sync failed: %s\n", boardSync.lastError().c_str());
  BLEDevice::startAdvertising();          // after begin(): the link has composed the advertisement by then
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  Serial.printf("%s ready on %s. Serial: \"sync code\" here, then \"sync pair <code>\" on the other board.\n", FIRMWARE_INFO, atech::deviceId());
  atech::coreStartApp();
}

void loop() {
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
