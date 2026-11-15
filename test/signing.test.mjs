// APK Signature Scheme v2 / v3 certificates (T6) on APKs built here; real packages are checked by
// scripts/online-check.mjs (an official release of the index, and the same package signed again).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BufferSource, checkApkSignature, OFFICIAL_SIGNERS, readApkSigners, V2_BLOCK_ID, V3_BLOCK_ID } from '../dist/index.js';
import { buildApk, sha256, signerSequence, signingBlock } from './helpers/zip.mjs';

const certA = Buffer.from('3082 certificate of signer A', 'latin1');
const certB = Buffer.from('3082 certificate of signer B', 'latin1');
const chain = Buffer.from('3082 an intermediate certificate', 'latin1');

test('v2 only: the first certificate of each signer', async () => {
    const apk = buildApk(signingBlock([[V2_BLOCK_ID, signerSequence([[certA, chain]])]]));
    const signers = await readApkSigners(new BufferSource(apk));
    assert.equal(signers.scheme, 'v2');
    assert.deepEqual(signers.signerSha256, [sha256(certA)]);
    assert.deepEqual(signers.v2[0].certificates, [sha256(certA), sha256(chain)]);
    assert.equal(signers.v3, null);
});

test('v3 and v2: the v3 signer counts (apkContentsSigners after a key rotation)', async () => {
    const apk = buildApk(
        signingBlock([
            [V2_BLOCK_ID, signerSequence([[certA]])],
            [0x42726577, Buffer.alloc(4096)], // the verity padding block
            [V3_BLOCK_ID, signerSequence([[certB]], true)],
        ]),
    );
    const signers = await readApkSigners(new BufferSource(apk));
    assert.equal(signers.scheme, 'v3');
    assert.deepEqual(signers.signerSha256, [sha256(certB)]);
    assert.equal(signers.v3[0].minSdk, 24);
    assert.equal(signers.v3[0].maxSdk, 0x7fffffff);
    assert.deepEqual(signers.v2[0].certificates, [sha256(certA)]);
});

test('official when a signer certificate is in the official set; unofficial otherwise', async () => {
    const apk = new BufferSource(buildApk(signingBlock([[V3_BLOCK_ID, signerSequence([[certA]], true)]])));
    assert.deepEqual(await checkApkSignature(apk, new Set([sha256(certA)])), { status: 'official', scheme: 'v3', signerSha256: [sha256(certA)] });
    assert.equal((await checkApkSignature(apk)).status, 'unofficial');
    assert.equal(OFFICIAL_SIGNERS.has('31a681fcfffb3e428420cae280ded89292b12a3b0f59e19b7a73e32a8ae4c213'), true);
});

test('no v2 / v3 block (v1 only or unsigned) cannot be checked on the PC and is unverifiable (T6)', async () => {
    const unsigned = await checkApkSignature(new BufferSource(buildApk()));
    assert.equal(unsigned.status, 'unverifiable');
    assert.match(unsigned.reason, /no APK Signature Scheme v2 \/ v3 block/);
    const onlyOther = await checkApkSignature(new BufferSource(buildApk(signingBlock([[0x42726577, Buffer.alloc(16)]]))));
    assert.equal(onlyOther.status, 'unverifiable');
});

test('a malformed signing block or a file that is not a zip is unverifiable, never official', async () => {
    const block = signingBlock([[V2_BLOCK_ID, signerSequence([[certA]])]]);
    const bad = Buffer.from(block);
    bad.writeBigUInt64LE(5n, 0); // the two sizes of the block differ
    assert.equal((await checkApkSignature(new BufferSource(buildApk(bad)), new Set([sha256(certA)]))).status, 'unverifiable');
    const cut = Buffer.from(block);
    cut.writeUInt32LE(0xffff, 8 + 8 + 4); // the signer sequence runs past its pair
    assert.equal((await checkApkSignature(new BufferSource(buildApk(cut)), new Set([sha256(certA)]))).status, 'unverifiable');
    assert.equal((await checkApkSignature(new BufferSource(Buffer.from('not an apk')))).status, 'unverifiable');
});
