'use strict';

// The transport capability registry: the one description of what the platform can connect boards
// with. The planner offers these and refuses anything else, projects and revisions record one of
// them, every role build bakes the matching firmware id into its image (workspace.js
// FIRMWARE_TRANSPORTS must agree, pinned by a test), the group deployment checks a revision's boards
// against its requirements (and its board limit), and the dashboard shows the requirements. Adding a
// transport means adding an entry here, a firmware id there, a SyncLink in the firmware, and nothing else.
const TRANSPORTS = Object.freeze({
  'esp-now': Object.freeze({
    id: 'esp-now', name: 'ESP-NOW', firmwareId: 'espnow', requiresWifi: false, maxBoards: 4, pairing: 'discovery',
    summary: 'Boards talk directly over the ESP32 radio, with no router and no network in the path.',
    requirements: Object.freeze(['boards within radio range of each other (same room, roughly)', 'no router or network needed; works with Wi-Fi joined or not']),
    whenToUse: 'The default. Choose it unless the boards sit on different sides of a building or the request names the house network.',
  }),
  'wifi-lan': Object.freeze({
    id: 'wifi-lan', name: 'Wi-Fi LAN', firmwareId: 'wifi', requiresWifi: true, maxBoards: 4, pairing: 'discovery',
    summary: 'Boards talk over the Wi-Fi network they are joined to, as UDP datagrams on the local network.',
    requirements: Object.freeze(['every board joined to the same Wi-Fi network (set up in step 1)', 'the network allows UDP broadcast between its clients (home routers do; guest or enterprise networks may not)']),
    whenToUse: 'Choose it when the boards are spread over a home or office that one Wi-Fi network covers, or when the request says Wi-Fi.',
  }),
  ble: Object.freeze({
    id: 'ble', name: 'Bluetooth LE', firmwareId: 'ble', requiresWifi: false, maxBoards: 3, pairing: 'discovery',
    summary: 'Boards talk over Bluetooth Low Energy, one connecting to the other, with no router and no Wi-Fi in the path.',
    requirements: Object.freeze(['boards within Bluetooth range of each other (same room, about 10 m)',
                                 'at most three boards (the Bluetooth host keeps three connections, and one stays free for the dashboard)',
                                 'no router or network needed']),
    whenToUse: 'Choose it when the request says Bluetooth, or when the Wi-Fi radio must stay free for the network the boards are on.',
  }),
});

function transportIds() { return Object.keys(TRANSPORTS); }

function transportById(id) { return TRANSPORTS[String(id)] || null; }

function firmwareIdFor(id) {
  const t = transportById(id);
  return t ? t.firmwareId : null;
}

// What the planner's system prompt says about the transports.
function describeTransportsForPlanner() {
  return Object.values(TRANSPORTS).map(t =>
    `- \`${t.id}\` (${t.name}): ${t.summary} Requirements: ${t.requirements.join('; ')}. ${t.whenToUse}`).join('\n');
}

function publicTransports() {
  return Object.values(TRANSPORTS).map(t => ({id: t.id, name: t.name, requiresWifi: t.requiresWifi, maxBoards: t.maxBoards, pairing: t.pairing,
                                              summary: t.summary, requirements: [...t.requirements], whenToUse: t.whenToUse}));
}

module.exports = {TRANSPORTS, transportIds, transportById, firmwareIdFor, describeTransportsForPlanner, publicTransports};
