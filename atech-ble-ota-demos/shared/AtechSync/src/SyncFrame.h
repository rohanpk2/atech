// SyncFrame.h: the sealed frame layout shared by every AtechSync link, and the FrameSealer interface
// that turns a plaintext body into such a frame and back:
//
//   [0xA7 0x53][version 1][type][flags][iv 12] [ciphertext][tag 16]
//
// The 17-byte header is authenticated along with the body (it is the GCM additional data on the
// ESP32). Portable C++: the header functions are host-tested; sealers are injected (GcmSealer on
// the board, a fake on the host).
#pragma once

#include "SyncTypes.h"

namespace atech {
namespace syncproto {

// Writes magic, version, type, flags and iv into frame[0..HEADER); returns HEADER.
size_t writeFrameHeader(uint8_t *frame, Type type, uint8_t flags, const uint8_t iv[IV_BYTES]);

// Validates magic, version, message type and length (HEADER + TAG <= len <= MAX_FRAME); on success
// fills the type and the ciphertext length. False means "malformed": drop before any crypto.
bool parseFrameHeader(const uint8_t *frame, size_t len, Type &type, size_t &bodyLen);

class FrameSealer {
public:
  virtual ~FrameSealer() {}
  // Builds the complete sealed frame (header, ciphertext, tag) for a body of the given type under
  // the 16-byte key. False when len > MAX_BODY or cap < HEADER + len + TAG.
  virtual bool seal(const uint8_t key[KEY_BYTES], Type type, const uint8_t *body, size_t len,
                    uint8_t *frame, size_t cap, size_t &frameLen) = 0;
  // Authenticates and decrypts a frame whose header parseFrameHeader accepted; `body` has room for
  // MAX_BODY bytes. False when the key is wrong or anything was tampered with.
  virtual bool unseal(const uint8_t key[KEY_BYTES], const uint8_t *frame, size_t frameLen,
                      uint8_t *body, size_t &bodyLen) = 0;
};

}  // namespace syncproto
}  // namespace atech
