// Atech Demo 2: gb88/BLEOTA, the reference sector-based BLE OTA library.
// Library license: AGPL-3.0; legal review REQUIRED before product use.
//
// Application logic lives in src/app/user_app.cpp and runs on its own task
// through the protected Atech core (shared/AtechCore). The gb88 protocol is
// untouched; the core only pauses the app while a transfer owns flash.
#include <Arduino.h>
#include <AtechBleProv.h>
#include <AtechCloudOta.h>
#include <AtechCore.h>
#include <AtechFwSign.h>
#include <AtechSync.h>
#include <AtechWifiLan.h>
#include <AtechWifiOta.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEOTA.h>

#include "app/app_build.h"

#ifndef DEMO_VERSION
#define DEMO_VERSION 1
#endif
#ifndef ATECH_WIFI_AP_PASSWORD
#define ATECH_WIFI_AP_PASSWORD ""
#endif
#ifndef ATECH_WIFI_OTA_TOKEN
#define ATECH_WIFI_OTA_TOKEN ""
#endif
// Cloud OTA: the builder backend's public origin, baked in by the backend for generated images
// (and by the installer for the base image); the hotspot portal can override it. Plain http://
// is refused unless ATECH_CLOUD_ALLOW_HTTP=1 (lab builds against a local backend).
#ifndef ATECH_CLOUD_URL
#define ATECH_CLOUD_URL ""
#endif
#ifndef ATECH_CLOUD_ALLOW_HTTP
#define ATECH_CLOUD_ALLOW_HTTP 0
#endif
// Firmware signing: the build service's public key (130 hex), baked in by the backend; a board
// without one pins the key at its first authenticated contact. ATECH_ALLOW_UNSIGNED=1 accepts
// unsigned images (lab builds only; never ship it).
#ifndef ATECH_FW_PUBKEY
#define ATECH_FW_PUBKEY ""
#endif
#ifndef ATECH_ALLOW_UNSIGNED
#define ATECH_ALLOW_UNSIGNED 0
#endif
// The demo's original Bluetooth OTA writer compiles only for a lab build (-DATECH_BLE_OTA_DEMO=1).
// The default image never takes firmware over Bluetooth: Wi-Fi (cloud, LAN, the board's hotspot
// page) is the only path, and every one of them goes through the signed atech::ImageSink.
#ifndef ATECH_BLE_OTA_DEMO
#define ATECH_BLE_OTA_DEMO 0
#endif

#define ATECH_STR_(value) #value
#define ATECH_STR(value) ATECH_STR_(value)

#define LED_PIN 48 // On some ESP32-S3 boards, the RGB LED uses GPIO38 instead.
constexpr int WIFI_OTA_BUTTON_PIN = 0;  // DevKitC BOOT, sampled only after boot.
constexpr uint16_t WIFI_LAN_PORT = 8080;  // Authenticated LAN OTA service (mDNS _atech-ota._tcp).
constexpr uint32_t WIFI_OTA_BUTTON_HOLD_MS = 3000;
constexpr uint32_t WIFI_OTA_INACTIVITY_MS = 10UL * 60UL * 1000UL;
constexpr uint32_t AUTO_CONFIRM_MS = 20000;
constexpr char WIFI_OTA_IMAGE_IDENTITY[] = "ATECH-OTA-APP-DEMO2";
constexpr char BLE_NAME_PREFIX[] = "Atech-Library-OTA";

// Stock images keep reporting demo2-1.0.0 / demo2-2.0.0; AI builds report
// their backend-assigned version. The app name travels in the identity JSON.
constexpr char FIRMWARE_VERSION[] = "demo2-" ATECH_STR(ATECH_APP_VERSION) ".0.0";
// Embedded so the backend can prove a firmware.bin belongs to its build job.
constexpr char BUILD_MARKER[] = "ATECH-BUILD:" ATECH_BUILD_ID;
// Embedded so a flashing tool (and the simulated board) can read a role image's project off the binary.
constexpr char PROJECT_MARKER[] = "ATECH-PROJECT:" ATECH_PROJECT_ID ":" ATECH_STR(ATECH_PROJECT_REV) ":" ATECH_PROJECT_ROLE;
// Embedded so a flashing tool can tell which link (espnow, wifi or ble) the image uses between boards.
constexpr char TRANSPORT_MARKER[] = "ATECH-TRANSPORT:" ATECH_PROJECT_TRANSPORT;
// Embedded so a receiving board can refuse an image built for another board.
constexpr char TARGET_MARKER[] = "ATECH-TARGET:" ATECH_TARGET_DEVICE_ID;

BLEOTAClass BLEOTA;
BLEServer *server = nullptr;
AtechWifiOtaPortal wifiOta;
AtechWifiLan wifiLan;
AtechCloudOta cloudOta;
AtechBleProv bleProv;
AtechSync boardSync;
volatile bool connected = false;
volatile bool abortRequested = false;
bool wasConnected = false;
bool wifiUploadWasActive = false;
bool lanTransferWasActive = false;
String bleDeviceName;

// The hotspot may not start while another transport owns flash; a merely connected Bluetooth client
// does not block it (Bluetooth setup and the hotspot coexist).
bool otherOtaBusy() {
  return BLEOTA.isRunning() || wifiLan.isTransferring() || cloudOta.isTransferring();
}

bool anyOtaBusy() {
  return BLEOTA.isRunning() || wifiOta.isUpdating() || wifiLan.isTransferring() || cloudOta.isTransferring();
}

// The LAN service may not start while gb88 BLEOTA, the hotspot or the cloud agent owns flash.
bool lanBlockedByOthers() {
  return BLEOTA.isRunning() || wifiOta.isUpdating() || cloudOta.isTransferring();
}

// The cloud agent may not start a download while any other transport owns flash.
bool cloudBlockedByOthers() {
  return BLEOTA.isRunning() || wifiOta.isUpdating() || wifiLan.isTransferring();
}

String lanAuthToken() {
  return wifiOta.otaToken();
}

bool cloudHoldsConfirm() { return cloudOta.holdsConfirm(); }
// A short BOOT press lets an owned board accept new Wi-Fi or server settings over Bluetooth, and
// is published to the application (and the paired board) as a generic "button.pressed" event.
void handleShortPress() {
  bleProv.noteButtonPress();
  boardSync.emitEvent("button.pressed");
}

// Board-to-board sync hooks. The LAN route and the cloud poll relay the owner's dashboard (both
// paths prove the board's pairing token), so their commands run privileged.
String jsonQuote(const String &text) {
  String out;
  out.reserve(text.length() + 2);
  for (size_t i = 0; i < text.length(); ++i) {
    const char c = text[i];
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if (static_cast<uint8_t>(c) >= 0x20) out += c;
  }
  return out;
}
String syncCommandJson(const String &form) {
  const AtechSyncResult result = boardSync.command(form, true);
  String json = result.ok ? String(F("{\"ok\":true")) : String(F("{\"ok\":false"));
  if (!result.code.isEmpty()) { json += F(",\"code\":\""); json += jsonQuote(result.code); json += '"'; }
  if (!result.ok) { json += F(",\"error\":\""); json += jsonQuote(result.error); json += '"'; }
  json += '}';
  return json;
}
String syncIdentity() { return boardSync.statusJson(); }
String syncReport() { return boardSync.compactStatusJson(); }
void syncCloudCommand(const String &form) { boardSync.command(form, true); }
String cloudIdentity() { return cloudOta.statusJson(); }
String transportIdentity() { return wifiOta.transportJson(); }
String transportReport() { return wifiOta.transportReport(); }
// The hotspot credentials ride on the cloud login so the owner's dashboard can show them for a local update.
String hotspotReport() { return wifiOta.hotspotReport(); }
bool homeWifiConnected() { return wifiLan.isConnected(); }
const char *internetStateHook() { return wifiLan.internetState(); }
void internetRecheckHook() { wifiLan.recheckInternet(); }

// Bluetooth stays available while the hotspot is up; advertising pauses only during an upload (see loop()).
void wifiOtaModeChanged(bool) {}

// gb88 declares the BLEOTACallbacks virtuals without defining them anywhere,
// so the base vtable only exists if the sketch defines them (as the library's
// own callback example does). Keep them empty and override in the subclass.
void BLEOTACallbacks::beforeStartOTA() {}
void BLEOTACallbacks::beforeStartSPIFFS() {}
void BLEOTACallbacks::afterStop() {}
void BLEOTACallbacks::afterAbort() {}

// gb88 runs these from the library's process loop on the main task (lab builds only).
class OtaCallbacks : public BLEOTACallbacks {
  void beforeStartOTA() override {
    atech::coreSuspendApp();
    Serial.println("BLE OTA started; app paused");
  }
  void beforeStartSPIFFS() override { atech::coreSuspendApp(); }
  void afterStop() override { Serial.println("BLE OTA complete; rebooting"); }
  void afterAbort() override {
    atech::coreResumeApp();
    Serial.println("BLE OTA aborted; app resumed");
  }
};
OtaCallbacks otaCallbacks;

class Callbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { connected = true; }
#if defined(CONFIG_NIMBLE_ENABLED)
  void onConnect(BLEServer *bleServer, ble_gap_conn_desc *description) override {
    bleServer->requestConnParams(description->conn_handle, 0x06, 0x12, 0, 2000);
  }
#elif defined(CONFIG_BLUEDROID_ENABLED)
  void onConnect(BLEServer *bleServer, esp_ble_gatts_cb_param_t *parameters) override {
    bleServer->updateConnParams(parameters->connect.remote_bda, 0x06, 0x12, 0, 2000);
  }
#endif
  // Several centrals may be connected (the dashboard, a peer board over the Bluetooth sync link): the
  // flag follows the count the server keeps, which NimBLE decrements before this callback runs. On a
  // Bluetooth project image the sync link's medium also restores advertising once a second whenever the
  // host allows it, so a held peer connection never leaves the board invisible to the dashboard.
  void onDisconnect(BLEServer *bleServer) override {
    connected = bleServer->getConnectedCount() > 0;
    abortRequested = !connected;
  }
};

void setup() {
  Serial.begin(115200);

  AtechCoreConfig coreConfig = {};
  coreConfig.demo = 2;
  coreConfig.board = "esp32-s3-devkitc-1";
  coreConfig.variant = "N16R8";
  coreConfig.firmwareInfo = FIRMWARE_VERSION;
  coreConfig.buildId = BUILD_MARKER + sizeof("ATECH-BUILD:") - 1; // id after the marker prefix
  coreConfig.appName = ATECH_APP_NAME;
  coreConfig.appVersion = ATECH_APP_VERSION;
  coreConfig.targetDeviceId = TARGET_MARKER + sizeof("ATECH-TARGET:") - 1; // id after the marker prefix
  coreConfig.ledPin = LED_PIN;
  coreConfig.autoConfirmMs = AUTO_CONFIRM_MS;
  coreConfig.otaBusy = anyOtaBusy;
  coreConfig.holdAutoConfirm = cloudHoldsConfirm;
  coreConfig.deferApp = true;   // appSetup() must not run before the sync module has begun (coreStartApp() below)
  if (!atech::coreBegin(coreConfig)) {
    Serial.println("Atech core initialization failed");
  }
  // Signature verification for every install path (cloud, LAN, hotspot) through atech::ImageSink.
  atech::fwsign::begin(ATECH_FW_PUBKEY, ATECH_ALLOW_UNSIGNED != 0);

  bleDeviceName = atech::bleName(BLE_NAME_PREFIX);
  BLEDevice::init(bleDeviceName);
  BLEDevice::setMTU(247);
  server = BLEDevice::createServer();
  server->setCallbacks(new Callbacks());
#if ATECH_BLE_OTA_DEMO
  BLEOTA.begin(server);
  BLEOTA.setModel("Atech-ESP32-S3-N16R8");
  BLEOTA.setSerialNumber(atech::deviceId());
  BLEOTA.setFWVersion(FIRMWARE_VERSION);
  BLEOTA.setManufactuer("Atech"); // Existing library's spelling.
  BLEOTA.setCallbacks(&otaCallbacks);
  BLEOTA.init();
#endif
  // Identity, control and event characteristics shared with Demo 1.
  atech::coreAttachBle(server);
  // Bluetooth Wi-Fi setup (shared with Demo 1): see AtechBleProv.h.
  AtechBleProvConfig provConfig = {};
  provConfig.server = server;
  provConfig.lan = &wifiLan;
  provConfig.cloud = &cloudOta;
  provConfig.authToken = lanAuthToken;
  provConfig.hotspotReport = hotspotReport;
  provConfig.busy = anyOtaBusy;
  provConfig.sync = &boardSync;
  provConfig.unlockWindowMs = 120000;
  provConfig.preferencesNamespace = "atech_prov";
  if (!bleProv.begin(provConfig)) {
    Serial.printf("Bluetooth provisioning initialization failed: %s\n", bleProv.lastError().c_str());
  }
  BLEAdvertising *adv = BLEDevice::getAdvertising();
#if ATECH_BLE_OTA_DEMO
  adv->addServiceUUID(BLEOTA.getBLEOTAuuid());
#endif
  adv->setScanResponse(true);

  // Station-mode Wi-Fi, mDNS and the authenticated LAN OTA service. Started
  // before the hotspot portal so the portal can arbitrate the radio mode.
  AtechWifiLanConfig lanConfig = {};
  lanConfig.demo = 2;
  lanConfig.imageIdentity = WIFI_OTA_IMAGE_IDENTITY;
  lanConfig.preferencesNamespace = "atech_wifi";
  lanConfig.firmwareVersion = FIRMWARE_VERSION;
  lanConfig.hostnamePrefix = "atech";
  lanConfig.port = WIFI_LAN_PORT;
  lanConfig.rebootDelayMs = 1500;
  lanConfig.authToken = lanAuthToken;
  lanConfig.otherOtaBusy = lanBlockedByOthers;
  lanConfig.extraIdentity = cloudIdentity;
  lanConfig.syncCommand = syncCommandJson;
  lanConfig.syncIdentity = syncIdentity;
  lanConfig.transportIdentity = transportIdentity;
  if (!wifiLan.begin(lanConfig)) {
    Serial.printf("Wi-Fi LAN service initialization failed: %s\n", wifiLan.lastError().c_str());
  }

  // Board-to-board sync over ESP-NOW (shared/AtechSync): pairing, a shared key-value state and
  // events, kept in agreement with the paired board without any backend. Needs the Wi-Fi driver
  // (started by the LAN module's radio hold) and reports through the LAN identity and the cloud poll.
  AtechSyncConfig syncConfig = {};
  syncConfig.server = server;
  syncConfig.lan = &wifiLan;
  syncConfig.otaBusy = anyOtaBusy;
  syncConfig.preferencesNamespace = "atech_sync";
  syncConfig.serialConsole = true;
  // Project membership of a role image (empty on a stock image): the boards of one project find and
  // pair with each other without a pairing code.
  syncConfig.projectId = ATECH_PROJECT_ID;
  syncConfig.projectRev = ATECH_PROJECT_REV;
  syncConfig.projectRole = ATECH_PROJECT_ROLE;
  syncConfig.projectKey = ATECH_PROJECT_KEY;
  syncConfig.contractHash = ATECH_CONTRACT_HASH;
  syncConfig.projectMembers = ATECH_PROJECT_MEMBERS;
  syncConfig.projectRoster = ATECH_PROJECT_ROSTER;
  syncConfig.projectMarker = PROJECT_MARKER;
  syncConfig.transport = ATECH_PROJECT_TRANSPORT;
  syncConfig.transportMarker = TRANSPORT_MARKER;
  syncConfig.bleAdvertisedService = nullptr;   // demo2 advertises no service of its own (a lab build's gb88 service is not repeated)
  if (!boardSync.begin(syncConfig)) {
    Serial.printf("Board sync initialization failed: %s\n", boardSync.lastError().c_str());
  }

  // Cloud OTA agent: outbound HTTPS to the builder backend, device-pulled deployments.
  AtechCloudOtaConfig cloudConfig = {};
  cloudConfig.demo = 2;
  cloudConfig.imageIdentity = WIFI_OTA_IMAGE_IDENTITY;
  cloudConfig.preferencesNamespace = "atech_cloud";
  cloudConfig.firmwareVersion = FIRMWARE_VERSION;
  cloudConfig.appName = ATECH_APP_NAME;
  cloudConfig.appVersion = ATECH_APP_VERSION;
  cloudConfig.defaultUrl = ATECH_CLOUD_URL;
  cloudConfig.allowInsecureHttp = ATECH_CLOUD_ALLOW_HTTP != 0;
  cloudConfig.pollIntervalMs = 15000;
  cloudConfig.confirmTimeoutMs = 180000;
  cloudConfig.chunkBytes = 131072;
  cloudConfig.authToken = lanAuthToken;
  cloudConfig.otherOtaBusy = cloudBlockedByOthers;
  cloudConfig.wifiConnected = homeWifiConnected;
  cloudConfig.extraReport = syncReport;
  cloudConfig.command = syncCloudCommand;
  cloudConfig.extraLogin = hotspotReport;
  cloudConfig.extraPoll = transportReport;
  cloudConfig.internetState = internetStateHook;
  cloudConfig.internetRecheck = internetRecheckHook;
  if (!cloudOta.begin(cloudConfig)) {
    Serial.printf("Cloud OTA agent initialization failed: %s\n", cloudOta.lastError().c_str());
  }

  AtechWifiOtaConfig wifiOtaConfig = {};
  wifiOtaConfig.lan = &wifiLan;
  wifiOtaConfig.cloud = &cloudOta;
  wifiOtaConfig.deviceName = bleDeviceName.c_str();
  wifiOtaConfig.firmwareVersion = FIRMWARE_VERSION;
  wifiOtaConfig.demo = 2;
  wifiOtaConfig.ssidPrefix = "ATECH";
  wifiOtaConfig.hostnamePrefix = "atech";
  wifiOtaConfig.imageIdentity = WIFI_OTA_IMAGE_IDENTITY;
  wifiOtaConfig.preferencesNamespace = "atech_ota_d2";
  wifiOtaConfig.apPasswordOverride = ATECH_WIFI_AP_PASSWORD;
  wifiOtaConfig.otaTokenOverride = ATECH_WIFI_OTA_TOKEN;
  wifiOtaConfig.buttonPin = WIFI_OTA_BUTTON_PIN;
  wifiOtaConfig.buttonActiveLow = true;
  wifiOtaConfig.buttonHoldMs = WIFI_OTA_BUTTON_HOLD_MS;
  wifiOtaConfig.inactivityTimeoutMs = WIFI_OTA_INACTIVITY_MS;
  wifiOtaConfig.rebootDelayMs = 2200;
  wifiOtaConfig.otherOtaBusy = otherOtaBusy;
  wifiOtaConfig.modeChanged = wifiOtaModeChanged;
  wifiOtaConfig.shortPress = handleShortPress;
  wifiOtaConfig.autoStart = true;
  wifiOtaConfig.offlineGraceMs = 90000;
  wifiOtaConfig.onlineGraceMs = 60000;
  if (!wifiOta.begin(wifiOtaConfig)) {
    Serial.printf("Wi-Fi OTA initialization failed: %s\n",
                  wifiOta.lastError().c_str());
  }
  if (!wifiOta.isActive()) BLEDevice::startAdvertising();
  Serial.printf("Atech BLEOTA library demo ready: %s (%s, %s)\n", FIRMWARE_VERSION, BUILD_MARKER, TARGET_MARKER);
  // Every module has begun (the sync layer in particular), so the application may start now: an
  // appSetup() that registers atech::sync callbacks finds the module running.
  atech::coreStartApp();
}

void loop() {
  // Always service the LAN service, the BOOT-button detector and an active portal.
  wifiLan.loop();
  wifiOta.loop();
  cloudOta.loop();
  bleProv.loop();
  boardSync.loop();
  // A LAN or cloud transfer pauses advertising (not a connected client) so the
  // radio favours Wi-Fi, and resumes it afterwards unless the hotspot owns BLE.
  const bool lanTransfer = wifiLan.isTransferring() || cloudOta.isTransferring() || wifiOta.isUpdating();
  if (lanTransfer != lanTransferWasActive) {
    lanTransferWasActive = lanTransfer;
    if (server) {
      if (lanTransfer) { if (!connected) BLEDevice::stopAdvertising(); }
      else if (!connected) server->startAdvertising();
    }
  }
  // The app pauses only while a Wi-Fi upload is actually streaming into flash.
  const bool wifiUploading = wifiOta.isUpdating();
  if (wifiUploading && !wifiUploadWasActive) atech::coreSuspendApp();
  if (!wifiUploading && wifiUploadWasActive && !BLEOTA.isRunning()) atech::coreResumeApp();
  wifiUploadWasActive = wifiUploading;
  atech::coreLoop();

  if (abortRequested) {
    abortRequested = false;
    if (BLEOTA.isRunning()) {
      BLEOTA.abort();
      atech::coreResumeApp();
      Serial.println("BLE OTA aborted after disconnect");
    }
  }

  // Keep gb88's protocol untouched, but do not service or re-advertise it while a Wi-Fi transfer owns
  // the flash (the lock arbitrates writers; a merely active hotspot does not block Bluetooth).
  if (!lanTransfer) {
#if ATECH_BLE_OTA_DEMO
    BLEOTA.process();
#endif
    if (!connected && wasConnected) {
      delay(250);
      server->startAdvertising();
    }
  }
  wasConnected = connected;
  delay(BLEOTA.isRunning() ? 1 : 20);
}
