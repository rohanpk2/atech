// PreferencesStorage.cpp: see PreferencesStorage.h.
#include "PreferencesStorage.h"

#include <Preferences.h>

PreferencesStorage::PreferencesStorage(const char *ns) : _ns(ns && *ns ? ns : "atech_sync"), _openFailed(false) {}

// A namespace that does not exist yet cannot be opened read-only; create it read-write.
bool PreferencesStorage::open(Preferences &preferences, bool readOnly) {
  if (preferences.begin(_ns.c_str(), readOnly)) { _openFailed = false; return true; }
  preferences.end();
  _openFailed = !preferences.begin(_ns.c_str(), false);
  return !_openFailed;
}

size_t PreferencesStorage::load(const char *key, uint8_t *out, size_t cap) {
  Preferences preferences;
  if (!open(preferences, true)) return 0;
  const size_t n = preferences.getBytesLength(key);
  size_t copied = 0;
  if (n > 0 && n <= cap && preferences.getBytes(key, out, n) == n) copied = n;
  preferences.end();
  return copied;
}

bool PreferencesStorage::save(const char *key, const uint8_t *data, size_t len) {
  Preferences preferences;
  if (!open(preferences, false)) return false;
  const bool ok = preferences.putBytes(key, data, len) == len;
  preferences.end();
  return ok;
}

bool PreferencesStorage::remove(const char *key) {
  Preferences preferences;
  if (!open(preferences, false)) return false;
  const bool ok = preferences.remove(key);
  preferences.end();
  return ok;
}
