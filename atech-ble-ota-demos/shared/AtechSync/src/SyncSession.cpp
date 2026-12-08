// SyncSession.cpp: see SyncSession.h.
#include "SyncSession.h"

#include <string.h>

namespace atech {
namespace syncproto {

SyncSession::SyncSession(SyncEngine &engine)
    : _engine(engine), _sealer(nullptr), _link(nullptr), _clock(nullptr), _lastNowMs(0), _hasDiscovery(false), _discovery(nullptr), _seenNext(0),
      _marksDirty(false), _eventAcceptedMs(0), _lastStageMs(0) {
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
  SeenIv *sender = nullptr;
  for (size_t i = 0; i < MAX_PEERS + 2; ++i) {
    if (_seen[i].used && memcmp(_seen[i].mac, from, 6) == 0) { sender = &_seen[i]; break; }
  }
  if (!sender) {
    sender = &_seen[_seenNext];   // a new sender takes the next slot (round robin)
    _seenNext = (_seenNext + 1) % (MAX_PEERS + 2);
    memset(sender, 0, sizeof *sender);
    sender->used = true;
    memcpy(sender->mac, from, 6);
  }
  for (size_t k = 0; k < SALT_MARKS; ++k) {
    SaltMark &m = sender->marks[k];
    if (!m.used || memcmp(m.salt, iv, 4) != 0) continue;
    if (counter <= m.counter) return false;   // replayed, or older than one already accepted under this boot
    m.counter = counter;
    _marksDirty = true;
    return true;
  }
  // A salt never seen from this sender: a reboot. It takes the oldest slot; the other marks stay.
  SaltMark &m = sender->marks[sender->next];
  sender->next = uint8_t((sender->next + 1) % SALT_MARKS);
  m.used = true;
  memcpy(m.salt, iv, 4);
  m.counter = counter;
  _marksDirty = true;
  return true;
}

size_t SyncSession::exportMarks(uint8_t *out, size_t cap) const {
  if (!out || cap < 1) return 0;
  size_t at = 1;
  uint8_t count = 0;
  for (size_t i = 0; i < MAX_PEERS + 2; ++i) {
    const SeenIv &s = _seen[i];
    if (!s.used) continue;
    uint8_t markCount = 0;
    for (size_t k = 0; k < SALT_MARKS; ++k) if (s.marks[k].used) ++markCount;
    if (at + 8 + size_t(markCount) * 12 > cap) return 0;
    memcpy(out + at, s.mac, 6);
    out[at + 6] = markCount;
    out[at + 7] = s.next;
    at += 8;
    for (size_t k = 0; k < SALT_MARKS; ++k) {
      const SaltMark &m = s.marks[k];
      if (!m.used) continue;
      memcpy(out + at, m.salt, 4);
      for (int b = 0; b < 8; ++b) out[at + 4 + b] = uint8_t(m.counter >> (8 * b));
      at += 12;
    }
    ++count;
  }
  out[0] = count;
  return at;
}

bool SyncSession::importMarks(const uint8_t *blob, size_t len) {
  if (!blob || len < 1 || blob[0] > MAX_PEERS + 2) return false;
  SeenIv restored[MAX_PEERS + 2];
  memset(restored, 0, sizeof restored);
  size_t at = 1;
  for (size_t i = 0; i < blob[0]; ++i) {
    if (at + 8 > len) return false;
    SeenIv &s = restored[i];
    s.used = true;
    memcpy(s.mac, blob + at, 6);
    const uint8_t markCount = blob[at + 6];
    s.next = blob[at + 7];
    if (markCount > SALT_MARKS || s.next >= SALT_MARKS) return false;
    at += 8;
    if (at + size_t(markCount) * 12 > len) return false;
    for (uint8_t k = 0; k < markCount; ++k) {
      SaltMark &m = s.marks[k];
      m.used = true;
      memcpy(m.salt, blob + at, 4);
      m.counter = 0;
      for (int b = 0; b < 8; ++b) m.counter |= uint64_t(blob[at + 4 + b]) << (8 * b);
      at += 12;
    }
  }
  if (at != len) return false;
  memcpy(_seen, restored, sizeof _seen);
  _seenNext = blob[0] % (MAX_PEERS + 2);
  _marksDirty = false;
  return true;
}

bool SyncSession::marksDue(uint32_t nowMs) const {
  if (!_marksDirty) return false;
  if (_eventAcceptedMs && nowMs - _eventAcceptedMs >= MARKS_EVENT_DELAY_MS) return true;
  return nowMs - _lastStageMs >= MARKS_INTERVAL_MS;
}

void SyncSession::marksStaged(uint32_t nowMs) {
  _marksDirty = false;
  _eventAcceptedMs = 0;
  _lastStageMs = nowMs;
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
  if (type == Type::Event && !_eventAcceptedMs) _eventAcceptedMs = nowMs ? nowMs : 1;   // events carry no version: stage the marks soon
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
