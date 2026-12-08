// SyncSession.cpp: see SyncSession.h.
#include "SyncSession.h"

#include <string.h>

namespace atech {
namespace syncproto {

SyncSession::SyncSession(SyncEngine &engine)
    : _engine(engine), _sealer(nullptr), _link(nullptr), _clock(nullptr), _lastNowMs(0) {
  memset(&_counters, 0, sizeof _counters);
}

void SyncSession::attach(FrameSealer &sealer, SyncLink &link) {
  _sealer = &sealer;
  _link = &link;
}

const uint8_t *SyncSession::keyFor(const uint8_t to[6], Type type, uint32_t nowMs) const {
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
  const uint8_t *key = peer ? peer->key : nullptr;
  if (!key && type == Type::PairReq && _engine.pairingOpen(nowMs)) key = _engine.pairingKey();
  if (!key) { _counters.unknownSenders++; return; }
  uint8_t body[MAX_BODY];
  size_t decoded = 0;
  if (!_sealer->unseal(key, frame, len, body, decoded)) {
    // A board we already know may be pairing again with a fresh code: its PAIR_REQ is sealed with
    // that code's key, not with the stored one.
    const bool rePairing = type == Type::PairReq && peer && _engine.pairingOpen(nowMs) &&
                           _sealer->unseal(_engine.pairingKey(), frame, len, body, decoded);
    if (!rePairing) { _counters.authFailures++; return; }
  }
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
