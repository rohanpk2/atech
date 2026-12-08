// SyncPersistence.cpp: see SyncPersistence.h.
#include "SyncPersistence.h"

#include <string.h>

namespace atech {
namespace syncproto {

SyncPersistence::SyncPersistence(SyncEngine &engine)
    : _engine(engine), _peersDirty(false), _storeDirtySinceMs(0), _flushPeers(false), _flushState(false), _flushMarks(false),
      _peersBlobLen(0), _stateBlobLen(0), _marksBlobLen(0) {
  memset(_peersBlob, 0, sizeof _peersBlob);
  memset(_stateBlob, 0, sizeof _stateBlob);
  memset(_marksBlob, 0, sizeof _marksBlob);
}

void SyncPersistence::loadMarks(SyncStorage &storage, SyncSession &session) {
  const size_t n = storage.load(MARKS_KEY, _marksBlob, sizeof _marksBlob);
  if (n > 0) session.importMarks(_marksBlob, n);   // malformed: the session keeps its empty tracker
}

void SyncPersistence::stageMarks(SyncSession &session, uint32_t nowMs) {
  if (!session.marksDue(nowMs)) return;
  _marksBlobLen = session.exportMarks(_marksBlob, sizeof _marksBlob);
  session.marksStaged(nowMs);
  _flushMarks = _marksBlobLen > 0;
}

SyncPersistence::Loaded SyncPersistence::load(SyncStorage &storage) {
  bool peersBad = false, stateBad = false;
  size_t n = storage.load(PEERS_KEY, _peersBlob, sizeof _peersBlob);
  if (n > 0) {
    const size_t count = _peersBlob[0];
    if (1 + count * PEER_RECORD == n && count <= MAX_PEERS) {
      for (size_t i = 0; i < count; ++i) {
        const uint8_t *record = _peersBlob + 1 + i * PEER_RECORD;
        _engine.addStoredPeer(record, record + 6, record[6 + KEY_BYTES], record[7 + KEY_BYTES] != 0);
      }
    } else {
      peersBad = true;
    }
  }
  n = storage.load(STATE_KEY, _stateBlob, sizeof _stateBlob);
  if (n > 0 && !_engine.store().deserialize(_stateBlob, n)) stateBad = true;
  if (peersBad && stateBad) return Loaded::Both;
  if (peersBad) return Loaded::PeersCorrupt;
  if (stateBad) return Loaded::StateCorrupt;
  return Loaded::Ok;
}

void SyncPersistence::noteStoreChanged(uint32_t nowMs) {
  if (!_storeDirtySinceMs) _storeDirtySinceMs = nowMs ? nowMs : 1;
}

void SyncPersistence::stage(uint32_t nowMs) {
  if (_peersDirty) {
    _peersDirty = false;
    size_t count = 0;
    for (size_t i = 0; i < MAX_PEERS; ++i) {
      const SyncPeer *peer = _engine.peer(i);
      if (!peer) break;
      uint8_t *record = _peersBlob + 1 + count * PEER_RECORD;
      memcpy(record, peer->mac, 6);
      memcpy(record + 6, peer->key, KEY_BYTES);
      record[6 + KEY_BYTES] = peer->channel;
      record[7 + KEY_BYTES] = peer->confirmed ? 1 : 0;
      ++count;
    }
    _peersBlob[0] = uint8_t(count);
    _peersBlobLen = 1 + count * PEER_RECORD;
    _flushPeers = true;
  }
  if (_engine.storeDirty()) noteStoreChanged(nowMs);
  if (_engine.storeDirty() && _storeDirtySinceMs && nowMs - _storeDirtySinceMs >= PERSIST_DEBOUNCE_MS) {
    _stateBlobLen = _engine.store().serialize(_stateBlob, sizeof _stateBlob);
    _engine.storePersisted();
    _storeDirtySinceMs = 0;
    _flushState = true;
  }
}

bool SyncPersistence::loadProject(SyncStorage &storage, uint8_t id[6], uint16_t &rev, uint32_t &contractHash) {
  uint8_t blob[12];
  if (storage.load(PROJECT_KEY, blob, sizeof blob) != sizeof blob) return false;
  memcpy(id, blob, 6);
  rev = uint16_t(blob[6] | (uint16_t(blob[7]) << 8));
  contractHash = uint32_t(blob[8]) | (uint32_t(blob[9]) << 8) | (uint32_t(blob[10]) << 16) | (uint32_t(blob[11]) << 24);
  return true;
}

bool SyncPersistence::saveProject(SyncStorage &storage, const uint8_t id[6], uint16_t rev, uint32_t contractHash) {
  uint8_t blob[12];
  memcpy(blob, id, 6);
  blob[6] = uint8_t(rev); blob[7] = uint8_t(rev >> 8);
  for (int i = 0; i < 4; ++i) blob[8 + i] = uint8_t(contractHash >> (8 * i));
  return storage.save(PROJECT_KEY, blob, sizeof blob);
}

bool SyncPersistence::flush(SyncStorage &storage) {
  bool wrote = false;
  if (_flushPeers) {
    _flushPeers = false;
    if (_peersBlob[0] == 0) storage.remove(PEERS_KEY);
    else storage.save(PEERS_KEY, _peersBlob, _peersBlobLen);
    wrote = true;
  }
  if (_flushState) {
    _flushState = false;
    if (_stateBlobLen == 0) storage.remove(STATE_KEY);
    else storage.save(STATE_KEY, _stateBlob, _stateBlobLen);
    wrote = true;
  }
  if (_flushMarks) {
    _flushMarks = false;
    if (_marksBlobLen <= 1) storage.remove(MARKS_KEY);
    else storage.save(MARKS_KEY, _marksBlob, _marksBlobLen);
    wrote = true;
  }
  return wrote;
}

}  // namespace syncproto
}  // namespace atech
