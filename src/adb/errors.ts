/**
 * Errors of the adb layer. Each has a stable [code] and maps to an exit status of the command line (exit-codes.ts):
 * adb missing 10, no device 11, unauthorized 12, a device not ready (offline, no USB permission, recovery ...) 13,
 * the device selection (several devices without --serial, an unknown serial) 14, any other adb failure 15.
 */

export type AdbErrorCode = 'ADB_NOT_FOUND' | 'NO_DEVICE' | 'DEVICE_UNAUTHORIZED' | 'DEVICE_NOT_READY' | 'DEVICE_SELECTION' | 'ADB_FAILED';

export class AdbError extends Error {
    constructor(readonly code: AdbErrorCode, message: string, readonly hint?: string) {
        super(message);
        this.name = 'AdbError';
    }
}

export class AdbNotFoundError extends AdbError {
    constructor(readonly searched: string[], explicit?: string) {
        super(
            'ADB_NOT_FOUND',
            explicit ? `adb not found at ${explicit}` : 'adb not found',
            explicit
                ? 'Pass --adb with the path of adb (or of the platform-tools directory).'
                : 'Install Android SDK Platform-Tools and add them to PATH, set ANDROID_HOME, or pass --adb <path>.',
        );
        this.name = 'AdbNotFoundError';
    }
}

export class NoDeviceError extends AdbError {
    constructor() {
        super(
            'NO_DEVICE',
            'no device is connected',
            'Connect the device with USB debugging turned on (Developer options > USB debugging), or connect over Wi-Fi with adb connect.',
        );
        this.name = 'NoDeviceError';
    }
}

export class DeviceUnauthorizedError extends AdbError {
    constructor(readonly serial: string) {
        super(
            'DEVICE_UNAUTHORIZED',
            `device ${serial} has not authorized this computer`,
            'Unlock the device and allow USB debugging for this computer in the prompt on its screen (tick "Always allow from this computer"). ' +
                'Without a prompt, revoke the USB debugging authorizations in Developer options and reconnect.',
        );
        this.name = 'DeviceUnauthorizedError';
    }
}

export class DeviceNotReadyError extends AdbError {
    constructor(readonly serial: string, readonly state: string) {
        super(
            'DEVICE_NOT_READY',
            `device ${serial} is ${state}`,
            state.startsWith('no permissions')
                ? 'This user cannot open the USB device: on Linux add a udev rule for it (see https://developer.android.com/studio/run/device).'
                : state === 'offline'
                  ? 'Reconnect the device, or run adb kill-server and try again.'
                  : 'Start Android on the device normally and try again.',
        );
        this.name = 'DeviceNotReadyError';
    }
}

export class DeviceSelectionError extends AdbError {
    constructor(message: string, hint: string, readonly serials: string[] = []) {
        super('DEVICE_SELECTION', message, hint);
        this.name = 'DeviceSelectionError';
    }
}

export class AdbCommandError extends AdbError {
    constructor(message: string, readonly output = '', hint?: string) {
        super('ADB_FAILED', message, hint);
        this.name = 'AdbCommandError';
    }
}
