// BleMedium.h: the one thing the portable Bluetooth LE link (BleLink.h) needs from a platform: a
// connection-oriented carrier of small chunks with an event queue. The ESP32 implementation
// (EspBleLink.cpp) is the NimBLE host the demos already run: it advertises the board's sync address,
// scans for other boards, connects as a central or accepts a central on the sync GATT service, and
// moves chunks as ATT writes without response (central) or notifications (peripheral). The host tests
// use an in-process world of fake mediums (test/host/fake_ble.h). The medium knows nothing about
// frames, keys, peers or the protocol: BleLink does the fragmentation, identification and policy.
//
// Every call is non-blocking and made from the sync task; every event is queued by the platform's
// callbacks and handed over by poll() on the sync task, so nothing of the link ever runs on a radio
// or host task.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace atech {
namespace syncproto {

constexpr size_t BLE_MAX_CHUNK = 244;      // one ATT write or notify at the 247-byte MTU the demos prefer
constexpr size_t BLE_CHUNK_HEADER = 2;     // seq, flags|index
constexpr uint16_t BLE_NO_CONN = 0xFFFF;

struct BleEvent {
  enum Kind : uint8_t {
    None = 0,
    Advert,         // an Atech board advertises: bleAddr/bleType and the sync address it carries
    Connected,      // a connection is up: conn, central (we initiated it), mtu
    Mtu,            // the connection's MTU changed: conn, mtu
    Chunk,          // a chunk arrived on conn: data[len]
    Disconnected,   // conn is gone
    ConnectFailed,  // our connect() to bleAddr did not complete
    SendFailed,     // a chunk accepted earlier by sendChunk() was not delivered on conn
  };
  Kind kind;
  uint16_t conn;
  uint8_t bleAddr[6];
  uint8_t bleType;
  uint8_t syncAddr[6];
  int8_t rssi;
  bool central;
  uint16_t mtu;
  uint8_t len;
  uint8_t data[BLE_MAX_CHUNK];
};

class BleMedium {
public:
  virtual ~BleMedium() {}
  // Publishes the sync address in the advertisement and starts the GATT service; false when the host
  // is not initialized. Calling it again is harmless.
  virtual bool begin(const uint8_t syncAddr[6]) = 0;
  virtual void end() = 0;
  virtual bool ready() const = 0;
  // Scan for other boards while on (the platform may pause it, for an OTA transfer or a connect).
  virtual void setScanning(bool on) = 0;
  // Starts connecting to an advertiser; a Connected or ConnectFailed event follows. False when the
  // platform refused at once (busy, no slot), which counts as a failure.
  virtual bool connect(const uint8_t bleAddr[6], uint8_t type) = 0;
  virtual void disconnect(uint16_t conn) = 0;
  // Hands one chunk (header included, at most BLE_MAX_CHUNK bytes) to the connection. False when the
  // platform cannot take it now: the caller keeps the chunk and tries again on its next service.
  virtual bool sendChunk(uint16_t conn, const uint8_t *data, size_t len) = 0;
  // The next queued event, on the caller's task; false when none is waiting.
  virtual bool poll(BleEvent &out) = 0;
};

}  // namespace syncproto
}  // namespace atech
