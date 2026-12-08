// SyncHmac.h: SHA-256 and HMAC-SHA256 in portable C++ for the sync layer's key derivation (the
// pairing key two project members derive from their project's group key). Small and self-contained
// so the host tests and the board run the same code; the board does not need mbedtls for this.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace atech {
namespace syncproto {

void sha256(const uint8_t *data, size_t len, uint8_t out[32]);
void hmacSha256(const uint8_t *key, size_t keyLen, const uint8_t *data, size_t len, uint8_t out[32]);

}  // namespace syncproto
}  // namespace atech
