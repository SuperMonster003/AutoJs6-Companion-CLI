// A fake adb for the deploy tests: devices with packages, an AutoJs6 with the unattended entry (contract v1: info,
// apply, status, cancel; the private inbox through `exec-in ... content write`, the shared one through push and
// `exec-in ... >`), and a log of everything run. No device, no network.
import { readFileSync } from 'node:fs';
import { BufferSource, inspectSource, readApkInfo } from '../../dist/index.js';

const HOST = 'org.autojs.autojs6';

export function fakeDevice(serial, options = {}) {
    return {
        serial,
        state: options.state ?? 'device',
        sdk: options.sdk ?? 35,
        release: options.release ?? '15',
        abis: options.abis ?? ['x86_64'],
        model: options.model ?? 'sdk_gphone64_x86_64',
        packages: new Map(Object.entries(options.packages ?? {})),
        hostEntry: options.hostEntry ?? true,
        contentWrite: options.contentWrite ?? (options.sdk ?? 35) >= 30,
        failInstall: new Map(Object.entries(options.failInstall ?? {})),
        busy: options.busy ?? false,
        taskCode: options.taskCode ?? 'OK',
        inbox: new Map(),
        installs: [],
        shell: [],
        calls: [],
        applies: [],
        passwords: [],
        slimPacks: [],
        accessibility: options.accessibility ?? 'null',
        // The capabilities info names (T44); [] for an AutoJs6 before them.
        features: 'features' in options ? options.features : ['plugins'],
        task: null,
        nextTask: 1,
    };
}

function answer(json) {
    return { stdout: `Result: Bundle[{json=${JSON.stringify({ contract: 1, ...json })}}]\n` };
}

export class FakeAdb {
    constructor(devices) {
        this.devices = new Map(devices.map(d => [d.serial, d]));
        this.log = [];
    }

    async run(args) {
        this.log.push(args.join(' '));
        const r = await this.handle([...args]);
        return { code: r.code ?? 0, stdout: Buffer.from(r.stdout ?? ''), stderr: Buffer.from(r.stderr ?? ''), timedOut: false };
    }

    start(args) {
        this.log.push(args.join(' '));
        const device = this.devices.get(args[1]);
        const command = args[3];
        const chunks = [];
        let resolveResult;
        const result = new Promise(resolve => (resolveResult = resolve));
        const m = /^head -c (\d+) (?:\| content write --uri '?content:\/\/org\.autojs\.autojs6\.companion\/inbox\/([^' ]+)'?|> '?([^' ]+)'?)$/.exec(command);
        if (!m) throw new Error(`unexpected exec-in: ${command}`);
        const size = Number(m[1]);
        const name = m[2] ?? m[3].split('/').pop();
        const route = m[2] ? 'write' : 'push';
        let ended = false;
        const land = () => {
            const data = Buffer.concat(chunks);
            if (data.length === size) device.inbox.set(name, { data, route });
        };
        return {
            write: async c => {
                chunks.push(Buffer.from(c));
                land();
            },
            end: () => {
                if (ended) return;
                ended = true;
                resolveResult({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false });
            },
            kill: () => resolveResult({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }),
            result,
        };
    }

    async handle(args) {
        if (args[0] === 'devices') {
            return { stdout: `List of devices attached\n${[...this.devices.values()].map(d => `${d.serial}\t${d.state} product:sdk model:${d.model} device:emu transport_id:1`).join('\n')}\n\n` };
        }
        const [flag, serial, verb, ...rest] = args;
        if (flag !== '-s') throw new Error(`unexpected adb ${args.join(' ')}`);
        const d = this.devices.get(serial);
        if (!d) return { code: 1, stderr: `adb: device '${serial}' not found\n` };
        if (verb === 'install') {
            const apk = rest[rest.length - 1];
            const info = await readApkInfo(new BufferSource(readFileSync(apk)));
            d.installs.push(`${info.packageName}:${info.versionCode}`);
            const failure = d.failInstall.get(info.packageName);
            if (failure) return { code: 1, stdout: `Performing Streamed Install\nadb: failed to install ${apk}: Failure [${failure}: refused]\n` };
            const installed = d.packages.get(info.packageName);
            if (installed !== undefined && installed > info.versionCode) {
                return { code: 1, stdout: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n' };
            }
            d.packages.set(info.packageName, info.versionCode);
            return { stdout: 'Performing Streamed Install\nSuccess\n' };
        }
        if (verb === 'push') {
            const [local, remote] = rest;
            const data = readFileSync(local);
            d.inbox.set(remote.split('/').pop(), { data, route: 'push' });
            return { stdout: `${local}: 1 file pushed, 0 skipped. 10.0 MB/s (${data.length} bytes in 0.001s)\n` };
        }
        if (verb !== 'shell') throw new Error(`unexpected adb ${args.join(' ')}`);
        const line = rest.join(' ');
        d.shell.push(line);
        if (line === 'getprop') {
            return {
                stdout: [
                    `[ro.build.version.sdk]: [${d.sdk}]`,
                    `[ro.build.version.release]: [${d.release}]`,
                    `[ro.product.cpu.abilist]: [${d.abis.join(',')}]`,
                    `[ro.product.model]: [${d.model}]`,
                    '[ro.product.manufacturer]: [Google]',
                ].join('\n'),
            };
        }
        if (line === 'pm list packages --show-versioncode') {
            return { stdout: [...d.packages].map(([n, v]) => `package:${n} versionCode:${v}`).join('\n') + '\n' };
        }
        if (line === `dumpsys package ${HOST}`) {
            // As API 24 - 35 list a provider: "[authority]:" under ContentProvider Authorities (P8.1).
            if (!d.packages.has(HOST)) return { stdout: '' };
            return { stdout: `ContentProvider Authorities:\n${d.hostEntry ? `  [${HOST}.companion]:\n` : ''}Packages:\n  Package [${HOST}] (1a2b3c):\n    versionCode=${d.packages.get(HOST)}\n` };
        }
        if (line.startsWith('pm path ')) return { stdout: '' };
        if (line === 'content 2>&1') {
            return { stdout: `usage: adb shell content [subcommand] [options]\n\nusage: adb shell content call --uri <URI> --method <METHOD>\n${d.contentWrite ? 'usage: adb shell content write --uri <URI>\n' : ''}` };
        }
        if (line.startsWith('settings get secure enabled_accessibility_services')) return { stdout: `${d.accessibility}\n` };
        if (line.startsWith('settings put secure enabled_accessibility_services ')) {
            d.accessibility = line.slice('settings put secure enabled_accessibility_services '.length).replace(/^'|'$/g, '');
            return {};
        }
        if (line.startsWith('rm -f ')) {
            for (const m of line.matchAll(/'([^']+)'/g)) d.inbox.delete(m[1].split('/').pop());
            return {};
        }
        if (rest[0] === 'content' && rest[1] === 'call') return this.entry(d, rest);
        return {};
    }

    entry(d, args) {
        if (!d.packages.has(HOST) || !d.hostEntry) {
            return { stdout: `[ERROR] Unsupported operation: Could not find provider: ${HOST}.companion\n` };
        }
        const get = name => {
            const i = args.indexOf(name);
            return i < 0 ? undefined : args[i + 1];
        };
        const method = get('--method');
        const arg = get('--arg');
        const extras = {};
        args.forEach((a, i) => {
            if (a === '--extra') {
                const [key, , value] = args[i + 1].split(':');
                extras[key] = value;
            }
        });
        d.calls.push({ method, arg, extras });
        if (method === 'info') {
            return answer({
                ok: true,
                code: 'OK',
                host: { packageName: HOST, versionName: '6.8.1', versionCode: d.packages.get(HOST), sdk: d.sdk },
                inbox: `/storage/emulated/0/Android/data/${HOST}/files/companion/inbox`,
                inboxReady: true,
                inboxUri: `content://${HOST}.companion/inbox/`,
                inboxFiles: [...d.inbox].map(([name, f]) => ({ name, size: f.data.length, route: f.route })).sort((a, b) => a.name.localeCompare(b.name)),
                caller: { uid: 2000 },
                ...(d.features === null ? {} : { features: d.features }),
                task: d.busy ? { id: 'busy-task', state: 'running', phase: 'settings' } : null,
            });
        }
        if (method === 'apply') {
            let passwordFileDeleted = null;
            if (extras.passwordFile) {
                const pw = d.inbox.get(extras.passwordFile);
                d.inbox.delete(extras.passwordFile);
                if (!pw) return answer({ ok: false, code: 'PASSWORD_FILE_MISSING', detail: 'passwordFile: no such file in the inbox' });
                d.passwords.push(pw.data.toString('utf8'));
                passwordFileDeleted = true;
            }
            const pack = d.inbox.get(arg);
            if (!pack) return answer({ ok: false, code: 'NOT_FOUND', detail: 'arg: no such file in the inbox', passwordFileDeleted });
            d.applies.push({ pack: arg, extras });
            d.slimPacks.push(pack.data);
            d.inbox.delete(arg);
            const id = `0000000${d.nextTask++}-aaaa-bbbb-cccc-dddddddddddd`;
            d.task = { id, pack: pack.data, extras, polls: 0 };
            return answer({ ok: true, code: 'STARTED', taskId: id, passwordFileDeleted });
        }
        if (method === 'status') {
            if (!d.task || (arg && arg !== d.task.id)) return answer({ ok: false, code: 'NO_TASK', detail: 'arg: no such task' });
            d.task.polls++;
            return this.statusAnswer(d);
        }
        return answer({ ok: false, code: 'UNKNOWN_METHOD', detail: `method: ${method}` });
    }

    async statusAnswer(d) {
        const t = d.task;
        const record = { id: t.id, state: 'running', phase: 'verify', code: null, detail: null, createdAt: 1000, updatedAt: 1000, request: {}, progress: {}, result: null };
        if (t.polls < 2) return answer({ ok: true, code: 'OK', task: record });
        const inspected = await inspectSource(new BufferSource(t.pack));
        const m = inspected.manifest;
        const failed = d.taskCode !== 'OK';
        const sections = t.extras.sections ? t.extras.sections.split(',') : ['settings', 'permissions', 'files'];
        const result = {
            clean: true,
            retryable: false,
            cancelled: false,
            plugins: m.plugins.map(p => {
                const v = d.packages.get(p.packageName);
                return {
                    packageName: p.packageName,
                    action: v !== undefined ? 'SKIP' : 'INSTALL',
                    reason: v !== undefined ? (v === p.versionCode ? 'INSTALLED_SAME' : 'INSTALLED_NEWER') : 'PACK_VERSION',
                    outcome: v !== undefined ? 'SKIPPED' : 'NOT_INSTALLED',
                    packVersionCode: p.versionCode,
                    installedVersionCode: v ?? null,
                    ready: v !== undefined,
                    enabled: v !== undefined ? true : null,
                    replacement: null,
                };
            }),
            permissions: sections.includes('permissions')
                ? { state: 'DONE', entries: (m.permissions?.entries ?? []).map(id => ({ id, before: false, after: true })), missing: [], unsupported: [], accessibility: 'ALREADY_ON' }
                : { state: 'EXCLUDED', entries: [], missing: [], unsupported: [], accessibility: 'NOT_WANTED' },
            settings: {
                state: m.settings && sections.includes('settings') ? 'DONE' : 'NOT_IN_PACK',
                categories: t.extras.categories ? t.extras.categories.split(',') : ['appearance'],
                plugins: t.extras.plugins ? t.extras.plugins.split(',').filter(p => p !== 'com.example.absent.plugin') : [],
                locked: t.extras.passwordFile ? [] : ['credentials'],
                lockedPlugins: [],
                ignoredCategories: [],
                ...(t.extras.plugins !== undefined ? { ignoredPlugins: t.extras.plugins.split(',').filter(p => p === 'com.example.absent.plugin') } : {}),
                leftOut: t.extras.categories ? [] : ['developer'],
                leftOutPlugins: [],
                password: t.extras.passwordFile ? 'used' : 'none',
                imported: { categories: 1, written: 3, restored: 0, changed: 3, skips: 0, failedEffects: 0 },
                undoAvailable: true,
            },
            files: sections.includes('files') ? (m.files?.entries ?? []).map(f => ({ path: f.path, outcome: 'WRITTEN', failure: null, trashed: false })) : [],
            welcomeMarked: true,
        };
        return answer({
            ok: true,
            code: 'OK',
            task: { ...record, state: failed ? 'failed' : 'done', phase: 'finish', code: d.taskCode, detail: failed ? 'settings' : null, updatedAt: 22000, result: failed ? null : result },
        });
    }
}
