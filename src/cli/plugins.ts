import { defaultCacheDir, IndexClient } from '../index-client/index-client.js';
import { listPlugins } from '../plugins/plugins.js';
import { renderPluginsJson, renderPluginsText } from '../plugins/render.js';
import { EXIT, type ExitCode } from './exit-codes.js';

/** The plugins command line (P11.1): the plugins of the official index as a table or JSON. */

export interface PluginsCliValues {
    refresh?: boolean;
    json?: boolean;
}

export interface PluginsIo {
    stdout: (text: string) => void;
    env: NodeJS.ProcessEnv;
    version: string;
    index?: IndexClient;
}

export async function runPlugins(values: PluginsCliValues, io: PluginsIo): Promise<ExitCode> {
    const index = io.index ?? new IndexClient({ cacheDir: defaultCacheDir(io.env), userAgent: `autojs6-companion/${io.version}` });
    const list = await listPlugins({ index: () => index }, { refresh: values.refresh });
    io.stdout(values.json ? renderPluginsJson(list, { version: io.version }) : renderPluginsText(list));
    return EXIT.OK;
}
