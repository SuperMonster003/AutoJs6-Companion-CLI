import { open, type FileHandle } from 'node:fs/promises';

/**
 * Bytes that can be read at any position: a file, a buffer, or a range of another source (a STORED entry of a pack is
 * such a range, so a package inside a pack is read without copying it out).
 */
export interface RandomAccessSource {
    readonly size: number;

    /** Reads up to [length] bytes at [position]; fewer only at the end of the source. */
    read(position: number, length: number): Promise<Buffer>;

    close(): Promise<void>;
}

export class FileSource implements RandomAccessSource {
    private constructor(private readonly handle: FileHandle, readonly size: number) {}

    static async open(path: string): Promise<FileSource> {
        const handle = await open(path, 'r');
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) {
                throw Object.assign(new Error(`${path} is not a file`), { code: 'EISDIR' });
            }
            return new FileSource(handle, stat.size);
        } catch (error) {
            await handle.close();
            throw error;
        }
    }

    async read(position: number, length: number): Promise<Buffer> {
        const wanted = Math.max(0, Math.min(length, this.size - position));
        const buffer = Buffer.alloc(wanted);
        let done = 0;
        while (done < wanted) {
            const { bytesRead } = await this.handle.read(buffer, done, wanted - done, position + done);
            if (bytesRead === 0) {
                break;
            }
            done += bytesRead;
        }
        return done === wanted ? buffer : buffer.subarray(0, done);
    }

    async close(): Promise<void> {
        await this.handle.close();
    }
}

export class BufferSource implements RandomAccessSource {
    constructor(private readonly buffer: Buffer) {}

    get size(): number {
        return this.buffer.length;
    }

    async read(position: number, length: number): Promise<Buffer> {
        return this.buffer.subarray(position, Math.min(this.buffer.length, position + length));
    }

    async close(): Promise<void> {}
}

/** [length] bytes of [source] from [offset]; closing it does not close [source]. */
export class SliceSource implements RandomAccessSource {
    constructor(private readonly source: RandomAccessSource, private readonly offset: number, readonly size: number) {}

    async read(position: number, length: number): Promise<Buffer> {
        const wanted = Math.max(0, Math.min(length, this.size - position));
        return this.source.read(this.offset + position, wanted);
    }

    async close(): Promise<void> {}
}

/** Calls [use] for every chunk of [length] bytes of [source] from [offset], in order. */
export async function forEachChunk(
    source: RandomAccessSource,
    offset: number,
    length: number,
    use: (chunk: Buffer) => void,
    chunkSize = 1024 * 1024,
): Promise<number> {
    let done = 0;
    while (done < length) {
        const chunk = await source.read(offset + done, Math.min(chunkSize, length - done));
        if (chunk.length === 0) {
            break;
        }
        use(chunk);
        done += chunk.length;
    }
    return done;
}
