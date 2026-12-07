// PreferencesStorage.h: the ESP32 SyncStorage, one NVS namespace ("atech_sync") holding the sync
// layer's named blobs through the Arduino Preferences API. Each operation opens and closes the
// namespace; the caller (SyncPersistence::flush) runs outside the engine lock because a page erase
// can take milliseconds.
#pragma once

#include "SyncStorage.h"

#include <Arduino.h>

class Preferences;

class PreferencesStorage : public atech::syncproto::SyncStorage {
public:
  explicit PreferencesStorage(const char *ns);

  size_t load(const char *key, uint8_t *out, size_t cap) override;
  bool save(const char *key, const uint8_t *data, size_t len) override;
  bool remove(const char *key) override;

  // True when the last operation could not open the namespace at all (NVS unusable).
  bool openFailed() const { return _openFailed; }

private:
  bool open(Preferences &preferences, bool readOnly);

  String _ns;
  bool _openFailed;
};
