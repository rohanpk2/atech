// SyncAppBridge.h: the application side of AtechSync, independent of the module's lifecycle. It
// holds the atech::sync::onChange/onEvent callback tables and dispatches notifications to them.
// The ESP32 wrapper keeps one instance that exists before AtechSync::begin() runs, so an
// appSetup() that registers its callbacks early (the application task starts from the core, not
// from the sync module) loses nothing. Portable C++ (host-tested); includes the application header
// only.
#pragma once

#include "AtechSyncApp.h"

namespace atech {
namespace sync {

class SyncAppBridge {
public:
  static constexpr size_t MAX_CALLBACKS = 4;

  SyncAppBridge();

  // False when the callback is null or the table is full.
  bool addChangeCallback(ChangeCallback callback);
  bool addEventCallback(EventCallback callback);
  size_t changeCallbackCount() const { return _changeCount; }
  size_t eventCallbackCount() const { return _eventCount; }

  // Calls every registered callback in registration order (on the caller's task).
  void dispatchChange(const StateChange &change) const;
  void dispatchEvent(const Event &event) const;

private:
  ChangeCallback _change[MAX_CALLBACKS];
  size_t _changeCount;
  EventCallback _event[MAX_CALLBACKS];
  size_t _eventCount;
};

}  // namespace sync
}  // namespace atech
