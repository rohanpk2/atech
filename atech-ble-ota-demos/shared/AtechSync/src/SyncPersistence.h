// SyncPersistence.h: the peer table and the state table of a SyncEngine, as blobs in a SyncStorage.
// Blob formats are those the ESP32 wrapper has always written to NVS ("peers": count, then per peer
// address[6] key[16] channel confirmed; "state": SyncStore::serialize), so a board upgraded in place
// keeps its pairing. Staging (serializing what changed, debounced for the state) is separated from
// flushing (the storage write) because the owner serializes the first under its engine lock and
// runs the second outside it: an NVS page erase must never stall the application task.
// Portable C++ (host-tested with a memory storage).
#pragma once

#include "SyncEngine.h"
#include "SyncSession.h"
#include "SyncStorage.h"

namespace atech {
namespace syncproto {

constexpr size_t PEER_RECORD = 6 + KEY_BYTES + 1 + 1;
constexpr size_t PEERS_BLOB = 1 + MAX_PEERS * PEER_RECORD;
constexpr size_t STATE_BLOB = 1 + MAX_KEYS * (1 + MAX_KEY + 1 + 1 + MAX_VALUE + 4 + 6);

class SyncPersistence {
public:
  enum class Loaded : uint8_t { Ok, PeersCorrupt, StateCorrupt, Both };
  static constexpr const char *PEERS_KEY = "peers";
  static constexpr const char *STATE_KEY = "state";
  static constexpr const char *PROJECT_KEY = "project";   // id[6] rev:u16 contractHash:u32, the image's project last seen
  static constexpr const char *MARKS_KEY = "ivmarks";     // the session's replay marks (SyncSession::exportMarks)

  explicit SyncPersistence(SyncEngine &engine);

  // Restores stored peers (Offline when confirmed, Pairing otherwise) and the state table into the
  // engine. A corrupt blob is reported and ignored; the engine is left as it was for that table.
  Loaded load(SyncStorage &storage);

  void markPeersDirty() { _peersDirty = true; }                // SyncListener::onPeersChanged
  void noteStoreChanged(uint32_t nowMs);                       // starts the debounce clock at a local write
  // Under the owner's lock: serializes the peer table when dirty, and the state table once it has
  // been dirty for PERSIST_DEBOUNCE_MS, into the member buffers.
  void stage(uint32_t nowMs);
  // Outside the lock: writes (or removes, for an empty table) every staged blob. True when anything
  // was written.
  bool flush(SyncStorage &storage);
  bool pending() const { return _flushPeers || _flushState || _flushMarks; }

  // The session's replay marks: restored at boot (a malformed blob is ignored), staged under the
  // owner's lock when the session says they are due, written by flush() outside it.
  void loadMarks(SyncStorage &storage, SyncSession &session);
  void stageMarks(SyncSession &session, uint32_t nowMs);

  // The project record of the previous boot (so a board whose project or revision changed can forget
  // the old peers and state). False when absent or malformed.
  bool loadProject(SyncStorage &storage, uint8_t id[6], uint16_t &rev, uint32_t &contractHash);
  bool saveProject(SyncStorage &storage, const uint8_t id[6], uint16_t rev, uint32_t contractHash);

private:
  SyncEngine &_engine;
  bool _peersDirty;
  uint32_t _storeDirtySinceMs;
  bool _flushPeers;
  bool _flushState;
  bool _flushMarks;
  size_t _peersBlobLen;
  size_t _stateBlobLen;
  size_t _marksBlobLen;
  uint8_t _peersBlob[PEERS_BLOB];
  uint8_t _stateBlob[STATE_BLOB];
  uint8_t _marksBlob[MARKS_BLOB];
};

}  // namespace syncproto
}  // namespace atech
