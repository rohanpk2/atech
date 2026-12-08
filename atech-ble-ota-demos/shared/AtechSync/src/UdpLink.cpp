// UdpLink.cpp: see UdpLink.h.
#include "UdpLink.h"

#include <stdio.h>
#include <string.h>

namespace atech {
namespace syncproto {

namespace {

constexpr uint8_t ENVELOPE_MAGIC0 = 0xA7;
constexpr uint8_t ENVELOPE_MAGIC1 = 0x55;
constexpr uint8_t ENVELOPE_VERSION = 1;
const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

}  // namespace

UdpLink::UdpLink(DatagramSocket &socket, const uint8_t mac[6], uint16_t port)
    : _socket(socket), _port(port), _sink(nullptr), _began(false), _ready(false), _lastIp(0), _lastNowMs(0) {
  memcpy(_mac, mac, 6);
  memset(&_counters, 0, sizeof _counters);
  memset(_endpoints, 0, sizeof _endpoints);
}

size_t UdpLink::encode(const uint8_t src[6], const uint8_t dst[6], const uint8_t *frame, size_t len, uint8_t *out, size_t cap) {
  if (!frame || len == 0 || len > MAX_FRAME || cap < ENVELOPE + len) return 0;
  out[0] = ENVELOPE_MAGIC0;
  out[1] = ENVELOPE_MAGIC1;
  out[2] = ENVELOPE_VERSION;
  out[3] = 0;
  memcpy(out + 4, src, 6);
  memcpy(out + 10, dst, 6);
  memcpy(out + ENVELOPE, frame, len);
  return ENVELOPE + len;
}

bool UdpLink::decode(const uint8_t *datagram, size_t len, uint8_t src[6], uint8_t dst[6], const uint8_t *&frame, size_t &frameLen) {
  if (!datagram || len <= ENVELOPE || len - ENVELOPE > MAX_FRAME) return false;
  if (datagram[0] != ENVELOPE_MAGIC0 || datagram[1] != ENVELOPE_MAGIC1 || datagram[2] != ENVELOPE_VERSION) return false;
  memcpy(src, datagram + 4, 6);
  memcpy(dst, datagram + 10, 6);
  frame = datagram + ENVELOPE;
  frameLen = len - ENVELOPE;
  return true;
}

bool UdpLink::begin(SyncLinkSink &sink, uint32_t nowMs) {
  _sink = &sink;
  _began = true;
  _lastNowMs = nowMs;
  return true;
}

void UdpLink::end() {
  if (_socket.isOpen()) _socket.close();
  _ready = false;
  _began = false;
}

void UdpLink::service(uint32_t nowMs, const LinkPeerHint &) {
  _lastNowMs = nowMs;
  if (!_began) return;
  if (!_socket.networkUp()) {
    if (_socket.isOpen()) _socket.close();
    _ready = false;
    _lastIp = 0;
    return;
  }
  if (!_socket.isOpen()) {
    if (!_socket.open(_port)) { _ready = false; return; }
    _ready = true;
    _lastIp = _socket.localIp();
    forgetEndpoints();                          // a new network: the peers' addresses may all have changed
    if (_sink) _sink->onLinkChanged(nowMs);   // the sync layer announces itself, by broadcast until re-confirmed
  } else {
    const uint32_t ip = _socket.localIp();
    if (ip != _lastIp) { _lastIp = ip; forgetEndpoints(); if (_sink) _sink->onLinkChanged(nowMs); }
    _ready = true;
  }
  uint8_t buffer[ENVELOPE + MAX_FRAME];
  for (size_t n = 0; n < MAX_RX_PER_SERVICE; ++n) {
    uint32_t ip = 0;
    uint16_t port = 0;
    size_t len = 0;
    const Receive got = _socket.receive(ip, port, buffer, sizeof buffer, len);
    if (got == Receive::None) break;
    if (got == Receive::Discarded) { _counters.badEnvelope++; continue; }   // too large for any envelope: counted, the drain goes on
    uint8_t src[6], dst[6];
    const uint8_t *frame = nullptr;
    size_t frameLen = 0;
    if (!decode(buffer, len, src, dst, frame, frameLen)) { _counters.badEnvelope++; continue; }
    if (memcmp(dst, _mac, 6) != 0 && memcmp(dst, BROADCAST, 6) != 0) { _counters.notForUs++; continue; }
    if (memcmp(src, _mac, 6) == 0) continue;   // our own broadcast, echoed by a switch
    Endpoint *e = findOrAllocate(src);
    if (e) {   // the source stays a candidate until the sync layer authenticates a frame from this address
      e->hasCandidate = true;
      e->candidateIp = ip;
      e->candidatePort = port;
    } else {
      _counters.dropped++;
    }
    _counters.received++;
    if (_sink) _sink->onFrame(src, frame, frameLen, nowMs);
  }
}

bool UdpLink::send(const uint8_t to[6], const uint8_t *frame, size_t len) {
  if (!_ready || !_sink || len > MAX_FRAME) return false;
  uint8_t out[ENVELOPE + MAX_FRAME];
  const size_t n = encode(_mac, to, frame, len, out, sizeof out);
  if (!n) return false;
  uint32_t ip = _socket.broadcastIp();
  uint16_t port = _port;
  bool broadcast = true;
  const Endpoint *e = memcmp(to, BROADCAST, 6) != 0 ? find(to) : nullptr;
  if (e && e->confirmed && (_lastNowMs - e->lastSeenMs) < ENDPOINT_FRESH_MS) {
    ip = e->ip;
    port = e->port;
    broadcast = false;
    if (e->hasChallenger && _socket.send(e->challengerIp, e->challengerPort, out, n)) _counters.dualSends++;   // served at both until one falls silent
  }
  if (broadcast) _counters.broadcasts++;
  if (!_socket.send(ip, port, out, n)) { _counters.sendFailures++; return false; }
  _counters.sent++;
  return true;
}

// Every confirmed endpoint becomes unconfirmed (the address stays as a hint for nothing): frames go to
// the broadcast until the sync layer authenticates a frame from each peer again.
void UdpLink::forgetEndpoints() {
  for (size_t i = 0; i < ENDPOINTS; ++i) { _endpoints[i].confirmed = false; _endpoints[i].hasCandidate = false; _endpoints[i].hasChallenger = false; }
}

void UdpLink::noteAuthenticated(const uint8_t from[6]) {
  Endpoint *e = findOrAllocate(from);
  if (!e) return;
  const uint32_t now = _lastNowMs;
  e->lastSeenMs = now;
  if (!e->hasCandidate) return;
  if (!e->confirmed) {   // the first authenticated frame confirms the address it came from
    e->ip = e->candidateIp;
    e->port = e->candidatePort;
    e->confirmed = true;
    e->hasChallenger = false;
    e->lastConfirmedRxMs = now;
    _counters.endpointChanges++;
    return;
  }
  if (e->candidateIp == e->ip && e->candidatePort == e->port) {   // the confirmed endpoint itself spoke
    e->lastConfirmedRxMs = now;
    e->hasChallenger = false;
    return;
  }
  if (now - e->lastConfirmedRxMs >= ENDPOINT_SILENCE_MS) {   // the old address is silent: the challenger takes over
    e->ip = e->candidateIp;
    e->port = e->candidatePort;
    e->hasChallenger = false;
    e->lastConfirmedRxMs = now;
    _counters.endpointChanges++;
    return;
  }
  if (!e->hasChallenger || e->challengerIp != e->candidateIp || e->challengerPort != e->candidatePort) {
    e->hasChallenger = true;
    e->challengerIp = e->candidateIp;
    e->challengerPort = e->candidatePort;
    e->challengerSinceMs = now;
    _counters.challengers++;
  }
}

void UdpLink::addPeer(const uint8_t address[6]) { findOrAllocate(address); }

void UdpLink::removePeer(const uint8_t address[6]) {
  Endpoint *e = find(address);
  if (e) memset(e, 0, sizeof *e);
}

void UdpLink::localAddress(uint8_t out[6]) const { memcpy(out, _mac, 6); }

LinkStatus UdpLink::status() const {
  LinkStatus s = {};
  s.ready = _ready;
  s.channel = 0;
  s.channelMismatch = false;
  s.networkConnected = _socket.networkUp();
  s.sendFailures = _counters.sendFailures;
  s.rxOverflows = 0;
  return s;
}

bool UdpLink::endpointFor(const uint8_t mac[6], uint32_t &ip, uint16_t &port) const {
  const Endpoint *e = find(mac);
  if (!e || !e->confirmed) return false;
  ip = e->ip;
  port = e->port;
  return true;
}

size_t UdpLink::diagnostics(char *out, size_t cap) const {
  size_t confirmed = 0, used = 0;
  for (size_t i = 0; i < ENDPOINTS; ++i) { if (_endpoints[i].used) ++used; if (_endpoints[i].confirmed) ++confirmed; }
  const uint32_t ip = _lastIp;
  const int n = snprintf(out, cap, "{\"kind\":\"wifi\",\"ip\":\"%u.%u.%u.%u\",\"port\":%u,\"endpoints\":%u,\"confirmed\":%u,\"sent\":%u,"
                                   "\"received\":%u,\"broadcasts\":%u,\"badEnvelope\":%u,\"notForUs\":%u,\"endpointChanges\":%u,\"sendFailures\":%u,"
                                   "\"challengers\":%u,\"dualSends\":%u}",
                         unsigned(ip >> 24), unsigned((ip >> 16) & 0xFF), unsigned((ip >> 8) & 0xFF), unsigned(ip & 0xFF), unsigned(_port),
                         unsigned(used), unsigned(confirmed), unsigned(_counters.sent), unsigned(_counters.received), unsigned(_counters.broadcasts),
                         unsigned(_counters.badEnvelope), unsigned(_counters.notForUs), unsigned(_counters.endpointChanges), unsigned(_counters.sendFailures),
                         unsigned(_counters.challengers), unsigned(_counters.dualSends));
  if (n < 0 || size_t(n) >= cap) { if (cap) out[0] = 0; return 0; }
  return size_t(n);
}

UdpLink::Endpoint *UdpLink::find(const uint8_t mac[6]) {
  for (size_t i = 0; i < ENDPOINTS; ++i) if (_endpoints[i].used && memcmp(_endpoints[i].mac, mac, 6) == 0) return &_endpoints[i];
  return nullptr;
}

const UdpLink::Endpoint *UdpLink::find(const uint8_t mac[6]) const {
  for (size_t i = 0; i < ENDPOINTS; ++i) if (_endpoints[i].used && memcmp(_endpoints[i].mac, mac, 6) == 0) return &_endpoints[i];
  return nullptr;
}

UdpLink::Endpoint *UdpLink::findOrAllocate(const uint8_t mac[6]) {
  Endpoint *e = find(mac);
  if (e) return e;
  Endpoint *victim = nullptr;
  for (size_t i = 0; i < ENDPOINTS; ++i) {
    if (!_endpoints[i].used) { victim = &_endpoints[i]; break; }
    if (!_endpoints[i].confirmed && (!victim || _endpoints[i].lastSeenMs < victim->lastSeenMs)) victim = &_endpoints[i];   // an unconfirmed stranger may be evicted
  }
  if (!victim) return nullptr;
  memset(victim, 0, sizeof *victim);
  victim->used = true;
  memcpy(victim->mac, mac, 6);
  return victim;
}

}  // namespace syncproto
}  // namespace atech
