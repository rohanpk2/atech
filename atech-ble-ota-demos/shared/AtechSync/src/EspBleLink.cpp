// EspBleLink.cpp: see EspBleLink.h.
#include "EspBleLink.h"

#include <BLEAdvertising.h>
#include <BLEUtils.h>
#include <esp_mac.h>
#include <host/ble_att.h>
#include <host/ble_hs.h>
#include <host/ble_hs_adv.h>
#include <host/ble_hs_mbuf.h>
#include <host/ble_uuid.h>
#include <os/os_mbuf.h>

#include <string.h>

using namespace atech::syncproto;

namespace {

constexpr char SYNC_LINK_UUID[] = "a7ec0400-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr char RX_UUID[] = "a7ec0401-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr char TX_UUID[] = "a7ec0402-2e47-4dd2-82a4-9c2cf6eaa001";
constexpr size_t EVENT_QUEUE_DEPTH = 16;   // chunks, adverts and MTU changes waiting for the sync task
constexpr size_t CONTROL_QUEUE_DEPTH = 8;  // setup steps, subscribe, disconnect, lost: drained first, never behind a burst
constexpr uint32_t ADVERT_MIN_GAP_MS = 200;   // one advert per address per gap reaches the queue (a peer advertises every 30 to 60 ms)
constexpr uint32_t CONNECT_SETUP_DEADLINE_MS = 13000;   // CONNECT_DURATION_MS plus the setup steps: a connect attempt with no outcome by then has failed
constexpr int32_t CONNECT_DURATION_MS = 8000;
constexpr uint16_t SCAN_ITVL = 320;        // 200 ms in 0.625 ms units: a 15 percent duty cycle leaves the radio to Wi-Fi
constexpr uint16_t SCAN_WINDOW = 48;       // 30 ms
constexpr uint16_t CONN_ITVL_MIN = 12;     // 15 ms in 1.25 ms units
constexpr uint16_t CONN_ITVL_MAX = 24;     // 30 ms
constexpr uint16_t CONN_SUPERVISION = 200; // 2 s in 10 ms units
constexpr uint32_t LIVENESS_MS = 1000;
constexpr uint8_t ADV_FLAGS = 0x06;        // general discoverable, BR/EDR not supported
constexpr uint8_t MFG_LEN = 8;             // FF FF + the 6-byte sync address

BLEUUID &syncUuid() { static BLEUUID u(SYNC_LINK_UUID); return u; }
BLEUUID &rxUuid() { static BLEUUID u(RX_UUID); return u; }
BLEUUID &txUuid() { static BLEUUID u(TX_UUID); return u; }

EspBleMedium::Item itemOf(EspBleMedium::Item::Kind kind, uint16_t conn = BLE_NO_CONN, int status = 0) {
  EspBleMedium::Item item;
  memset(&item, 0, sizeof item);
  item.kind = kind;
  item.conn = conn;
  item.status = status;
  item.ev.kind = BleEvent::None;
  item.ev.conn = conn;
  return item;
}

EspBleMedium::Item externalOf(BleEvent::Kind kind, uint16_t conn = BLE_NO_CONN) {
  EspBleMedium::Item item = itemOf(EspBleMedium::Item::External, conn);
  item.ev.kind = kind;
  return item;
}

// ---- host-task trampolines: each copies into the queue and returns ------------------------------

int gapEventCb(struct ble_gap_event *event, void *arg) {
  static_cast<EspBleMedium *>(arg)->onGapEvent(event);
  return 0;
}

int mtuCb(uint16_t conn, const struct ble_gatt_error *error, uint16_t mtu, void *arg) {
  EspBleMedium::Item item = itemOf(EspBleMedium::Item::MtuDone, conn, error ? error->status : 0);
  item.value = mtu;
  static_cast<EspBleMedium *>(arg)->post(item);
  return 0;
}

int svcCb(uint16_t conn, const struct ble_gatt_error *error, const struct ble_gatt_svc *service, void *arg) {
  if (error && error->status == 0 && service) {
    EspBleMedium::Item item = itemOf(EspBleMedium::Item::SvcFound, conn);
    item.h1 = service->start_handle;
    item.h2 = service->end_handle;
    static_cast<EspBleMedium *>(arg)->post(item);
  } else {
    static_cast<EspBleMedium *>(arg)->post(itemOf(EspBleMedium::Item::SvcDone, conn, error ? error->status : 0));
  }
  return 0;
}

int chrCb(uint16_t conn, const struct ble_gatt_error *error, const struct ble_gatt_chr *chr, void *arg) {
  if (error && error->status == 0 && chr) {
    EspBleMedium::Item item = itemOf(EspBleMedium::Item::ChrFound, conn);
    item.h1 = chr->val_handle;
    if (ble_uuid_cmp(&chr->uuid.u, &rxUuid().getNative()->u) == 0) item.which = 1;
    else if (ble_uuid_cmp(&chr->uuid.u, &txUuid().getNative()->u) == 0) item.which = 2;
    static_cast<EspBleMedium *>(arg)->post(item);
  } else {
    static_cast<EspBleMedium *>(arg)->post(itemOf(EspBleMedium::Item::ChrsDone, conn, error ? error->status : 0));
  }
  return 0;
}

int dscCb(uint16_t conn, const struct ble_gatt_error *error, uint16_t, const struct ble_gatt_dsc *dsc, void *arg) {
  if (error && error->status == 0 && dsc) {
    if (dsc->uuid.u.type == BLE_UUID_TYPE_16 && dsc->uuid.u16.value == 0x2902) {
      EspBleMedium::Item item = itemOf(EspBleMedium::Item::DscFound, conn);
      item.h1 = dsc->handle;
      static_cast<EspBleMedium *>(arg)->post(item);
    }
  } else {
    static_cast<EspBleMedium *>(arg)->post(itemOf(EspBleMedium::Item::DscsDone, conn, error ? error->status : 0));
  }
  return 0;
}

int writeCb(uint16_t conn, const struct ble_gatt_error *error, struct ble_gatt_attr *, void *arg) {
  static_cast<EspBleMedium *>(arg)->post(itemOf(EspBleMedium::Item::CccdDone, conn, error ? error->status : 0));
  return 0;
}

class RxCallbacks : public BLECharacteristicCallbacks {
public:
  explicit RxCallbacks(EspBleMedium *owner) : medium(owner) {}
  void onWrite(BLECharacteristic *characteristic, ble_gap_conn_desc *desc) override {
    if (desc) medium->onPeerWrite(desc->conn_handle, characteristic->getData(), characteristic->getLength());
  }

private:
  EspBleMedium *medium;
};

class TxCallbacks : public BLECharacteristicCallbacks {
public:
  explicit TxCallbacks(EspBleMedium *owner) : medium(owner) {}
  void onSubscribe(BLECharacteristic *, ble_gap_conn_desc *desc, uint16_t subValue) override {
    if (desc) medium->onPeerSubscribe(desc->conn_handle, subValue);
  }

private:
  EspBleMedium *medium;
};

}  // namespace

// ---- EspBleMedium ---------------------------------------------------------------------------------

EspBleMedium::EspBleMedium(BLEServer *server, bool (*otaBusy)(), const char *advertisedService)
    : _server(server), _otaBusy(otaBusy), _advertisedService(advertisedService), _service(nullptr), _rx(nullptr), _tx(nullptr), _events(nullptr),
      _control(nullptr), _advertNext(0), _began(false), _scanWanted(false), _scanning(false), _connecting(false), _connectingSinceMs(0), _hasPending(false),
      _lastLivenessMs(0) {
  memset(_advertSeen, 0, sizeof _advertSeen);
  memset(_syncAddr, 0, sizeof _syncAddr);
  memset(_connectingAddr, 0, sizeof _connectingAddr);
  memset(&_pending, 0, sizeof _pending);
  memset(_centrals, 0, sizeof _centrals);
  memset(_peripherals, 0, sizeof _peripherals);
}

EspBleMedium::~EspBleMedium() {
  end();
  if (_events) vQueueDelete(_events);
  if (_control) vQueueDelete(_control);
}

bool EspBleMedium::begin(const uint8_t syncAddr[6]) {
  if (_began) return true;
  if (!_server || !BLEDevice::getInitialized()) return false;
  memcpy(_syncAddr, syncAddr, 6);
  if (!_events) _events = xQueueCreate(EVENT_QUEUE_DEPTH, sizeof(Item));
  if (!_control) _control = xQueueCreate(CONTROL_QUEUE_DEPTH, sizeof(Item));
  if (!_events || !_control) return false;
  BLEDevice::setMTU(247);   // the chunk size follows the negotiated MTU; 247 gives 242-byte chunks
  if (!_service) {
    _service = _server->createService(SYNC_LINK_UUID);
    if (!_service) return false;
    _rx = _service->createCharacteristic(RX_UUID, BLECharacteristic::PROPERTY_WRITE_NR);
    _rx->setCallbacks(new RxCallbacks(this));
    _tx = _service->createCharacteristic(TX_UUID, BLECharacteristic::PROPERTY_NOTIFY);
    _tx->setCallbacks(new TxCallbacks(this));
    _service->start();
  }
  composeAdvertisement();
  _began = true;
  return true;
}

// The NimBLE port builds neither the advertisement nor the scan response once custom data is set, so
// both are composed here: flags, the demo's advertised service and the sync address as manufacturer data
// (3 + 18 + 10 = 31 bytes), and the complete device name in the scan response. Advertising that already
// runs is stopped around the change and started again.
void EspBleMedium::composeAdvertisement() {
  BLEAdvertising *advertising = BLEDevice::getAdvertising();
  if (!advertising) return;
  const bool running = advertising->isAdvertising();
  if (running) advertising->stop();
  BLEAdvertisementData adv;
  adv.setFlags(ADV_FLAGS);
  if (_advertisedService && *_advertisedService) adv.setCompleteServices(BLEUUID(_advertisedService));
  char mfg[2 + MFG_LEN];
  mfg[0] = char(1 + MFG_LEN);   // AD length: type byte plus the data
  mfg[1] = char(0xFF);          // manufacturer specific data
  mfg[2] = char(0xFF);          // company identifier 0xFFFF (reserved for internal use)
  mfg[3] = char(0xFF);
  memcpy(mfg + 4, _syncAddr, 6);
  adv.addData(mfg, sizeof mfg);
  advertising->setAdvertisementData(adv);
  BLEAdvertisementData response;
  response.setName(BLEDevice::getDeviceName());
  advertising->setScanResponseData(response);
  if (running) advertising->start();
}

void EspBleMedium::end() {
  if (!_began) return;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    if (_centrals[i].used) ble_gap_terminate(_centrals[i].conn, BLE_ERR_REM_USER_CONN_TERM);
    if (_peripherals[i].used) ble_gap_terminate(_peripherals[i].conn, BLE_ERR_REM_USER_CONN_TERM);
  }
  memset(_centrals, 0, sizeof _centrals);
  memset(_peripherals, 0, sizeof _peripherals);
  if (_scanning) ble_gap_disc_cancel();
  _scanning = false;
  _scanWanted = false;
  _connecting = false;
  _began = false;
}

// ---- scanning and connecting (sync task) -----------------------------------------------------------

void EspBleMedium::setScanning(bool on) {
  _scanWanted = on;
  applyScanning();
}

void EspBleMedium::applyScanning() {
  const bool allowed = _began && _scanWanted && !_connecting && !(_otaBusy && _otaBusy());
  if (allowed && !_scanning) {
    struct ble_gap_disc_params params;
    memset(&params, 0, sizeof params);
    params.itvl = SCAN_ITVL;
    params.window = SCAN_WINDOW;
    params.passive = 0;
    params.filter_duplicates = 0;   // the link rate-limits its own attempts; it wants to keep hearing a peer
    const int rc = ble_gap_disc(BLE_OWN_ADDR_PUBLIC, BLE_HS_FOREVER, &params, gapEventCb, this);
    _scanning = rc == 0 || rc == BLE_HS_EALREADY;
  } else if (!allowed && _scanning) {
    ble_gap_disc_cancel();
    _scanning = false;
  }
}

bool EspBleMedium::connect(const uint8_t bleAddr[6], uint8_t type) {
  if (!_began || _connecting || (_otaBusy && _otaBusy())) return false;
  if (_scanning) { ble_gap_disc_cancel(); _scanning = false; }   // the host cannot initiate while discovering
  ble_addr_t peer;
  peer.type = type;
  memcpy(peer.val, bleAddr, 6);
  struct ble_gap_conn_params params;
  memset(&params, 0, sizeof params);
  params.scan_itvl = 0x0010;
  params.scan_window = 0x0010;
  params.itvl_min = CONN_ITVL_MIN;
  params.itvl_max = CONN_ITVL_MAX;
  params.latency = 0;
  params.supervision_timeout = CONN_SUPERVISION;
  params.min_ce_len = 0;
  params.max_ce_len = 0;
  const int rc = ble_gap_connect(BLE_OWN_ADDR_PUBLIC, &peer, CONNECT_DURATION_MS, &params, gapEventCb, this);
  if (rc != 0) { applyScanning(); return false; }
  _connecting = true;
  _connectingSinceMs = millis();
  memcpy(_connectingAddr, bleAddr, 6);
  return true;
}

void EspBleMedium::disconnect(uint16_t conn) {
  ble_gap_terminate(conn, BLE_ERR_REM_USER_CONN_TERM);   // the DISCONNECT event (or the liveness check) forgets it
}

bool EspBleMedium::sendChunk(uint16_t conn, const uint8_t *data, size_t len) {
  if (!_began || !data || len == 0 || len > BLE_MAX_CHUNK) return false;
  Central *c = central(conn);
  if (c) {
    if (c->stage != Ready) return false;
    const int rc = ble_gattc_write_no_rsp_flat(conn, c->rxHandle, data, uint16_t(len));
    if (rc == 0) return true;
    if (rc == BLE_HS_ENOTCONN) post(itemOf(Item::Lost, conn));
    return false;   // BLE_HS_ENOMEM and the rest: busy, the link keeps the chunk
  }
  if (peripheral(conn) && _tx) {
    struct os_mbuf *om = ble_hs_mbuf_from_flat(data, uint16_t(len));
    if (!om) return false;
    const int rc = ble_gatts_notify_custom(conn, _tx->getHandle(), om);   // consumes om
    if (rc == 0) return true;
    if (rc == BLE_HS_ENOTCONN) post(itemOf(Item::Lost, conn));
    return false;
  }
  return false;
}

// ---- events (sync task) ---------------------------------------------------------------------------

// Chunks, adverts and MTU changes go to the event queue, where a burst may drop one (the engine
// retries a lost chunk, an advert comes again); everything that steers a connection (the setup steps,
// subscribe, disconnect, lost) goes to the control queue, which is drained first and cannot be starved.
void EspBleMedium::post(const Item &item) {
  const bool data = item.kind == Item::External && (item.ev.kind == BleEvent::Chunk || item.ev.kind == BleEvent::Advert || item.ev.kind == BleEvent::Mtu);
  QueueHandle_t queue = data ? _events : _control;
  if (queue) xQueueSend(queue, &item, 0);
}

bool EspBleMedium::poll(BleEvent &out) {
  if (_hasPending) { out = _pending; _hasPending = false; return true; }
  if (!_began) return false;
  const uint32_t now = millis();
  if (now - _lastLivenessMs >= LIVENESS_MS) {
    _lastLivenessMs = now;
    if (tick(now, out)) return true;
  }
  Item item;
  while (xQueueReceive(_control, &item, 0) == pdTRUE || xQueueReceive(_events, &item, 0) == pdTRUE) {
    if (item.kind == Item::External) {
      if (item.ev.kind == BleEvent::Chunk && !central(item.ev.conn) && !peripheral(item.ev.conn)) {
        // The first write of a central that never subscribed: a peer board. It is announced first.
        if (!addPeripheral(item.ev.conn, out)) continue;
        _pending = item.ev;
        _hasPending = true;
        return true;
      }
      if (item.ev.kind == BleEvent::Disconnected) {
        Central *c = central(item.ev.conn);
        if (c && c->stage != Ready) { failCentral(*c, out); return true; }   // the setup ended early: a failed connect, not a lost peer
        if (!c && !peripheral(item.ev.conn)) continue;   // the phone, or already forgotten
        forget(item.ev.conn);
      }
      out = item.ev;
      return true;
    }
    if (handleInternal(item, out)) return true;
  }
  return false;
}

// Once a second: scanning follows the OTA state, advertising is restored whenever the host allows it (a
// peer connection held by this board, or a phone that came and went, must never leave the board
// invisible to the dashboard), a connect attempt with no outcome ends, and dead connections are noticed.
bool EspBleMedium::tick(uint32_t nowMs, BleEvent &out) {
  applyScanning();   // an OTA transfer may have ended, or a scan may have stopped on its own
  BLEAdvertising *advertising = BLEDevice::getAdvertising();
  if (advertising && !advertising->isAdvertising() && !(_otaBusy && _otaBusy()) && _server->getConnectedCount() < CONFIG_BT_NIMBLE_MAX_CONNECTIONS) {
    BLEDevice::startAdvertising();
  }
  if (_connecting && nowMs - _connectingSinceMs >= CONNECT_SETUP_DEADLINE_MS) {   // no event ever came for this attempt
    for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
      if (_centrals[i].used && _centrals[i].stage != Ready) { failCentral(_centrals[i], out); return true; }
    }
    _connecting = false;
    out = externalOf(BleEvent::ConnectFailed).ev;
    memcpy(out.bleAddr, _connectingAddr, 6);
    applyScanning();
    return true;
  }
  return checkLiveness(out);
}

bool EspBleMedium::checkLiveness(BleEvent &out) {
  struct ble_gap_conn_desc desc;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    if (_centrals[i].used && ble_gap_conn_find(_centrals[i].conn, &desc) != 0) {
      if (_centrals[i].stage != Ready) { failCentral(_centrals[i], out); return true; }   // gone before its setup completed
      const uint16_t conn = _centrals[i].conn;
      forget(conn);
      out = externalOf(BleEvent::Disconnected, conn).ev;
      return true;
    }
    if (_peripherals[i].used && ble_gap_conn_find(_peripherals[i].conn, &desc) != 0) {
      const uint16_t conn = _peripherals[i].conn;
      forget(conn);
      out = externalOf(BleEvent::Disconnected, conn).ev;
      return true;
    }
  }
  return false;
}

bool EspBleMedium::addPeripheral(uint16_t conn, BleEvent &out) {
  Peripheral *slot = nullptr;
  for (size_t i = 0; i < BLE_CONNECTIONS && !slot; ++i) if (!_peripherals[i].used) slot = &_peripherals[i];
  if (!slot) return false;
  slot->used = true;
  slot->conn = conn;
  out = externalOf(BleEvent::Connected, conn).ev;
  out.central = false;
  out.mtu = ble_att_mtu(conn);
  peerAddress(conn, out.bleAddr, out.bleType);
  // A central attached and the controller stopped advertising: start again so the phone can still connect.
  if (!(_otaBusy && _otaBusy()) && _server->getConnectedCount() < CONFIG_BT_NIMBLE_MAX_CONNECTIONS) BLEDevice::startAdvertising();
  return true;
}

void EspBleMedium::failCentral(Central &c, BleEvent &out) {
  out = externalOf(BleEvent::ConnectFailed).ev;
  memcpy(out.bleAddr, c.bleAddr, 6);
  out.bleType = c.bleType;
  ble_gap_terminate(c.conn, BLE_ERR_REM_USER_CONN_TERM);
  memset(&c, 0, sizeof c);
  _connecting = false;
  applyScanning();
}

bool EspBleMedium::handleInternal(const Item &item, BleEvent &out) {
  switch (item.kind) {
    case Item::GapConnected: {
      if (item.status != 0) {   // the connect attempt ended without a connection (timeout, refused)
        _connecting = false;
        out = externalOf(BleEvent::ConnectFailed).ev;
        memcpy(out.bleAddr, _connectingAddr, 6);
        applyScanning();
        return true;
      }
      Central *c = allocateCentral();
      if (!c) { ble_gap_terminate(item.conn, BLE_ERR_REM_USER_CONN_TERM); _connecting = false; applyScanning(); return false; }
      memset(c, 0, sizeof *c);
      c->used = true;
      c->conn = item.conn;
      c->stage = Mtu;
      c->mtu = BLE_MIN_MTU;
      peerAddress(item.conn, c->bleAddr, c->bleType);
      if (ble_gattc_exchange_mtu(item.conn, mtuCb, this) != 0) { failCentral(*c, out); return true; }
      return false;
    }
    case Item::MtuDone: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (item.status == 0 && item.value) c->mtu = item.value;
      c->stage = Svc;
      if (ble_gattc_disc_svc_by_uuid(item.conn, &syncUuid().getNative()->u, svcCb, this) != 0) { failCentral(*c, out); return true; }
      return false;
    }
    case Item::SvcFound: {
      Central *c = central(item.conn);
      if (c) { c->svcStart = item.h1; c->svcEnd = item.h2; }
      return false;
    }
    case Item::SvcDone: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (!c->svcStart) { failCentral(*c, out); return true; }   // not an Atech sync board
      c->stage = Chrs;
      if (ble_gattc_disc_all_chrs(item.conn, c->svcStart, c->svcEnd, chrCb, this) != 0) { failCentral(*c, out); return true; }
      return false;
    }
    case Item::ChrFound: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (item.which == 1) c->rxHandle = item.h1;
      if (item.which == 2) c->txHandle = item.h1;
      return false;
    }
    case Item::ChrsDone: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (!c->rxHandle || !c->txHandle) { failCentral(*c, out); return true; }
      c->stage = Dscs;
      if (ble_gattc_disc_all_dscs(item.conn, c->txHandle, c->svcEnd, dscCb, this) != 0) { failCentral(*c, out); return true; }
      return false;
    }
    case Item::DscFound: {
      Central *c = central(item.conn);
      if (c) c->cccd = item.h1;
      return false;
    }
    case Item::DscsDone: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (!c->cccd) { failCentral(*c, out); return true; }
      c->stage = Cccd;
      const uint8_t enable[2] = {0x01, 0x00};   // notifications
      if (ble_gattc_write_flat(item.conn, c->cccd, enable, sizeof enable, writeCb, this) != 0) { failCentral(*c, out); return true; }
      return false;
    }
    case Item::CccdDone: {
      Central *c = central(item.conn);
      if (!c) return false;
      if (item.status != 0) { failCentral(*c, out); return true; }
      c->stage = Ready;
      _connecting = false;
      out = externalOf(BleEvent::Connected, item.conn).ev;
      out.central = true;
      out.mtu = c->mtu;
      memcpy(out.bleAddr, c->bleAddr, 6);
      out.bleType = c->bleType;
      applyScanning();
      return true;
    }
    case Item::PeerSub: {
      if (item.value) return !peripheral(item.conn) && addPeripheral(item.conn, out);
      if (!peripheral(item.conn)) return false;
      forget(item.conn);
      out = externalOf(BleEvent::Disconnected, item.conn).ev;
      return true;
    }
    case Item::Lost: {
      Central *c = central(item.conn);
      if (c && c->stage != Ready) { failCentral(*c, out); return true; }
      if (!c && !peripheral(item.conn)) return false;
      forget(item.conn);
      out = externalOf(BleEvent::Disconnected, item.conn).ev;
      return true;
    }
    case Item::ScanEnded: {
      _scanning = false;
      applyScanning();
      return false;
    }
    case Item::External: return false;
  }
  return false;
}

// ---- host-task callbacks: copy and return ---------------------------------------------------------

void EspBleMedium::onGapEvent(struct ble_gap_event *event) {
  switch (event->type) {
    case BLE_GAP_EVENT_CONNECT: {
      Item item = itemOf(Item::GapConnected, event->connect.conn_handle, event->connect.status);
      post(item);
      return;
    }
    case BLE_GAP_EVENT_DISCONNECT: {
      post(externalOf(BleEvent::Disconnected, event->disconnect.conn.conn_handle));
      return;
    }
    case BLE_GAP_EVENT_DISC: {
      struct ble_hs_adv_fields fields;
      if (ble_hs_adv_parse_fields(&fields, event->disc.data, event->disc.length_data) != 0) return;
      if (fields.mfg_data_len != MFG_LEN || fields.mfg_data[0] != 0xFF || fields.mfg_data[1] != 0xFF) return;   // not an Atech board
      // One advert per address per ADVERT_MIN_GAP_MS reaches the queue (this table is the host task's alone).
      const uint32_t now = millis();
      AdvertSeen *seen = nullptr;
      for (size_t i = 0; i < BLE_CANDIDATES; ++i) if (memcmp(_advertSeen[i].addr, event->disc.addr.val, 6) == 0) { seen = &_advertSeen[i]; break; }
      if (seen && seen->atMs && now - seen->atMs < ADVERT_MIN_GAP_MS) return;
      if (!seen) { seen = &_advertSeen[_advertNext]; _advertNext = uint8_t((_advertNext + 1) % BLE_CANDIDATES); memcpy(seen->addr, event->disc.addr.val, 6); }
      seen->atMs = now ? now : 1;
      Item item = externalOf(BleEvent::Advert);
      memcpy(item.ev.bleAddr, event->disc.addr.val, 6);
      item.ev.bleType = event->disc.addr.type;
      memcpy(item.ev.syncAddr, fields.mfg_data + 2, 6);
      item.ev.rssi = event->disc.rssi;
      post(item);
      return;
    }
    case BLE_GAP_EVENT_DISC_COMPLETE: {
      post(itemOf(Item::ScanEnded));
      return;
    }
    case BLE_GAP_EVENT_NOTIFY_RX: {
      const struct os_mbuf *om = event->notify_rx.om;
      const uint16_t len = om ? OS_MBUF_PKTLEN(om) : 0;
      if (!len || len > BLE_MAX_CHUNK) return;
      Item item = externalOf(BleEvent::Chunk, event->notify_rx.conn_handle);
      item.ev.len = uint8_t(len);
      os_mbuf_copydata(om, 0, len, item.ev.data);
      post(item);
      return;
    }
    case BLE_GAP_EVENT_MTU: {
      Item item = externalOf(BleEvent::Mtu, event->mtu.conn_handle);
      item.ev.mtu = event->mtu.value;
      post(item);
      return;
    }
    default: return;   // connection parameter updates from the peer are accepted as they are (return 0)
  }
}

void EspBleMedium::onPeerWrite(uint16_t conn, const uint8_t *data, size_t len) {
  if (!data || !len || len > BLE_MAX_CHUNK) return;
  Item item = externalOf(BleEvent::Chunk, conn);
  item.ev.len = uint8_t(len);
  memcpy(item.ev.data, data, len);
  post(item);
}

void EspBleMedium::onPeerSubscribe(uint16_t conn, uint16_t value) {
  Item item = itemOf(Item::PeerSub, conn);
  item.value = value;
  post(item);
}

// ---- tables -----------------------------------------------------------------------------------------

EspBleMedium::Central *EspBleMedium::central(uint16_t conn) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_centrals[i].used && _centrals[i].conn == conn) return &_centrals[i];
  return nullptr;
}

EspBleMedium::Central *EspBleMedium::allocateCentral() {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (!_centrals[i].used) return &_centrals[i];
  return nullptr;
}

EspBleMedium::Peripheral *EspBleMedium::peripheral(uint16_t conn) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_peripherals[i].used && _peripherals[i].conn == conn) return &_peripherals[i];
  return nullptr;
}

void EspBleMedium::forget(uint16_t conn) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    if (_centrals[i].used && _centrals[i].conn == conn) memset(&_centrals[i], 0, sizeof _centrals[i]);
    if (_peripherals[i].used && _peripherals[i].conn == conn) memset(&_peripherals[i], 0, sizeof _peripherals[i]);
  }
}

void EspBleMedium::peerAddress(uint16_t conn, uint8_t out[6], uint8_t &type) {
  struct ble_gap_conn_desc desc;
  if (ble_gap_conn_find(conn, &desc) == 0) { memcpy(out, desc.peer_ota_addr.val, 6); type = desc.peer_ota_addr.type; }
  else { memset(out, 0, 6); type = 0; }
}

// ---- EspBleLink -----------------------------------------------------------------------------------

const uint8_t *EspBleLink::stationMac() {
  static uint8_t mac[6] = {};
  static bool read = false;
  if (!read) { esp_read_mac(mac, ESP_MAC_WIFI_STA); read = true; }   // the sync address every link and the roster use
  return mac;
}

EspBleLink::EspBleLink(BLEServer *server, bool (*otaBusy)(), const char *advertisedService)
    : BleLink(_medium, stationMac()), _medium(server, otaBusy, advertisedService) {}
