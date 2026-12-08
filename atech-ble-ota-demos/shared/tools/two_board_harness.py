#!/usr/bin/env python3
"""Two-board hardware harness for AtechSync (BOARD_SYNC.md section 7), repeatable from one command.

It drives two Atech boards over their USB serial consoles through the pairing, state exchange,
burst, counter and reboot checks the manual procedure describes, times every step, and writes a
report marked `kind: hardware` so its results are never mixed up with the host or simulation
results. Nothing in it talks to the Node backend or the simulated boards.

    python3 shared/tools/two_board_harness.py --list
    python3 shared/tools/two_board_harness.py [--ports /dev/cu.usbmodemA,/dev/cu.usbmodemB]
                                              [--flash --demo 1 --env base] [--report-dir reports/hardware]
                                              [--skip-reboot] [--baud 115200]
                                              [--profile offline|wifi|any]            # network-profile step
                                              [--flash-bin left.bin,right.bin]        # generated images over USB first
                                              [--ota-build <jobId> --backend http://host:3000 [--backend-key K] [--device-a ATECH-…]]
                                              [--bench [--bench-sets N] [--bench-pings N] [--bench-resets N]]   # measurements

Generated applications log no `[app] key = value` lines, so the state steps are judged by polling
`sync get` (the stock log line is accepted too, whichever comes first). `--ota-build` adds the
`ota-coexistence` step: the backend deploys a build to A while the boards are paired; A must report
`paused`, B must see A go offline and come back, and the shared state must agree afterwards.

Exit codes: 0 every step passed, 1 a step failed, 2 skipped (fewer than two boards found). The
report directory gets <UTC timestamp>/report.json, report.md, serial-A.log and serial-B.log.

pyserial is imported only when a real port is opened (PlatformIO's penv has it:
~/.platformio/penv/bin/python); the step logic is unit-tested with scripted boards in
two_board_harness_test.py.
"""
import argparse
import datetime
import glob
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

CODE_RE = re.compile(r"(ATSYNC1-[0-9A-F]{12}-[0-9a-f]{2}-[0-9a-f]{32})")
# UART-bridge ports first: the DevKitC also exposes its native USB-Serial-JTAG port (usbmodem), whose
# DTR/RTS lines do not reset the chip and which re-enumerates across a reboot.
PORT_GLOBS = ["/dev/cu.usbserial*", "/dev/cu.wchusbserial*", "/dev/ttyUSB*", "/dev/cu.usbmodem*", "/dev/ttyACM*"]
NATIVE_USB_MARKERS = ("usbmodem", "ttyACM")
DEMO_DIRS = {1: "demo1-custom-gatt", 2: "demo2-bleota-library"}
DEFAULT_OPTIONS = {
    "settle_s": 3.0,             # after the toggle burst, before reading both boards
    "burst_gap_s": 0.05,         # between the ten rapid toggles
    "status_timeout_s": 5.0,     # a console answer
    "pair_timeout_s": 10.0,      # both boards report connected
    "latency_timeout_s": 2.0,    # a change reaches the other board
    "offline_timeout_s": 15.0,   # A notices B rebooting (8 s receive timeout plus heartbeat)
    "reconnect_timeout_s": 30.0,
    "boot_timeout_s": 15.0,      # a board may still be booting when the harness attaches
    "poll_s": 0.1,               # between `sync get` polls while waiting for a value
    "skip_reboot": False,
    "profile": "any",            # offline: both boards must report wifi false; wifi: both true; any: recorded only
    "link": "any",               # espnow|wifi|ble: both boards must report that link kind; any: recorded only
    "ota_job": None,             # a ready build id: adds the ota-coexistence step through backend_client
    "backend_client": None,      # an object with deploy(job_id, device_id) -> dict (BackendClient)
    "device_a": None,            # board A's id for the OTA step (default: what A reports)
    "ota_pause_timeout_s": 60.0,     # A reports paused once the transfer starts
    "ota_offline_timeout_s": 120.0,  # B sees A reboot into the new image
    "ota_reconnect_timeout_s": 120.0,
    "ota_poll_s": 0.5,
    "bench": False,              # the benchmark steps after status-paired (they measure, they do not judge)
    "bench_sets": 100,           # bench-delivery: sets of bench.seq from A
    "bench_gap_s": 0.02,
    "bench_pings": 20,           # bench-latency: round trips of bench.ping polled on B
    "bench_poll_s": 0.02,
    "bench_resets": 3,           # bench-reconnect: resets of B
}
APP_SLOT_OFFSET = "0x10000"          # ota_0 in the demos' partitions.csv
OTADATA_OFFSET, OTADATA_SIZE = "0xE000", "0x2000"


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)


def percentile(values, p):
    """Nearest-rank percentile of a non-empty list."""
    ordered = sorted(values)
    rank = max(1, int(math.ceil(p / 100.0 * len(ordered))))
    return ordered[min(rank, len(ordered)) - 1]


def port_rank(port):
    for index, pattern in enumerate(PORT_GLOBS):
        prefix = pattern.rstrip("*")
        if port.startswith(prefix):
            return index
    return len(PORT_GLOBS)


def order_ports(ports):
    """UART-bridge ports before native USB ports, alphabetical within a kind."""
    return sorted(set(ports), key=lambda port: (port_rank(port), port))


def find_ports(globs=None):
    found = []
    for pattern in globs if globs is not None else PORT_GLOBS:
        found.extend(glob.glob(pattern))
    return order_ports(found)


def is_native_usb(port):
    return any(marker in port for marker in NATIVE_USB_MARKERS)


def parse_code(text):
    match = CODE_RE.search(text or "")
    return match.group(1) if match else None


def parse_status(text):
    """The status JSON a `sync status` line carries, or None."""
    if not text:
        return None
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        return json.loads(text[start:end + 1])
    except ValueError:
        return None


class Board:
    """A board's serial console: lines received, a cursor for expectations, and a transcript."""

    def __init__(self, name):
        self.name = name
        self.board_id = None
        self.lines = []          # received lines
        self.transcript = []     # received lines and the commands sent (prefixed by "> ")
        self._cursor = 0
        self._lock = threading.Lock()

    def emit(self, line):
        with self._lock:
            self.lines.append(line)
            self.transcript.append(line)

    def note_sent(self, line):
        with self._lock:
            self.transcript.append("> " + line)

    def write_line(self, line):
        raise NotImplementedError

    def reset(self):
        raise NotImplementedError

    def expect(self, pattern, timeout_s):
        """The first line after the cursor matching `pattern` within the timeout: (match, line), else (None, None)."""
        regex = re.compile(pattern)
        deadline = time.monotonic() + timeout_s
        while True:
            with self._lock:
                while self._cursor < len(self.lines):
                    line = self.lines[self._cursor]
                    self._cursor += 1
                    match = regex.search(line)
                    if match:
                        return match, line
            if time.monotonic() >= deadline:
                return None, None
            time.sleep(0.02)

    def close(self):
        pass


class ScriptedBoard(Board):
    """A board for the unit tests: `on_command(board, line)` answers every command by emitting lines."""

    def __init__(self, name, on_command):
        super().__init__(name)
        self._on_command = on_command
        self.on_reset = None

    def write_line(self, line):
        self.note_sent(line)
        self._on_command(self, line)

    def reset(self):
        if self.on_reset:
            self.on_reset()


class SerialBoard(Board):
    """A real board over pyserial, read by a background thread. The port is opened with DTR and RTS low
    so a UART bridge does not reset the board on attach; reset() pulses RTS (EN) and then reopens the
    port, because the device node can vanish and come back while the board reboots."""

    def __init__(self, name, port, baud=115200, serial_module=None, reopen_timeout_s=8.0):
        super().__init__(name)
        if serial_module is None:
            import serial as serial_module  # pyserial, lazily: the tests never open a real port
        self._module = serial_module
        self.port = port
        self.baud = baud
        self.reopen_timeout_s = reopen_timeout_s
        self.serial = None
        self._stop = False
        self._thread = None
        self._open()

    def _open(self):
        port = self._module.Serial()
        port.port = self.port
        port.baudrate = self.baud
        port.timeout = 0.1
        port.dtr = False   # a UART bridge drives IO0 with DTR and EN with RTS: both low means "run"
        port.rts = False
        port.open()
        self.serial = port
        self._stop = False
        self._thread = threading.Thread(target=self._reader, name="serial-%s" % self.name, daemon=True)
        self._thread.start()

    def reader_alive(self):
        return self._thread is not None and self._thread.is_alive()

    def _reader(self):
        buffer = b""
        port = self.serial
        while not self._stop and port is self.serial:
            try:
                data = port.read(256)
            except Exception:  # the port vanished (a reboot re-enumerates the native USB port)
                self.emit("[harness] serial read failed on %s" % self.port)
                return
            if not data:
                continue
            buffer += data
            while b"\n" in buffer:
                raw, buffer = buffer.split(b"\n", 1)
                self.emit(raw.decode("utf-8", errors="replace").rstrip("\r"))

    def write_line(self, line):
        self.note_sent(line)
        self.serial.write((line + "\n").encode("utf-8"))
        self.serial.flush()

    def reset(self):
        # Auto-reset circuit: RTS drives EN, DTR drives IO0. Pulse EN low with IO0 high: a plain reboot.
        self.serial.dtr = False
        self.serial.rts = True
        time.sleep(0.1)
        self.serial.rts = False
        self._reopen()

    def _reopen(self):
        self._stop = True
        try:
            self.serial.close()
        except Exception:
            pass
        deadline = time.monotonic() + self.reopen_timeout_s
        while time.monotonic() < deadline and not glob.glob(self.port):
            time.sleep(0.1)   # the device node may disappear while the board reboots
        last = None
        while True:
            try:
                self._open()
                return
            except Exception as error:
                last = error
                if time.monotonic() >= deadline:
                    raise RuntimeError("could not reopen %s after the reset: %r" % (self.port, last))
                time.sleep(0.2)

    def close(self):
        self._stop = True
        try:
            if self.serial:
                self.serial.close()
        except Exception:
            pass


# ---- the steps -----------------------------------------------------------------------------------------

class StepFailed(Exception):
    pass


def status_of(board, opt):
    board.write_line("sync status")
    match, line = board.expect(r'^\{"sync":1,', opt["status_timeout_s"])
    status = parse_status(line) if match else None
    if not status:
        raise StepFailed("%s did not answer `sync status` with its JSON within %.1f s" % (board.name, opt["status_timeout_s"]))
    return status


def status_when_booted(board, opt):
    """A board may still be booting (input typed during boot is lost): retry until boot_timeout_s."""
    deadline = time.monotonic() + opt["boot_timeout_s"]
    while True:
        try:
            return status_of(board, opt)
        except StepFailed:
            if time.monotonic() >= deadline:
                raise StepFailed("%s never answered `sync status` within %.1f s (still booting, or not an Atech board)"
                                 % (board.name, opt["boot_timeout_s"]))


def step_banner(a, b, ctx, opt):
    ids = {}
    for board in (a, b):
        status = status_when_booted(board, opt)
        if not status.get("radio"):
            raise StepFailed("%s reports radio false (ESP-NOW not started)" % board.name)
        ids[board.name] = status.get("id", "?")
        board.board_id = ids[board.name]
        if status.get("fw"):
            ctx.setdefault("firmware", {})[board.name] = str(status["fw"])
    if ids["A"] == ids["B"]:
        raise StepFailed("both ports answer as the same board %s (a DevKitC has a UART-bridge and a native USB port; "
                         "pass --ports with one port per board)" % ids["A"])
    ctx["boards"] = ids
    return "A %s, B %s, both with ESP-NOW ready" % (ids["A"], ids["B"])


def step_network_profile(a, b, ctx, opt):
    """offline: the exchange must work with no network at all (both boards report wifi false);
    wifi: both boards are on Wi-Fi (OTA and the dashboard reach them); any: the flags are recorded."""
    profile = opt.get("profile") or "any"
    wifi = {}
    for board in (a, b):
        wifi[board.name] = bool(status_of(board, opt).get("wifi"))
    ctx["profile"] = {"requested": profile, "wifi": wifi}
    if profile == "offline":
        on = [name for name in ("A", "B") if wifi[name]]
        if on:
            raise StepFailed("profile offline, but %s report(s) wifi true; the run must prove the exchange with no network at all"
                             % " and ".join(on))
        return "offline: neither board is on Wi-Fi"
    if profile == "wifi":
        off = [name for name in ("A", "B") if not wifi[name]]
        if off:
            raise StepFailed("profile wifi, but %s report(s) wifi false" % " and ".join(off))
        return "wifi: both boards are on Wi-Fi"
    return "any: wifi A %s, B %s (recorded, not judged)" % (str(wifi["A"]).lower(), str(wifi["B"]).lower())


def step_link_kind(a, b, ctx, opt):
    """espnow|wifi|ble: both boards must run that link (`sync status` link.kind, the image's ATECH-TRANSPORT);
    any: the kinds are recorded. A run that proves a transport must prove the images actually use it."""
    wanted = opt.get("link") or "any"
    kinds = {}
    for board in (a, b):
        kinds[board.name] = str((status_of(board, opt).get("link") or {}).get("kind") or "unknown")
    ctx["link"] = {"requested": wanted, "kind": kinds}
    if wanted == "any":
        return "any: link A %s, B %s (recorded, not judged)" % (kinds["A"], kinds["B"])
    wrong = [name for name in ("A", "B") if kinds[name] != wanted]
    if wrong:
        raise StepFailed("link %s, but %s report %s; flash images built for the %s transport"
                         % (wanted, " and ".join(wrong), ", ".join(sorted({kinds[n] for n in wrong})), wanted))
    return "%s: both boards run the %s link" % (wanted, wanted)


def step_unpair_both(a, b, ctx, opt):
    for board in (a, b):
        board.write_line("sync unpair")
        match, _ = board.expect(r"\[sync\] (ok|unpaired)", opt["status_timeout_s"])
        if not match:
            raise StepFailed("%s did not acknowledge `sync unpair`" % board.name)
    return "both boards unpaired"


def step_code_on_a(a, b, ctx, opt):
    a.write_line("sync code")
    match, line = a.expect(r"pairing code issued; valid for 10 minutes: (ATSYNC1-\S+)", opt["status_timeout_s"])
    if not match:
        raise StepFailed("A did not issue a pairing code")
    ctx["code"] = match.group(1)
    return "code %s" % ctx["code"]


def step_pair_on_b(a, b, ctx, opt):
    b.write_line("sync pair %s" % ctx["code"])
    started = time.monotonic()
    match_b, _ = b.expect(r"peer ATECH-[0-9A-F]{12}: \w+ -> connected", opt["pair_timeout_s"])
    if not match_b:
        raise StepFailed("B did not report its peer connected within %.1f s" % opt["pair_timeout_s"])
    match_a, _ = a.expect(r"peer ATECH-[0-9A-F]{12}: \w+ -> connected", opt["pair_timeout_s"])
    if not match_a:
        raise StepFailed("A did not report its peer connected within %.1f s" % opt["pair_timeout_s"])
    return "both connected in %d ms" % int((time.monotonic() - started) * 1000)


COUNTERS = ("authFailures", "unknownSenders", "rxOverflows", "dropped")


def counters_of(status):
    stats = status.get("stats") or {}
    return {k: int(stats.get(k) or 0) for k in COUNTERS}


def step_status_paired(a, b, ctx, opt):
    ctx["baseline"] = {}
    for board in (a, b):
        status = status_of(board, opt)
        if not (status.get("paired") and status.get("connected")):
            raise StepFailed("%s status: paired=%s connected=%s" % (board.name, status.get("paired"), status.get("connected")))
        # Counters are cumulative since boot; the checks below judge what this run adds.
        ctx["baseline"][board.name] = counters_of(status)
    return "paired and connected on both"


def value_of(board, key, opt, timeout_s=None):
    board.write_line("sync get %s" % key)
    match, _ = board.expect(r"\[sync\] %s = (\S+) \(" % re.escape(key), opt["status_timeout_s"] if timeout_s is None else timeout_s)
    if not match:
        raise StepFailed("%s did not answer `sync get %s`" % (board.name, key))
    return match.group(1)


def expect_value(board, key, value, timeout_s, opt, log_pattern=None, log_hint=None):
    """Waits until `board` holds key = value, polling `sync get` every poll_s; when `log_pattern` is given
    the stock application's log line is accepted too, whichever comes first (a generated application
    logs nothing, so its state is judged by value). Returns the wait in milliseconds."""
    started = time.monotonic()
    deadline = started + timeout_s
    while True:
        if log_pattern:
            match, _ = board.expect(log_pattern, 0.0)
            if match:
                return int((time.monotonic() - started) * 1000)
        remaining = deadline - time.monotonic()
        try:
            if value_of(board, key, opt, timeout_s=max(0.05, min(opt["status_timeout_s"], remaining))) == value:
                return int((time.monotonic() - started) * 1000)
        except StepFailed:
            pass
        if time.monotonic() >= deadline:
            raise StepFailed("%s did not reach %s = %s within %.1f s (polled with `sync get`%s)"
                             % (board.name, key, value, timeout_s, "; no %s either" % log_hint if log_hint else ""))
        time.sleep(opt.get("poll_s", 0.1))


# ---- benchmarks (measure, never judge) -----------------------------------------------------------------

def bench_record(ctx, name, value):
    ctx.setdefault("bench", {})[name] = value


def step_bench_delivery(a, b, ctx, opt):
    """A sets bench.seq 1..N with a small gap; B's final bench.seq (finalSeq, the last value that landed, not a
    count) and A's dropped/retries deltas say how the burst went."""
    n = int(opt["bench_sets"])
    base = counters_of(status_of(a, opt))
    retries_base = int((status_of(a, opt).get("stats") or {}).get("retries") or 0)
    for i in range(1, n + 1):
        a.write_line("sync set bench.seq %d" % i)
        if opt["bench_gap_s"]:
            time.sleep(opt["bench_gap_s"])
    time.sleep(opt["settle_s"])
    try:
        received = int(value_of(b, "bench.seq", opt))
    except (StepFailed, ValueError):
        received = 0
    after = status_of(a, opt)
    dropped = counters_of(after)["dropped"] - base.get("dropped", 0)
    retries = int((after.get("stats") or {}).get("retries") or 0) - retries_base
    rate = round(max(0.0, 1.0 - float(dropped) / n), 4) if n else 1.0
    bench_record(ctx, "delivery", {"sent": n, "finalSeq": received, "dropped": dropped, "retries": retries, "rate": rate})
    return "%d sets: B holds %d, A dropped %d and retried %d (delivery rate %.1f %%)" % (n, received, dropped, retries, rate * 100)


def step_bench_latency(a, b, ctx, opt):
    """Round trips: A sets bench.ping, B is polled with `sync get`; the distribution of the waits."""
    samples = []
    polled = dict(opt, poll_s=opt["bench_poll_s"])
    for k in range(1, int(opt["bench_pings"]) + 1):
        value = "p%d" % k
        a.write_line("sync set bench.ping %s" % value)
        try:
            samples.append(expect_value(b, "bench.ping", value, opt["latency_timeout_s"], polled))
        except StepFailed:
            samples.append(int(opt["latency_timeout_s"] * 1000))   # a lost round trip counts as the timeout
    bench_record(ctx, "latency", {"samples": len(samples), "p50Ms": percentile(samples, 50), "p95Ms": percentile(samples, 95), "maxMs": max(samples),
                                  "pollMs": int(opt["bench_poll_s"] * 1000)})
    return "%d round trips: p50 %d ms, p95 %d ms, max %d ms (polled every %d ms)" % (len(samples), percentile(samples, 50), percentile(samples, 95), max(samples),
                                                                                  int(opt["bench_poll_s"] * 1000))


def step_bench_memory(a, b, ctx, opt):
    memory = {}
    for board in (a, b):
        status = status_of(board, opt)
        memory[board.name] = {"heap": status.get("heap"), "minHeap": status.get("minHeap")}
    bench_record(ctx, "memory", memory)
    return "free heap A %s (min %s), B %s (min %s) bytes" % (memory["A"]["heap"], memory["A"]["minHeap"], memory["B"]["heap"], memory["B"]["minHeap"])


def step_bench_reconnect(a, b, ctx, opt):
    """Resets B a few times and times how long A takes to see it back. These are DTR/RTS resets, not a
    mains power cycle; the report says so."""
    if opt["skip_reboot"]:
        bench_record(ctx, "reconnect", {"skipped": "reboot disabled (--skip-reboot or a native USB port)"})
        return "skipped: reboot disabled"
    samples = []
    for _ in range(int(opt["bench_resets"])):
        b.reset()
        match, _ = a.expect(r"connected -> offline", opt["offline_timeout_s"])
        if not match:
            raise StepFailed("A did not see B go offline within %.1f s of the reset" % opt["offline_timeout_s"])
        started = time.monotonic()
        match, _ = a.expect(r"-> connected", opt["reconnect_timeout_s"])
        if not match:
            raise StepFailed("A did not see B reconnect within %.1f s" % opt["reconnect_timeout_s"])
        samples.append(int((time.monotonic() - started) * 1000))
    bench_record(ctx, "reconnect", {"samples": len(samples), "minMs": min(samples), "medianMs": percentile(samples, 50), "maxMs": max(samples),
                                    "note": "DTR/RTS resets of B, not a mains power cycle"})
    return "%d resets: back after %d/%d/%d ms (min/median/max)" % (len(samples), min(samples), percentile(samples, 50), max(samples))


def step_set_from_a(a, b, ctx, opt):
    a.write_line("sync set demo.power true")
    ctx["latencyMs"] = expect_value(b, "demo.power", "true", opt["latency_timeout_s"], opt,
                                    log_pattern=r"demo\.power = true \(from the other board",
                                    log_hint="'demo.power = true (from the other board' log line")
    return "B saw the change after %d ms" % ctx["latencyMs"]


def step_toggle_from_b(a, b, ctx, opt):
    b.write_line("sync toggle demo.power")
    ms = expect_value(a, "demo.power", "false", opt["latency_timeout_s"], opt,
                      log_pattern=r"demo\.power = false \(from the other board",
                      log_hint="'demo.power = false (from the other board' log line")
    return "A saw the toggle after %d ms" % ms


def step_rapid_toggles(a, b, ctx, opt):
    for _ in range(10):
        a.write_line("sync toggle demo.power")
        time.sleep(opt["burst_gap_s"])
    time.sleep(opt["settle_s"])
    value_a, value_b = value_of(a, "demo.power", opt), value_of(b, "demo.power", opt)
    if value_a != value_b:
        raise StepFailed("after ten quick toggles A holds %s and B holds %s" % (value_a, value_b))
    status = status_of(a, opt)
    dropped = counters_of(status)["dropped"] - ctx.get("baseline", {}).get("A", {}).get("dropped", 0)
    if status.get("queued") != 0 or dropped != 0:
        raise StepFailed("A after the burst: queued=%s, dropped %d frame(s) during this run" % (status.get("queued"), dropped))
    return "both hold %s, queue empty, nothing dropped" % value_a


def step_counters_clean(a, b, ctx, opt):
    for board in (a, b):
        now = counters_of(status_of(board, opt))
        base = ctx.get("baseline", {}).get(board.name, {})
        bad = {k: now[k] - base.get(k, 0) for k in ("authFailures", "unknownSenders", "rxOverflows") if now[k] - base.get(k, 0) != 0}
        if bad:
            raise StepFailed("%s counters grew during this run: %s" % (board.name, json.dumps(bad)))
    return "authFailures, unknownSenders and rxOverflows did not grow on either board"


def step_ota_coexistence(a, b, ctx, opt):
    """The backend deploys a build to A while the boards are paired (BOARD_SYNC.md section 6): A pauses its
    sync engine for the transfer, reboots into the new image, B sees it offline and back, and the shared
    state agrees afterwards."""
    client = opt.get("backend_client")
    job = opt.get("ota_job")
    device = opt.get("device_a") or ctx.get("boards", {}).get("A") or a.board_id
    if client is None:
        raise StepFailed("no backend client for the OTA step (pass --backend)")
    started = time.monotonic()
    try:
        response = client.deploy(job, device)
    except Exception as error:
        raise StepFailed("the backend call failed: %r" % (error,))
    if not isinstance(response, dict) or not response.get("id"):
        detail = response.get("error") if isinstance(response, dict) and response.get("error") else json.dumps(response)
        raise StepFailed("the backend did not start the deployment of %s to %s: %s" % (job, device, detail))
    ota = {"build": job, "device": device, "deployment": response.get("id"), "transport": response.get("transport")}
    deadline = time.monotonic() + opt["ota_pause_timeout_s"]
    while True:
        try:
            status = status_of(a, opt)
        except StepFailed:
            status = None
        if status and status.get("paused"):
            break
        if time.monotonic() >= deadline:
            raise StepFailed("A never reported paused true within %.1f s of the deployment start; the OTA transfer did not pause its sync engine"
                             % opt["ota_pause_timeout_s"])
        time.sleep(opt["ota_poll_s"])
    ota["pausedMs"] = int((time.monotonic() - started) * 1000)
    match, _ = b.expect(r"connected -> offline", opt["ota_offline_timeout_s"])
    if not match:
        raise StepFailed("B did not see A go offline (the reboot into the new image) within %.1f s" % opt["ota_offline_timeout_s"])
    ota["offlineMs"] = int((time.monotonic() - started) * 1000)
    match, _ = b.expect(r"-> connected", opt["ota_reconnect_timeout_s"])
    if not match:
        raise StepFailed("B did not see A reconnect within %.1f s of the update" % opt["ota_reconnect_timeout_s"])
    ota["reconnectMs"] = int((time.monotonic() - started) * 1000)
    status_when_booted(a, opt)
    value_a, value_b = value_of(a, "demo.power", opt), value_of(b, "demo.power", opt)
    if value_a != value_b:
        raise StepFailed("after the update A holds demo.power %s and B holds %s" % (value_a, value_b))
    ota["value"] = value_a
    ctx["ota"] = ota
    return ("deployment %s: A paused after %d ms, B saw it offline after %d ms and back after %d ms; demo.power %s on both"
            % (ota["deployment"], ota["pausedMs"], ota["offlineMs"], ota["reconnectMs"], value_a))


def step_reboot_b(a, b, ctx, opt):
    b.reset()
    match, _ = a.expect(r"connected -> offline", opt["offline_timeout_s"])
    if not match:
        raise StepFailed("A did not see B go offline within %.1f s of the reset" % opt["offline_timeout_s"])
    match, line = b.expect(r"\[sync\] paired with ATECH-[0-9A-F]{12} \(confirmed", opt["reconnect_timeout_s"])
    if not match:
        raise StepFailed("B did not restore its pairing from NVS after the reset")
    restored = re.search(r"(\d+) state key\(s\) restored", line or "")
    match, _ = a.expect(r"-> connected", opt["reconnect_timeout_s"])
    if not match:
        raise StepFailed("A did not see B reconnect within %.1f s" % opt["reconnect_timeout_s"])
    return "B restored %s state key(s) and reconnected" % (restored.group(1) if restored else "?")


STEPS = [
    ("banner", step_banner),
    ("network-profile", step_network_profile),
    ("link-kind", step_link_kind),
    ("unpair-both", step_unpair_both),
    ("code-on-A", step_code_on_a),
    ("pair-on-B", step_pair_on_b),
    ("status-paired", step_status_paired),
    ("bench-delivery", step_bench_delivery),
    ("bench-latency", step_bench_latency),
    ("bench-memory", step_bench_memory),
    ("bench-reconnect", step_bench_reconnect),
    ("set-from-A", step_set_from_a),
    ("toggle-from-B", step_toggle_from_b),
    ("rapid-10-toggles", step_rapid_toggles),
    ("counters-clean", step_counters_clean),
    ("ota-coexistence", step_ota_coexistence),
    ("reboot-B", step_reboot_b),
]


def run_steps(a, b, options=None):
    opt = dict(DEFAULT_OPTIONS)
    opt.update(options or {})
    ctx = {}
    report = {"kind": "hardware", "startedAt": utc_now().isoformat(), "boards": {}, "steps": [], "passed": 0, "failed": 0, "skipped": 0}
    failed_step = None
    for name, fn in STEPS:
        if name == "reboot-B" and opt["skip_reboot"]:
            continue
        if name == "ota-coexistence" and not opt.get("ota_job"):
            continue
        if name.startswith("bench-") and not opt.get("bench"):
            continue
        entry = {"name": name, "ok": False, "skipped": False, "ms": 0, "detail": ""}
        if failed_step:
            entry["skipped"] = True
            entry["detail"] = "skipped: %s failed" % failed_step
            report["skipped"] += 1
            report["steps"].append(entry)
            continue
        started = time.monotonic()
        try:
            entry["detail"] = fn(a, b, ctx, opt)
            entry["ok"] = True
            report["passed"] += 1
        except StepFailed as error:
            entry["detail"] = str(error)
            failed_step = name
            report["failed"] += 1
        except Exception as error:  # a broken port, a vanished board
            entry["detail"] = "harness error: %r" % (error,)
            failed_step = name
            report["failed"] += 1
        entry["ms"] = int((time.monotonic() - started) * 1000)
        if name == "set-from-A" and "latencyMs" in ctx:
            entry["latencyMs"] = ctx["latencyMs"]
        report["steps"].append(entry)
    report["boards"] = ctx.get("boards", {"A": a.board_id, "B": b.board_id})
    report["firmware"] = ctx.get("firmware", {})
    report["profile"] = ctx.get("profile")
    report["link"] = ctx.get("link")
    report["ota"] = ctx.get("ota")
    report["bench"] = ctx.get("bench") if opt.get("bench") else None
    report["code"] = ctx.get("code")
    report["finishedAt"] = utc_now().isoformat()
    report["ok"] = report["failed"] == 0
    return report


# ---- reports ---------------------------------------------------------------------------------------------

def render_markdown(report):
    lines = ["# Two-board hardware run", "",
             "Kind: **hardware** (two physical boards over USB serial). Host and simulation results live elsewhere;",
             "nothing in this file is simulated.", ""]
    if report.get("skipped") is True:
        lines += ["Result: **skipped**: %s" % report.get("reason", ""), ""]
        return "\n".join(lines) + "\n"
    if report.get("run"):
        lines += ["Run: **%s** (HARDWARE_ACCEPTANCE.md)" % report["run"], ""]
    for note in report.get("notes", []):
        lines += ["Note: %s" % note, ""]
    lines += ["Started %s, finished %s." % (report.get("startedAt"), report.get("finishedAt")),
              "Boards: A `%s`, B `%s`." % (report["boards"].get("A"), report["boards"].get("B"))]
    if report.get("firmware"):
        lines.append("Firmware: A `%s`, B `%s`." % (report["firmware"].get("A", "?"), report["firmware"].get("B", "?")))
    if report.get("flashed"):
        lines.append("Flashed over USB before the run: A `%s`, B `%s`." % (report["flashed"].get("A"), report["flashed"].get("B")))
    if report.get("profile"):
        lines.append("Network profile: requested `%s`; wifi A %s, B %s." % (report["profile"].get("requested"), report["profile"]["wifi"].get("A"),
                                                                            report["profile"]["wifi"].get("B")))
    if report.get("link"):
        lines.append("Link: requested `%s`; kind A %s, B %s." % (report["link"].get("requested"), report["link"]["kind"].get("A"), report["link"]["kind"].get("B")))
    if report.get("bench"):
        bench = report["bench"]
        parts = []
        if bench.get("delivery"):
            d = bench["delivery"]
            parts.append("delivery finalSeq %s of %s (rate %.1f %%, %s dropped, %s retries)" % (d.get("finalSeq"), d.get("sent"), float(d.get("rate", 0)) * 100, d.get("dropped"), d.get("retries")))
        if bench.get("latency"):
            l = bench["latency"]
            parts.append("latency over %s round trips p50 %s ms, p95 %s ms, max %s ms (polled every %s ms)" % (l.get("samples"), l.get("p50Ms"), l.get("p95Ms"), l.get("maxMs"), l.get("pollMs")))
        if bench.get("memory"):
            m = bench["memory"]
            parts.append("free heap A %s (min %s), B %s (min %s)" % (m.get("A", {}).get("heap"), m.get("A", {}).get("minHeap"), m.get("B", {}).get("heap"), m.get("B", {}).get("minHeap")))
        if bench.get("reconnect"):
            r = bench["reconnect"]
            parts.append("reconnect skipped (%s)" % r["skipped"] if "skipped" in r else "reconnect after %s resets min %s / median %s / max %s ms (%s)" % (r.get("samples"), r.get("minMs"), r.get("medianMs"), r.get("maxMs"), r.get("note", "")))
        lines.append("Benchmarks: " + "; ".join(parts) + ".")
    if report.get("ota"):
        ota = report["ota"]
        lines.append("OTA coexistence: deployment `%s` of build `%s` to %s; A paused after %s ms, B saw it offline after %s ms and back after %s ms; "
                     "demo.power `%s` on both afterwards." % (ota.get("deployment"), ota.get("build"), ota.get("device"), ota.get("pausedMs"),
                                                              ota.get("offlineMs"), ota.get("reconnectMs"), ota.get("value")))
    lines += [
              "Result: **%s** (%d passed, %d failed, %d skipped)." % ("pass" if report["ok"] else "FAIL", report["passed"], report["failed"], report["skipped"]),
              "", "| step | result | ms | detail |", "| --- | --- | --- | --- |"]
    for step in report["steps"]:
        result = "skipped" if step["skipped"] else ("pass" if step["ok"] else "FAIL")
        lines.append("| %s | %s | %s | %s |" % (step["name"], result, step["ms"], step["detail"].replace("|", "\\|")))
    return "\n".join(lines) + "\n"


def write_report(report, report_dir, boards=()):
    run_dir = os.path.join(report_dir, utc_now().strftime("%Y%m%dT%H%M%SZ"))
    os.makedirs(run_dir, exist_ok=True)
    with open(os.path.join(run_dir, "report.json"), "w") as f:
        json.dump(report, f, indent=2)
    with open(os.path.join(run_dir, "report.md"), "w") as f:
        f.write(render_markdown(report))
    for board in boards:
        with open(os.path.join(run_dir, "serial-%s.log" % board.name), "w") as f:
            f.write("\n".join(board.transcript) + "\n")
    return run_dir


# ---- flashing ----------------------------------------------------------------------------------------------

def pio_binary():
    env = os.environ.get("PLATFORMIO_BIN")
    if env:
        return env
    penv = os.path.join(os.path.expanduser("~"), ".platformio", "penv", "bin", "pio")
    return penv if os.path.exists(penv) else "pio"


def flash(port, demo, env):
    project = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), DEMO_DIRS[demo])
    command = [pio_binary(), "run", "-e", env, "-t", "upload", "--upload-port", port]
    print("flashing %s: %s" % (port, " ".join(command)))
    return subprocess.run(command, cwd=project).returncode == 0


def esptool_binary():
    env = os.environ.get("ESPTOOL_BIN")
    if env:
        return env
    packaged = os.path.join(os.path.expanduser("~"), ".platformio", "packages", "tool-esptool", "esptool")
    return packaged if os.path.exists(packaged) else "esptool"


def flash_bin(port, path, offset=APP_SLOT_OFFSET, runner=None, esptool=None):
    """Writes one application image (a builder firmware.bin) to the app slot over USB. otadata is erased
    first so the bootloader starts ota_0, where the image lands, instead of whichever OTA slot was active."""
    run = runner or (lambda command: subprocess.run(command).returncode)
    base = [esptool or esptool_binary(), "--chip", "esp32s3", "--port", port, "--baud", "460800"]
    print("flashing %s onto %s at %s" % (path, port, offset))
    if run(base + ["erase_region", OTADATA_OFFSET, OTADATA_SIZE]) != 0:
        return False
    return run(base + ["write_flash", offset, path]) == 0


class BackendClient:
    """The one backend call the OTA step makes: POST /api/builds/<jobId>/deploy {deviceId}, over the LAN."""

    def __init__(self, url, key=None, timeout_s=30.0):
        self.url = str(url).rstrip("/")
        self.key = key
        self.timeout_s = timeout_s

    def deploy(self, job_id, device_id):
        body = json.dumps({"deviceId": device_id, "via": "lan"}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.key:
            headers["X-Atech-Key"] = self.key
        request = urllib.request.Request("%s/api/builds/%s/deploy" % (self.url, job_id), data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_s) as response:
                return json.loads(response.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as error:
            text = error.read().decode("utf-8", errors="replace")
            try:
                return json.loads(text)
            except ValueError:
                return {"error": "HTTP %d: %s" % (error.code, text[:200])}


# ---- entry point --------------------------------------------------------------------------------------------

def main(argv=None, port_finder=find_ports, board_factory=None, flasher=None, backend_client_factory=None, boot_wait_s=3.0):
    parser = argparse.ArgumentParser(description="Drive two Atech boards through the BOARD_SYNC.md section 7 checks.")
    parser.add_argument("--ports", default="", help="two serial ports, comma separated (default: the first two found)")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--flash", action="store_true", help="upload the firmware to both boards first")
    parser.add_argument("--demo", type=int, choices=(1, 2), default=1)
    parser.add_argument("--env", default="base")
    parser.add_argument("--report-dir", default=os.path.join("reports", "hardware"))
    parser.add_argument("--skip-reboot", action="store_true", help="never reset board B")
    parser.add_argument("--force-reboot", action="store_true", help="reset board B even on a native USB (usbmodem) port")
    parser.add_argument("--settle", type=float, default=DEFAULT_OPTIONS["settle_s"], help="seconds to wait after the toggle burst")
    parser.add_argument("--list", action="store_true", help="print the serial ports that look like boards and exit")
    parser.add_argument("--profile", choices=("offline", "wifi", "any"), default="any",
                        help="offline: both boards must report wifi false; wifi: both true; any: record only")
    parser.add_argument("--link", choices=("espnow", "wifi", "ble", "any"), default="any",
                        help="the link both boards must report in `sync status` (link.kind: the image's transport); any records it")
    parser.add_argument("--flash-bin", default="", help="two application images, A then B, comma separated: written to the app slot at %s over USB first" % APP_SLOT_OFFSET)
    parser.add_argument("--ota-build", default="", help="a ready build id: adds the ota-coexistence step (the backend deploys it to A while paired)")
    parser.add_argument("--backend", default="", help="the builder backend for --ota-build, e.g. http://localhost:3000")
    parser.add_argument("--backend-key", default="", help="the backend's dashboard key, when it has one")
    parser.add_argument("--device-a", default="", help="board A's id for --ota-build (default: what A reports)")
    parser.add_argument("--run-label", default="", help="the acceptance run this report records (HARDWARE_ACCEPTANCE.md: stock, generated, offline, ota, bench, wifi-lan)")
    parser.add_argument("--bench", action="store_true", help="add the benchmark steps: delivery rate, latency distribution, memory, reconnection")
    parser.add_argument("--bench-sets", type=int, default=DEFAULT_OPTIONS["bench_sets"], help="bench-delivery: how many sets")
    parser.add_argument("--bench-pings", type=int, default=DEFAULT_OPTIONS["bench_pings"], help="bench-latency: how many round trips")
    parser.add_argument("--bench-resets", type=int, default=DEFAULT_OPTIONS["bench_resets"], help="bench-reconnect: how many resets of B")
    args = parser.parse_args(argv)
    if args.ota_build and not args.backend:
        print("--ota-build needs --backend <url>")
        return 1
    images = [p.strip() for p in args.flash_bin.split(",") if p.strip()] if args.flash_bin else []
    if args.flash_bin and len(images) != 2:
        print("--flash-bin needs two images, A then B, comma separated")
        return 1

    ports = [p.strip() for p in args.ports.split(",") if p.strip()] if args.ports else order_ports(port_finder())
    if args.list:
        for port in ports:
            print(port)
        if not ports:
            print("no board-like serial port found (looked for %s)" % ", ".join(PORT_GLOBS))
        return 0
    if len(ports) < 2:
        report = {"kind": "hardware", "skipped": True, "startedAt": utc_now().isoformat(), "ports": ports, "run": args.run_label or None,
                  "reason": "fewer than two boards attached (found %d); this run needs two boards on USB" % len(ports)}
        run_dir = write_report(report, args.report_dir)
        print("hardware run skipped: %s (report in %s)" % (report["reason"], run_dir))
        return 2
    port_a, port_b = ports[0], ports[1]
    flashed = {}
    if images:
        do_flash = flasher or flash_bin
        for port, image, name in zip((port_a, port_b), images, ("A", "B")):
            if not do_flash(port, image, APP_SLOT_OFFSET):
                print("flashing %s onto %s failed" % (image, port))
                return 1
            flashed[name] = image
        time.sleep(boot_wait_s)   # both boards boot
    if args.flash:
        for port in (port_a, port_b):
            if not flash(port, args.demo, args.env):
                print("flashing %s failed" % port)
                return 1
        time.sleep(boot_wait_s)   # both boards boot
    notes = []
    skip_reboot = args.skip_reboot
    if not skip_reboot and not args.force_reboot and (is_native_usb(port_a) or is_native_usb(port_b)):
        skip_reboot = True
        notes.append("reboot-B skipped: a native USB port (usbmodem/ttyACM) does not reset the chip from DTR/RTS and "
                     "re-enumerates across a reboot; use the UART-bridge ports or pass --force-reboot")
    factory = board_factory or SerialBoard
    boards = (factory("A", port_a, args.baud), factory("B", port_b, args.baud))
    client = (backend_client_factory or BackendClient)(args.backend, args.backend_key or None) if args.ota_build else None
    try:
        if factory is SerialBoard:
            time.sleep(1.0)   # let the consoles settle
        report = run_steps(boards[0], boards[1], options={"skip_reboot": skip_reboot, "settle_s": args.settle, "profile": args.profile, "link": args.link,
                                                          "ota_job": args.ota_build or None, "backend_client": client, "device_a": args.device_a or None,
                                                          "bench": args.bench, "bench_sets": args.bench_sets, "bench_pings": args.bench_pings, "bench_resets": args.bench_resets})
    finally:
        for board in boards:
            board.close()
    report["ports"] = {"A": port_a, "B": port_b}
    report["flashed"] = flashed
    report["run"] = args.run_label or None
    report["notes"] = notes
    run_dir = write_report(report, args.report_dir, boards=boards)
    print(render_markdown(report))
    print("report in %s" % run_dir)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
