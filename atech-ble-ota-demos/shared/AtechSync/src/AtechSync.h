// AtechSync.h: board-to-board state synchronization, shared by both Atech demos. The portable engine
// (SyncEngine.h) decides what to send and what to apply; SyncSession seals and routes its frames over
// a SyncLink (EspNowLink by default), SyncPersistence keeps the peer and state tables in a
// SyncStorage (NVS by default) and PeerDirectory names peers; this class composes them on the ESP32
// and adds the engine lock, the notification queue to the application task, a read/notify GATT
// status service, a serial console ("sync ...") and one command entry point used by the Bluetooth
// setup session, the LAN service and the cloud agent. Part of the protected core; generated code
// sees only AtechSyncApp.h. The wire limits and timings are mirrored by builder/lib/fake-sync.js.
#pragma once

#include <Arduino.h>

class BLEServer;
class AtechWifiLan;
namespace atech { namespace syncproto { class SyncLink; class FrameSealer; class SyncStorage; } }

struct AtechSyncConfig {
  BLEServer *server;                  // optional: status service a7ec0300 (read a7ec0301, notify a7ec0302)
  AtechWifiLan *lan;                  // keeps the Wi-Fi driver started (radio hold) and reports the station state
  bool (*otaBusy)();                  // true while any OTA transport owns flash: the engine only acknowledges
  const char *preferencesNamespace;   // NVS namespace ("atech_sync")
  bool serialConsole;                 // accept "sync ..." commands on the serial console
  // Optional transport pieces; null selects the built-in ESP-NOW link, AES-128-GCM sealer and NVS storage.
  atech::syncproto::SyncLink *link;
  atech::syncproto::FrameSealer *sealer;
  atech::syncproto::SyncStorage *storage;
  // Project membership of a role image (ProjectDiscovery.h), from the build constants in app_build.h;
  // empty strings and 0 on a stock image. Boards of one project find and pair with each other.
  const char *projectId;        // 12 hex digits
  uint16_t projectRev;
  const char *projectRole;      // 1 to 23 characters
  const char *projectKey;       // 32 hex digits: the project's group key (never printed or reported)
  const char *contractHash;     // 8 hex digits
  uint8_t projectMembers;
  const char *projectRoster;    // "role=MAC12HEX;..." the boards assigned when the image was built ("" none)
  const char *projectMarker;    // the image's "ATECH-PROJECT:<id>:<rev>:<role>" string, kept referenced for tools
  // The link the image uses between boards: "espnow" (default), "wifi" (UDP on the joined network) or
  // "ble" (the NimBLE host, which needs `server`); ignored when `link` is injected. transportMarker is
  // the image's "ATECH-TRANSPORT:<kind>" string.
  const char *transport;
  const char *transportMarker;
  // The main's advertised 128-bit service UUID (demo1's OTA service), repeated in the advertisement the
  // Bluetooth link composes beside the board's address; may be null.
  const char *bleAdvertisedService;
};

struct AtechSyncResult {
  bool ok;
  String error;
  String code;                        // the pairing code, for op=code
};

class AtechSync {
public:
  AtechSync();
  ~AtechSync();
  AtechSync(const AtechSync &) = delete;
  AtechSync &operator=(const AtechSync &) = delete;

  // Loads the peer and state tables, starts ESP-NOW (retried from loop() until the Wi-Fi driver
  // is up), creates the GATT service when a server is given.
  bool begin(const AtechSyncConfig &config);
  // Main-loop service: frames, retries, heartbeats, persistence, channel policy, BLE notifications
  // and the serial console. Nothing heavy runs in the ESP-NOW callbacks.
  void loop();

  // One command entry point for every control path. `form` is application/x-www-form-urlencoded:
  //   op=code                      issue a pairing code (10 min window)        privileged
  //   op=pair&code=ATSYNC1-...     pair with the board that issued the code    privileged
  //   op=unpair                    forget every peer                           privileged
  //   op=set&key=..&value=..[&type=bool|int|float|string|json]   (type inferred when absent)
  //   op=toggle&key=..             flip a boolean
  //   op=event&name=..[&payload=..]
  //   op=status                    no-op (callers read statusJson())
  // Pairing changes are refused unless `privileged` (serial console, authorized Bluetooth session,
  // or the backend holding the board's token).
  AtechSyncResult command(const String &form, bool privileged);

  String statusJson();          // full status: identity, channel, peers, state, counters
  String compactStatusJson();   // for the cloud poll: paired, connected, peer, peerState, code, state
  bool handleSerialLine(const String &line);   // true when the line was a "sync" command
  bool isPaired() const;
  bool isConnected() const;
  bool emitEvent(const char *name, const char *payload = "");
  const String &lastError() const;

  struct Impl;

private:
  Impl *_impl;
};
