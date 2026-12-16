#!/usr/bin/env python3
"""Orchestra Lite's Linux status item and isolated WebKit task popover.

Uses the GTK/WebKit libraries already supplied by Ubuntu; no Electron runtime,
AppIndicator typelib, shell commands, or GNOME extension modifications needed.
The web bridge intentionally supports only three fixed native operations.
"""

import argparse
import json
import math
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time


DEFAULT_PORT = 47825
SNI_INTERFACE = "org.kde.StatusNotifierItem"
CONTROL_INTERFACE = "org.orchestra.LiteTray"
WATCHER = "org.kde.StatusNotifierWatcher"
MENU_INTERFACE = "com.canonical.dbusmenu"
ITEM_PATH = "/StatusNotifierItem"
MENU_PATH = "/Menu"
SOURCE_ROOT = Path(__file__).resolve().parent.parent
ORIGINAL_GDK_BACKEND = os.environ.get("GDK_BACKEND")
MENU_ITEMS = {1: "Task overview", 2: "Open Orchestra", 3: "Refresh", 4: "Quit menu bar"}

# The hover card beside the panel. Colours follow electron/tray.css so the card reads as part of it.
HOVER_CARD_WIDTH = 320
HOVER_CARD_MARGIN = 12  # room for the shadow inside the transparent popup window
HOVER_CARD_RADIUS = 10
HOVER_TAIL = 8  # the pointer's length; the card sits this far off the panel so its tip meets the edge
HOVER_TAIL_HALF = 7
# The card's fill, border and shadow are an SVG behind its content (hover_card_svg), so the
# pointer is part of the card's own outline: one fill, one unbroken border.
HOVER_COLORS = {
    False: {"fill": "#f5f4f1", "border": "rgba(0,0,0,0.1)", "shadow": 0.18},
    True: {"fill": "#252421", "border": "rgba(255,255,255,0.1)", "shadow": 0.45},
}
HOVER_CSS = """
window.orchestra-hover { background: transparent; }
.hover-card {
  margin: 12px;
  padding: 10px 12px 11px;
  color: #23221e;
}
.hover-card.dark { color: #ecebe5; }
.hover-card label { font-size: 12.5px; }
.hover-card .heading { font-size: 10.5px; font-weight: 600; color: #7b776f; margin-top: 9px; margin-bottom: 3px; }
.hover-card.dark .heading { color: #a8a49a; }
.hover-card .box { color: #7b776f; }
.hover-card.dark .box { color: #a8a49a; }
.hover-card .heading.running { color: #2d9d78; }
.hover-card .description { font-size: 12px; margin-bottom: 2px; }
.hover-card .usage-value { font-family: monospace; font-size: 12px; font-weight: 600; }
.hover-card .command {
  font-family: monospace;
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.05);
}
.hover-card.dark .command { background: rgba(255, 255, 255, 0.07); }
"""

CONTROL_XML = """<node><interface name="org.orchestra.LiteTray">
  <method name="Show"/>
  <method name="Toggle"/>
  <method name="Hide"/>
  <method name="GetState"><arg type="s" direction="out"/></method>
</interface></node>"""

SNI_XML = """<node><interface name="org.kde.StatusNotifierItem">
  <property name="Category" type="s" access="read"/>
  <property name="Id" type="s" access="read"/>
  <property name="Title" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="WindowId" type="i" access="read"/>
  <property name="IconName" type="s" access="read"/>
  <property name="IconThemePath" type="s" access="read"/>
  <property name="IconPixmap" type="a(iiay)" access="read"/>
  <property name="OverlayIconName" type="s" access="read"/>
  <property name="OverlayIconPixmap" type="a(iiay)" access="read"/>
  <property name="AttentionIconName" type="s" access="read"/>
  <property name="AttentionIconPixmap" type="a(iiay)" access="read"/>
  <property name="AttentionMovieName" type="s" access="read"/>
  <property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
  <property name="ItemIsMenu" type="b" access="read"/>
  <property name="Menu" type="o" access="read"/>
  <method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="XAyatanaSecondaryActivate"><arg type="u" direction="in"/></method>
  <method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
  <method name="ProvideXdgActivationToken"><arg type="s" direction="in"/></method>
  <signal name="NewIcon"/><signal name="NewToolTip"/>
  <signal name="NewStatus"><arg type="s"/></signal>
</interface></node>"""

MENU_XML = """<node><interface name="com.canonical.dbusmenu">
  <property name="Version" type="u" access="read"/>
  <property name="TextDirection" type="s" access="read"/>
  <property name="Status" type="s" access="read"/>
  <property name="IconThemePath" type="as" access="read"/>
  <method name="GetLayout"><arg type="i" direction="in"/><arg type="i" direction="in"/>
    <arg type="as" direction="in"/><arg type="u" direction="out"/><arg type="(ia{sv}av)" direction="out"/></method>
  <method name="GetGroupProperties"><arg type="ai" direction="in"/><arg type="as" direction="in"/>
    <arg type="a(ia{sv})" direction="out"/></method>
  <method name="GetProperty"><arg type="i" direction="in"/><arg type="s" direction="in"/>
    <arg type="v" direction="out"/></method>
  <method name="Event"><arg type="i" direction="in"/><arg type="s" direction="in"/>
    <arg type="v" direction="in"/><arg type="u" direction="in"/></method>
  <method name="EventGroup"><arg type="a(isvu)" direction="in"/><arg type="ai" direction="out"/></method>
  <method name="AboutToShow"><arg type="i" direction="in"/><arg type="b" direction="out"/></method>
  <method name="AboutToShowGroup"><arg type="ai" direction="in"/>
    <arg type="ai" direction="out"/><arg type="ai" direction="out"/></method>
  <signal name="LayoutUpdated"><arg type="u"/><arg type="i"/></signal>
  <signal name="ItemsPropertiesUpdated"><arg type="a(ia{sv})"/><arg type="a(ias)"/></signal>
</interface></node>"""


def validated_port(value):
    text = str(value)
    if not text.isascii() or not text.isdecimal() or not 1 <= int(text) <= 65535:
        raise argparse.ArgumentTypeError("port must be an integer between 1 and 65535")
    return int(text)


def bus_name(port):
    return f"org.orchestra.LiteTray.p{validated_port(port)}"


def page_url(port):
    return f"http://127.0.0.1:{validated_port(port)}/lite-tray/"


def prefer_legacy_tray(environment=None):
    environment = os.environ if environment is None else environment
    # Ubuntu's GNOME SNI host always puts a menu on primary click. Its supported
    # XEmbed path forwards a single click directly, without Shell modifications.
    return (environment.get("ORCH_LITE_TRAY_MODE") != "sni"
            and bool(environment.get("DISPLAY"))
            and "gnome" in environment.get("XDG_CURRENT_DESKTOP", "").lower().split(":"))


def trusted_navigation(uri, port):
    # No alternate host names, ports, redirects, fragments, or file/javascript URLs.
    return isinstance(uri, str) and uri == page_url(port)


def native_message(value):
    if isinstance(value, str):
        if len(value) > 65536:
            return None
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            return None
    if not isinstance(value, dict):
        return None
    action = value.get("action")
    if action in ("open-main", "hide") and set(value) == {"action"}:
        return {"action": action}
    if action == "height" and set(value) == {"action", "height"}:
        height = value["height"]
        if type(height) is int or (type(height) is float and math.isfinite(height)):
            return {"action": "height", "height": math.ceil(max(120, min(600, height)))}
    if action == "hover-hide" and set(value) == {"action"}:
        return {"action": "hover-hide"}
    if action == "hover" and set(value) == {"action", "top", "bottom", "dark", "todo", "autoContext", "commands", "usage"}:
        def number(v):
            return (type(v) is int or type(v) is float) and math.isfinite(v) and -10000 <= v <= 10000

        def strings(v, count):
            return isinstance(v, list) and all(isinstance(x, str) for x in v) and [x[:400] for x in v[:count]]

        def commands_of(v):
            if not isinstance(v, list) or not all(
                    isinstance(c, dict) and set(c) == {"description", "command"}
                    and isinstance(c["description"], str) and isinstance(c["command"], str) for c in v):
                return False
            return [{"description": c["description"][:200], "command": c["command"][:400]} for c in v[:10]]

        def usage_of(v):
            if not isinstance(v, list) or not all(
                    isinstance(r, dict) and set(r) == {"label", "value", "note"}
                    and all(isinstance(r[k], str) for k in r) for r in v):
                return False
            return [{k: r[k][:40] for k in ("label", "value", "note")} for r in v[:8]]

        todo, commands, usage = strings(value["todo"], 40), commands_of(value["commands"]), usage_of(value["usage"])
        if (number(value["top"]) and number(value["bottom"]) and type(value["dark"]) is bool
                and todo is not False and commands is not False and usage is not False
                and isinstance(value["autoContext"], str)):
            return {"action": "hover", "top": value["top"], "bottom": value["bottom"], "dark": value["dark"],
                    "todo": todo, "autoContext": value["autoContext"][:2000], "commands": commands,
                    "usage": usage}
    return None


def hover_geometry(work, panel, row_top, row_bottom, card_height):
    """Card to the left of the panel, its top level with the hovered row; the right side if the
    panel sits against the left edge. Kept on the monitor's work area. `side` is the card edge
    facing the panel and `tailY` the pointer's centre in the window, level with the row's middle."""
    left, top, width, height = work
    card_width = HOVER_CARD_WIDTH + 2 * HOVER_CARD_MARGIN
    # The margin is transparent shadow room, so the visible card edge sits a pointer's length
    # off the panel and the pointer bridges the gap.
    x = panel["x"] - card_width + HOVER_CARD_MARGIN - HOVER_TAIL
    side = "right"
    if x < left:
        x = panel["x"] + panel["width"] - HOVER_CARD_MARGIN + HOVER_TAIL
        side = "left"
    y = panel["y"] + round(row_top) - HOVER_CARD_MARGIN
    y = max(top, min(y, top + height - card_height))
    inset = HOVER_CARD_MARGIN + HOVER_CARD_RADIUS + HOVER_TAIL_HALF
    tail_y = panel["y"] + (row_top + row_bottom) / 2 - y
    tail_y = max(inset, min(tail_y, card_height - inset))
    return {"x": round(x), "y": round(y), "width": card_width, "height": card_height,
            "side": side, "tailY": round(tail_y)}


HOVER_DOT_PERIOD = 1.6  # seconds per fade out and back in, like the board's "n running" dot


def hover_dot_opacity(now):
    """A smooth fade between full and 0.25 opacity, for the card's "running" dot."""
    return 0.625 + 0.375 * math.cos(2 * math.pi * (now % HOVER_DOT_PERIOD) / HOVER_DOT_PERIOD)


def hover_card_svg(width, height, side, tail_y, dark):
    """The card outline with its pointer on `side` ("right" or "left"), centred at `tail_y`."""
    m, r, t, h = HOVER_CARD_MARGIN, HOVER_CARD_RADIUS, HOVER_TAIL, HOVER_TAIL_HALF
    x0, y0, x1, y1 = m + 0.5, m + 0.5, width - m - 0.5, height - m - 0.5
    right = f"V{tail_y - h} L{x1 + t},{tail_y} L{x1},{tail_y + h} " if side == "right" else ""
    left = f"V{tail_y + h} L{x0 - t},{tail_y} L{x0},{tail_y - h} " if side == "left" else ""
    path = (f"M{x0 + r},{y0} H{x1 - r} A{r},{r} 0 0 1 {x1},{y0 + r} {right}V{y1 - r} "
            f"A{r},{r} 0 0 1 {x1 - r},{y1} H{x0 + r} A{r},{r} 0 0 1 {x0},{y1 - r} {left}"
            f"V{y0 + r} A{r},{r} 0 0 1 {x0 + r},{y0} Z")
    c = HOVER_COLORS[dark]
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}">'
            '<defs><filter id="s" x="-20%" y="-20%" width="140%" height="140%">'
            '<feGaussianBlur in="SourceAlpha" stdDeviation="5"/><feOffset dy="3"/>'
            f'<feComponentTransfer><feFuncA type="linear" slope="{c["shadow"]}"/></feComponentTransfer>'
            '<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>'
            f'<path d="{path}" fill="{c["fill"]}" stroke="{c["border"]}" stroke-width="1" '
            'stroke-linejoin="round" filter="url(#s)"/></svg>')


def popup_geometry(area, anchor, natural_height):
    """Clamp to one monitor, retain the upstream arrow and top/bottom placement."""
    left, top, area_width, area_height = area
    width = max(1, min(336, area_width - 16))
    desired_height = max(1, min(600, natural_height, area_height - 16))
    anchor_x, anchor_y = anchor or (left + area_width - 32, top)
    low, high = top + 8, top + area_height - 8
    below_y = max(low, anchor_y + 5)
    above_bottom = min(high, anchor_y - 5)
    below, above = max(0, high - below_y), max(0, above_bottom - low)
    placement = "below" if below >= desired_height or below >= above else "above"
    height = max(1, min(desired_height, above if placement == "above" else below))
    x = round(max(left + 8, min(anchor_x - width / 2, left + area_width - 8 - width)))
    y = round(max(low, above_bottom - height) if placement == "above" else below_y)
    arrow_inset = min(20, width / 2)
    arrow_x = round(max(arrow_inset, min(anchor_x - x, width - arrow_inset)))
    return {"x": x, "y": y, "width": int(width), "height": int(height),
            "arrowX": arrow_x, "placement": placement}


def load_desktop_libraries():
    # XWayland permits positioning next to the top-bar anchor; the Wayland API
    # intentionally does not. This preference affects only this helper process.
    if os.environ.get("DISPLAY"):
        os.environ.setdefault("GDK_BACKEND", "x11")
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("GdkPixbuf", "2.0")
    gi.require_version("Gtk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, WebKit2
    try:
        gi.require_version("GdkX11", "3.0")
        from gi.repository import GdkX11
    except (ImportError, ValueError):
        GdkX11 = None
    return Gdk, GdkX11, GdkPixbuf, Gio, GLib, Gtk, WebKit2


def name_has_owner(connection, Gio, GLib, name):
    return connection.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus",
                                "org.freedesktop.DBus", "NameHasOwner",
                                GLib.Variant("(s)", (name,)), GLib.VariantType("(b)"),
                                Gio.DBusCallFlags.NONE, 1500, None).unpack()[0]


def check_environment(port):
    result = {"ok": False, "dependencies": False, "display": False,
              "watcher": False, "running": False, "registered": False, "port": port,
              "visible": False, "mode": None, "embedded": False, "ready": False}
    try:
        _Gdk, _GdkX11, _GdkPixbuf, Gio, GLib, Gtk, _WebKit2 = load_desktop_libraries()
        result["dependencies"] = True
        result["display"] = bool(Gtk.init_check()[0])
        connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        result["watcher"] = name_has_owner(connection, Gio, GLib, WATCHER)
        result["running"] = name_has_owner(connection, Gio, GLib, bus_name(port))
        if result["running"]:
            try:
                value = connection.call_sync(bus_name(port), ITEM_PATH, CONTROL_INTERFACE,
                                             "GetState", None, GLib.VariantType("(s)"),
                                             Gio.DBusCallFlags.NONE, 1500, None).unpack()[0]
                state = json.loads(value)
                if isinstance(state, dict) and state.get("mode") in ("legacy", "sni"):
                    result.update({key: state.get(key) is True for key in ("visible", "embedded", "ready")})
                    result["mode"] = state["mode"]
                    result["registered"] = state["mode"] == "legacy" and result["embedded"]
            except (GLib.Error, ValueError, TypeError):
                # An earlier helper still supports the original SNI readiness probe.
                pass
        if result["mode"] != "legacy" and result["watcher"] and result["running"] and not result["registered"]:
            owner = connection.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus",
                                         "org.freedesktop.DBus", "GetNameOwner",
                                         GLib.Variant("(s)", (bus_name(port),)), None,
                                         Gio.DBusCallFlags.NONE, 1500, None).unpack()[0]
            items = connection.call_sync(WATCHER, "/StatusNotifierWatcher", "org.freedesktop.DBus.Properties",
                                         "Get", GLib.Variant("(ss)", (WATCHER, "RegisteredStatusNotifierItems")),
                                         None, Gio.DBusCallFlags.NONE, 1500, None).unpack()[0]
            identities = {prefix + suffix for prefix in (bus_name(port), owner)
                          for suffix in ("", ITEM_PATH, "@" + ITEM_PATH)}
            result["registered"] = any(item in identities for item in items)
        result["ok"] = result["display"] and (result["watcher"] or result["embedded"])
        if not result["display"]:
            result["error"] = "No graphical desktop display is available."
        elif not result["watcher"] and not result["embedded"]:
            result["error"] = "Enable a StatusNotifier/AppIndicator extension in your desktop."
    except (ImportError, ValueError) as error:
        result["error"] = f"GTK 3 and WebKit2 4.1 Python introspection are required: {error}"
    except Exception as error:
        result["error"] = str(error)
    return result


class LiteTray:
    def __init__(self, port, source_root):
        self.port = port
        self.root = source_root
        self.name = bus_name(port)
        self.url = page_url(port)
        (self.Gdk, self.GdkX11, self.GdkPixbuf, self.Gio,
         self.GLib, self.Gtk, self.WebKit2) = load_desktop_libraries()
        if not self.Gtk.init_check()[0]:
            raise RuntimeError("No graphical desktop display is available.")
        self.connection = self.Gio.bus_get_sync(self.Gio.BusType.SESSION, None)
        self.window = None
        self.webview = None
        self.hover = None
        self.work = None
        self.context_menu = None
        self.height = 360
        self.anchor = None
        self.geometry = None
        self.registered_objects = []
        self.sni_interfaces_registered = False
        self.watcher_id = None
        self.legacy_icon = None
        self.legacy_timeout = 0
        self.legacy_ever_embedded = False
        self.mode = "sni"
        self.sni_registered = False
        self.owns_name = False
        self.closing = False
        self.loaded = False
        self.last_shown = 0
        self.last_hidden = 0
        self.pending_startup_id = None
        self.pixmaps = self._icon_pixmaps()

    def _state(self):
        embedded = bool(self.mode == "legacy" and self.legacy_icon and self.legacy_icon.is_embedded())
        return {"visible": bool(self.window and self.window.get_visible()), "mode": self.mode,
                "embedded": embedded, "ready": embedded if self.mode == "legacy" else self.sni_registered}

    def _announce_ready(self):
        print(json.dumps({"ready": True, "pid": os.getpid(), "port": self.port,
                          "mode": self.mode}), flush=True)

    def _legacy_anchor(self):
        if self.mode != "legacy" or not self.legacy_icon:
            return
        success, _screen, area, _orientation = self.legacy_icon.get_geometry()
        if success:
            self.anchor = (area.x + area.width // 2, area.y + area.height // 2)

    def _legacy_activate(self, _icon):
        self._legacy_anchor()
        self.toggle(user_time=self.Gtk.get_current_event_time())

    def _legacy_popup(self, _icon, button, timestamp):
        self._legacy_anchor()
        self.show_context_menu(button, timestamp)

    def _legacy_embedding_changed(self, *_args):
        if self.closing or self.mode != "legacy":
            return
        if self.legacy_timeout:
            self.GLib.source_remove(self.legacy_timeout)
            self.legacy_timeout = 0
        if self.legacy_icon.is_embedded():
            self.legacy_ever_embedded = True
            self._announce_ready()
        elif not self.legacy_ever_embedded:
            # Once this host works, keep it across GNOME's lock-screen teardown;
            # GTK re-embeds when the tray manager returns after unlocking.
            self.legacy_timeout = self.GLib.timeout_add(1500, self._start_sni)

    def _start_indicator(self):
        if prefer_legacy_tray() and hasattr(self.Gtk, "StatusIcon"):
            self.mode = "legacy"
            width, height, argb = self.pixmaps[0]
            rgba = bytes(channel for offset in range(0, len(argb), 4)
                         for channel in (*argb[offset + 1:offset + 4], argb[offset]))
            pixbuf = self.GdkPixbuf.Pixbuf.new_from_bytes(
                self.GLib.Bytes.new(rgba), self.GdkPixbuf.Colorspace.RGB,
                True, 8, width, height, width * 4)
            self.legacy_icon = self.Gtk.StatusIcon.new_from_pixbuf(pixbuf)
            self.legacy_icon.set_title("Orchestra Lite")
            self.legacy_icon.set_name(f"orchestra-lite-{self.port}")
            self.legacy_icon.set_tooltip_text("Orchestra Lite — Task overview")
            self.legacy_icon.connect("activate", self._legacy_activate)
            self.legacy_icon.connect("popup-menu", self._legacy_popup)
            self.legacy_icon.connect("notify::embedded", self._legacy_embedding_changed)
            self.legacy_icon.set_visible(True)
            self._legacy_embedding_changed()
        else:
            self._start_sni()

    def _start_sni(self):
        self.legacy_timeout = 0
        if self.closing:
            return False
        self.mode = "sni"
        # Never display both an XEmbed icon and an SNI icon for the same helper.
        if self.legacy_icon:
            self.legacy_icon.set_visible(False)
        if not self.watcher_id:
            self._register_sni_interfaces()
            self.watcher_id = self.Gio.bus_watch_name_on_connection(
                self.connection, WATCHER, self.Gio.BusNameWatcherFlags.NONE,
                self._watcher_appeared, self._watcher_vanished)
        return False

    def _icon_pixmaps(self):
        pixmaps = []
        for filename in ("orchestra_tray_template.png", "orchestra_tray_template@2x.png"):
            source = self.GdkPixbuf.Pixbuf.new_from_file(str(self.root / "assets" / filename))
            width, height = source.get_width(), source.get_height()
            stride, channels, pixels = source.get_rowstride(), source.get_n_channels(), source.get_pixels()
            # SNI uses network-order ARGB. Mac template images are black masks;
            # give the mask a light foreground so it is visible in GNOME's bar.
            output = bytearray()
            for y in range(height):
                for x in range(width):
                    index = y * stride + x * channels
                    alpha = pixels[index + 3] if source.get_has_alpha() else 255
                    output.extend((alpha, 235, 235, 235))
            pixmaps.append((width, height, bytes(output)))
        return pixmaps

    def _sni_properties(self):
        V = self.GLib.Variant
        return {
            "Category": V("s", "ApplicationStatus"), "Id": V("s", f"orchestra-lite-{self.port}"),
            "Title": V("s", "Orchestra Lite"), "Status": V("s", "Active"), "WindowId": V("i", 0),
            "IconName": V("s", ""), "IconThemePath": V("s", ""),
            "IconPixmap": V("a(iiay)", self.pixmaps), "OverlayIconName": V("s", ""),
            "OverlayIconPixmap": V("a(iiay)", []), "AttentionIconName": V("s", ""),
            "AttentionIconPixmap": V("a(iiay)", []), "AttentionMovieName": V("s", ""),
            "ToolTip": V("(sa(iiay)ss)", ("", [], "Orchestra Lite", "Task overview and agent status")),
            "ItemIsMenu": V("b", False), "Menu": V("o", MENU_PATH),
        }

    def _get_property(self, _connection, _sender, _path, interface, name):
        V = self.GLib.Variant
        if interface == SNI_INTERFACE:
            return self._sni_properties().get(name)
        return {"Version": V("u", 3), "TextDirection": V("s", "ltr"),
                "Status": V("s", "normal"), "IconThemePath": V("as", [])}.get(name)

    def _menu_properties(self, item_id, names=()):
        V = self.GLib.Variant
        if item_id == 0:
            props = {"children-display": V("s", "submenu")}
        elif item_id in MENU_ITEMS:
            props = {"label": V("s", MENU_ITEMS[item_id]), "enabled": V("b", True),
                     "visible": V("b", True)}
        else:
            raise ValueError("Unknown menu item")
        return {name: value for name, value in props.items() if not names or name in names}

    def _menu_layout(self, parent, depth, names):
        children = []
        if parent == 0 and depth != 0:
            children = [self.GLib.Variant("(ia{sv}av)", (key, self._menu_properties(key, names), []))
                        for key in MENU_ITEMS]
        return parent, self._menu_properties(parent, names), children

    def _menu_event(self, item_id, event):
        if item_id not in MENU_ITEMS and item_id != 0:
            return False
        if event == "clicked" and item_id in MENU_ITEMS:
            # Let GNOME release its own native menu grab before mapping WebKit.
            self.GLib.timeout_add(180, self._menu_action, item_id)
        return True

    def _menu_action(self, item_id):
        if item_id == 1:
            self.show()
        elif item_id == 2:
            self.open_main()
        elif item_id == 3:
            self.refresh()
        elif item_id == 4:
            self.quit()
        return False

    def _method(self, _connection, _sender, _path, interface, method, parameters, invocation):
        V = self.GLib.Variant
        args = parameters.unpack()
        result = None
        try:
            if interface == CONTROL_INTERFACE:
                if args:
                    raise ValueError("Control methods do not accept arguments")
                if method == "Show":
                    self.show()
                elif method == "Toggle":
                    self.toggle(from_shortcut=True)
                elif method == "Hide":
                    self.hide()
                elif method == "GetState":
                    result = V("(s)", (json.dumps(self._state()),))
                else:
                    raise ValueError("Unknown control method")
            elif interface == SNI_INTERFACE:
                if method == "Activate":
                    self.anchor = tuple(args)
                    self.toggle()
                elif method in ("SecondaryActivate", "XAyatanaSecondaryActivate"):
                    self.open_main()
                elif method == "ContextMenu":
                    self.anchor = tuple(args)
                    self.show_context_menu()
                elif method == "ProvideXdgActivationToken":
                    if (len(args) != 1 or not isinstance(args[0], str)
                            or not 1 <= len(args[0]) <= 4096):
                        raise ValueError("Invalid activation token")
                    self.pending_startup_id = args[0]
                elif method != "Scroll":
                    raise ValueError("Unknown status item method")
            elif method == "GetLayout":
                result = V("(u(ia{sv}av))", (1, self._menu_layout(*args)))
            elif method == "GetGroupProperties":
                ids, names = args
                result = V("(a(ia{sv}))", ([(key, self._menu_properties(key, names))
                                           for key in (ids or [0, *MENU_ITEMS]) if key == 0 or key in MENU_ITEMS],))
            elif method == "GetProperty":
                result = V("(v)", (self._menu_properties(args[0])[args[1]],))
            elif method == "Event":
                if not self._menu_event(args[0], args[1]):
                    raise ValueError("Unknown menu item")
            elif method == "EventGroup":
                result = V("(ai)", ([event[0] for event in args[0] if not self._menu_event(event[0], event[1])],))
            elif method == "AboutToShow":
                result = V("(b)", (False,))
            elif method == "AboutToShowGroup":
                result = V("(aiai)", ([], [key for key in args[0] if key != 0 and key not in MENU_ITEMS]))
            else:
                raise ValueError("Unknown menu method")
            invocation.return_value(result)
        except (ValueError, KeyError) as error:
            invocation.return_dbus_error("org.orchestra.LiteTray.InvalidRequest", str(error))

    def _watcher_appeared(self, _connection, _name, _owner):
        self.connection.call(WATCHER, "/StatusNotifierWatcher", WATCHER,
                             "RegisterStatusNotifierItem", self.GLib.Variant("(s)", (self.name,)),
                             None, self.Gio.DBusCallFlags.NONE, 3000, None, self._registered)

    def _watcher_vanished(self, *_args):
        self.sni_registered = False

    def _registered(self, connection, result):
        try:
            connection.call_finish(result)
            self.sni_registered = True
            self._announce_ready()
        except self.GLib.Error as error:
            print(f"[lite-tray] Registration failed: {error.message}", file=sys.stderr, flush=True)

    def _register_interface(self, path, xml):
        interface = self.Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0]
        self.registered_objects.append(self.connection.register_object(
            path, interface, self._method, self._get_property, None))

    def _register_sni_interfaces(self):
        if self.sni_interfaces_registered:
            return
        self._register_interface(ITEM_PATH, SNI_XML)
        self._register_interface(MENU_PATH, MENU_XML)
        self.sni_interfaces_registered = True

    def run(self):
        # DO_NOT_QUEUE: repeated desktop launches never create duplicate icons.
        reply = self.connection.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus",
                                          "org.freedesktop.DBus", "RequestName",
                                          self.GLib.Variant("(su)", (self.name, 4)),
                                          self.GLib.VariantType("(u)"), self.Gio.DBusCallFlags.NONE,
                                          1500, None).unpack()[0]
        if reply != 1:
            print(json.dumps({"alreadyRunning": True, "port": self.port}), flush=True)
            return 0
        self.owns_name = True
        # The control API is always present. SNI interfaces are registered only
        # after SNI mode is selected; otherwise GNOME's delayed brute-force scan
        # discovers them beside the live XEmbed icon and creates a duplicate.
        self._register_interface(ITEM_PATH, CONTROL_XML)
        self._start_indicator()
        self.connection.connect("closed", lambda *_args: self.quit())
        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            self.GLib.unix_signal_add(self.GLib.PRIORITY_DEFAULT, signum, self.quit)
        try:
            self.Gtk.main()
        finally:
            self.quit()
        return 0

    def _ensure_window(self):
        if self.window:
            return
        Gtk, WebKit2 = self.Gtk, self.WebKit2
        self.window = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
        self.window.set_title("Orchestra Lite — Task overview")
        self.window.set_wmclass("orchestra-lite-tray", "OrchestraLiteTray")
        self.window.set_decorated(False)
        self.window.set_resizable(False)
        self.window.set_skip_taskbar_hint(True)
        self.window.set_skip_pager_hint(True)
        self.window.set_keep_above(True)
        self.window.set_type_hint(self.Gdk.WindowTypeHint.POPUP_MENU)
        self.window.add_events(self.Gdk.EventMask.PROPERTY_CHANGE_MASK)
        self.window.set_app_paintable(True)
        visual = self.window.get_screen().get_rgba_visual()
        if visual:
            self.window.set_visual(visual)
        self.window.connect("delete-event", lambda *_args: self.hide() or True)
        self.window.connect("focus-out-event", self._blur)
        self.window.connect("key-press-event", self._key_press)
        context = WebKit2.WebContext.new_ephemeral()
        context.connect("download-started", lambda _context, download: download.cancel())
        manager = WebKit2.UserContentManager()
        manager.connect("script-message-received::orchestra", self._web_message)
        manager.register_script_message_handler("orchestra")
        self.webview = WebKit2.WebView(web_context=context, user_content_manager=manager)
        settings = self.webview.get_settings()
        settings.set_enable_developer_extras(False)
        settings.set_enable_html5_database(False)
        settings.set_enable_html5_local_storage(False)
        settings.set_enable_page_cache(False)
        settings.set_javascript_can_open_windows_automatically(False)
        settings.set_allow_file_access_from_file_urls(False)
        settings.set_allow_universal_access_from_file_urls(False)
        self.webview.set_background_color(self.Gdk.RGBA(0, 0, 0, 0))
        self.webview.connect("decide-policy", self._decide_policy)
        self.webview.connect("create", lambda *_args: None)
        self.webview.connect("permission-request", lambda _view, request: request.deny() or True)
        self.webview.connect("context-menu", lambda *_args: True)
        self.webview.connect("load-changed", self._load_changed)
        self.window.add(self.webview)
        self.webview.load_uri(self.url)

    def _decide_policy(self, _view, decision, kind):
        WebKit2 = self.WebKit2
        if kind == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION:
            decision.ignore()
            return True
        if kind == WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri()
            if not trusted_navigation(uri, self.port):
                decision.ignore()
                return True
        if kind == WebKit2.PolicyDecisionType.RESPONSE and not decision.is_mime_type_supported():
            decision.ignore()
            return True
        return False

    def _load_changed(self, _view, event):
        if event == self.WebKit2.LoadEvent.STARTED:
            self.loaded = False
        elif event == self.WebKit2.LoadEvent.FINISHED:
            self.loaded = trusted_navigation(self.webview.get_uri(), self.port)
            self._sync_bridge()

    def _web_message(self, _manager, result):
        if not self.loaded or not trusted_navigation(self.webview.get_uri(), self.port):
            return
        try:
            js_value = result.get_js_value()
            value = js_value.to_string() if js_value.is_string() else js_value.to_json(0)
            message = native_message(value)
        except (ValueError, TypeError):
            return
        if not message:
            return
        if message["action"] == "open-main":
            self.open_main()
        elif message["action"] == "hide":
            self.hide()
        elif message["action"] == "hover":
            self.show_hover(message)
        elif message["action"] == "hover-hide":
            self.hide_hover()
        else:
            self.height = message["height"]
            if self.window.get_visible():
                self._position()

    def _sync_bridge(self):
        if not self.loaded:
            return
        arrow = {"x": self.geometry["arrowX"], "placement": self.geometry["placement"]} if self.geometry else {"x": 168, "placement": "below"}
        visible = bool(self.window and self.window.get_visible())
        script = ("window.OrchestraLiteTrayHost?.setArrow(" + json.dumps(arrow) + ");"
                  "window.OrchestraLiteTrayHost?.setVisible(" + json.dumps(visible) + ");")
        self.webview.evaluate_javascript(script, -1, None, self.url, None, None, None)

    def _position(self):
        display = self.Gdk.Display.get_default()
        monitor = display.get_monitor_at_point(*self.anchor) if self.anchor else display.get_primary_monitor()
        if not monitor:
            monitor = display.get_monitor(0)
        work = monitor.get_workarea()
        self.work = (work.x, work.y, work.width, work.height)
        self.geometry = popup_geometry((work.x, work.y, work.width, work.height), self.anchor, self.height)
        # A non-resizable GTK window otherwise keeps its 200px natural size;
        # constrain the embedded widget as well as requesting the toplevel size.
        self.webview.set_size_request(self.geometry["width"], self.geometry["height"])
        self.window.set_default_size(self.geometry["width"], self.geometry["height"])
        self.window.resize(self.geometry["width"], self.geometry["height"])
        self.window.move(self.geometry["x"], self.geometry["y"])
        self._sync_bridge()

    def _presentation_timestamp(self):
        display = self.Gdk.Display.get_default()
        if not self.GdkX11 or not isinstance(display, self.GdkX11.X11Display):
            return 0
        self.window.realize()
        native_window = self.window.get_window()
        if not isinstance(native_window, self.GdkX11.X11Window):
            return 0
        return int(self.GdkX11.x11_get_server_time(native_window))

    def show(self, *, user_time=0):
        self._legacy_anchor()
        self._ensure_window()
        self.last_shown = time.monotonic()
        self._position()
        startup_id = self.pending_startup_id
        self.pending_startup_id = None
        if startup_id:
            # GNOME created this startup notification on the user's click. Using
            # it before the map both transfers focus and ends the busy cursor.
            self.window.set_startup_id(startup_id)
            timestamp = 0
        else:
            timestamp = int(user_time) if user_time else self._presentation_timestamp()
        self.window.show_all()
        if startup_id:
            self.window.present()
        elif timestamp:
            self.window.present_with_time(timestamp)
        else:
            self.window.present()
        self.webview.grab_focus()
        self._sync_bridge()

    def toggle(self, *, from_shortcut=False, user_time=0):
        if self.window and self.window.get_visible():
            self.pending_startup_id = None
            self.hide()
        elif from_shortcut or time.monotonic() - self.last_hidden > 0.25:
            # A top-bar click may blur first; don't reopen what it just closed.
            # Keyboard toggles do not have that mouse blur sequence, so every
            # invocation must toggle, including a quick close/open pair.
            self.show(user_time=user_time)

    def hide(self):
        self.hide_hover()
        if self.window and self.window.get_visible():
            self.last_hidden = time.monotonic()
            self.window.hide()
            self._sync_bridge()

    def _ensure_hover(self):
        if self.hover:
            return
        Gtk = self.Gtk
        from gi.repository import Pango  # already loaded by Gtk; only the card wraps text
        self.Pango = Pango
        # A POPUP window never takes focus, so showing it does not blur (and close) the panel.
        self.hover = Gtk.Window(type=Gtk.WindowType.POPUP)
        self.hover.set_type_hint(self.Gdk.WindowTypeHint.TOOLTIP)
        self.hover.set_app_paintable(True)
        visual = self.hover.get_screen().get_rgba_visual()
        if visual:
            self.hover.set_visual(visual)
        self.hover.get_style_context().add_class("orchestra-hover")
        provider = Gtk.CssProvider()
        provider.load_from_data(HOVER_CSS.encode())
        Gtk.StyleContext.add_provider_for_screen(
            self.hover.get_screen(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

    def _hover_label(self, text, css_class=None, markup=False):
        label = self.Gtk.Label(xalign=0)
        if markup:
            label.set_markup(text)
        else:
            label.set_text(text)
        label.set_line_wrap(True)
        label.set_line_wrap_mode(self.Pango.WrapMode.WORD_CHAR)
        label.set_max_width_chars(1)  # natural width follows the card, not the longest line
        if css_class:
            label.get_style_context().add_class(css_class)
        return label

    def _hover_card(self, message):
        Gtk, esc = self.Gtk, self.GLib.markup_escape_text
        self.hover_dot = None
        card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        card.set_size_request(HOVER_CARD_WIDTH, -1)
        card.get_style_context().add_class("hover-card")
        if message["dark"]:
            card.get_style_context().add_class("dark")
        first = True

        def heading(text, css_class=None):
            nonlocal first
            label = self._hover_label(text, "heading")
            if first:
                label.set_margin_top(0)
            if css_class:
                label.get_style_context().add_class(css_class)
            card.add(label)
            first = False

        for line in message["todo"]:
            indent = len(line) - len(line.lstrip())
            body = line.strip()
            row = Gtk.Box(spacing=6)
            row.set_margin_start(min(indent, 16) * 3)
            if body.startswith("[ ]"):
                box = self._hover_label("○", "box")
                box.set_valign(self.Gtk.Align.START)
                row.add(box)
                body = body[3:].strip()
            text = self._hover_label(body)
            text.set_hexpand(True)
            row.add(text)
            card.add(row)
            first = False
        if message["autoContext"]:
            heading("AUTO CONTEXT")
            for line in message["autoContext"].splitlines():
                key, sep, rest = line.partition(":")
                if sep and 0 < len(key) <= 20:
                    card.add(self._hover_label(f"<b>{esc(key, -1)}:</b>{esc(rest, -1)}", markup=True))
                elif line.strip():
                    card.add(self._hover_label(line))
        if message["commands"]:
            head = Gtk.Box(spacing=5)
            head.set_margin_top(9)
            head.set_margin_bottom(3)
            if first:
                head.set_margin_top(0)
            self.hover_dot = self._hover_label("●", "heading")
            self.hover_dot.get_style_context().add_class("running")
            self.hover_dot.set_margin_top(0)
            self.hover_dot.set_margin_bottom(0)
            self.hover_dot.set_hexpand(False)
            title = self._hover_label("RUNNING IN BACKGROUND", "heading")
            title.get_style_context().add_class("running")
            title.set_margin_top(0)
            title.set_margin_bottom(0)
            title.set_hexpand(True)
            head.add(self.hover_dot)
            head.add(title)
            card.add(head)
            for item in message["commands"]:
                if item["description"]:
                    card.add(self._hover_label(item["description"], "description"))
                label = self._hover_label(item["command"], "command")
                label.set_margin_bottom(4)
                card.add(label)
        if message["usage"]:
            heading("USAGE")
            grid = Gtk.Grid(column_spacing=12, row_spacing=1)
            for row, item in enumerate(message["usage"]):
                for col, (text, css_class) in enumerate(((item["label"], "box"), (item["value"], "usage-value"),
                                                         (item["note"], "box"))):
                    label = self.Gtk.Label(label=text, xalign=1 if col == 1 else 0)
                    label.get_style_context().add_class(css_class)
                    grid.attach(label, col, row, 1, 1)
            card.add(grid)
        return card

    def show_hover(self, message):
        if not (self.window and self.window.get_visible() and self.geometry and self.work):
            return
        self._ensure_hover()
        child = self.hover.get_child()
        if child:
            self.hover.remove(child)
        card = self._hover_card(message)
        self.hover.add(card)
        card.show_all()
        width = HOVER_CARD_WIDTH + 2 * HOVER_CARD_MARGIN
        height = card.get_preferred_height_for_width(width)[1]
        place = hover_geometry(self.work, self.geometry, message["top"], message["bottom"], height)
        loader = self.GdkPixbuf.PixbufLoader.new_with_type("svg")
        loader.write(hover_card_svg(place["width"], place["height"], place["side"], place["tailY"],
                                    message["dark"]).encode())
        loader.close()
        # The outline sits under the content; the overlay gives the card the image's exact size.
        self.hover.remove(card)
        overlay = self.Gtk.Overlay()
        overlay.add(self.Gtk.Image.new_from_pixbuf(loader.get_pixbuf()))
        overlay.add_overlay(card)
        self.hover.add(overlay)
        overlay.show_all()
        self.hover.resize(place["width"], place["height"])
        self.hover.move(place["x"], place["y"])
        self.hover.show()
        # The "running" dot pulses while the card is up; the timer ends itself once it is hidden.
        if getattr(self, "hover_dot", None) and self.hover_dot.get_parent() and not getattr(self, "hover_blink", 0):
            self.hover_blink = self.GLib.timeout_add(40, self._blink_hover_dot)

    def _blink_hover_dot(self):
        dot = getattr(self, "hover_dot", None)
        if not (dot and self.hover and self.hover.get_visible()):
            self.hover_blink = 0
            return False
        dot.set_opacity(hover_dot_opacity(time.monotonic()))
        return True

    def hide_hover(self):
        if self.hover and self.hover.get_visible():
            self.hover.hide()

    def _blur(self, *_args):
        self.hide()
        return False

    def _key_press(self, _window, event):
        if event.keyval == self.Gdk.KEY_Escape:
            self.hide()
            return True
        return False

    def refresh(self):
        self._ensure_window()
        self.webview.load_uri(self.url)
        self.show()

    def open_main(self):
        self.hide()
        configured_node = os.environ.get("ORCHESTRA_NODE_BIN", "")
        command = configured_node if os.path.isabs(configured_node) and os.access(configured_node, os.X_OK) else shutil.which("node")
        if not command:
            print("[lite-tray] Node.js is unavailable; cannot open Orchestra.", file=sys.stderr, flush=True)
            return
        # Arguments and script are fixed, never provided by web content. Existing
        # Lite launcher verifies installation identity and focuses the app window.
        environment = {**os.environ, "PORT": str(self.port)}
        if ORIGINAL_GDK_BACKEND is None:
            environment.pop("GDK_BACKEND", None)
        else:
            environment["GDK_BACKEND"] = ORIGINAL_GDK_BACKEND
        subprocess.Popen([command, str(self.root / "scripts" / "lite-desktop.js")],
                         cwd=self.root, env=environment, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def show_context_menu(self, button=0, timestamp=0):
        self.hide()
        if self.context_menu:
            self.context_menu.destroy()
        self.context_menu = self.Gtk.Menu()
        for key, label in MENU_ITEMS.items():
            item = self.Gtk.MenuItem(label=label)
            item.connect("activate", lambda _item, item_id=key: self._menu_action(item_id))
            self.context_menu.append(item)
        self.context_menu.show_all()
        if self.mode == "legacy" and self.legacy_icon:
            self.context_menu.popup(None, None, self.Gtk.StatusIcon.position_menu,
                                    self.legacy_icon, button, timestamp)
        else:
            self.context_menu.popup_at_pointer(None)

    def quit(self):
        if self.closing:
            return False
        self.closing = True
        if self.legacy_timeout:
            self.GLib.source_remove(self.legacy_timeout)
            self.legacy_timeout = 0
        if self.legacy_icon:
            self.legacy_icon.set_visible(False)
            self.legacy_icon = None
        if self.watcher_id:
            self.Gio.bus_unwatch_name(self.watcher_id)
        for object_id in self.registered_objects:
            self.connection.unregister_object(object_id)
        if self.owns_name and not self.connection.is_closed():
            self.connection.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus",
                                      "org.freedesktop.DBus", "ReleaseName",
                                      self.GLib.Variant("(s)", (self.name,)), None,
                                      self.Gio.DBusCallFlags.NONE, 1500, None)
        if self.context_menu:
            self.context_menu.destroy()
        if self.window:
            self.window.destroy()
        if self.Gtk.main_level():
            self.Gtk.main_quit()
        return False


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=validated_port, default=DEFAULT_PORT)
    parser.add_argument("--source-root", type=Path, default=SOURCE_ROOT)
    parser.add_argument("--check", action="store_true", help="Print dependency/session availability without creating a window")
    args = parser.parse_args(argv)
    if args.source_root.resolve() != SOURCE_ROOT:
        parser.error("source-root must identify this script's Orchestra checkout")
    if args.check:
        result = check_environment(args.port)
        print(json.dumps(result), flush=True)
        return 0 if result["ok"] else 1
    try:
        return LiteTray(args.port, SOURCE_ROOT).run()
    except (ImportError, ValueError, RuntimeError, OSError) as error:
        print(f"[lite-tray] {error}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
