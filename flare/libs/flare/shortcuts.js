// Flare app metadata + shortcut installation helpers.

import { FlareError, invoke } from './native.js';

function assertApp(app) {
    if (typeof app !== 'string' || app.length === 0) {
        throw new FlareError('EINVAL', 'app must be a non-empty string');
    }
}

export const shortcuts = {
    /** Lists the apps installed in the Flare folder. */
    async apps() {
        return invoke('flare_apps_list');
    },

    /** Lists the app ids that currently have an installed shortcut. */
    async list() {
        return invoke('flare_shortcuts_list');
    },

    /** Installs a shortcut for the given app id. */
    async install(app) {
        assertApp(app);
        return invoke('flare_shortcuts_install', { app });
    },

    /** Removes the shortcut for the given app id. */
    async uninstall(app) {
        assertApp(app);
        return invoke('flare_shortcuts_uninstall', { app });
    }
};

export default shortcuts;
