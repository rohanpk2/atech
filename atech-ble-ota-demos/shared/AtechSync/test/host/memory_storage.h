// memory_storage.h: an in-memory SyncStorage for the host tests, standing in for NVS.
#pragma once

#include "SyncStorage.h"

#include <cstring>
#include <map>
#include <string>
#include <vector>

struct MemoryStorage : public atech::syncproto::SyncStorage {
  std::map<std::string, std::vector<uint8_t>> blobs;

  size_t load(const char *key, uint8_t *out, size_t cap) override {
    auto it = blobs.find(key);
    if (it == blobs.end() || it->second.size() > cap) return 0;
    std::memcpy(out, it->second.data(), it->second.size());
    return it->second.size();
  }
  bool save(const char *key, const uint8_t *data, size_t len) override {
    blobs[key].assign(data, data + len);
    return true;
  }
  bool remove(const char *key) override { return blobs.erase(key) > 0; }

  size_t count() const { return blobs.size(); }
  bool has(const char *key) const { return blobs.count(key) > 0; }
  size_t size(const char *key) const { auto it = blobs.find(key); return it == blobs.end() ? 0 : it->second.size(); }
  const std::vector<uint8_t> &blob(const char *key) const { return blobs.at(key); }
};
