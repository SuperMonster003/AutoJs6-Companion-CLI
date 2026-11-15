import * as zlib from 'node:zlib';

// zlib.crc32 exists from Node.js 22.2; the table is the fallback for 22.0 / 22.1 ("engines" allows them).
const native = (zlib as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;

let table: Uint32Array | undefined;

function crcTable(): Uint32Array {
    if (!table) {
        table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) {
                c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            }
            table[n] = c >>> 0;
        }
    }
    return table;
}

/** The CRC-32 of zip (ISO 3309) of [data], continuing from [value]. */
export function crc32(data: Uint8Array, value = 0): number {
    if (native) {
        return native(data, value) >>> 0;
    }
    return crc32Table(data, value);
}

/** The table implementation, exported for the test that compares it with zlib.crc32. */
export function crc32Table(data: Uint8Array, value = 0): number {
    const t = crcTable();
    let c = ~value >>> 0;
    for (let i = 0; i < data.length; i++) {
        c = t[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return ~c >>> 0;
}
