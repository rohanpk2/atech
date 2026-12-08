// ProjectDiscovery.h: how the boards of one multi-board project find and pair with each other without
// a pairing code. A role firmware carries its ProjectMembership (project id, revision, contract hash,
// role, member count and the project's group key). While a member has fewer confirmed peers than
// members - 1 it broadcasts a DISCOVER frame, sealed under the group key, every DISCOVER_INTERVAL_MS.
// A DISCOVER that authenticates (the seal proves the sender holds this project's key) and matches the
// project id, revision and contract hash makes both boards derive the same pairing key from the group
// key and their two addresses, and the engine's unchanged handshake runs: the lower address requests
// with that key, the higher one accepts a request sealed under the key it derives for that sender
// (SyncSession asks pairKeyFor), so no pairing window is opened and a manual code on a role image
// keeps working. A matching project with another revision or
// contract hash is incompatible: it is reported and, when it comes from a known peer, that peer is
// unpaired, so two revisions of one project never operate together. Frames of another project fail
// to unseal and never reach this unit. Portable C++ (host-tested with two stacks on a loopback link).
#pragma once

#include "PeerDirectory.h"
#include "SyncEngine.h"
#include "SyncSession.h"

namespace atech {
namespace syncproto {

constexpr uint32_t DISCOVER_INTERVAL_MS = 3000;
extern const uint8_t BROADCAST_ADDRESS[6];

// One seat of the roster: the board assigned to a role when the image was built.
struct RosterEntry {
  uint8_t mac[6];
  char role[PEER_ID_CAP];
};

struct ProjectMembership {
  bool valid;
  uint8_t id[6];
  uint16_t rev;
  uint32_t contractHash;
  uint8_t members;
  char role[PEER_ID_CAP];
  uint8_t key[KEY_BYTES];
  // The roster pins roles to boards: a member (it holds the group key) still cannot claim another
  // member's role, and when every seat is named no other address may join.
  uint8_t rosterCount;
  RosterEntry roster[MAX_PEERS];

  // From the build constants: id as 12 hex digits, key as 32, hash as 8; role 1 to 23 characters.
  // False (and out.valid false) for a stock image with empty constants or for malformed ones.
  static bool parse(const char *idHex, uint16_t rev, const char *role, const char *keyHex, const char *hashHex,
                    uint8_t members, ProjectMembership &out);
  // "role=MAC12HEX;role=MAC12HEX" (at most MAX_PEERS seats, each role and address once); "" clears the
  // roster. False (and no roster) when malformed.
  static bool parseRoster(const char *text, ProjectMembership &out);
  bool rosterComplete() const { return rosterCount > 0 && rosterCount >= members; }
  const RosterEntry *rosterByRole(const char *role) const;
  const RosterEntry *rosterByAddress(const uint8_t mac[6]) const;
};

// The DISCOVER body (little-endian): id[6] rev:u16 contractHash:u32 members:u8 channel:u8 nonce[8]
// roleLen:u8 role[roleLen]; at most 47 bytes.
struct DiscoverMessage {
  uint8_t id[6];
  uint16_t rev;
  uint32_t contractHash;
  uint8_t members;
  uint8_t channel;
  uint8_t nonce[8];
  char role[PEER_ID_CAP];
};

class ProjectDiscovery : public DiscoverySink {
public:
  struct Incompatible {
    bool present;
    uint8_t mac[6];
    uint16_t rev;
    uint32_t contractHash;
    char role[PEER_ID_CAP];
    uint32_t seenMs;
  };

  ProjectDiscovery(SyncEngine &engine, SyncSession &session, PeerDirectory &directory);

  // Starts discovery for a membership (a stock image passes an invalid one and nothing runs). A
  // membership that differs from the one in force (another project, revision or contract) first
  // forgets the engine's peers and state table: the old contract's keys and partners do not belong
  // to the new image. The ESP32 wrapper applies the same rule at boot against its NVS record.
  void begin(const ProjectMembership &membership, uint32_t (*random)(), uint32_t nowMs);
  static bool sameProject(const ProjectMembership &m, const uint8_t id[6], uint16_t rev, uint32_t contractHash);
  static void forgetProject(SyncEngine &engine, uint32_t nowMs);   // unpair everyone, clear the state table
  // Broadcasts while members are missing; `channel` is this board's current channel.
  void tick(uint32_t nowMs, uint8_t channel);
  // From the session: an authenticated DISCOVER body.
  void onDiscover(const uint8_t from[6], const uint8_t *body, size_t len, uint32_t nowMs) override;
  // From the session: the key a PAIR_REQ from `from` must be sealed under to count as this project's
  // member pairing (false on a stock image, for ourselves, or for a sender reported incompatible).
  bool pairKeyFor(const uint8_t from[6], uint8_t out[KEY_BYTES]) const override;

  const ProjectMembership &membership() const { return _membership; }
  const Incompatible &incompatible() const { return _incompatible; }
  bool complete() const;                   // every other member is a confirmed peer whose role is known
  size_t discovered() const { return _discovered; }
  uint32_t broadcasts() const { return _broadcasts; }
  uint32_t rejected() const { return _rejected; }   // malformed or foreign bodies that still unsealed
  uint32_t rosterRejected() const { return _rosterRejected; }   // a member claiming a seat the roster gives to another board

  static size_t encode(const ProjectMembership &m, uint8_t channel, const uint8_t nonce[8], uint8_t *out, size_t cap);
  static bool decode(const uint8_t *body, size_t len, DiscoverMessage &out);
  // The pairing key two members derive without exchanging it; symmetric in the two addresses.
  static void derivePairKey(const uint8_t groupKey[KEY_BYTES], const uint8_t macA[6], const uint8_t macB[6], uint8_t out[KEY_BYTES]);

private:
  SyncEngine &_engine;
  SyncSession &_session;
  PeerDirectory &_directory;
  ProjectMembership _membership;
  uint32_t (*_random)();
  uint32_t _nextBroadcastMs;
  uint32_t _broadcasts;
  size_t _discovered;
  uint32_t _rejected;
  uint32_t _rosterRejected;
  Incompatible _incompatible;
  bool rosterAllows(const uint8_t from[6], const char *role) const;
  bool rosterAllowsAddress(const uint8_t from[6]) const;
};

}  // namespace syncproto
}  // namespace atech
