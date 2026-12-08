// EspBleLink.h: the ESP32 Bluetooth LE link: the portable BleLink (BleLink.h) over a medium built on the
// NimBLE host the demos already run. The medium reuses the demo's BLEServer for the peripheral side (a
// sync-link GATT service with a write-without-response characteristic in and a notify characteristic
// out), composes the advertisement (flags, the demo's advertised service, the board's sync address as
// manufacturer data) and the scan response (the device name), and runs the central side straight on the
// NimBLE host API, where every call is asynchronous: scanning (ble_gap_disc), connecting
// (ble_gap_connect), service, characteristic and descriptor discovery, the CCCD write and the MTU
// exchange each complete through a callback that only queues an event; poll() on the sync task drives
// the next step. Nothing here blocks, no task is created, and nothing touches BLEDevice::init, the
// server callbacks, the device name or the services the dashboards use. The phone's connection never
// touches the sync service, so the link never sees it.
#pragma once

#include "BleLink.h"
#include "BleMedium.h"

#include <Arduino.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

#if !defined(CONFIG_NIMBLE_ENABLED)
#error "EspBleLink needs the NimBLE host (Arduino-ESP32 3.x precompiled libraries); the Bluedroid host is not supported"
#endif

#include <host/ble_gap.h>
#include <host/ble_gatt.h>

class EspBleMedium : public atech::syncproto::BleMedium {
public:
  // Queued by the host-task callbacks, consumed by poll() on the sync task: the medium's external events
  // (BleEvent) and the internal steps of a central connection's setup.
  struct Item {
    enum Kind : uint8_t { External = 0, GapConnected, MtuDone, SvcFound, SvcDone, ChrFound, ChrsDone, DscFound, DscsDone, CccdDone, PeerSub, Lost, ScanEnded };
    uint8_t kind;
    uint16_t conn;
    int status;
    uint16_t h1;
    uint16_t h2;
    uint8_t which;
    uint16_t value;
    atech::syncproto::BleEvent ev;
  };

  EspBleMedium(BLEServer *server, bool (*otaBusy)(), const char *advertisedService);
  ~EspBleMedium() override;
  bool begin(const uint8_t syncAddr[6]) override;
  void end() override;
  bool ready() const override { return _began; }
  void setScanning(bool on) override;
  bool connect(const uint8_t bleAddr[6], uint8_t type) override;
  void disconnect(uint16_t conn) override;
  bool sendChunk(uint16_t conn, const uint8_t *data, size_t len) override;
  bool poll(atech::syncproto::BleEvent &out) override;

  // Host-task entry points: they copy into the queue and return.
  void onGapEvent(struct ble_gap_event *event);
  void onPeerWrite(uint16_t conn, const uint8_t *data, size_t len);
  void onPeerSubscribe(uint16_t conn, uint16_t value);
  void post(const Item &item);

private:
  enum Stage : uint8_t { Connecting = 0, Mtu, Svc, Chrs, Dscs, Cccd, Ready };
  struct Central {
    bool used;
    uint16_t conn;
    uint8_t stage;
    uint8_t bleAddr[6];
    uint8_t bleType;
    uint16_t svcStart, svcEnd, rxHandle, txHandle, cccd;
    uint16_t mtu;
  };
  struct Peripheral {
    bool used;
    uint16_t conn;
  };

  bool handleInternal(const Item &item, atech::syncproto::BleEvent &out);
  bool tick(uint32_t nowMs, atech::syncproto::BleEvent &out);
  bool addPeripheral(uint16_t conn, atech::syncproto::BleEvent &out);
  bool checkLiveness(atech::syncproto::BleEvent &out);
  void failCentral(Central &c, atech::syncproto::BleEvent &out);
  void applyScanning();
  void composeAdvertisement();
  Central *central(uint16_t conn);
  Central *allocateCentral();
  Peripheral *peripheral(uint16_t conn);
  void forget(uint16_t conn);
  static void peerAddress(uint16_t conn, uint8_t out[6], uint8_t &type);

  BLEServer *_server;
  bool (*_otaBusy)();
  const char *_advertisedService;
  BLEService *_service;
  BLECharacteristic *_rx;
  BLECharacteristic *_tx;
  QueueHandle_t _events;    // chunks, adverts, MTU changes: a burst may drop one (the engine retries)
  QueueHandle_t _control;   // setup steps, subscribe, disconnect, lost: never behind a burst
  struct AdvertSeen { uint8_t addr[6]; uint32_t atMs; };
  AdvertSeen _advertSeen[atech::syncproto::BLE_CANDIDATES];   // host task only: the last advert posted per address
  uint8_t _advertNext;
  uint8_t _syncAddr[6];
  bool _began;
  bool _scanWanted;
  bool _scanning;
  bool _connecting;
  uint8_t _connectingAddr[6];
  uint32_t _connectingSinceMs;
  bool _hasPending;
  atech::syncproto::BleEvent _pending;
  uint32_t _lastLivenessMs;
  Central _centrals[atech::syncproto::BLE_CONNECTIONS];
  Peripheral _peripherals[atech::syncproto::BLE_CONNECTIONS];
};

class EspBleLink : public atech::syncproto::BleLink {
public:
  EspBleLink(BLEServer *server, bool (*otaBusy)(), const char *advertisedService);

private:
  static const uint8_t *stationMac();
  EspBleMedium _medium;
};
