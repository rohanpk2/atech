// SyncAppBridge.cpp: see SyncAppBridge.h.
#include "SyncAppBridge.h"

namespace atech {
namespace sync {

SyncAppBridge::SyncAppBridge() : _changeCount(0), _eventCount(0) {
  for (size_t i = 0; i < MAX_CALLBACKS; ++i) { _change[i] = nullptr; _event[i] = nullptr; }
}

bool SyncAppBridge::addChangeCallback(ChangeCallback callback) {
  if (!callback || _changeCount >= MAX_CALLBACKS) return false;
  _change[_changeCount++] = callback;
  return true;
}

bool SyncAppBridge::addEventCallback(EventCallback callback) {
  if (!callback || _eventCount >= MAX_CALLBACKS) return false;
  _event[_eventCount++] = callback;
  return true;
}

void SyncAppBridge::dispatchChange(const StateChange &change) const {
  for (size_t i = 0; i < _changeCount; ++i) _change[i](change);
}

void SyncAppBridge::dispatchEvent(const Event &event) const {
  for (size_t i = 0; i < _eventCount; ++i) _event[i](event);
}

}  // namespace sync
}  // namespace atech
