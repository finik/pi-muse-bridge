#!/usr/bin/env python3
"""Unit checks for muse/ble-helper-linux.py that need no Bluetooth hardware.

Stubs dbus/gi before loading the helper, then checks the ExchangeMTU parser,
the JSON-lines notify/write plumbing, and adapter power restoration. Run by
test/run.mjs; also runnable directly: python3 test/ble-helper-linux-test.py
"""

import base64
import importlib.util
import io
import json
import os
import sys
import tempfile
import types
from contextlib import redirect_stdout


def stub_modules():
    dbus = types.ModuleType("dbus")
    service = types.ModuleType("dbus.service")
    exceptions = types.ModuleType("dbus.exceptions")
    mainloop = types.ModuleType("dbus.mainloop")
    mainloop_glib = types.ModuleType("dbus.mainloop.glib")

    class DBusException(Exception):
        def get_dbus_name(self):
            return ""

    class Object(object):
        def __init__(self, bus=None, path=None):
            self._bus = bus
            self._path = path

    def decorator_factory(*args, **kwargs):
        def decorate(fn):
            return fn
        return decorate

    service.Object = Object
    service.method = decorator_factory
    service.signal = decorator_factory
    exceptions.DBusException = DBusException
    mainloop_glib.DBusGMainLoop = lambda set_as_default=True: None
    mainloop.glib = mainloop_glib
    dbus.service = service
    dbus.exceptions = exceptions
    dbus.mainloop = mainloop
    dbus.SystemBus = object
    dbus.Interface = object
    dbus.String = str
    dbus.Boolean = bool
    dbus.Byte = int
    dbus.UInt16 = int
    dbus.Array = list
    dbus.Dictionary = dict
    dbus.ObjectPath = str

    gi = types.ModuleType("gi")
    repository = types.ModuleType("gi.repository")
    glib = types.ModuleType("gi.repository.GLib")
    glib.PRIORITY_DEFAULT = 0
    glib.IO_IN = 1
    glib.IO_HUP = 16
    glib.IO_ERR = 8
    glib.idle_add = lambda fn, *a: fn(*a)
    glib.timeout_add = lambda ms, fn, *a: None
    glib.io_add_watch = lambda *a: None
    glib.unix_signal_add = lambda *a: None

    class MainLoop(object):
        def run(self):
            pass

        def quit(self):
            pass

    glib.MainLoop = MainLoop
    repository.GLib = glib
    gi.repository = repository

    sys.modules.update({
        "dbus": dbus,
        "dbus.service": service,
        "dbus.exceptions": exceptions,
        "dbus.mainloop": mainloop,
        "dbus.mainloop.glib": mainloop_glib,
        "gi": gi,
        "gi.repository": repository,
    })


def load_helper():
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "..", "muse", "ble-helper-linux.py")
    spec = importlib.util.spec_from_file_location("ble_helper_linux", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check(label, ok, detail=""):
    print("   %s %s%s" % ("PASS" if ok else "FAIL", label, ("  -> " + detail) if detail else ""))
    return 0 if ok else 1


def main():
    stub_modules()
    helper = load_helper()
    failures = 0

    cases = [
        ("", True),
        ("[General]\nName = x\n", True),
        ("[GATT]\n#ExchangeMTU = 517\n", True),
        ("[GATT]\nExchangeMTU = 517\n", True),
        ("[GATT]\nExchangeMTU = 256\n", False),
        ("[GATT]\nExchangeMTU = 128\n", False),
        ("[General]\nExchangeMTU = 128\n", True),
        ("[GATT]\nExchangeMTU = 517\n[General]\n[GATT]\nExchangeMTU = 256\n", False),
        ("[GATT]\nExchangeMTU = 256\n[General]\n[GATT]\nExchangeMTU = 517\n", True),
    ]
    for text, is_problem in cases:
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write(text)
            path = f.name
        try:
            problem = helper.exchange_mtu_problem(path)
        finally:
            os.unlink(path)
        failures += check(
            "ExchangeMTU %r -> %s" % (text.replace("\n", "|"), "problem" if is_problem else "ok"),
            (problem is not None) == is_problem,
            problem or "",
        )

    missing = os.path.join(tempfile.gettempdir(), "musebridge-no-such-main.conf")
    failures += check("missing main.conf is a problem", helper.exchange_mtu_problem(missing) is not None)

    # Notify plumbing: a JSON-lines notify request reaches the TX characteristic.
    sent = []

    class FakeTx(object):
        notifying = True

        def notify(self, value):
            sent.append(value)

    bridge = helper.BleHelper("MuseGadgetTEST")
    bridge._tx = FakeTx()
    bridge._subscribed = True
    bridge._handle_stdin_line(json.dumps(
        {"op": "notify", "data": base64.b64encode(b"hello").decode("ascii")}).encode("utf-8"))
    failures += check("notify line is forwarded to TX", sent == [b"hello"], repr(sent))

    bridge._handle_stdin_line(b"not json")
    bridge._handle_stdin_line(json.dumps({"op": "notify", "data": "!!!"}).encode("utf-8"))
    failures += check("malformed notify lines are ignored", sent == [b"hello"], repr(sent))

    # Write plumbing: MTU update is emitted before the write itself.
    out = io.StringIO()
    with redirect_stdout(out):
        bridge._handle_write(b"abc", {"mtu": 185, "device": "/org/bluez/hci0/dev_AA"})
    events = [json.loads(line) for line in out.getvalue().splitlines()]
    failures += check(
        "write emits subscribed(mtu) then write",
        events == [
            {"ev": "subscribed", "mtu": 185},
            {"ev": "write", "data": base64.b64encode(b"abc").decode("ascii")},
        ],
        repr(events),
    )

    # Unsubscribe clears queued notifications and reports once.
    bridge._pending = [b"stale"]
    out = io.StringIO()
    with redirect_stdout(out):
        bridge._set_unsubscribed()
        bridge._set_unsubscribed()
    events = [json.loads(line) for line in out.getvalue().splitlines()]
    failures += check(
        "unsubscribe clears the queue and emits once",
        events == [{"ev": "unsubscribed"}] and bridge._pending == [] and bridge._mtu == helper.ASSUMED_MTU,
        repr(events),
    )

    # Adapter power: only undo a power-on the helper itself performed.
    class FakeAdapter(object):
        def __init__(self, powered):
            self.values = {"Alias": "old-name", "Pairable": True, "Powered": powered}
            self.sets = []

        def Get(self, interface, key):
            return self.values[key]

        def Set(self, interface, key, value):
            self.sets.append((key, value))
            self.values[key] = value

        def UnregisterAdvertisement(self, path):
            pass

        def UnregisterApplication(self, path):
            pass

    class FakeBus(object):
        def get_object(self, service, path):
            return object()

    original_system_bus = helper.dbus.SystemBus
    original_interface = helper.dbus.Interface
    original_le_adapters = helper.le_adapters
    try:
        helper.dbus.SystemBus = lambda: FakeBus()
        helper.le_adapters = lambda bus, again=False: ["/org/bluez/hci0"]
        for initially_powered, user_turns_off, expected in (
            (False, False, False),  # helper turned it on, so helper turns it off
            (True, False, True),    # it was already on, so leave it on
            (True, True, False),    # user turned it off; never turn it back on
        ):
            adapter = FakeAdapter(initially_powered)
            helper.dbus.Interface = lambda obj, iface, adapter=adapter: adapter
            powered_bridge = helper.BleHelper("MuseGadgetTEST")
            with redirect_stdout(io.StringIO()):
                powered_bridge.open()
            if user_turns_off:
                adapter.values["Powered"] = False
            powered_bridge._teardown()
            if initially_powered:
                ok = adapter.values["Powered"] is expected and ("Powered", False) not in adapter.sets[1:]
            else:
                ok = adapter.values["Powered"] is expected and adapter.sets[-1] == ("Powered", False)
            failures += check(
                "adapter power restored only after helper power-on (initial=%s, user_off=%s)"
                % (initially_powered, user_turns_off),
                ok,
                repr(adapter.sets),
            )
    finally:
        helper.dbus.SystemBus = original_system_bus
        helper.dbus.Interface = original_interface
        helper.le_adapters = original_le_adapters

    print("ble-helper-linux: %s" % ("all checks passed" if not failures else "%d failed" % failures))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
