/**
 * A JSON parser that keeps what JSON.parse loses and the format needs (pack-format-v1.md, section 3): an integer
 * (a number without a fraction or an exponent) is a bigint and any other number a number, so `393.0` is not an
 * integer; a duplicate key is an error unless [JsonOptions.duplicateKeys] is "last" (Python's json.loads, which
 * tools/settings/archive_inspect.py uses); NaN / Infinity are accepted only with [JsonOptions.nonFinite].
 * Objects have no prototype, so a key "__proto__" is an ordinary key.
 */
export type JsonValue = null | boolean | number | bigint | string | JsonValue[] | JsonObject;

export interface JsonObject {
    [key: string]: JsonValue;
}

export interface JsonOptions {
    duplicateKeys?: 'reject' | 'last';
    nonFinite?: boolean;
}

export class JsonSyntaxError extends Error {
    constructor(message: string, readonly position: number) {
        super(`${message} at position ${position}`);
        this.name = 'JsonSyntaxError';
    }
}

export class JsonDuplicateKeyError extends Error {
    constructor(readonly key: string) {
        super(`Duplicate key "${key}"`);
        this.name = 'JsonDuplicateKeyError';
    }
}

const WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

export function parseJson(text: string, options: JsonOptions = {}): JsonValue {
    const duplicates = options.duplicateKeys ?? 'reject';
    let i = 0;

    const fail = (message: string): never => {
        throw new JsonSyntaxError(message, i);
    };
    const skip = (): void => {
        while (i < text.length && WHITESPACE.has(text.charCodeAt(i))) {
            i++;
        }
    };

    const string = (): string => {
        // At the opening quote.
        i++;
        let out = '';
        let start = i;
        for (;;) {
            if (i >= text.length) {
                fail('Unterminated string');
            }
            const c = text.charCodeAt(i);
            if (c === 0x22) {
                out += text.slice(start, i);
                i++;
                return out;
            }
            if (c < 0x20) {
                fail('Control character in string');
            }
            if (c === 0x5c) {
                out += text.slice(start, i);
                const e = text[i + 1];
                if (e === 'u') {
                    const hex = text.slice(i + 2, i + 6);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                        fail('Invalid \\u escape');
                    }
                    out += String.fromCharCode(parseInt(hex, 16));
                    i += 6;
                } else if (e !== undefined && e in ESCAPES) {
                    out += ESCAPES[e];
                    i += 2;
                } else {
                    fail('Invalid escape');
                }
                start = i;
                continue;
            }
            i++;
        }
    };

    const value = (depth: number): JsonValue => {
        if (depth > 512) {
            fail('Too deeply nested');
        }
        skip();
        const c = text[i];
        if (c === '{') {
            i++;
            const obj = Object.create(null) as JsonObject;
            skip();
            if (text[i] === '}') {
                i++;
                return obj;
            }
            for (;;) {
                skip();
                if (text[i] !== '"') {
                    fail('Expected a property name');
                }
                const key = string();
                skip();
                if (text[i] !== ':') {
                    fail("Expected ':'");
                }
                i++;
                const v = value(depth + 1);
                if (Object.prototype.hasOwnProperty.call(obj, key) && duplicates === 'reject') {
                    throw new JsonDuplicateKeyError(key);
                }
                obj[key] = v;
                skip();
                if (text[i] === ',') {
                    i++;
                    continue;
                }
                if (text[i] === '}') {
                    i++;
                    return obj;
                }
                fail("Expected ',' or '}'");
            }
        }
        if (c === '[') {
            i++;
            const arr: JsonValue[] = [];
            skip();
            if (text[i] === ']') {
                i++;
                return arr;
            }
            for (;;) {
                arr.push(value(depth + 1));
                skip();
                if (text[i] === ',') {
                    i++;
                    continue;
                }
                if (text[i] === ']') {
                    i++;
                    return arr;
                }
                fail("Expected ',' or ']'");
            }
        }
        if (c === '"') {
            return string();
        }
        for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
            if (text.startsWith(word, i)) {
                i += word.length;
                return v;
            }
        }
        if (options.nonFinite) {
            for (const [word, v] of [['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity]] as const) {
                if (text.startsWith(word, i)) {
                    i += word.length;
                    return v;
                }
            }
        }
        NUMBER.lastIndex = i;
        const m = NUMBER.exec(text);
        if (m) {
            i += m[0].length;
            return m[1] === undefined && m[2] === undefined ? BigInt(m[0]) : Number(m[0]);
        }
        return fail('Expecting value');
    };

    const result = value(0);
    skip();
    if (i !== text.length) {
        fail('Extra data');
    }
    return result;
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJsonInteger(value: JsonValue | undefined): value is bigint {
    return typeof value === 'bigint';
}

/** A string literal as the settings layer of AutoJs6 writes it (SettingsJson: Gson's escapes, `/` unescaped). */
export function quoteJson(text: string): string {
    let out = '"';
    for (const ch of text) {
        const c = ch.codePointAt(0)!;
        switch (ch) {
            case '"':
                out += '\\"';
                break;
            case '\\':
                out += '\\\\';
                break;
            case '\t':
                out += '\\t';
                break;
            case '\b':
                out += '\\b';
                break;
            case '\n':
                out += '\\n';
                break;
            case '\r':
                out += '\\r';
                break;
            case '\f':
                out += '\\f';
                break;
            default:
                out += c < 0x20 || c === 0x2028 || c === 0x2029 ? `\\u${c.toString(16).padStart(4, '0')}` : ch;
        }
    }
    return out + '"';
}
