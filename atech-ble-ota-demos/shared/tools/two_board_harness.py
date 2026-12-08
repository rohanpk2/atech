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
import os
import re
import subprocess
import sys
import threading
import time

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
    "skip_reboot": False,
}


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)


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
    if ids["A"] == ids["B"]:
        raise StepFailed("both ports answer as the same board %s (a DevKitC has a UART-bridge and a native USB port; "
                         "pass --ports with one port per board)" % ids["A"])
    ctx["boards"] = ids
    return "A %s, B %s, both with ESP-NOW ready" % (ids["A"], ids["B"])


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


def step_set_from_a(a, b, ctx, opt):
    started = time.monotonic()
    a.write_line("sync set demo.power true")
    match, _ = b.expect(r"demo\.power = true \(from the other board", opt["latency_timeout_s"])
    if not match:
        raise StepFailed("B did not log 'demo.power = true (from the other board' within %.1f s" % opt["latency_timeout_s"])
    ctx["latencyMs"] = int((time.monotonic() - started) * 1000)
    return "B saw the change after %d ms" % ctx["latencyMs"]


def step_toggle_from_b(a, b, ctx, opt):
    b.write_line("sync toggle demo.power")
    match, _ = a.expect(r"demo\.power = false \(from the other board", opt["latency_timeout_s"])
    if not match:
        raise StepFailed("A did not log 'demo.power = false (from the other board' within %.1f s" % opt["latency_timeout_s"])
    return "A saw the toggle"


def value_of(board, key, opt):
    board.write_line("sync get %s" % key)
    match, _ = board.expect(r"\[sync\] %s = (\S+) \(" % re.escape(key), opt["status_timeout_s"])
    if not match:
        raise StepFailed("%s did not answer `sync get %s`" % (board.name, key))
    return match.group(1)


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
    ("unpair-both", step_unpair_both),
    ("code-on-A", step_code_on_a),
    ("pair-on-B", step_pair_on_b),
    ("status-paired", step_status_paired),
    ("set-from-A", step_set_from_a),
    ("toggle-from-B", step_toggle_from_b),
    ("rapid-10-toggles", step_rapid_toggles),
    ("counters-clean", step_counters_clean),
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
    for note in report.get("notes", []):
        lines += ["Note: %s" % note, ""]
    lines += ["Started %s, finished %s." % (report.get("startedAt"), report.get("finishedAt")),
              "Boards: A `%s`, B `%s`." % (report["boards"].get("A"), report["boards"].get("B")),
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


# ---- entry point --------------------------------------------------------------------------------------------

def main(argv=None, port_finder=find_ports, board_factory=None):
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
    args = parser.parse_args(argv)

    ports = [p.strip() for p in args.ports.split(",") if p.strip()] if args.ports else order_ports(port_finder())
    if args.list:
        for port in ports:
            print(port)
        if not ports:
            print("no board-like serial port found (looked for %s)" % ", ".join(PORT_GLOBS))
        return 0
    if len(ports) < 2:
        report = {"kind": "hardware", "skipped": True, "startedAt": utc_now().isoformat(), "ports": ports,
                  "reason": "fewer than two boards attached (found %d); this run needs two boards on USB" % len(ports)}
        run_dir = write_report(report, args.report_dir)
        print("hardware run skipped: %s (report in %s)" % (report["reason"], run_dir))
        return 2
    port_a, port_b = ports[0], ports[1]
    if args.flash:
        for port in (port_a, port_b):
            if not flash(port, args.demo, args.env):
                print("flashing %s failed" % port)
                return 1
        time.sleep(3.0)   # both boards boot
    notes = []
    skip_reboot = args.skip_reboot
    if not skip_reboot and not args.force_reboot and (is_native_usb(port_a) or is_native_usb(port_b)):
        skip_reboot = True
        notes.append("reboot-B skipped: a native USB port (usbmodem/ttyACM) does not reset the chip from DTR/RTS and "
                     "re-enumerates across a reboot; use the UART-bridge ports or pass --force-reboot")
    factory = board_factory or SerialBoard
    boards = (factory("A", port_a, args.baud), factory("B", port_b, args.baud))
    try:
        if factory is SerialBoard:
            time.sleep(1.0)   # let the consoles settle
        report = run_steps(boards[0], boards[1], options={"skip_reboot": skip_reboot, "settle_s": args.settle})
    finally:
        for board in boards:
            board.close()
    report["ports"] = {"A": port_a, "B": port_b}
    report["notes"] = notes
    run_dir = write_report(report, args.report_dir, boards=boards)
    print(render_markdown(report))
    print("report in %s" % run_dir)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
