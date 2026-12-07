// SyncStorage.h: where AtechSync keeps its peer table and state table between boots. The sync layer
// only needs named blobs; the ESP32 build backs this with NVS (PreferencesStorage), the host tests
// with memory. Portable C++.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace atech {
namespace syncproto {

class SyncStorage {
public:
  virtual ~SyncStorage() {}
  // Bytes copied into `out`; 0 when the blob is absent or larger than `cap`.
  virtual size_t load(const char *key, uint8_t *out, size_t cap) = 0;
  virtual bool save(const char *key, const uint8_t *data, size_t len) = 0;
  virtual bool remove(const char *key) = 0;
};

}  // namespace syncproto
}  // namespace atech
