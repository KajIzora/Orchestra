import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// GNOME caches this module for the Shell process lifetime. Keep saved targets
// valid across screen lock/unlock and connector reloads, but never across
// logout and a new Shell.
const WINDOW_SESSION = GLib.uuid_string_random();

// A thin loader. The connector lives in connector.js and is imported under its
// modification time, so after a new connector.js is copied in, disabling and
// enabling the extension runs it without signing out. Changing this file still
// needs a new login.
export default class OrchestraWindowFocus extends Extension {
    enable() {
        const file = this.dir.get_child('connector.js');
        const modified = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null)
            .get_modification_date_time().to_unix_usec();
        const load = this._load = import(`${file.get_uri()}?v=${modified}`).then(({Connector}) => {
            if (this._load !== load)
                return;
            this._connector = new Connector(WINDOW_SESSION);
            this._connector.enable();
        }).catch(error => logError(error, 'Orchestra window connector'));
    }

    disable() {
        this._load = null;
        this._connector?.disable();
        this._connector = null;
    }
}
