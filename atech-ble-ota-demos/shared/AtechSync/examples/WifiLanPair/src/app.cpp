// app.cpp: the example's application, written against AtechApp.h exactly as a generated application is:
// it never names the transport. One shared boolean, example.power, is shown on the LED of both boards
// (warm white when on, a slow blue blink when off); the main toggles it on a BOOT press, the serial
// console with "sync toggle example.power", or a dashboard.
#include <AtechApp.h>

static const char *POWER_KEY = "example.power";
static bool powerOn = false;

static void onSyncChange(const atech::sync::StateChange &change) {
  if (strcmp(change.key, POWER_KEY) != 0) return;
  powerOn = strcmp(change.value, "true") == 0;
  atech::log("%s = %s (%s, revision %lu by %s)", change.key, change.value, change.remote ? "from the other board" : "set here",
             (unsigned long)change.revision, change.writer);
}

void appSetup() {
  atech::sync::onChange(onSyncChange);
  powerOn = atech::sync::getBool(POWER_KEY, false);
  atech::log("example app ready on %s; %s", atech::deviceId(), atech::sync::paired() ? "paired" : "not paired yet: sync code / sync pair <code>");
}

void appLoop() {
  if (powerOn) {
    led.set(40, 30, 18);
    atech::sync::wait(500);
    return;
  }
  led.set(0, 0, 40);
  if (atech::sync::wait(600)) return;   // a change arrived: render it at once
  led.off();
  atech::sync::wait(600);
}
