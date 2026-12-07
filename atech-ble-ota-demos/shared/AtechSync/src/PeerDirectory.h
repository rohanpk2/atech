// PeerDirectory.h: logical peer identities for AtechSync. The protocol, the store and the pairing
// code address boards by a 6-byte link address (today the Wi-Fi station MAC); everything shown to
// people and to the application is a logical id. By default the id is derived from the address,
// "ATECH-" plus twelve uppercase hex digits, which is the board id every Atech surface already uses.
// A binding replaces that default (a role name, an id announced by a peer, an id for a transport
// whose addresses are synthetic), so the application API and the status JSON never depend on the
// address format of the link underneath. Portable C++ (host-tested).
#pragma once

#include "SyncTypes.h"

namespace atech {
namespace syncproto {

constexpr size_t PEER_ID_CAP = 24;                      // "ATECH-" + 12 hex digits + NUL; bound ids are 1..23 chars
constexpr size_t PEER_DIRECTORY_SLOTS = MAX_PEERS + 1;  // this board and every peer

class PeerDirectory {
public:
  PeerDirectory();

  // The default id for an address: "ATECH-%02X%02X%02X%02X%02X%02X".
  static void defaultId(const uint8_t addr[6], char out[PEER_ID_CAP]);
  // Parses a default-form id (either hex case) back into its address.
  static bool parseDefaultId(const char *id, uint8_t out[6]);

  // Gives an address a logical id (1 to 23 characters); rebinding an address replaces its id.
  // False when the id is invalid or every slot is taken.
  bool bind(const char *id, const uint8_t addr[6]);
  void unbind(const uint8_t addr[6]);

  // The bound id when there is one, else the default id; always returns `out`.
  const char *idFor(const uint8_t addr[6], char out[PEER_ID_CAP]) const;
  // A bound id, else a default-form id, resolved to its address.
  bool addressFor(const char *id, uint8_t out[6]) const;

  size_t boundCount() const;

private:
  struct Binding {
    bool used;
    uint8_t addr[6];
    char id[PEER_ID_CAP];
  };
  int indexOf(const uint8_t addr[6]) const;

  Binding _bindings[PEER_DIRECTORY_SLOTS];
};

}  // namespace syncproto
}  // namespace atech
