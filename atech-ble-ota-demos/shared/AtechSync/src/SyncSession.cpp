// SyncSession.cpp: see SyncSession.h.
#include "SyncSession.h"

#include <string.h>

namespace atech {
namespace syncproto {

SyncSession::SyncSession(SyncEngine &engine)
    : _engine(engine), _sealer(nullptr), _link(nullptr), _clock(nullptr), _lastNowMs(0), _hasDiscovery(false), _discovery(nullptr), _seenNext(0) {
  memset(&_counters, 0, sizeof _counters);
  memset(_groupKey, 0, sizeof _groupKey);
  memset(_seen, 0, sizeof _seen);
}

void SyncSession::setDiscovery(const uint8_t groupKey[KEY_BYTES], DiscoverySink *sink) {
  memcpy(_groupKey, groupKey, KEY_BYTES);
  _discovery = sink;
  _hasDiscovery = sink != nullptr;
}

bool SyncSession::acceptIv(const uint8_t from[6], const uint8_t *iv) {
  uint64_t counter = 0;
  for (int i = 0; i < 8; ++i) counter |= uint64_t(iv[4 + i]) << (8 * i);
  for (size_t i = 0; i < MAX_PEERS + 2; ++i) {
    SeenIv &s = _seen[i];
    if (!s.used || memcmp(s.mac, from, 6) != 0) continue;
    if (memcmp(s.salt, iv, 4) == 0) {
      if (counter <= s.counter) return false;   // replayed, or older than one already accepted
      s.counter = counter;
      return true;
    }
    for (uint8_t k = 0; k < s.oldCount; ++k) if (memcmp(s.oldSalts[k], iv, 4) == 0) return false;   // a previous boot's frame
    // A salt never seen from this sender: it rebooted. Remember the salt it leaves behind.
    memcpy(s.oldSalts[s.oldNext], s.salt, 4);
    s.oldNext = uint8_t((s.oldNext + 1) % 4);
    if (s.oldCount < 4) ++s.oldCount;
    memcpy(s.salt, iv, 4);
    s.counter = counter;
    return true;
  }
  SeenIv &s = _seen[_seenNext];   // a new sender takes the next slot (round robin)
  _seenNext = (_seenNext + 1) % (MAX_PEERS + 2);
  s.used = true;
  memcpy(s.mac, from, 6);
  memcpy(s.salt, iv, 4);
  s.counter = counter;
  s.oldCount = 0;
  s.oldNext = 0;
  return true;
}

void SyncSession::attach(FrameSealer &sealer, SyncLink &link) {
  _sealer = &sealer;
  _link = &link;
}

const uint8_t *SyncSession::keyFor(const uint8_t to[6], Type type, uint32_t nowMs) const {
  if (type == Type::Discover) return _hasDiscovery ? _groupKey : nullptr;
  const SyncPeer *peer = _engine.peerFor(to);
  if (peer) return peer->key;
  if (type == Type::PairReq && _engine.pairingOpen(nowMs)) return _engine.pairingKey();
  return nullptr;
}

bool SyncSession::send(const uint8_t to[6], Type type, const uint8_t *body, size_t len) {
  if (!attached() || !_link->ready() || len > MAX_BODY) return false;
  const uint8_t *key = keyFor(to, type, now());
  if (!key) return false;
  uint8_t frame[MAX_FRAME];
  size_t frameLen = 0;
  if (!_sealer->seal(key, type, body, len, frame, sizeof frame, frameLen)) return false;
  // Link peer entries follow the engine's peer table (the owner adds and removes them on peer
  // transitions); the link itself makes an address reachable for the frame it is handed.
  if (!_link->send(to, frame, frameLen)) { _counters.sendFailures++; return false; }
  return true;
}

// The sender's key is chosen before anything is decrypted; only a PAIR_REQ from an unknown address
// is tried against the open pairing key.
void SyncSession::onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) {
  _lastNowMs = nowMs;
  if (!attached()) return;
  Type type;
  size_t bodyLen = 0;
  if (!parseFrameHeader(frame, len, type, bodyLen)) { _counters.malformedFrames++; return; }
  const SyncPeer *peer = _engine.peerFor(from);
  if (type == Type::Discover) {
    // Project discovery: authenticated by the group key, routed to the discovery unit, never to the engine.
    uint8_t body[MAX_BODY];
    size_t decoded = 0;
    if (!_hasDiscovery || !_discovery || !_sealer->unseal(_groupKey, frame, len, body, decoded)) { _counters.discoverRejected++; return; }
    if (!acceptIv(from, frame + 5)) { _counters.replays++; return; }   // a recorded announcement is not a member speaking
    _link->noteAuthenticated(from);
    _discovery->onDiscover(from, body, decoded, nowMs);
    return;
  }
  uint8_t body[MAX_BODY];
  size_t decoded = 0;
  // A member of this project pairs with the key both boards derive for the pair: its PAIR_REQ is
  // accepted whether or not a manual pairing window is open, and leaves that window alone.
  uint8_t derived[KEY_BYTES];
  if (type == Type::PairReq && _hasDiscovery && _discovery && _discovery->pairKeyFor(from, derived) &&
      _sealer->unseal(derived, frame, len, body, decoded)) {
    if (!acceptIv(from, frame + 5)) { _counters.replays++; return; }
    _link->noteAuthenticated(from);
    _engine.receivePairReq(from, derived, body, decoded, nowMs);
    return;
  }
  const uint8_t *key = peer ? peer->key : nullptr;
  if (!key && type == Type::PairReq && _engine.pairingOpen(nowMs)) key = _engine.pairingKey();
  if (!key) { _counters.unknownSenders++; return; }
  if (!_sealer->unseal(key, frame, len, body, decoded)) {
    // A board we already know may be pairing again with a fresh code: its PAIR_REQ is sealed with
    // that code's key, not with the stored one.
    const bool rePairing = type == Type::PairReq && peer && _engine.pairingOpen(nowMs) &&
                           _sealer->unseal(_engine.pairingKey(), frame, len, body, decoded);
    if (!rePairing) { _counters.authFailures++; return; }
  }
  if (!acceptIv(from, frame + 5)) { _counters.replays++; return; }
  _link->noteAuthenticated(from);   // the link may now trust where this address spoke from
  _engine.receive(from, type, body, decoded, nowMs);
}

void SyncSession::onSendResult(const uint8_t to[6], bool ok, uint32_t nowMs) {
  _lastNowMs = nowMs;
  _engine.sendResult(to, ok, nowMs);
}

void SyncSession::onLinkChanged(uint32_t nowMs) {
  _lastNowMs = nowMs;
  _engine.forceHello();   // announce ourselves in the new context at once
}

}  // namespace syncproto
}  // namespace atech
