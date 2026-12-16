#!/usr/bin/env python3
"""Small, bounded JSON transport for Orchestra's GNOME window connector."""

import argparse
import json
import sys

BUS = "org.orchestra.WindowFocus"
OBJECT = "/org/orchestra/WindowFocus"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["list", "focus"])
    parser.add_argument("session", nargs="?")
    parser.add_argument("window_id", nargs="?")
    args = parser.parse_args(argv)
    if args.action == "focus" and (not args.session or not args.window_id):
        parser.error("focus requires a session and window ID")
    try:
        import gi
        from gi.repository import Gio, GLib
        connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        method = "ListWindows" if args.action == "list" else "ActivateWindow"
        params = None if args.action == "list" else GLib.Variant("(ss)", (args.session, args.window_id))
        reply = connection.call_sync(BUS, OBJECT, BUS, method, params,
                                     GLib.VariantType("(s)"), Gio.DBusCallFlags.NONE, 3000, None)
        value = json.loads(reply.unpack()[0])
        if not isinstance(value, dict):
            raise ValueError("Invalid connector response")
        # The extension's list contract is {session,windows}; focus is {ok,error}.
        if args.action == "list":
            value["ok"] = isinstance(value.get("session"), str) and isinstance(value.get("windows"), list) and not value.get("error")
        print(json.dumps(value, ensure_ascii=False))
    except ImportError:
        print(json.dumps({"ok": False, "available": False,
                          "error": "Python Gio bindings are required for desktop window focus."}))
    except Exception as error:
        absent = "ServiceUnknown" in str(error) or "NameHasNoOwner" in str(error)
        print(json.dumps({"ok": False, "available": False, "setup_required": absent,
                          "error": "The GNOME window connector is not active. After first setup, sign out and back in, then refresh."
                          if absent else "Could not contact the desktop window connector. Unlock the desktop and try again."}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
