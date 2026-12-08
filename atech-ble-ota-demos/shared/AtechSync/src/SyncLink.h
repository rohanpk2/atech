// SyncLink.h: the transport-neutral lifecycle every AtechSync link implements. A link moves sealed
// frames (see SyncFrame.h) between 6-byte link addresses; it knows nothing about keys, peers or the
// protocol. The sync layer drives it from one task: begin() once, service() every loop pass (the
// link drains whatever its driver callbacks queued into the sink there, never from a driver task),
// send() whenever the engine has a frame. Three adapters implement it: EspNowLink (ESP-NOW), UdpLink
// with WifiLink (UDP on the joined network) and BleLink with EspBleLink (Bluetooth LE on the NimBLE
// host, frames carried as chunks); a further link implements the same verbs and nothing else in the
// sync layer changes. Portable C++: the host tests run a loopback link through the same
// contract (test/host/transport_test.cpp).
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace atech {
namespace syncproto {

// What the sync layer knows about its primary peer, for links whose medium has a policy to run
// (ESP-NOW follows the peer's channel and hops while a confirmed peer stays silent).
struct LinkPeerHint {
  bool present;
  uint8_t address[6];
  uint8_t channel;      // the peer's last reported channel (0 unknown)
  bool confirmed;
  bool connected;
  uint32_t lastRxMs;    // last authenticated frame from the peer (0 never)
};

struct LinkStatus {
  bool ready;
  uint8_t channel;           // 0 when the medium has no channels
  bool channelMismatch;      // the peer sits on another channel this board cannot move to
  bool networkConnected;     // the medium is also serving a network (Wi-Fi station joined)
  uint32_t sendFailures;     // driver refusals counted by the link
  uint32_t rxOverflows;      // frames dropped between the driver callback and service()
};

// The sync layer, as seen by a link. Every call happens inside SyncLink::service(), on the caller's
// task.
class SyncLinkSink {
public:
  virtual ~SyncLinkSink() {}
  virtual void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) = 0;
  virtual void onSendResult(const uint8_t to[6], bool ok, uint32_t nowMs) = 0;
  // The link's addressing context changed (for example its channel): the sync layer re-announces.
  virtual void onLinkChanged(uint32_t nowMs) = 0;
};

class SyncLink {
public:
  virtual ~SyncLink() {}
  virtual const char *name() const = 0;
  // Remembers the sink and starts the driver; the link may become ready() only later, from
  // service(). Calling it again is harmless.
  virtual bool begin(SyncLinkSink &sink, uint32_t nowMs) = 0;
  // Driver upkeep (retried initialization, channel policy) and delivery of queued frames and send
  // results to the sink.
  virtual void service(uint32_t nowMs, const LinkPeerHint &peer) = 0;
  virtual bool ready() const = 0;
  // Hands a sealed frame to the driver. False when the link is not ready, the frame exceeds
  // maxFrame() or the driver refused it; an accepted frame may still be reported undelivered
  // through onSendResult.
  virtual bool send(const uint8_t to[6], const uint8_t *frame, size_t len) = 0;
  // Makes an address reachable (an ESP-NOW peer entry); idempotent.
  virtual void addPeer(const uint8_t address[6]) = 0;
  virtual void removePeer(const uint8_t address[6]) = 0;
  virtual size_t maxFrame() const = 0;
  virtual void localAddress(uint8_t out[6]) const = 0;
  virtual LinkStatus status() const = 0;
  virtual void end() = 0;
  // The sync layer authenticated a frame from this address (it unsealed and was not a replay). A link
  // that learns where addresses live from traffic (UDP endpoints) confirms what it saw; others ignore it.
  virtual void noteAuthenticated(const uint8_t from[6]) { (void)from; }
  // Link facts for the status as one JSON object; the number of bytes written, 0 when cap is too small.
  virtual size_t diagnostics(char *out, size_t cap) const {
    if (cap < 3) return 0;
    out[0] = '{'; out[1] = '}'; out[2] = 0;
    return 2;
  }
};

}  // namespace syncproto
}  // namespace atech
