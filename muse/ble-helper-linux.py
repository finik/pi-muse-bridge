#!/usr/bin/env python3
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
# Adapted from the Muse Gadget SDK's linux/src/musegadget/ble_server.py and
# modified for Muse Bridge: instead of serving the pairing protocol itself,
# this helper relays raw GATT traffic to muse/pairing.ts as JSON lines.
#
#   ble-helper-linux.py <local name>
#   stdout: {"ev":"state","state":"poweredOn"} {"ev":"advertising"}
#           {"ev":"subscribed","mtu":N} {"ev":"unsubscribed"}
#           {"ev":"write","data":"<base64>"} {"ev":"error","message":"..."}
#   stdin:  {"op":"notify","data":"<base64>"}   (EOF stops advertising and exits)
#
# All pairing logic lives in TypeScript (muse/pairing.ts); this only moves bytes.

import base64
import binascii
import fcntl
import json
import os
import re
import signal
import sys
import threading

try:
    import dbus
    import dbus.exceptions
    import dbus.mainloop.glib
    import dbus.service
    from gi.repository import GLib
except ImportError as exc:
    sys.stdout.write(json.dumps({
        "ev": "error",
        "message": "missing Python Bluetooth dependencies (%s); install them with "
                   "`sudo apt install bluez python3-dbus python3-gi`, then run /login again" % exc,
    }) + "\n")
    sys.stdout.flush()
    raise SystemExit(1)


BLUEZ_SERVICE = "org.bluez"
DBUS_OM_IFACE = "org.freedesktop.DBus.ObjectManager"
DBUS_PROP_IFACE = "org.freedesktop.DBus.Properties"
GATT_MANAGER_IFACE = "org.bluez.GattManager1"
GATT_SERVICE_IFACE = "org.bluez.GattService1"
GATT_CHRC_IFACE = "org.bluez.GattCharacteristic1"
LE_ADV_MANAGER_IFACE = "org.bluez.LEAdvertisingManager1"
LE_ADV_IFACE = "org.bluez.LEAdvertisement1"
ADAPTER_IFACE = "org.bluez.Adapter1"
DEVICE_IFACE = "org.bluez.Device1"

SERVICE_UUID = "7fdd3d1c-38ea-46cf-8b46-314ecf5f240c"
RX_UUID = "4d593029-28a2-4a6e-a1f0-3c2d5e8f9b01"
TX_UUID = "d75dc4ca-7b2b-4e9c-8f0a-1d2e3f4a5b6c"

# Manufacturer data the apps read as the device's paired flag. 0xFFFF is the
# unassigned company id; the value is informational, not authenticated.
PAIRED_FLAG_COMPANY_ID = 0xFFFF

APP_PATH = "/org/pi_muse_bridge/app0"
ADV_PATH = "/org/pi_muse_bridge/advertisement0"

# Until BlueZ reports the negotiated MTU, assume one large enough for full
# 160-byte packets; phones running the Muse app negotiate at least that.
ASSUMED_MTU = 163
CHUNK_STAGGER_MS = 50

SYSFS_CLASS = "/sys/class"
BLUEZ_CONF = "/etc/bluetooth/main.conf"

_emit_lock = threading.Lock()


def emit(obj):
    line = json.dumps(obj, separators=(",", ":")) + "\n"
    with _emit_lock:
        sys.stdout.write(line)
        sys.stdout.flush()


def emit_error(message):
    emit({"ev": "error", "message": message})


class BluetoothUnavailable(Exception):
    pass


def bluetooth_block(adapter=None):
    """What to do about an rfkill block on ``adapter``, or on any Bluetooth radio, or None."""
    if adapter:
        base = os.path.join(SYSFS_CLASS, "bluetooth", adapter.rsplit("/", 1)[-1])
        try:
            entries = [os.path.join(base, name) for name in os.listdir(base) if name.startswith("rfkill")]
        except OSError:
            entries = []
    else:
        base = os.path.join(SYSFS_CLASS, "rfkill")
        try:
            entries = [os.path.join(base, name) for name in os.listdir(base)]
        except OSError:
            entries = []

    blocks = set()
    for entry in entries:
        try:
            with open(os.path.join(entry, "type")) as f:
                if f.read().strip() != "bluetooth":
                    continue
            for kind in ("hard", "soft"):
                with open(os.path.join(entry, kind)) as f:
                    if f.read().strip() == "1":
                        blocks.add(kind)
        except OSError:
            continue
    if "hard" in blocks:
        return "Bluetooth is turned off by a hardware switch (rfkill hard block): turn the switch on and run /login again."
    if blocks:
        return "Bluetooth is turned off (rfkill soft block): run `rfkill unblock bluetooth` and run /login again."
    return None


def exchange_mtu_problem(path=BLUEZ_CONF):
    """Why BlueZ's ExchangeMTU would break pairing, or None when it is safe.

    The Muse Android app writes (negotiated MTU - 3)-byte packets and Android
    rejects writes over 512 bytes, so the negotiated MTU must be capped at
    256, as the ESP32 firmware and the Gadget SDK's Linux installer do. BlueZ
    reads main.conf with GKeyFile, which merges repeated groups: the last
    ExchangeMTU in any [GATT] group is the one that counts.
    """
    try:
        with open(path) as f:
            lines = f.readlines()
    except FileNotFoundError:
        lines = []
    except OSError as exc:
        return "could not read %s (%s); BlueZ needs [GATT] ExchangeMTU = 256 there for Muse pairing" % (path, exc)
    in_gatt = False
    value = None
    for raw in lines:
        stripped = raw.strip()
        if stripped.startswith("["):
            in_gatt = stripped == "[GATT]"
        elif in_gatt:
            match = re.fullmatch(r"\s*ExchangeMTU\s*=\s*(\d+)\s*", raw)
            if match:
                value = int(match.group(1))
    if value is not None and value <= 256:
        return None
    return ("BlueZ's GATT ExchangeMTU is %s; Muse pairing needs it capped at 256 or the phone's "
            "Bluetooth writes fail partway through pairing. Add `ExchangeMTU = 256` under `[GATT]` in "
            "%s, restart Bluetooth (`sudo systemctl restart bluetooth`), then run /login again."
            % ("unset (BlueZ's default is too large)" if value is None else str(value), path))


def access_denied_message():
    return ("BlueZ denied access to Bluetooth. Add yourself to the bluetooth group: "
            "`sudo usermod -aG bluetooth $USER`, log out and in, then run /login again. "
            "Do not run the helper as root.")


def dbus_error_message(exc):
    name = exc.get_dbus_name() if hasattr(exc, "get_dbus_name") else ""
    if name == "org.freedesktop.DBus.Error.AccessDenied":
        return access_denied_message()
    if name in ("org.freedesktop.DBus.Error.ServiceUnknown",
                "org.freedesktop.DBus.Error.NameHasNoOwner"):
        return ("the BlueZ service (bluetoothd) is not running; install and start it with "
                "`sudo apt install bluez python3-dbus python3-gi` and `sudo systemctl enable --now bluetooth`, "
                "then run /login again")
    return str(exc)


# What BlueZ answers for an adapter removed since it was listed: its path, or its Adapter1, is gone.
_ADAPTER_GONE = ("org.freedesktop.DBus.Error.UnknownObject", "org.freedesktop.DBus.Error.UnknownMethod",
                 "org.freedesktop.DBus.Error.InvalidArgs")


def le_adapters(bus, again=False):
    """BlueZ's adapters, in its order, that can serve setup.

    Adapters with both managers and a free advertising slot come first. When
    none can serve setup yet, the rest follow (one just attached may not have
    published its managers yet), with those known to be full last. ``again``
    (a second look, after those failed) never returns one known to be full.
    """
    try:
        objects = bus.get_object(BLUEZ_SERVICE, "/").GetManagedObjects(dbus_interface=DBUS_OM_IFACE)
    except dbus.exceptions.DBusException as exc:
        raise BluetoothUnavailable(dbus_error_message(exc))
    usable, unknown, full = [], [], []
    for path, ifaces in objects.items():
        if ADAPTER_IFACE not in ifaces:
            continue
        if not (GATT_MANAGER_IFACE in ifaces and LE_ADV_MANAGER_IFACE in ifaces):
            unknown.append(str(path))
            continue
        slots = ifaces[LE_ADV_MANAGER_IFACE].get("SupportedInstances")
        if slots is not None and int(slots) <= 0:
            full.append(str(path))
        else:
            usable.append(str(path))
    if again:
        return usable + unknown
    return usable or unknown + full


class Advertisement(dbus.service.Object):
    def __init__(self, bus, local_name, on_release):
        self._local_name = local_name
        self._on_release = on_release
        super(Advertisement, self).__init__(bus, ADV_PATH)

    def properties(self):
        return {
            "Type": dbus.String("peripheral"),
            "LocalName": dbus.String(self._local_name),
            "ServiceUUIDs": dbus.Array([SERVICE_UUID], signature="s"),
            "ManufacturerData": dbus.Dictionary(
                {dbus.UInt16(PAIRED_FLAG_COMPANY_ID): dbus.Array([dbus.Byte(0)], signature="y")},
                signature="qv",
            ),
            "Includes": dbus.Array([], signature="s"),
        }

    @dbus.service.method(DBUS_PROP_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return self.properties() if interface == LE_ADV_IFACE else {}

    @dbus.service.method(LE_ADV_IFACE, in_signature="", out_signature="")
    def Release(self):
        self._on_release()


class Application(dbus.service.Object):
    def __init__(self, bus):
        self.services = []
        super(Application, self).__init__(bus, APP_PATH)

    @dbus.service.method(DBUS_OM_IFACE, out_signature="a{oa{sa{sv}}}")
    def GetManagedObjects(self):
        objects = {}
        for service in self.services:
            objects[service.path] = service.properties()
            for chrc in service.characteristics:
                objects[chrc.path] = chrc.properties()
        return objects


class Service(dbus.service.Object):
    def __init__(self, bus, index, uuid):
        self.path = dbus.ObjectPath("%s/service%d" % (APP_PATH, index))
        self.uuid = uuid
        self.characteristics = []
        super(Service, self).__init__(bus, self.path)

    def properties(self):
        return {
            GATT_SERVICE_IFACE: {
                "UUID": self.uuid,
                "Primary": True,
                "Characteristics": dbus.Array([c.path for c in self.characteristics], signature="o"),
            }
        }

    @dbus.service.method(DBUS_PROP_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return self.properties().get(interface, {})


class Characteristic(dbus.service.Object):
    def __init__(self, bus, service, index, uuid, flags, on_write=None, on_notify_change=None):
        self.path = dbus.ObjectPath("%s/char%d" % (service.path, index))
        self._service_path = service.path
        self._uuid = uuid
        self._flags = flags
        self._on_write = on_write
        self._on_notify_change = on_notify_change
        self.notifying = False
        self._value = []
        super(Characteristic, self).__init__(bus, self.path)

    def properties(self):
        return {
            GATT_CHRC_IFACE: {
                "Service": self._service_path,
                "UUID": self._uuid,
                "Flags": dbus.Array(self._flags, signature="s"),
                "Descriptors": dbus.Array([], signature="o"),
            }
        }

    @dbus.service.method(DBUS_PROP_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return self.properties().get(interface, {})

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="a{sv}", out_signature="ay")
    def ReadValue(self, options):
        offset = int(options.get("offset", 0)) if options else 0
        if offset < 0:
            offset = 0
        return dbus.Array(self._value[offset:], signature="y")

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="aya{sv}", out_signature="")
    def WriteValue(self, value, options):
        if self._on_write:
            self._on_write(bytes(bytearray(value)), dict(options))

    @dbus.service.method(GATT_CHRC_IFACE)
    def StartNotify(self):
        self.notifying = True
        if self._on_notify_change:
            self._on_notify_change(True)

    @dbus.service.method(GATT_CHRC_IFACE)
    def StopNotify(self):
        self.notifying = False
        if self._on_notify_change:
            self._on_notify_change(False)

    def notify(self, value):
        self._value = [dbus.Byte(b) for b in bytearray(value)]
        if self.notifying:
            self.PropertiesChanged(GATT_CHRC_IFACE, {"Value": dbus.Array(self._value, signature="y")}, [])

    @dbus.service.signal(DBUS_PROP_IFACE, signature="sa{sv}as")
    def PropertiesChanged(self, interface, changed, invalidated):
        pass


class BleHelper(object):
    """Owns one BlueZ adapter while pairing is open and relays GATT traffic as JSON lines."""

    def __init__(self, local_name):
        self._local_name = local_name
        self._mtu = ASSUMED_MTU
        self._device_path = None
        self._subscribed = False
        self._pending = []
        self._flush_scheduled = False
        self._stdin_buffer = b""
        self._stopping = False
        self._registered = set()
        self._loop = None
        self._bus = None
        self._adapter_path = ""
        self._saved_adapter = {}
        self._powered_by_helper = False
        self._tx = None
        self._objects = ()

    # -- lifecycle -----------------------------------------------------------

    def open(self):
        """Turn an adapter on, or raise BluetoothUnavailable saying why none will."""
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        try:
            bus = dbus.SystemBus()
        except dbus.exceptions.DBusException as exc:
            raise BluetoothUnavailable(dbus_error_message(exc))
        self._bus = bus
        adapters = le_adapters(bus)
        if not adapters:
            raise BluetoothUnavailable(bluetooth_block() or "No Bluetooth adapter found; pairing needs Bluetooth LE.")
        failed, blocks, tried = [], [], set(adapters)
        for path in self._then_new(adapters, tried):
            adapter = dbus.Interface(bus.get_object(BLUEZ_SERVICE, path), DBUS_PROP_IFACE)
            try:
                saved = dict((k, adapter.Get(ADAPTER_IFACE, k)) for k in ("Alias", "Pairable"))
                was_powered = bool(adapter.Get(ADAPTER_IFACE, "Powered"))
                adapter.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(True))
            except dbus.exceptions.DBusException as exc:
                if exc.get_dbus_name() in _ADAPTER_GONE:
                    continue
                if exc.get_dbus_name() not in ("org.bluez.Error.Failed", "org.bluez.Error.Blocked",
                                               "org.bluez.Error.Busy"):
                    raise BluetoothUnavailable(dbus_error_message(exc))
                failed.append(path)
                blocks.append(bluetooth_block(path))
                continue
            self._adapter_path, self._saved_adapter = path, saved
            self._powered_by_helper = not was_powered
            emit({"ev": "state", "state": "poweredOn"})
            return
        message = None
        for block in blocks:
            if block:
                message = block
                break
        raise BluetoothUnavailable(message or "Bluetooth didn't turn on: check `rfkill list` and "
                                              "`bluetoothctl show`, then run /login again.")

    def _then_new(self, adapters, tried):
        for path in adapters:
            yield path
        again = [path for path in le_adapters(self._bus, again=True) if path not in tried]
        tried.update(again)
        for path in again:
            yield path

    def run(self):
        """Start advertising and serve until stdin EOF, SIGTERM or a fatal BlueZ error. Blocks."""
        try:
            self._run()
        finally:
            # Also covers failures before the main loop starts, after the
            # adapter's Alias/Pairable may already have been changed.
            self._teardown()

    def _run(self):
        bus = self._bus
        adapter_obj = bus.get_object(BLUEZ_SERVICE, self._adapter_path)
        adapter = dbus.Interface(adapter_obj, DBUS_PROP_IFACE)
        try:
            # The phone reads the GAP name as well as the advertised one.
            adapter.Set(ADAPTER_IFACE, "Alias", dbus.String(self._local_name))
            adapter.Set(ADAPTER_IFACE, "Pairable", dbus.Boolean(False))
        except dbus.exceptions.DBusException as exc:
            raise BluetoothUnavailable(dbus_error_message(exc))

        app = Application(bus)
        service = Service(bus, 0, SERVICE_UUID)
        service.characteristics.append(Characteristic(
            bus, service, 0, RX_UUID, ["write", "write-without-response"], on_write=self._handle_write,
        ))
        self._tx = Characteristic(
            bus, service, 1, TX_UUID, ["read", "notify"], on_notify_change=self._handle_notify_change,
        )
        service.characteristics.append(self._tx)
        app.services.append(service)
        self._objects = (app, service, self._tx, Advertisement(bus, self._local_name, self._handle_release))

        bus.add_signal_receiver(
            self._handle_device_change,
            dbus_interface=DBUS_PROP_IFACE,
            signal_name="PropertiesChanged",
            arg0=DEVICE_IFACE,
            path_keyword="path",
        )
        bus.add_signal_receiver(
            self._handle_adapter_change,
            dbus_interface=DBUS_PROP_IFACE,
            signal_name="PropertiesChanged",
            arg0=ADAPTER_IFACE,
            path=self._adapter_path,
        )

        self._loop = GLib.MainLoop()
        for signum in (signal.SIGTERM, signal.SIGINT):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signum, self._stop)
        self._watch_stdin()

        try:
            dbus.Interface(adapter_obj, GATT_MANAGER_IFACE).RegisterApplication(
                APP_PATH, {},
                reply_handler=lambda: self._registered_ok("gatt"),
                error_handler=lambda e: self._fatal("GATT registration failed", e),
            )
            dbus.Interface(adapter_obj, LE_ADV_MANAGER_IFACE).RegisterAdvertisement(
                ADV_PATH, {},
                reply_handler=lambda: self._registered_ok("advertisement"),
                error_handler=lambda e: self._fatal("advertising failed", e),
            )
        except dbus.exceptions.DBusException as exc:
            raise BluetoothUnavailable(dbus_error_message(exc))

        try:
            self._loop.run()
        finally:
            self._teardown()

    def _stop(self):
        if self._loop is not None:
            self._loop.quit()
        return False

    def _registered_ok(self, what):
        self._registered.add(what)
        if self._registered == set(["gatt", "advertisement"]) and not self._stopping:
            emit({"ev": "advertising"})

    def _fatal(self, what, err):
        if not self._stopping:
            emit_error("%s: %s" % (what, dbus_error_message(err)))
        self._stop()

    def _handle_release(self):
        if not self._stopping:
            emit_error("BlueZ released the Bluetooth advertisement; run /login again.")
            self._stop()

    def _teardown(self):
        self._stopping = True
        if self._bus is None or not self._adapter_path:
            return
        adapter_obj = self._bus.get_object(BLUEZ_SERVICE, self._adapter_path)
        for iface, method, path in (
            (LE_ADV_MANAGER_IFACE, "UnregisterAdvertisement", ADV_PATH),
            (GATT_MANAGER_IFACE, "UnregisterApplication", APP_PATH),
        ):
            try:
                getattr(dbus.Interface(adapter_obj, iface), method)(path)
            except dbus.exceptions.DBusException:
                pass
        adapter = dbus.Interface(adapter_obj, DBUS_PROP_IFACE)
        for key, value in self._saved_adapter.items():
            try:
                adapter.Set(ADAPTER_IFACE, key, value)
            except dbus.exceptions.DBusException:
                pass
        if self._powered_by_helper:
            # Only undo our own power-on; never power an adapter back on after the user turned it off.
            try:
                adapter.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(False))
                self._powered_by_helper = False
            except dbus.exceptions.DBusException:
                pass

    # -- stdin: notify requests ------------------------------------------------

    def _watch_stdin(self):
        fd = sys.stdin.fileno()
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        GLib.io_add_watch(fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._handle_stdin)

    def _handle_stdin(self, fd, condition):
        try:
            chunk = os.read(fd, 65536)
        except BlockingIOError:
            return True
        except OSError:
            chunk = b""
        if chunk:
            self._stdin_buffer += chunk
            while b"\n" in self._stdin_buffer:
                line, self._stdin_buffer = self._stdin_buffer.split(b"\n", 1)
                self._handle_stdin_line(line)
            return True
        if condition & (GLib.IO_HUP | GLib.IO_ERR) or not chunk:
            self._stop()
            return False
        return True

    def _handle_stdin_line(self, line):
        if not line.strip():
            return
        try:
            obj = json.loads(line.decode("utf-8"))
            if obj.get("op") != "notify":
                return
            data = base64.b64decode(obj.get("data", ""), validate=True)
        except (ValueError, TypeError, AttributeError, binascii.Error):
            return
        self._pending.append(data)
        self._schedule_flush()

    def _schedule_flush(self):
        if self._flush_scheduled or not self._subscribed:
            return
        self._flush_scheduled = True
        GLib.idle_add(self._flush_one)

    def _flush_one(self):
        self._flush_scheduled = False
        if not self._subscribed or not self._pending or self._tx is None:
            return False
        self._tx.notify(self._pending.pop(0))
        if self._pending:
            self._flush_scheduled = True
            GLib.timeout_add(CHUNK_STAGGER_MS, self._flush_one)
        return False

    # -- BlueZ events -----------------------------------------------------------

    def _handle_notify_change(self, subscribed):
        if subscribed:
            self._subscribed = True
            emit({"ev": "subscribed", "mtu": self._mtu})
            self._schedule_flush()
        else:
            self._set_unsubscribed()

    def _set_unsubscribed(self):
        if self._tx is not None:
            self._tx.notifying = False
        was_subscribed = self._subscribed
        self._subscribed = False
        self._pending = []
        self._mtu = ASSUMED_MTU
        self._device_path = None
        if was_subscribed:
            emit({"ev": "unsubscribed"})

    def _handle_write(self, value, options):
        if "device" in options:
            self._device_path = str(options["device"])
        if "mtu" in options:
            mtu = int(options["mtu"])
            if mtu != self._mtu:
                self._mtu = mtu
                if self._subscribed:
                    # Let TypeScript resize its chunks before it answers this write.
                    emit({"ev": "subscribed", "mtu": self._mtu})
        emit({"ev": "write", "data": base64.b64encode(value).decode("ascii")})

    def _handle_device_change(self, interface, changed, invalidated, path=None):
        if "Connected" not in changed or changed["Connected"]:
            return
        if self._device_path in (None, path):
            self._set_unsubscribed()

    def _handle_adapter_change(self, interface, changed, invalidated):
        if "Powered" in changed and not changed["Powered"] and not self._stopping:
            emit({"ev": "state", "state": "poweredOff"})
            self._stop()


def check():
    """Preflight for pairing.ts: dependencies imported above; BlueZ and an adapter must be reachable."""
    problem = exchange_mtu_problem()
    if problem:
        raise BluetoothUnavailable(problem)
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    try:
        bus = dbus.SystemBus()
    except dbus.exceptions.DBusException as exc:
        raise BluetoothUnavailable(dbus_error_message(exc))
    if not le_adapters(bus):
        raise BluetoothUnavailable(bluetooth_block() or "No Bluetooth adapter found; pairing needs Bluetooth LE.")


def main(argv):
    if len(argv) != 2:
        sys.stderr.write("usage: ble-helper-linux.py <local name>\n")
        return 2
    if argv[1] == "--check":
        try:
            check()
        except BluetoothUnavailable as exc:
            emit_error(str(exc))
            return 1
        return 0
    helper = BleHelper(argv[1])
    try:
        try:
            helper.open()
            helper.run()
        except BluetoothUnavailable as exc:
            emit_error(str(exc))
            return 1
    finally:
        helper._teardown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
