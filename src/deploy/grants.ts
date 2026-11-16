/**
 * Permissions granted with adb before `apply` (T17, appendix G of the roadmap). The unattended entry only reads
 * permissions (contract 5.2.2), so the command line grants the entries of the pack's permission profile that adb can
 * grant; the others are left for the device ("on the device"). P8.2 measured every adb way below on API 24, 25, 31, 33
 * and 35 (emulators, Sony, MIUI 14, HyperOS 2, ColorOS 15): each took effect and the device and AutoJs6 read it back,
 * so none of them became a hint.
 */

/** Components of AutoJs6 (org.autojs.autojs6) that permissions name. */
export const ACCESSIBILITY_SERVICE = 'org.autojs.autojs.core.accessibility.AccessibilityServiceUsher';
export const NOTIFICATION_LISTENER = 'org.autojs.autojs.core.notification.NotificationListenerService';

/** Entries of the permission wizard without a reliable adb way (T17). */
export const ON_DEVICE_ONLY: ReadonlySet<string> = new Set(['xiaomi_background_popup', 'vivo_background_popup', 'shizuku', 'local_network']);

export interface GrantStep {
    /** A permission wizard id, or `accessibility_service` for the service the pack wants on. */
    id: string;
    /**
     * `adb` with [commands] (each run with `adb shell`), `not-needed` on this API level, `on-device` without an adb
     * way, `accessibility` for the service (the secure setting is extended, not replaced).
     */
    kind: 'adb' | 'not-needed' | 'on-device' | 'accessibility';
    commands: string[][];
    /** Why it is granted although the profile does not list it (files need storage access, T33). */
    reason?: 'files';
}

export const ACCESSIBILITY_ID = 'accessibility_service';

/** The adb commands of a permission wizard entry for AutoJs6 [pkg] on API level [sdk]; null without an adb way. */
export function grantCommands(id: string, pkg: string, sdk: number): string[][] | null {
    switch (id) {
        case 'post_notifications':
            return sdk >= 33 ? [['pm', 'grant', pkg, 'android.permission.POST_NOTIFICATIONS']] : [];
        case 'all_files_access':
            return sdk >= 30
                ? [['appops', 'set', pkg, 'MANAGE_EXTERNAL_STORAGE', 'allow']]
                : [
                      ['pm', 'grant', pkg, 'android.permission.READ_EXTERNAL_STORAGE'],
                      ['pm', 'grant', pkg, 'android.permission.WRITE_EXTERNAL_STORAGE'],
                  ];
        case 'ignore_battery_optimizations':
            return [['dumpsys', 'deviceidle', 'whitelist', `+${pkg}`]];
        case 'display_over_other_apps':
            return [['appops', 'set', pkg, 'SYSTEM_ALERT_WINDOW', 'allow']];
        case 'usage_stats':
            return [['appops', 'set', pkg, 'GET_USAGE_STATS', 'allow']];
        case 'write_system_settings':
            return [['appops', 'set', pkg, 'WRITE_SETTINGS', 'allow']];
        case 'write_secure_settings':
            return [['pm', 'grant', pkg, 'android.permission.WRITE_SECURE_SETTINGS']];
        case 'project_media':
            return [['appops', 'set', pkg, 'PROJECT_MEDIA', 'allow']];
        case 'notification_access':
            // `cmd notification allow_listener` exists from Android 8.1; older systems: on the device.
            return sdk >= 27 ? [['cmd', 'notification', 'allow_listener', `${pkg}/${NOTIFICATION_LISTENER}`]] : null;
        default:
            return null;
    }
}

/**
 * The grants for a pack: its permission entries, the accessibility service when it wants it on, and storage access
 * when files are written (T33: the files part fails with ACCESS without it, even when the profile lacks it).
 */
export function grantPlan(options: { ids: readonly string[]; accessibility: boolean; storageForFiles: boolean; pkg: string; sdk: number }): GrantStep[] {
    const steps: GrantStep[] = [];
    const ids = [...options.ids];
    const addStorage = options.storageForFiles && !ids.includes('all_files_access');
    if (addStorage) ids.push('all_files_access');
    for (const id of ids) {
        const commands = ON_DEVICE_ONLY.has(id) ? null : grantCommands(id, options.pkg, options.sdk);
        const step: GrantStep =
            commands === null ? { id, kind: 'on-device', commands: [] } : commands.length === 0 ? { id, kind: 'not-needed', commands: [] } : { id, kind: 'adb', commands };
        if (addStorage && id === 'all_files_access') step.reason = 'files';
        steps.push(step);
    }
    if (options.accessibility) {
        steps.push({ id: ACCESSIBILITY_ID, kind: 'accessibility', commands: [] });
    }
    return steps;
}

/** Whether the output of a grant command reports a failure (pm and appops print errors with exit status 0 on some systems). */
export function grantFailed(code: number | null, output: string): boolean {
    return (code !== 0 && code !== null) || /Exception|Error:|^Error|Unknown (?:package|operation|command)|not (?:allowed|found)|Security/im.test(output);
}

/** The value of `enabled_accessibility_services` with the service of [pkg] added (null and empty values are empty). */
export function withAccessibilityService(current: string, pkg: string): { value: string; already: boolean } {
    const component = `${pkg}/${ACCESSIBILITY_SERVICE}`;
    const trimmed = current.trim();
    const list = trimmed === '' || trimmed === 'null' ? [] : trimmed.split(':').filter(Boolean);
    if (list.includes(component)) return { value: list.join(':'), already: true };
    return { value: [...list, component].join(':'), already: false };
}
