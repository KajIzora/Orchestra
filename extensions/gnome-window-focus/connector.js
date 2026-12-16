import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Matches metadata.json, so setup can tell whether GNOME runs the copied connector.
const VERSION = 5;
const BUS_NAME = 'org.orchestra.WindowFocus';
const OBJECT_PATH = '/org/orchestra/WindowFocus';
const INTERFACE = `<node>
  <interface name="org.orchestra.WindowFocus">
    <method name="ListWindows">
      <arg name="result" direction="out" type="s"/>
    </method>
    <method name="ActivateWindow">
      <arg name="session" direction="in" type="s"/>
      <arg name="id" direction="in" type="s"/>
      <arg name="result" direction="out" type="s"/>
    </method>
  </interface>
</node>`;

// Do not expose arbitrary Shell evaluation, keyboard input, or window closing.
// IDs remain valid for this Shell process only; a later login must never focus
// a different window with a recycled sequence ID.
// Loaded by extension.js, which keeps the window session across reloads.
export class Connector {
    constructor(session) {
        this._sessionId = session;
    }

    enable() {
        this._session = this._sessionId;
        this._enabled = true;
        this._windows = new Map(this._currentWindows()
            .map(window => [String(window.get_stable_sequence()), window]));
        this._pending = new Set();
        // Orchestra owns its display: keep it visible while the other displays
        // switch workspaces.
        this._created = global.display.connect('window-created',
            (_display, window) => this._watchStick(window));
        for (const window of this._currentWindows())
            this._watchStick(window);
        this._dbus = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this);
        this._busOwner = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            connection => {
                if (this._enabled)
                    this._dbus.export(connection, OBJECT_PATH);
            }, null,
            () => this._dbus?.unexport());
    }

    disable() {
        this._enabled = false;
        for (const finish of this._pending ?? [])
            finish({ok: false, error: 'The desktop window connector was disabled.'});
        this._pending?.clear();
        this._dbus?.unexport();
        this._dbus = null;
        if (this._created)
            global.display.disconnect(this._created);
        this._created = 0;
        if (this._busOwner)
            Gio.bus_unown_name(this._busOwner);
        this._busOwner = 0;
        this._windows?.clear();
        this._session = null;
    }

    // Match Orchestra's app class as well as its title, so other windows whose
    // titles mention "orchestra" (e.g. a Claude chat) are left alone.
    _stick(window) {
        if (window.get_wm_class() !== 'chrome-127.0.0.1__-Default' ||
            !/orchestra/i.test(window.get_title() ?? ''))
            return false;
        if (!window.is_on_all_workspaces())
            window.stick();
        return true;
    }

    // The title arrives after the window does, so retry until it identifies itself.
    _watchStick(window) {
        if (this._stick(window))
            return;
        const signal = window.connect('notify::title', () => {
            if (this._stick(window))
                window.disconnect(signal);
        });
    }

    _available() {
        // GNOME normally disables user-session extensions on the lock screen.
        // Check explicitly as well, including the transition before disable().
        return this._enabled && !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter;
    }

    _allowed(window) {
        if (!window || window.skip_taskbar || window.is_override_redirect())
            return false;
        return [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG]
            .includes(window.get_window_type());
    }

    _currentWindows() {
        return global.display.list_all_windows().filter(window => this._allowed(window));
    }

    ListWindows() {
        if (!this._available())
            return JSON.stringify({session: null, windows: [], error: 'The desktop session is locked or unavailable.'});
        const tracker = Shell.WindowTracker.get_default();
        const windows = [];
        const current = new Map();
        for (const window of this._currentWindows()) {
            const id = String(window.get_stable_sequence());
            const app = tracker.get_window_app(window);
            current.set(id, window);
            windows.push({
                id,
                session: this._session,
                app_id: app?.get_id() ?? window.get_wm_class() ?? '',
                app_name: app?.get_name() ?? window.get_wm_class() ?? 'Application',
                title: window.get_title() ?? '',
                workspace: window.get_workspace()?.index() ?? -1,
                focused: global.display.focus_window === window,
                minimized: Boolean(window.minimized),
            });
        }
        this._windows = current;
        return JSON.stringify({session: this._session, windows, connector_version: VERSION});
    }

    ActivateWindowAsync([session, id], invocation) {
        const reply = result => invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(result)]));
        if (!this._available()) {
            reply({ok: false, error: 'The desktop session is locked or unavailable.'});
            return;
        }
        if (session !== this._session) {
            reply({ok: false, error: 'This focus target belongs to an earlier desktop session. Select its window again.'});
            return;
        }
        if (typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id)) {
            reply({ok: false, error: 'Invalid desktop window ID.'});
            return;
        }
        const window = this._windows.get(id);
        if (!window || !this._currentWindows().includes(window)) {
            reply({ok: false, error: 'The selected desktop window is no longer open. Select another window.'});
            return;
        }

        let complete = false;
        let focusSignal = 0;
        let closedSignal = 0;
        let timeout = 0;
        const finish = result => {
            if (complete)
                return;
            complete = true;
            if (focusSignal)
                global.display.disconnect(focusSignal);
            if (closedSignal)
                window.disconnect(closedSignal);
            if (timeout)
                GLib.source_remove(timeout);
            this._pending.delete(finish);
            reply(result);
        };
        const verifyFocus = () => {
            if (!this._available())
                finish({ok: false, error: 'The desktop session is locked or unavailable.'});
            else if (global.display.focus_window === window)
                finish({ok: true});
        };
        this._pending.add(finish);
        try {
            focusSignal = global.display.connect('notify::focus-window', verifyFocus);
            closedSignal = window.connect('unmanaged', () => {
                finish({ok: false, error: 'The selected desktop window closed before it could be focused.'});
            });
            timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                timeout = 0;
                verifyFocus();
                finish({ok: false, error: 'The desktop did not focus the selected window. Try again.'});
                return GLib.SOURCE_REMOVE;
            });
            if (window.minimized)
                window.unminimize();
            Main.activateWindow(window);
            verifyFocus();
        } catch {
            finish({ok: false, error: 'The selected desktop window could not be focused.'});
        }
    }
}
