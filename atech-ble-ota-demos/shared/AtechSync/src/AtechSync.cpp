// AtechSync.cpp: see AtechSync.h. The ESP32 composition of the sync layer:
//
//   SyncEngine (portable protocol)  <-- SyncSession (keys, sealing, counters) --> SyncLink (EspNowLink)
//        ^                                  ^ FrameSealer (GcmSealer)
//        | SyncPersistence  <-- SyncStorage (PreferencesStorage, NVS "atech_sync": "peers", "state")
//        | PeerDirectory (logical ids; "ATECH-<MAC>" by default)
//   this file: the engine lock, the notification queue to the application task (SyncAppBridge),
//              command(), status JSON, the GATT status service and the serial console.
//
// Frame layout (shared with builder/lib/fake-sync.js, which models the observable behaviour, not the
// bytes): [0xA7 0x53][version 1][type][flags][iv 12] [ciphertext][tag 16]; see SyncFrame.h. ESP-NOW's
// own LMK encryption is deliberately not used (see BOARD_SYNC.md): the GCM layer gives the same
// protection without the "both sides must switch to encrypted before any frame passes" state that
// makes the pairing handshake fragile.
#include "AtechSync.h"
#include "AtechSyncApp.h"
#include "EspBleLink.h"
#include "EspNowLink.h"
#include "GcmSealer.h"
#include "PeerDirectory.h"
#include "PreferencesStorage.h"
#include "ProjectDiscovery.h"
#include "WifiLink.h"
#include "SyncAppBridge.h"
#include "SyncEngine.h"
#include "SyncPersistence.h"
#include "SyncSession.h"

#include <AtechCore.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#if defined(CONFIG_BLUEDROID_ENABLED)
#include <BLE2902.h>
#endif
#include <esp_random.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>

#include <stdlib.h>
#include <string.h>

using namespace atech::syncproto;
using atech::sync::SyncAppBridge;

namespace {

constexpr char SERVICE_UUID[] = "a7ec0300-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr char STATUS_UUID[] = "a7ec0301-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr char CHANGE_UUID[] = "a7ec0302-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr char CODE_PREFIX[] = "ATSYNC1-";
constexpr size_t NOTIFY_QUEUE_DEPTH = 16;
constexpr size_t PENDING_CHANGES = 4;
constexpr size_t SERIAL_LINE_MAX = 160;
constexpr TickType_t LOCK_WAIT = pdMS_TO_TICKS(1000);
// The GATT status read must stay under the attribute cap (512 bytes under NimBLE, 600 under
// Bluedroid); BLECharacteristic::setValue silently keeps the old value past it.
constexpr size_t BLE_STATUS_BUDGET = 440;
const char HEX_DIGITS[] = "0123456789abcdef";

// Posted by the engine (main loop or app task, under the lock) to the application task.
struct Notification {
  uint8_t kind;          // 0 state, 1 event
  bool remote;
  ValueType type;
  uint32_t revision;
  char key[MAX_KEY + 1];
  char value[MAX_VALUE + 1];
  uint8_t source[6];
};

// The application callback registry. It lives here, outside the module instance, so an appSetup()
// that runs before AtechSync::begin() (the application task is started by the core) registers into
// the same table the module later dispatches to.
SyncAppBridge &appBridge() {
  static SyncAppBridge bridge;
  return bridge;
}

uint32_t clockMillis() { return static_cast<uint32_t>(millis()); }
uint32_t randomU32() { return esp_random(); }

String hexHash(uint32_t value) {
  char text[9];
  snprintf(text, sizeof text, "%08X", static_cast<unsigned>(value));
  return String(text);
}

String hexEncode(const uint8_t *bytes, size_t length, bool upper = false) {
  String out;
  out.reserve(length * 2);
  for (size_t i = 0; i < length; ++i) {
    char hi = HEX_DIGITS[bytes[i] >> 4], lo = HEX_DIGITS[bytes[i] & 0x0f];
    if (upper) { hi = toupper(hi); lo = toupper(lo); }
    out += hi; out += lo;
  }
  return out;
}

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

bool hexDecode(const String &text, uint8_t *out, size_t length) {
  if (text.length() != length * 2) return false;
  for (size_t i = 0; i < length; ++i) {
    const int hi = hexValue(text[2 * i]), lo = hexValue(text[2 * i + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = uint8_t(hi * 16 + lo);
  }
  return true;
}

String percentDecode(const String &text) {
  String out;
  out.reserve(text.length());
  for (size_t i = 0; i < text.length(); ++i) {
    const char c = text[i];
    if (c == '+') out += ' ';
    else if (c == '%' && i + 2 < text.length() && hexValue(text[i + 1]) >= 0 && hexValue(text[i + 2]) >= 0) {
      out += static_cast<char>(hexValue(text[i + 1]) * 16 + hexValue(text[i + 2]));
      i += 2;
    } else out += c;
  }
  return out;
}

// key=value&key=value; true when the key is present (the value may be empty).
bool formGet(const String &body, const char *key, String &value) {
  const size_t keyLength = strlen(key);
  size_t at = 0;
  while (at <= body.length()) {
    int amp = body.indexOf('&', at);
    if (amp < 0) amp = body.length();
    const int eq = body.indexOf('=', at);
    const size_t end = eq >= 0 && eq < amp ? static_cast<size_t>(eq) : static_cast<size_t>(amp);
    if (end - at == keyLength && strncmp(body.c_str() + at, key, keyLength) == 0) {
      value = eq >= 0 && eq < amp ? percentDecode(body.substring(eq + 1, amp)) : String();
      return true;
    }
    at = static_cast<size_t>(amp) + 1;
  }
  return false;
}

String formEncode(const String &text) {
  String out;
  out.reserve(text.length() + 8);
  for (size_t i = 0; i < text.length(); ++i) {
    const char c = text[i];
    if (isalnum(static_cast<unsigned char>(c)) || c == '-' || c == '_' || c == '.' || c == '~') out += c;
    else { out += '%'; out += toupper(HEX_DIGITS[static_cast<uint8_t>(c) >> 4]); out += toupper(HEX_DIGITS[static_cast<uint8_t>(c) & 0x0f]); }
  }
  return out;
}

String jsonEscape(const char *input) {
  String output;
  if (!input) return output;
  for (const char *p = input; *p; ++p) {
    const char c = *p;
    switch (c) {
      case '\\': output += F("\\\\"); break;
      case '"': output += F("\\\""); break;
      case '\n': output += F("\\n"); break;
      case '\r': output += F("\\r"); break;
      case '\t': output += F("\\t"); break;
      default: if (static_cast<uint8_t>(c) >= 0x20) output += c; break;
    }
  }
  return output;
}

// Infers the value type the way the serial console and the dashboards write values.
ValueType inferType(const String &value) {
  if (value == "true" || value == "false") return ValueType::Bool;
  if (SyncStore::validValue(ValueType::Int, value.c_str())) return ValueType::Int;
  if (SyncStore::validValue(ValueType::Float, value.c_str())) return ValueType::Float;
  if (value.startsWith("{") || value.startsWith("[")) return ValueType::Json;
  return ValueType::String;
}

}  // namespace

struct AtechSync::Impl : public SyncListener {
  AtechSyncConfig config = {};
  String preferencesNamespace;
  String error;
  bool initialized = false;

  // The protocol and its transport pieces. The pieces are chosen in begin(): the configuration may
  // inject any SyncLink, FrameSealer or SyncStorage; the defaults are ESP-NOW, AES-GCM and NVS.
  SyncSession session;
  SyncEngine engine;
  SyncPersistence persistence;
  PeerDirectory directory;
  ProjectDiscovery discovery;
  ProjectMembership membership = {};
  GcmSealer gcm;
  SyncLink *ownedLink = nullptr;   // EspNowLink, WifiLink or EspBleLink, chosen by the image's transport
  BleLink *bleLink = nullptr;      // the Bluetooth link, when that is the choice (it learns the project tag)
  PreferencesStorage *ownedStorage = nullptr;
  SyncLink *link = nullptr;
  FrameSealer *sealer = nullptr;
  SyncStorage *storage = nullptr;

  SemaphoreHandle_t lock = nullptr;
  QueueHandle_t notifyQueue = nullptr;
  uint8_t mac[6] = {};
  // Snapshot for callers that must never block on the engine lock.
  volatile bool cachedPaired = false;
  volatile bool cachedConnected = false;

  // Pairing code (main loop; read under the lock).
  String pairingCode;

  // BLE status service.
  BLECharacteristic *statusChar = nullptr;
  BLECharacteristic *changeChar = nullptr;
  String pendingChanges[PENDING_CHANGES];
  uint8_t pendingCount = 0;

  // Serial console.
  char line[SERIAL_LINE_MAX];
  size_t lineLength = 0;

  // Counters the engine and the session do not see.
  uint32_t notifyOverflows = 0;

  // Logical ids of the paired boards, refreshed on the main loop, read by the application task.
  char peerIdText[PEER_ID_CAP] = "";
  char peerIds[MAX_PEERS][PEER_ID_CAP];
  char peerRoles[MAX_PEERS][PEER_ID_CAP];
  volatile size_t peerIdCount = 0;
  // The last events received from peers, newest first in the status (the application check of a group
  // deployment looks for its probe among them, so a chattering application cannot hide it).
  static constexpr size_t RECENT_EVENTS = 8;
  struct RecentEvent {
    char name[MAX_NAME + 1];
    char payload[MAX_PAYLOAD + 1];
    uint8_t from[6];
    uint32_t atMs;
  };
  RecentEvent recentEvents[RECENT_EVENTS] = {};
  uint8_t recentNext = 0;
  uint8_t recentCount = 0;
  uint32_t eventsRx = 0;

  Impl() : session(engine), engine(session, *this), persistence(engine), discovery(engine, session, directory) {
    memset(line, 0, sizeof(line));
    memset(peerIds, 0, sizeof(peerIds));
    memset(peerRoles, 0, sizeof(peerRoles));
  }
  ~Impl() override {
    if (ownedLink) { ownedLink->end(); delete ownedLink; }
    delete ownedStorage;
    if (notifyQueue) vQueueDelete(notifyQueue);
    if (lock) vSemaphoreDelete(lock);
  }

  bool take() { return lock && xSemaphoreTakeRecursive(lock, LOCK_WAIT) == pdTRUE; }
  void give() { if (lock) xSemaphoreGiveRecursive(lock); }
  struct Guard {
    Impl &impl; bool held;
    explicit Guard(Impl &i) : impl(i), held(i.take()) {}
    ~Guard() { if (held) impl.give(); }
  };

  // ---- identities and link facts ------------------------------------------------------------------

  String idString(const uint8_t addr[6]) {
    char text[PEER_ID_CAP];
    directory.idFor(addr, text);
    return String(text);
  }

  LinkStatus linkStatus() const {
    if (link) return link->status();
    LinkStatus none = {};
    return none;
  }

  LinkPeerHint peerHint() const {
    LinkPeerHint hint = {};
    const SyncPeer *peer = engine.peer(0);
    if (peer) {
      hint.present = true;
      memcpy(hint.address, peer->mac, 6);
      hint.channel = peer->channel;
      hint.confirmed = peer->confirmed;
      hint.connected = peer->state == PeerState::Connected;
      hint.lastRxMs = peer->lastRxMs;
    }
    return hint;
  }

  // Under the lock: the cached facts the application task and the status readers use without it.
  void refreshPeerCache() {
    size_t count = 0;
    for (size_t i = 0; i < MAX_PEERS; ++i) {
      const SyncPeer *peer = engine.peer(i);
      if (!peer) break;
      directory.idFor(peer->mac, peerIds[count]);
      strncpy(peerRoles[count], directory.roleFor(peer->mac), PEER_ID_CAP - 1);
      peerRoles[count][PEER_ID_CAP - 1] = 0;
      ++count;
    }
    for (size_t i = count; i < MAX_PEERS; ++i) { peerIds[i][0] = 0; peerRoles[i][0] = 0; }
    peerIdCount = count;
    if (count) memcpy(peerIdText, peerIds[0], PEER_ID_CAP); else peerIdText[0] = 0;
    cachedPaired = count != 0;
    cachedConnected = engine.anyConnected();
  }

  // ---- SyncListener (called by the engine under the lock) ---------------------------------------

  void pushNotification(const Notification &n) {
    if (!notifyQueue || xQueueSend(notifyQueue, &n, 0) != pdTRUE) notifyOverflows++;
  }

  void queueChange(const String &json) {
    if (!changeChar) return;
    if (pendingCount >= PENDING_CHANGES) { pendingChanges[PENDING_CHANGES - 1] = json; return; }
    pendingChanges[pendingCount++] = json;
  }

  void onState(const StateChange &change) override {
    Notification n = {};
    n.kind = 0;
    n.remote = change.remote;
    n.type = change.entry->type;
    n.revision = change.entry->revision;
    strncpy(n.key, change.entry->key, MAX_KEY);
    strncpy(n.value, change.entry->value, MAX_VALUE);
    memcpy(n.source, change.entry->writer, 6);
    pushNotification(n);
    String json;
    json.reserve(160);
    json += F("{\"k\":\""); json += jsonEscape(change.entry->key);
    json += F("\",\"v\":\""); json += jsonEscape(change.entry->value);
    json += F("\",\"t\":\""); json += valueTypeName(change.entry->type);
    json += F("\",\"rev\":"); json += String(change.entry->revision);
    json += F(",\"by\":\""); json += idString(change.entry->writer);
    json += F("\",\"remote\":"); json += change.remote ? F("true") : F("false");
    json += F("}");
    queueChange(json);
  }

  void onEvent(const EventInfo &event) override {
    if (event.remote) {
      ++eventsRx;
      RecentEvent &slot = recentEvents[recentNext];
      recentNext = uint8_t((recentNext + 1) % RECENT_EVENTS);
      if (recentCount < RECENT_EVENTS) ++recentCount;
      strncpy(slot.name, event.name, MAX_NAME);
      slot.name[MAX_NAME] = 0;
      strncpy(slot.payload, event.payload, MAX_PAYLOAD);
      slot.payload[MAX_PAYLOAD] = 0;
      memcpy(slot.from, event.source, 6);
      slot.atMs = millis();
    }
    Notification n = {};
    n.kind = 1;
    n.remote = event.remote;
    strncpy(n.key, event.name, MAX_KEY);
    strncpy(n.value, event.payload, MAX_VALUE);
    memcpy(n.source, event.source, 6);
    pushNotification(n);
    String json;
    json.reserve(120);
    json += F("{\"event\":\""); json += jsonEscape(event.name);
    json += F("\",\"payload\":\""); json += jsonEscape(event.payload);
    json += F("\",\"from\":\""); json += idString(event.source);
    json += F("\",\"remote\":"); json += event.remote ? F("true") : F("false");
    json += F("}");
    queueChange(json);
  }

  void onPeer(const SyncPeer &peer, PeerState previous) override {
    Serial.printf("[sync] peer %s: %s -> %s\n", idString(peer.mac).c_str(), peerStateName(previous), peerStateName(peer.state));
    // The link learns and forgets addresses with the engine's peer table, for a local and a remote
    // unpair alike. The engine transmits UNPAIR before reporting the removal, so this is the one
    // place a removal sticks (esp_now_del_peer in the ESP-NOW adapter).
    if (link) {
      if (peer.state == PeerState::None) link->removePeer(peer.mac);
      else link->addPeer(peer.mac);
    }
    String json;
    json.reserve(80);
    json += F("{\"peer\":\""); json += idString(peer.mac);
    json += F("\",\"state\":\""); json += peerStateName(peer.state);
    json += F("\"}");
    queueChange(json);
  }

  void onPeersChanged() override { persistence.markPeersDirty(); }
  void onLog(const char *text) override { Serial.printf("[sync] %s\n", text); }

  // ---- persistence -------------------------------------------------------------------------------

  void loadPersisted() {
    const SyncPersistence::Loaded loaded = persistence.load(*storage);
    if (ownedStorage && ownedStorage->openFailed()) { error = F("Could not open sync storage"); return; }
    if (loaded == SyncPersistence::Loaded::PeersCorrupt || loaded == SyncPersistence::Loaded::Both) {
      Serial.println(F("[sync] stored peer table is corrupt; ignoring it"));
    }
    if (loaded == SyncPersistence::Loaded::StateCorrupt || loaded == SyncPersistence::Loaded::Both) {
      Serial.println(F("[sync] stored state table is corrupt; starting empty"));
    }
  }

  // Outside the lock: the NVS writes (milliseconds, more on a page erase) never stall the app task
  // or the Bluetooth host task waiting for the engine.
  void flushPersistence() { persistence.flush(*storage); }

  // At boot: the image's project against the project recorded at the previous boot. A different
  // project, revision or contract (or a stock image after a project image) forgets the previous
  // project's peers and state table; a role image then records itself and starts discovery.
  void adoptProject(uint32_t nowMs) {
    uint8_t storedId[6] = {};
    uint16_t storedRev = 0;
    uint32_t storedHash = 0;
    const bool stored = persistence.loadProject(*storage, storedId, storedRev, storedHash);
    const bool same = stored && ProjectDiscovery::sameProject(membership, storedId, storedRev, storedHash);
    // A role image forgets peers that are not this project's (another project or revision, or a pairing
    // made by hand before the image arrived); a stock image forgets a previous project's.
    const bool forget = membership.valid ? !same : stored;
    if (forget) {
      Serial.println(F("[sync] project changed since the last boot; forgetting the previous peers and state"));
      ProjectDiscovery::forgetProject(engine, nowMs);
      persistence.markPeersDirty();
      storage->remove(SyncPersistence::STATE_KEY);
    }
    if (membership.valid) {
      if (!same) persistence.saveProject(*storage, membership.id, membership.rev, membership.contractHash);
      session.setDiscovery(membership.key, &discovery);
      discovery.begin(membership, randomU32, nowMs);
      Serial.printf("[sync] project %s revision %u, role %s, %u board(s); members find each other without a code\n",
                    hexEncode(membership.id, 6, true).c_str(), unsigned(membership.rev), membership.role, unsigned(membership.members));
    } else if (stored) {
      storage->remove(SyncPersistence::PROJECT_KEY);
    }
  }

  String recentEventJson(const RecentEvent &e, uint32_t now) {
    String json;
    json.reserve(160);
    json += F("{\"name\":\""); json += jsonEscape(e.name);
    json += F("\",\"payload\":\""); json += jsonEscape(e.payload);
    json += F("\",\"from\":\""); json += idString(e.from);
    json += F("\",\"agoMs\":"); json += String(now - e.atMs);
    json += '}';
    return json;
  }

  // The project part of the status: null on a stock image.
  String projectJson() {
    if (!membership.valid) return String(F("null"));
    String json;
    json.reserve(220);
    json += F("{\"id\":\""); json += hexEncode(membership.id, 6, true);
    json += F("\",\"rev\":"); json += String(membership.rev);
    json += F(",\"role\":\""); json += jsonEscape(membership.role);
    json += F("\",\"contract\":\""); json += hexHash(membership.contractHash);
    json += F("\",\"members\":"); json += String(membership.members);
    json += F(",\"seen\":"); json += String(discovery.discovered());
    json += F(",\"complete\":"); json += discovery.complete() ? F("true") : F("false");
    json += F(",\"incompatible\":");
    const ProjectDiscovery::Incompatible &inc = discovery.incompatible();
    if (!inc.present) {
      json += F("null");
    } else {
      json += F("{\"peer\":\""); json += idString(inc.mac);
      json += F("\",\"role\":\""); json += jsonEscape(inc.role);
      json += F("\",\"rev\":"); json += String(inc.rev);
      json += F(",\"contract\":\""); json += hexHash(inc.contractHash);
      json += F("\"}");
    }
    json += '}';
    return json;
  }

  // ---- commands -----------------------------------------------------------------------------------

  String buildCode(const uint8_t key[KEY_BYTES]) {
    const uint8_t channel = linkStatus().channel;
    String code = CODE_PREFIX;
    code += hexEncode(mac, 6, true);
    code += '-';
    char ch[3];
    snprintf(ch, sizeof ch, "%02x", channel ? channel : 1);
    code += ch;
    code += '-';
    code += hexEncode(key, KEY_BYTES);
    return code;
  }

  bool parseCode(const String &text, uint8_t outMac[6], uint8_t outKey[KEY_BYTES], uint8_t &outChannel) {
    String code = text;
    code.trim();
    if (!code.startsWith(CODE_PREFIX)) return false;
    const String rest = code.substring(strlen(CODE_PREFIX));
    const int firstDash = rest.indexOf('-');
    const int secondDash = firstDash >= 0 ? rest.indexOf('-', firstDash + 1) : -1;
    if (firstDash != 12 || secondDash != 15) return false;
    uint8_t ch = 0;
    if (!hexDecode(rest.substring(0, 12), outMac, 6) || !hexDecode(rest.substring(13, 15), &ch, 1) ||
        !hexDecode(rest.substring(16), outKey, KEY_BYTES)) {
      return false;
    }
    if (ch > 13) return false;
    outChannel = ch;
    return true;
  }

  bool setValue(const String &key, ValueType type, const String &value, String &why) {
    if (!SyncStore::validKey(key.c_str())) { why = F("Key must be 1 to 32 letters, digits, '.', '_' or '-'"); return false; }
    if (!SyncStore::validValue(type, value.c_str())) { why = String(F("Value is not a valid ")) + valueTypeName(type); return false; }
    Guard guard(*this);
    if (!guard.held) { why = F("Busy"); return false; }
    if (!engine.set(key.c_str(), type, value.c_str(), millis())) { why = F("The state table is full (16 keys)"); return false; }
    persistence.noteStoreChanged(millis());
    return true;
  }

  AtechSyncResult command(const String &form, bool privileged) {
    AtechSyncResult result = {false, String(), String()};
    String op;
    formGet(form, "op", op);
    const bool pairingOp = op == "code" || op == "pair" || op == "unpair";
    if (pairingOp && !privileged) { result.error = F("Pairing changes need an authorized connection"); return result; }
    if (op == "code") {
      uint8_t key[KEY_BYTES];
      esp_fill_random(key, KEY_BYTES);
      Guard guard(*this);
      if (!guard.held) { result.error = F("Busy"); return result; }
      engine.openPairing(key, millis());
      pairingCode = buildCode(key);
      result.ok = true;
      result.code = pairingCode;
      Serial.printf("[sync] pairing code issued; valid for 10 minutes: %s\n", pairingCode.c_str());
      return result;
    }
    if (op == "pair") {
      String code;
      formGet(form, "code", code);
      uint8_t peerMac[6], key[KEY_BYTES], peerChannel = 0;
      if (!parseCode(code, peerMac, key, peerChannel)) { result.error = F("Malformed pairing code (expected ATSYNC1-<MAC>-<channel>-<key>)"); return result; }
      if (memcmp(peerMac, mac, 6) == 0) { result.error = F("That code was issued by this very board; use it on the other board"); return result; }
      Guard guard(*this);
      if (!guard.held) { result.error = F("Busy"); return result; }
      if (!engine.pairWith(peerMac, key, peerChannel, millis())) { result.error = F("Peer table full; unpair first"); return result; }
      engine.closePairing();
      pairingCode = "";
      link->addPeer(peerMac);
      result.ok = true;
      Serial.printf("[sync] pairing with %s (channel %u); waiting for its answer\n", idString(peerMac).c_str(), peerChannel);
      return result;
    }
    if (op == "unpair") {
      Guard guard(*this);
      if (!guard.held) { result.error = F("Busy"); return result; }
      engine.unpairAll(millis());   // onPeer() drops each link entry after its UNPAIR has left
      pairingCode = "";
      result.ok = true;
      Serial.println(F("[sync] unpaired"));
      return result;
    }
    if (op == "set") {
      String key, value, typeText;
      formGet(form, "key", key);
      formGet(form, "value", value);
      ValueType type = inferType(value);
      if (formGet(form, "type", typeText) && !typeText.isEmpty() && !parseValueType(typeText.c_str(), type)) { result.error = F("Unknown value type"); return result; }
      result.ok = setValue(key, type, value, result.error);
      return result;
    }
    if (op == "toggle") {
      String key;
      formGet(form, "key", key);
      bool current = false;
      {
        Guard guard(*this);
        if (!guard.held) { result.error = F("Busy"); return result; }
        const SyncEntry *entry = engine.get(key.c_str());
        if (entry && entry->type != ValueType::Bool) { result.error = F("That key is not a boolean"); return result; }
        current = entry && strcmp(entry->value, "true") == 0;
      }
      result.ok = setValue(key, ValueType::Bool, current ? "false" : "true", result.error);
      return result;
    }
    if (op == "event") {
      String name, payload;
      formGet(form, "name", name);
      formGet(form, "payload", payload);
      Guard guard(*this);
      if (!guard.held) { result.error = F("Busy"); return result; }
      if (!engine.emit(name.c_str(), payload.c_str(), millis())) { result.error = F("Event name must be 1 to 32 characters, payload at most 96"); return result; }
      result.ok = true;
      return result;
    }
    if (op == "status") { result.ok = true; return result; }
    result.error = F("Unknown op");
    return result;
  }

  // ---- status ------------------------------------------------------------------------------------

  String statusJson() {
    Guard guard(*this);
    if (!guard.held) return String(F("{\"sync\":1,\"busy\":true}"));
    const uint32_t now = millis();
    const SyncPeer *first = engine.peer(0);
    const bool paused = engine.paused();
    const LinkStatus radio = linkStatus();
    const SessionCounters &counters = session.counters();
    String json;
    json.reserve(760);
    json += F("{\"sync\":1,\"id\":\""); json += atech::deviceId();
    json += F("\",\"mac\":\""); json += hexEncode(mac, 6, true);
    json += F("\",\"channel\":"); json += String(radio.channel);
    json += F(",\"wifi\":"); json += radio.networkConnected ? F("true") : F("false");
    json += F(",\"radio\":"); json += radio.ready ? F("true") : F("false");
    json += F(",\"paused\":"); json += paused ? F("true") : F("false");
    json += F(",\"pairingOpen\":"); json += engine.pairingOpen(now) ? F("true") : F("false");
    json += F(",\"pairingCode\":\""); json += engine.pairingOpen(now) ? pairingCode : String();
    json += F("\",\"paired\":"); json += first ? F("true") : F("false");
    json += F(",\"connected\":"); json += first && first->state == PeerState::Connected ? F("true") : F("false");
    json += F(",\"peer\":\""); json += first ? idString(first->mac) : String();
    json += F("\",\"peerState\":\""); json += first ? peerStateName(first->state) : "none";
    json += F("\",\"peerChannel\":"); json += String(first ? first->channel : 0);
    json += F(",\"channelMismatch\":"); json += radio.channelMismatch ? F("true") : F("false");
    json += F(",\"lastAckAgoMs\":"); json += first && first->lastAckMs ? String(now - first->lastAckMs) : String(-1);
    json += F(",\"lastSeenAgoMs\":"); json += first && first->lastRxMs ? String(now - first->lastRxMs) : String(-1);
    json += F(",\"peers\":[");
    for (size_t i = 0; i < MAX_PEERS; ++i) {
      const SyncPeer *peer = engine.peer(i);
      if (!peer) break;
      if (i) json += ',';
      json += F("{\"id\":\""); json += idString(peer->mac);
      json += F("\",\"role\":\""); json += jsonEscape(directory.roleFor(peer->mac));
      json += F("\",\"state\":\""); json += peerStateName(peer->state);
      json += F("\",\"confirmed\":"); json += peer->confirmed ? F("true") : F("false");
      json += F(",\"channel\":"); json += String(peer->channel);
      json += '}';
    }
    json += F("],\"project\":"); json += projectJson();
    json += F(",\"lastEvent\":");
    if (!recentCount) json += F("null"); else json += recentEventJson(recentEvents[(recentNext + RECENT_EVENTS - 1) % RECENT_EVENTS], now);
    json += F(",\"lastEvents\":[");
    for (uint8_t i = 0; i < recentCount; ++i) {   // newest first
      if (i) json += ',';
      json += recentEventJson(recentEvents[(recentNext + RECENT_EVENTS - 1 - i) % RECENT_EVENTS], now);
    }
    json += ']';
    json += F(",\"heap\":"); json += String(ESP.getFreeHeap());
    json += F(",\"minHeap\":"); json += String(ESP.getMinFreeHeap());
    char diag[320];   // the link's own facts (the Wi-Fi link reports fourteen counters)
    if (!link || !link->diagnostics(diag, sizeof diag)) strcpy(diag, "{}");
    json += F(",\"link\":"); json += diag;
    json += F(",\"state\":{");
    const SyncStore &store = engine.store();
    for (size_t i = 0; i < store.count(); ++i) {
      const SyncEntry *entry = store.at(i);
      if (i) json += ',';
      json += '"'; json += jsonEscape(entry->key);
      json += F("\":{\"v\":\""); json += jsonEscape(entry->value);
      json += F("\",\"t\":\""); json += valueTypeName(entry->type);
      json += F("\",\"rev\":"); json += String(entry->revision);
      json += F(",\"by\":\""); json += idString(entry->writer);
      json += F("\"}");
    }
    const SyncStats &stats = engine.stats();
    json += F("},\"queued\":"); json += String(engine.queued());
    json += F(",\"stats\":{\"sent\":"); json += String(stats.sent);
    json += F(",\"acked\":"); json += String(stats.acked);
    json += F(",\"retries\":"); json += String(stats.retries);
    json += F(",\"dropped\":"); json += String(stats.dropped);
    json += F(",\"received\":"); json += String(stats.received);
    json += F(",\"duplicates\":"); json += String(stats.duplicates);
    json += F(",\"stale\":"); json += String(stats.stale);
    json += F(",\"rejected\":"); json += String(stats.rejected);
    json += F(",\"forwarded\":"); json += String(stats.forwarded);
    json += F(",\"authFailures\":"); json += String(counters.authFailures);
    json += F(",\"unknownSenders\":"); json += String(counters.unknownSenders);
    json += F(",\"malformed\":"); json += String(counters.malformedFrames);
    json += F(",\"rxOverflows\":"); json += String(radio.rxOverflows);
    json += F(",\"notifyOverflows\":"); json += String(notifyOverflows);
    json += F(",\"sendFailures\":"); json += String(counters.sendFailures);
    json += F(",\"discoverRejected\":"); json += String(counters.discoverRejected);
    json += F(",\"replays\":"); json += String(counters.replays);
    json += F(",\"rosterRejected\":"); json += String(discovery.rosterRejected());
    json += F(",\"eventsRx\":"); json += String(eventsRx);
    json += F("}}");
    return json;
  }

  // The Bluetooth read: the same facts as the compact form plus what the dashboard needs live,
  // kept under BLE_STATUS_BUDGET; state entries are added until the budget is spent.
  String bleStatusJson() {
    Guard guard(*this);
    if (!guard.held) return String(F("{\"sync\":1,\"busy\":true}"));
    const uint32_t now = millis();
    const SyncPeer *first = engine.peer(0);
    const LinkStatus radio = linkStatus();
    String json;
    json.reserve(BLE_STATUS_BUDGET + 16);
    json += F("{\"sync\":1,\"id\":\""); json += atech::deviceId();
    json += F("\",\"paired\":"); json += first ? F("true") : F("false");
    json += F(",\"connected\":"); json += first && first->state == PeerState::Connected ? F("true") : F("false");
    json += F(",\"peer\":\""); json += first ? idString(first->mac) : String();
    json += F("\",\"peerState\":\""); json += first ? peerStateName(first->state) : "none";
    json += F("\",\"pairingOpen\":"); json += engine.pairingOpen(now) ? F("true") : F("false");
    json += F(",\"code\":\""); json += engine.pairingOpen(now) ? pairingCode : String();
    json += F("\",\"paused\":"); json += engine.paused() ? F("true") : F("false");
    json += F(",\"channelMismatch\":"); json += radio.channelMismatch ? F("true") : F("false");
    json += F(",\"channel\":"); json += String(radio.channel);
    json += F(",\"lastAckAgoMs\":"); json += first && first->lastAckMs ? String(now - first->lastAckMs) : String(-1);
    if (membership.valid) {
      json += F(",\"rev\":"); json += String(membership.rev);
      json += F(",\"role\":\""); json += jsonEscape(membership.role); json += '"';
    }
    json += F(",\"state\":{");
    const SyncStore &store = engine.store();
    bool truncated = false;
    size_t written = 0;
    const size_t tail = sizeof("},\"truncated\":false}") - 1;
    for (size_t i = 0; i < store.count(); ++i) {
      const SyncEntry *entry = store.at(i);
      String piece;
      piece.reserve(strlen(entry->key) + strlen(entry->value) + 8);
      if (written) piece += ',';
      piece += '"'; piece += jsonEscape(entry->key); piece += F("\":\""); piece += jsonEscape(entry->value); piece += '"';
      if (json.length() + piece.length() + tail > BLE_STATUS_BUDGET) { truncated = true; break; }
      json += piece;
      ++written;
    }
    json += F("},\"truncated\":"); json += truncated ? F("true") : F("false");
    json += '}';
    return json;
  }

  String compactStatusJson() {
    Guard guard(*this);
    if (!guard.held) return String(F("{\"sync\":1,\"busy\":true}"));
    const uint32_t now = millis();
    const SyncPeer *first = engine.peer(0);
    String json;
    json.reserve(320);
    json += F("{\"paired\":"); json += first ? F("true") : F("false");
    json += F(",\"connected\":"); json += first && first->state == PeerState::Connected ? F("true") : F("false");
    json += F(",\"peer\":\""); json += first ? idString(first->mac) : String();
    json += F("\",\"peerState\":\""); json += first ? peerStateName(first->state) : "none";
    json += F("\",\"code\":\""); json += engine.pairingOpen(now) ? pairingCode : String();
    json += '"';
    if (membership.valid) {
      json += F(",\"project\":{\"id\":\""); json += hexEncode(membership.id, 6, true);
      json += F("\",\"rev\":"); json += String(membership.rev);
      json += F(",\"role\":\""); json += jsonEscape(membership.role);
      json += F("\"}");
    }
    json += F(",\"link\":{\"kind\":\""); json += link ? link->name() : "none"; json += F("\"}");
    json += F(",\"state\":{");
    const SyncStore &store = engine.store();
    for (size_t i = 0; i < store.count(); ++i) {
      const SyncEntry *entry = store.at(i);
      if (i) json += ',';
      json += '"'; json += jsonEscape(entry->key); json += F("\":\""); json += jsonEscape(entry->value); json += '"';
    }
    json += F("}}");
    return json;
  }

  // ---- serial console ------------------------------------------------------------------------------

  void printResult(const AtechSyncResult &result) {
    if (result.ok) Serial.println(F("[sync] ok"));
    else Serial.printf("[sync] error: %s\n", result.error.c_str());
  }

  bool handleSerialLine(const String &raw) {
    String text = raw;
    text.trim();
    if (!(text == "sync" || text.startsWith("sync "))) return false;
    String rest = text.length() > 4 ? text.substring(5) : String();
    rest.trim();
    int space = rest.indexOf(' ');
    const String verb = space < 0 ? rest : rest.substring(0, space);
    String args = space < 0 ? String() : rest.substring(space + 1);
    args.trim();
    if (verb.isEmpty() || verb == "help") {
      Serial.println(F("[sync] commands: sync status | sync code | sync pair <code> | sync unpair | sync set <key> <value> | "
                       "sync toggle <key> | sync get <key> | sync event <name> [payload]"));
      return true;
    }
    if (verb == "status") { Serial.println(statusJson()); return true; }
    if (verb == "code") {
      const AtechSyncResult result = command("op=code", true);
      if (result.ok) Serial.printf("[sync] on the other board type: sync pair %s\n", result.code.c_str());
      else printResult(result);
      return true;
    }
    if (verb == "pair") { printResult(command("op=pair&code=" + formEncode(args), true)); return true; }
    if (verb == "unpair") { printResult(command("op=unpair", true)); return true; }
    if (verb == "set") {
      space = args.indexOf(' ');
      if (space < 0) { Serial.println(F("[sync] usage: sync set <key> <value>")); return true; }
      String value = args.substring(space + 1);
      value.trim();
      printResult(command("op=set&key=" + formEncode(args.substring(0, space)) + "&value=" + formEncode(value), true));
      return true;
    }
    if (verb == "toggle") { printResult(command("op=toggle&key=" + formEncode(args), true)); return true; }
    if (verb == "get") {
      Guard guard(*this);
      if (!guard.held) { Serial.println(F("[sync] busy; try again")); return true; }
      const SyncEntry *entry = engine.get(args.c_str());
      if (!entry) Serial.printf("[sync] %s is not set\n", args.c_str());
      else Serial.printf("[sync] %s = %s (%s, revision %lu by %s)\n", entry->key, entry->value, valueTypeName(entry->type),
                         static_cast<unsigned long>(entry->revision), idString(entry->writer).c_str());
      return true;
    }
    if (verb == "event") {
      space = args.indexOf(' ');
      const String name = space < 0 ? args : args.substring(0, space);
      String payload = space < 0 ? String() : args.substring(space + 1);
      payload.trim();
      printResult(command("op=event&name=" + formEncode(name) + "&payload=" + formEncode(payload), true));
      return true;
    }
    Serial.printf("[sync] unknown command \"%s\"; try: sync help\n", verb.c_str());
    return true;
  }

  void readSerial() {
    while (Serial.available() > 0) {
      const int c = Serial.read();
      if (c < 0) break;
      if (c == '\r') continue;
      if (c == '\n') {
        line[lineLength] = 0;
        if (lineLength) handleSerialLine(String(line));
        lineLength = 0;
        continue;
      }
      if (lineLength + 1 >= SERIAL_LINE_MAX) { lineLength = 0; continue; }   // overlong line: discard
      line[lineLength++] = static_cast<char>(c);
    }
  }

  // ---- main loop -----------------------------------------------------------------------------------

  void service() {
    if (!initialized) return;
    const uint32_t now = millis();
    {
      Guard guard(*this);
      if (guard.held) {
        engine.setPaused(config.otaBusy && config.otaBusy());
        // The link drains its driver queue into the session (and so into the engine) here, on this
        // task, and runs its channel policy; a channel move comes back as forceHello().
        link->service(now, peerHint());
        const LinkStatus radio = link->status();
        if (radio.channel) engine.setChannel(radio.channel);
        engine.tick(now);
        discovery.tick(now, radio.channel);   // a role image looks for the other members of its project
        persistence.stage(now);
        persistence.stageMarks(session, now);   // replay marks, ten seconds after an event or every thirty seconds
        refreshPeerCache();
      }
    }
    if (pendingCount && changeChar) {
      String json;
      {
        Guard guard(*this);
        json = pendingChanges[0];
        for (uint8_t i = 1; i < pendingCount; ++i) pendingChanges[i - 1] = pendingChanges[i];
        pendingChanges[--pendingCount] = String();
      }
      changeChar->setValue(reinterpret_cast<uint8_t *>(const_cast<char *>(json.c_str())), json.length());
      changeChar->notify();
    }
    flushPersistence();
    if (config.serialConsole) readSerial();
  }

  // ---- application task ----------------------------------------------------------------------------

  void dispatch(const Notification &n) {
    char source[PEER_ID_CAP];
    directory.idFor(n.source, source);
    if (n.kind == 0) {
      const atech::sync::StateChange change = {n.key, valueTypeName(n.type), n.value, n.revision, source, n.remote};
      appBridge().dispatchChange(change);
    } else {
      const atech::sync::Event event = {n.key, n.value, source, n.remote};
      appBridge().dispatchEvent(event);
    }
  }

  // Delivers queued notifications to the app callbacks; waits up to `ticks` for the first one.
  bool drainNotifications(TickType_t ticks) {
    if (!notifyQueue) return false;
    Notification n;
    bool any = false;
    while (xQueueReceive(notifyQueue, &n, any ? 0 : ticks) == pdTRUE) { dispatch(n); any = true; }
    return any;
  }
};

namespace {

AtechSync::Impl *g_impl = nullptr;

class StatusCallbacks : public BLECharacteristicCallbacks {
public:
  explicit StatusCallbacks(AtechSync::Impl *owner) : impl(owner) {}
  void onRead(BLECharacteristic *characteristic) override { characteristic->setValue(impl->bleStatusJson()); }

private:
  AtechSync::Impl *impl;
};

void appIdleHook() {
  if (g_impl) g_impl->drainNotifications(0);
}

}  // namespace

AtechSync::AtechSync() : _impl(new Impl()) {}
AtechSync::~AtechSync() { if (g_impl == _impl) g_impl = nullptr; delete _impl; }

bool AtechSync::begin(const AtechSyncConfig &config) {
  if (!_impl || _impl->initialized) return _impl && _impl->initialized;
  Impl &impl = *_impl;
  impl.config = config;
  impl.preferencesNamespace = config.preferencesNamespace ? config.preferencesNamespace : "atech_sync";
  impl.lock = xSemaphoreCreateRecursiveMutex();
  impl.notifyQueue = xQueueCreate(NOTIFY_QUEUE_DEPTH, sizeof(Notification));
  if (!impl.lock || !impl.notifyQueue) { impl.error = F("Could not allocate the sync queues"); return false; }

  // Transport pieces: injected, or the built-in ESP-NOW link, AES-GCM sealer and NVS storage.
  impl.sealer = config.sealer;
  if (!impl.sealer) {
    if (!impl.gcm.begin()) { impl.error = F("Could not initialize the frame sealer"); return false; }
    impl.sealer = &impl.gcm;
  }
  impl.storage = config.storage;
  if (!impl.storage) {
    impl.ownedStorage = new PreferencesStorage(impl.preferencesNamespace.c_str());
    impl.storage = impl.ownedStorage;
  }
  impl.link = config.link;
  if (!impl.link) {
    if (config.transport && strcmp(config.transport, "ble") == 0) {
      if (!config.server) { impl.error = F("the Bluetooth link needs the demo's GATT server (AtechSyncConfig.server)"); return false; }
      EspBleLink *ble = new EspBleLink(config.server, config.otaBusy, config.bleAdvertisedService);
      impl.bleLink = ble;
      impl.ownedLink = ble;
    } else if (config.transport && strcmp(config.transport, "wifi") == 0) {
      impl.ownedLink = new WifiLink(config.lan, config.otaBusy);
    } else {
      impl.ownedLink = new EspNowLink(config.lan);
    }
    impl.link = impl.ownedLink;
  }
  Serial.printf("[sync] link %s%s%s\n", impl.link->name(), config.transportMarker ? " " : "", config.transportMarker ? config.transportMarker : "");
  impl.session.attach(*impl.sealer, *impl.link);
  impl.session.setClock(clockMillis);
  if (!impl.link->begin(impl.session, millis())) { impl.error = F("Could not start the sync link"); return false; }
  impl.link->localAddress(impl.mac);

  uint32_t seed = 0;
  esp_fill_random(&seed, sizeof(seed));
  impl.engine.begin(impl.mac, millis(), seed);
  impl.loadPersisted();
  // The replay marks of the previous boot: a frame recorded before this reboot stays a replay after it.
  impl.persistence.loadMarks(*impl.storage, impl.session);
  impl.session.marksStaged(millis());
  ProjectMembership::parse(config.projectId ? config.projectId : "", config.projectRev, config.projectRole ? config.projectRole : "",
                           config.projectKey ? config.projectKey : "", config.contractHash ? config.contractHash : "",
                           config.projectMembers, impl.membership);
  if (impl.membership.valid && !ProjectMembership::parseRoster(config.projectRoster ? config.projectRoster : "", impl.membership)) {
    Serial.println(F("[sync] project roster malformed; this image runs without project discovery"));
    impl.membership.valid = false;
  }
  if (impl.membership.valid && config.projectMarker) Serial.printf("[sync] image %s\n", config.projectMarker);
  if (impl.membership.valid && impl.bleLink) {   // the Bluetooth link tells project members from strangers by a tag derived from the group key
    uint8_t tag[4];
    BleLink::projectTag(impl.membership.key, tag);
    impl.bleLink->setProject(tag, impl.membership.members);
  }
  impl.adoptProject(millis());
  for (size_t i = 0; i < MAX_PEERS; ++i) {   // stored peers are reachable as soon as the link is
    const SyncPeer *peer = impl.engine.peer(i);
    if (!peer) break;
    impl.link->addPeer(peer->mac);
  }

  if (config.server) {
    BLEService *service = config.server->createService(SERVICE_UUID);
    if (service) {
      impl.statusChar = service->createCharacteristic(STATUS_UUID, BLECharacteristic::PROPERTY_READ);
      impl.statusChar->setCallbacks(new StatusCallbacks(&impl));
      impl.changeChar = service->createCharacteristic(CHANGE_UUID, BLECharacteristic::PROPERTY_NOTIFY | BLECharacteristic::PROPERTY_READ);
#if defined(CONFIG_BLUEDROID_ENABLED)
      impl.changeChar->addDescriptor(new BLE2902());
#endif
      service->start();
    }
  }
  g_impl = &impl;
  atech::coreSetAppIdleHook(appIdleHook);
  impl.initialized = true;
  impl.refreshPeerCache();
  const SyncPeer *first = impl.engine.peer(0);
  if (first) {
    Serial.printf("[sync] paired with %s (%s, channel %u), %u state key(s) restored\n", impl.peerIdText,
                  first->confirmed ? "confirmed" : "pairing not finished", first->channel, unsigned(impl.engine.store().count()));
  } else {
    Serial.printf("[sync] not paired; %u state key(s) restored. Serial: \"sync code\" here, then \"sync pair <code>\" on the other board\n",
                  unsigned(impl.engine.store().count()));
  }
  return true;
}

void AtechSync::loop() { if (_impl) _impl->service(); }

AtechSyncResult AtechSync::command(const String &form, bool privileged) {
  if (!_impl || !_impl->initialized) return {false, String(F("Sync is not running")), String()};
  return _impl->command(form, privileged);
}

String AtechSync::statusJson() { return _impl && _impl->initialized ? _impl->statusJson() : String("{}"); }
String AtechSync::compactStatusJson() { return _impl && _impl->initialized ? _impl->compactStatusJson() : String("{}"); }
bool AtechSync::handleSerialLine(const String &line) { return _impl && _impl->initialized && _impl->handleSerialLine(line); }

bool AtechSync::isPaired() const { return _impl && _impl->initialized && _impl->cachedPaired; }
bool AtechSync::isConnected() const { return _impl && _impl->initialized && _impl->cachedConnected; }

bool AtechSync::emitEvent(const char *name, const char *payload) {
  if (!_impl || !_impl->initialized) return false;
  Impl::Guard guard(*_impl);
  if (!guard.held) return false;
  return _impl->engine.emit(name, payload ? payload : "", millis());
}

const String &AtechSync::lastError() const {
  static const String empty;
  return _impl ? _impl->error : empty;
}

// ---- application API (AtechSyncApp.h) -------------------------------------------------------------

namespace atech {
namespace sync {

namespace {
bool setText(const char *key, ValueType type, const char *value) {
  if (!g_impl || !key || !value) return false;
  String why;
  return g_impl->setValue(String(key), type, String(value), why);
}

size_t copyValue(const char *key, char *out, size_t cap, ValueType *typeOut = nullptr) {
  if (!g_impl || !key || !out || cap == 0) return 0;
  AtechSync::Impl::Guard guard(*g_impl);
  if (!guard.held) return 0;
  const SyncEntry *entry = g_impl->engine.get(key);
  if (!entry) { out[0] = 0; return 0; }
  const size_t n = strlen(entry->value);
  const size_t copied = n < cap - 1 ? n : cap - 1;
  memcpy(out, entry->value, copied);
  out[copied] = 0;
  if (typeOut) *typeOut = entry->type;
  return copied;
}
}  // namespace

bool setBool(const char *key, bool value) { return setText(key, ValueType::Bool, value ? "true" : "false"); }
bool getBool(const char *key, bool fallback) {
  char text[8];
  return copyValue(key, text, sizeof text) ? strcmp(text, "true") == 0 : fallback;
}
bool setInt(const char *key, int32_t value) {
  char text[16];
  snprintf(text, sizeof text, "%ld", static_cast<long>(value));
  return setText(key, ValueType::Int, text);
}
int32_t getInt(const char *key, int32_t fallback) {
  char text[16];
  return copyValue(key, text, sizeof text) ? static_cast<int32_t>(strtol(text, nullptr, 10)) : fallback;
}
bool setFloat(const char *key, float value) {
  char text[24];
  snprintf(text, sizeof text, "%g", static_cast<double>(value));
  return setText(key, ValueType::Float, text);
}
float getFloat(const char *key, float fallback) {
  char text[32];
  return copyValue(key, text, sizeof text) ? static_cast<float>(strtod(text, nullptr)) : fallback;
}
bool setString(const char *key, const char *value) { return setText(key, ValueType::String, value); }
size_t getString(const char *key, char *out, size_t cap) { return copyValue(key, out, cap); }
bool setJson(const char *key, const char *json) { return setText(key, ValueType::Json, json); }
size_t getJson(const char *key, char *out, size_t cap) { return copyValue(key, out, cap); }
bool has(const char *key) {
  if (!g_impl || !key) return false;
  AtechSync::Impl::Guard guard(*g_impl);
  return guard.held && g_impl->engine.get(key) != nullptr;
}

bool emit(const char *name, const char *payload) {
  if (!g_impl) return false;
  AtechSync::Impl::Guard guard(*g_impl);
  if (!guard.held) return false;
  return g_impl->engine.emit(name, payload ? payload : "", millis());
}

// Registration goes into the registry that exists before begin(): an appSetup() that runs early
// (the application task is started by the core) is served once the module runs.
bool onChange(ChangeCallback callback) {
  return appBridge().addChangeCallback(callback);
}

bool onEvent(EventCallback callback) {
  return appBridge().addEventCallback(callback);
}

bool wait(uint32_t ms) {
  if (!g_impl || !g_impl->initialized) { delay(ms); return false; }
  return g_impl->drainNotifications(pdMS_TO_TICKS(ms));
}

bool peerConnected() { return g_impl && g_impl->cachedConnected; }
bool paired() { return g_impl && g_impl->cachedPaired; }

const char *peerId() { return g_impl ? g_impl->peerIdText : ""; }

bool ready() { return g_impl && g_impl->initialized; }

size_t peerCount() { return g_impl ? g_impl->peerIdCount : 0; }

const char *peerIdAt(size_t index) {
  if (!g_impl || index >= g_impl->peerIdCount) return "";
  return g_impl->peerIds[index];
}

const char *role() { return g_impl && g_impl->membership.valid ? g_impl->membership.role : ""; }

const char *peerRoleAt(size_t index) {
  if (!g_impl || index >= g_impl->peerIdCount) return "";
  return g_impl->peerRoles[index];
}

}  // namespace sync
}  // namespace atech
