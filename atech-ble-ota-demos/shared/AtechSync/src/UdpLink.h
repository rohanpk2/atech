// UdpLink.h: the Wi-Fi LAN implementation of SyncLink, portable above a DatagramSocket. Every sealed
// sync frame travels in a small envelope (magic, version, flags, source and destination addresses)
// in one UDP datagram on port 47365. The link keeps an endpoint table (address -> ip, port) so a peer
// is reached by unicast; a peer with no confirmed endpoint, or one silent for a minute, is reached
// through the subnet broadcast with its address in the envelope, and so is the discovery address
// FF:FF:FF:FF:FF:FF. The envelope is not authenticated, so an endpoint is learned or changed only
// when the sync layer reports that it authenticated a frame from that address (noteAuthenticated):
// a forged envelope can never redirect a member's traffic, and an authentic frame relayed from another
// address only makes that address a challenger: the confirmed endpoint moves to it when the old
// address has been silent for ENDPOINT_SILENCE_MS, and until then every unicast is served at both, so
// a member whose lease changed loses nothing and a relay attacker who cannot silence the member never
// wins. Nothing here touches Wi-Fi mode or credentials; the socket's owner decides when the network is up.
#pragma once

#include "DatagramSocket.h"
#include "SyncLink.h"
#include "SyncTypes.h"

namespace atech {
namespace syncproto {

class UdpLink : public SyncLink {
public:
  static constexpr uint16_t DEFAULT_PORT = 47365;
  static constexpr size_t ENVELOPE = 16;             // magic(2) version(1) flags(1) src(6) dst(6)
  static constexpr uint32_t ENDPOINT_FRESH_MS = 60000;
  static constexpr uint32_t ENDPOINT_SILENCE_MS = 6000;   // the confirmed address must be silent this long before a challenger takes over
  static constexpr size_t MAX_RX_PER_SERVICE = 8;
  static constexpr size_t ENDPOINTS = MAX_PEERS + 2;

  struct Counters {
    uint32_t sent;
    uint32_t received;
    uint32_t broadcasts;
    uint32_t badEnvelope;
    uint32_t notForUs;
    uint32_t endpointChanges;
    uint32_t sendFailures;
    uint32_t dropped;        // frames from more addresses than the endpoint table holds
    uint32_t challengers;    // authenticated frames from an address other than the confirmed endpoint
    uint32_t dualSends;      // unicasts served at the confirmed endpoint and its challenger
  };

  UdpLink(DatagramSocket &socket, const uint8_t mac[6], uint16_t port = DEFAULT_PORT);

  const char *name() const override { return "wifi"; }
  bool begin(SyncLinkSink &sink, uint32_t nowMs) override;
  void service(uint32_t nowMs, const LinkPeerHint &peer) override;
  bool ready() const override { return _ready; }
  bool send(const uint8_t to[6], const uint8_t *frame, size_t len) override;
  void addPeer(const uint8_t address[6]) override;
  void removePeer(const uint8_t address[6]) override;
  size_t maxFrame() const override { return MAX_FRAME; }
  void localAddress(uint8_t out[6]) const override;
  LinkStatus status() const override;
  void end() override;
  void noteAuthenticated(const uint8_t from[6]) override;
  size_t diagnostics(char *out, size_t cap) const override;

  const Counters &counters() const { return _counters; }
  // The confirmed endpoint of an address, if the sync layer has authenticated a frame from it.
  bool endpointFor(const uint8_t mac[6], uint32_t &ip, uint16_t &port) const;

  static size_t encode(const uint8_t src[6], const uint8_t dst[6], const uint8_t *frame, size_t len, uint8_t *out, size_t cap);
  static bool decode(const uint8_t *datagram, size_t len, uint8_t src[6], uint8_t dst[6], const uint8_t *&frame, size_t &frameLen);

private:
  struct Endpoint {
    bool used;
    bool confirmed;
    uint8_t mac[6];
    uint32_t ip;
    uint16_t port;
    uint32_t lastSeenMs;
    bool hasCandidate;       // the source of the last datagram from this address, pending authentication
    uint32_t candidateIp;
    uint16_t candidatePort;
    bool hasChallenger;      // an authenticated source other than the confirmed endpoint, served alongside it
    uint32_t challengerIp;
    uint16_t challengerPort;
    uint32_t challengerSinceMs;
    uint32_t lastConfirmedRxMs;   // last authenticated frame from the confirmed endpoint itself
  };
  Endpoint *find(const uint8_t mac[6]);
  const Endpoint *find(const uint8_t mac[6]) const;
  Endpoint *findOrAllocate(const uint8_t mac[6]);
  void forgetEndpoints();

  DatagramSocket &_socket;
  uint8_t _mac[6];
  uint16_t _port;
  SyncLinkSink *_sink;
  bool _began;
  bool _ready;
  uint32_t _lastIp;
  uint32_t _lastNowMs;
  Counters _counters;
  Endpoint _endpoints[ENDPOINTS];
};

}  // namespace syncproto
}  // namespace atech
