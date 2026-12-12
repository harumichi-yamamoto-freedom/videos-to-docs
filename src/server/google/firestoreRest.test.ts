/**
 * Firestore REST クライアント。`fetch` を差し替えて、送った要求の形と応答の解釈を確かめる。
 * 実物の Firestore の意味論 (前提条件・トランザクションの排他) は、エミュレータのテスト
 * (`rules-tests/server-firestore-rest.test.ts`) が担う。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
    getGoogleAccessToken: vi.fn(),
    invalidateGoogleAccessToken: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => doubles.logger }));
vi.mock('./accessToken', () => ({
    getGoogleAccessToken: doubles.getGoogleAccessToken,
    invalidateGoogleAccessToken: doubles.invalidateGoogleAccessToken,
}));

import { resetGoogleConfigCacheForTests } from './config';
import {
    autoId,
    decodeFields,
    decodeValue,
    encodeFieldPath,
    encodeFields,
    encodeValue,
    FieldValue,
    FirestoreRestClient,
    FirestoreRestError,
    getFirestoreRest,
    Timestamp,
    type FirestoreWrite,
    type Transaction,
} from './firestoreRest';

const PROJECT_ID = 'synthetic-project';
const EMULATOR_HOST = '127.0.0.1:8080';
const DB = `projects/${PROJECT_ID}/databases/(default)`;
const BASE = `http://${EMULATOR_HOST}/v1/${DB}`;
const nameOf = (path: string): string => `${DB}/documents/${path}`;
const READ_TIME = '2026-12-13T00:00:00.000000Z';

interface RecordedRequest {
    url: string;
    method: string;
    op: string;
    body: Record<string, unknown>;
    authorization: string | null;
}

const requests: RecordedRequest[] = [];
type Handler = (request: RecordedRequest, index: number) => Response | Promise<Response>;
let handler: Handler;
const env = { ...process.env };

const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const errorResponse = (httpStatus: number, status: string, message = 'synthetic error'): Response =>
    json({ error: { code: httpStatus, message, status } }, httpStatus);

/** よく使う応答: begin は連番の ID、batchGet は「無い」、commit / rollback は成功 */
const defaultHandler: Handler = (request) => {
    if (request.op === 'beginTransaction') {
        const count = requests.filter(r => r.op === 'beginTransaction').length;
        return json({ transaction: `tx-${count}` });
    }
    if (request.op === 'batchGet') {
        return json((request.body.documents as string[]).map(name => ({ missing: name, readTime: READ_TIME })));
    }
    if (request.op === 'runQuery') return json([{ readTime: READ_TIME }]);
    return json({});
};

const ops = (): string[] => requests.map(r => r.op);
const writesOf = (request: RecordedRequest): FirestoreWrite[] => request.body.writes as FirestoreWrite[];
const lastCommit = (): RecordedRequest => {
    const commits = requests.filter(r => r.op === 'commit');
    return commits[commits.length - 1];
};

/** 待ち時間なしのクライアント (やり直しの待ちを記録する) */
const sleeps: number[] = [];
const newClient = (): FirestoreRestClient => new FirestoreRestClient({
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
});

beforeEach(() => {
    vi.clearAllMocks();
    resetGoogleConfigCacheForTests();
    requests.length = 0;
    sleeps.length = 0;
    handler = defaultHandler;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const request: RecordedRequest = {
            url,
            method: init?.method ?? 'GET',
            op: url.slice(url.lastIndexOf(':') + 1),
            body: init?.body ? JSON.parse(String(init.body)) : {},
            authorization: new Headers(init?.headers).get('authorization'),
        };
        requests.push(request);
        return handler(request, requests.length - 1);
    }));
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID;
    process.env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
    for (const name of ['FIREBASE_SERVICE_ACCOUNT_JSON', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']) {
        delete process.env[name];
    }
});

afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('値コーデック', () => {
    it('JS の値 → REST の Value (数値は整数なら integerValue の文字列、それ以外は doubleValue)', () => {
        expect(encodeValue(null)).toEqual({ nullValue: null });
        expect(encodeValue(true)).toEqual({ booleanValue: true });
        expect(encodeValue('文字列')).toEqual({ stringValue: '文字列' });
        expect(encodeValue(42)).toEqual({ integerValue: '42' });
        expect(encodeValue(0)).toEqual({ integerValue: '0' });
        expect(encodeValue(-7)).toEqual({ integerValue: '-7' });
        expect(encodeValue(1_800_000_000_000)).toEqual({ integerValue: '1800000000000' });
        expect(encodeValue(1.5)).toEqual({ doubleValue: 1.5 });
        expect(encodeValue(2 ** 53)).toEqual({ doubleValue: 2 ** 53 });
        expect(encodeValue(NaN)).toEqual({ doubleValue: 'NaN' });
        expect(encodeValue(Infinity)).toEqual({ doubleValue: 'Infinity' });
        expect(encodeValue(-Infinity)).toEqual({ doubleValue: '-Infinity' });
        expect(encodeValue(-0)).toEqual({ doubleValue: '-0' });
        expect(encodeValue([1, 'a', null])).toEqual({
            arrayValue: { values: [{ integerValue: '1' }, { stringValue: 'a' }, { nullValue: null }] },
        });
        expect(encodeValue({ a: { b: false } })).toEqual({
            mapValue: { fields: { a: { mapValue: { fields: { b: { booleanValue: false } } } } } },
        });
        expect(encodeValue({})).toEqual({ mapValue: { fields: {} } });
        expect(encodeValue(new Date('2026-12-13T01:02:03.456Z'))).toEqual({ timestampValue: '2026-12-13T01:02:03.456Z' });
        expect(encodeValue(new Uint8Array([1, 2, 3]))).toEqual({ bytesValue: 'AQID' });
    });

    it('REST の Value → JS の値 (integerValue は文字列で来る・timestampValue は Timestamp)', () => {
        expect(decodeValue({ nullValue: null })).toBeNull();
        expect(decodeValue({ booleanValue: false })).toBe(false);
        expect(decodeValue({ integerValue: '1800000000000' })).toBe(1_800_000_000_000);
        expect(decodeValue({ integerValue: 5 })).toBe(5);
        expect(decodeValue({ doubleValue: 0.25 })).toBe(0.25);
        expect(decodeValue({ doubleValue: 'NaN' })).toBeNaN();
        expect(decodeValue({ doubleValue: '-Infinity' })).toBe(-Infinity);
        expect(decodeValue({ stringValue: '' })).toBe('');
        expect(decodeValue({ arrayValue: {} })).toEqual([]);
        expect(decodeValue({ mapValue: {} })).toEqual({});
        expect(decodeValue({ referenceValue: nameOf('users/u1') })).toBe(nameOf('users/u1'));
        expect(decodeValue({ geoPointValue: { latitude: 35.6, longitude: 139.7 } })).toEqual({ latitude: 35.6, longitude: 139.7 });
        expect(Buffer.from(decodeValue({ bytesValue: 'AQID' }) as Uint8Array)).toEqual(Buffer.from([1, 2, 3]));

        const timestamp = decodeValue({ timestampValue: '2026-12-13T01:02:03.456789Z' });
        expect(timestamp).toBeInstanceOf(Timestamp);
        expect((timestamp as Timestamp).toMillis()).toBe(Date.parse('2026-12-13T01:02:03.456Z'));
        expect(() => decodeValue({})).toThrow();
    });

    it('往復しても値が変わらない', () => {
        const original = {
            title: '合成の文書',
            count: 3,
            ratio: 0.125,
            big: 9_007_199_254_740_991,
            negative: -12,
            flag: true,
            nothing: null,
            tags: ['a', 'b', 1],
            nested: { stage: 'transcribing', deep: { list: [{ x: 1 }, { y: [1.5, 'z'] }], empty: {} } },
            emptyArray: [],
            createdAt: Timestamp.fromMillis(1_800_000_000_123),
            precise: new Timestamp(1_800_000_000, 123_456_789),
            '日本語のキー': 'ok',
            'key.with.dot': 1,
        };
        const decoded = decodeFields(JSON.parse(JSON.stringify(encodeFields(original))));
        expect(decoded).toEqual(original);
        expect(decoded.precise.nanoseconds).toBe(123_456_789);
        expect(decoded.createdAt.toMillis()).toBe(1_800_000_000_123);
    });

    it('undefined・FieldValue・クラスのインスタンスは値にできない (firebase-admin と同じ)', () => {
        expect(() => encodeValue(undefined)).toThrow(/undefined/);
        expect(() => encodeFields({ a: { b: undefined } })).toThrow(/a\.b/);
        expect(() => encodeValue([FieldValue.serverTimestamp()])).toThrow(/FieldValue/);
        expect(() => encodeValue(new Map())).toThrow();
        expect(() => encodeValue(new Date('invalid'))).toThrow();
    });

    it('Timestamp: Date / ミリ秒との相互変換と、firebase-admin と同じ JSON の形', () => {
        const timestamp = Timestamp.fromMillis(1_800_000_000_123);
        expect(timestamp.seconds).toBe(1_800_000_000);
        expect(timestamp.nanoseconds).toBe(123_000_000);
        expect(timestamp.toMillis()).toBe(1_800_000_000_123);
        expect(timestamp.toDate()).toEqual(new Date(1_800_000_000_123));
        expect(Timestamp.fromDate(new Date(1_800_000_000_123)).isEqual(timestamp)).toBe(true);
        // 文書サイズの見積もり (JSON.stringify) が変わらないよう、SDK と同じ項目名で持つ
        expect(JSON.parse(JSON.stringify({ at: timestamp }))).toEqual({
            at: { _seconds: 1_800_000_000, _nanoseconds: 123_000_000 },
        });
        expect(Timestamp.fromRfc3339('2026-12-13T10:00:00+09:00').toMillis()).toBe(Date.parse('2026-12-13T01:00:00Z'));
        expect(Timestamp.fromRfc3339('2026-12-13T01:00:00Z').toRfc3339()).toBe('2026-12-13T01:00:00Z');
        expect(new Timestamp(1_800_000_000, 5).toRfc3339()).toMatch(/\.000000005Z$/);
        expect(Timestamp.fromMillis(-1).toMillis()).toBe(-1);
        expect(() => Timestamp.fromRfc3339('yesterday')).toThrow();
    });

    it('項目パス: 英数字と _ 以外を含むセグメントはバッククォートで囲む', () => {
        expect(encodeFieldPath(['processingProgress', 'stage'])).toBe('processingProgress.stage');
        expect(encodeFieldPath(['a-b'])).toBe('`a-b`');
        expect(encodeFieldPath(['日本語', 'x'])).toBe('`日本語`.x');
        expect(encodeFieldPath(['a.b'])).toBe('`a.b`');
        expect(encodeFieldPath(['a`b\\c'])).toBe('`a\\`b\\\\c`');
        expect(encodeFieldPath(['1st'])).toBe('`1st`');
    });
});

describe('接続先と認証', () => {
    it('エミュレータ: http で繋ぎ、Authorization は Bearer owner (トークンを取りに行かない)', async () => {
        await newClient().doc('adminSettings/config').get();
        expect(requests[0].url).toBe(`${BASE}/documents:batchGet`);
        expect(requests[0].method).toBe('POST');
        expect(requests[0].authorization).toBe('Bearer owner');
        expect(doubles.getGoogleAccessToken).not.toHaveBeenCalled();
    });

    it('本番: firestore.googleapis.com へ、サービスアカウントのアクセストークンで繋ぐ', async () => {
        delete process.env.FIRESTORE_EMULATOR_HOST;
        doubles.getGoogleAccessToken.mockResolvedValue('access-token-1');
        await newClient().doc('adminSettings/config').get();
        expect(requests[0].url).toBe(`https://firestore.googleapis.com/v1/${DB}/documents:batchGet`);
        expect(requests[0].authorization).toBe('Bearer access-token-1');
    });

    it('本番: 401 はトークンを作り直して 1 回だけやり直す', async () => {
        delete process.env.FIRESTORE_EMULATOR_HOST;
        doubles.getGoogleAccessToken.mockResolvedValueOnce('stale-token').mockResolvedValue('fresh-token');
        handler = (request) => request.authorization === 'Bearer stale-token'
            ? errorResponse(401, 'UNAUTHENTICATED')
            : defaultHandler(request, 0);
        const snapshot = await newClient().doc('adminSettings/config').get();
        expect(snapshot.exists).toBe(false);
        expect(doubles.invalidateGoogleAccessToken).toHaveBeenCalledWith('stale-token');
        expect(requests.map(r => r.authorization)).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
    });

    it('本番: 401 が続けば UNAUTHENTICATED を投げる (無限にやり直さない)', async () => {
        delete process.env.FIRESTORE_EMULATOR_HOST;
        doubles.getGoogleAccessToken.mockResolvedValue('bad-token');
        handler = () => errorResponse(401, 'UNAUTHENTICATED');
        await expect(newClient().doc('adminSettings/config').get())
            .rejects.toMatchObject({ status: 'UNAUTHENTICATED', httpStatus: 401, code: 16 });
        expect(requests).toHaveLength(2);
    });

    it('プロジェクト ID が無ければ 503 not_configured (通信しない)', async () => {
        delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
        delete process.env.GOOGLE_CLOUD_PROJECT;
        delete process.env.GCLOUD_PROJECT;
        await expect(newClient().doc('adminSettings/config').get())
            .rejects.toMatchObject({ code: 'not_configured', status: 503 });
        expect(requests).toHaveLength(0);
    });

    it('getFirestoreRest は同じクライアントを返す', () => {
        expect(getFirestoreRest()).toBe(getFirestoreRest());
    });
});

describe('読み取り (get)', () => {
    it('文書のパスは URL でなく本文で渡し、見つかった文書を復号する', async () => {
        handler = (request) => json([{
            found: {
                name: (request.body.documents as string[])[0],
                fields: {
                    rateLimit: { mapValue: { fields: { documentsPerHour: { integerValue: '7' } } } },
                    updatedAt: { timestampValue: '2026-12-13T01:02:03.000Z' },
                },
                createTime: '2026-12-01T00:00:00Z',
                updateTime: '2026-12-13T01:02:03Z',
            },
            readTime: READ_TIME,
        }]);
        const snapshot = await newClient().doc('adminSettings/config').get();
        expect(requests[0].body).toEqual({ documents: [nameOf('adminSettings/config')] });
        expect(snapshot.exists).toBe(true);
        expect(snapshot.id).toBe('config');
        expect(snapshot.ref.path).toBe('adminSettings/config');
        expect(snapshot.data()).toEqual({
            rateLimit: { documentsPerHour: 7 },
            updatedAt: Timestamp.fromMillis(Date.parse('2026-12-13T01:02:03Z')),
        });
        expect(snapshot.updateTime?.toMillis()).toBe(Date.parse('2026-12-13T01:02:03Z'));
        // data() は呼ぶたびに新しいオブジェクト (呼び出し側が書き換えても影響しない)
        expect(snapshot.data()).not.toBe(snapshot.data());
    });

    it('無い文書は exists=false・data() は undefined', async () => {
        const snapshot = await newClient().collection('transcriptionJobs').doc('missing').get();
        expect(snapshot.exists).toBe(false);
        expect(snapshot.data()).toBeUndefined();
    });

    it('項目の無い文書は exists=true・data() は {}', async () => {
        handler = (request) => json([{ found: { name: (request.body.documents as string[])[0] }, readTime: READ_TIME }]);
        const snapshot = await newClient().doc('rateLimits/empty').get();
        expect(snapshot.exists).toBe(true);
        expect(snapshot.data()).toEqual({});
    });

    it('batchGet は応答の順序に依らず、渡した順で返す', async () => {
        handler = () => json([
            { found: { name: nameOf('c/2'), fields: { n: { integerValue: '2' } } }, readTime: READ_TIME },
            { missing: nameOf('c/1'), readTime: READ_TIME },
        ]);
        const client = newClient();
        const [first, second] = await client.batchGet([client.doc('c/1'), client.doc('c/2')]);
        expect(first.exists).toBe(false);
        expect(second.data()).toEqual({ n: 2 });
    });

    it('一時的な失敗 (503・通信エラー) は読み取りに限ってやり直す', async () => {
        handler = (request, index) => {
            if (index === 0) return errorResponse(503, 'UNAVAILABLE');
            if (index === 1) throw new TypeError('fetch failed');
            return defaultHandler(request, index);
        };
        const snapshot = await newClient().doc('rateLimits/x').get();
        expect(snapshot.exists).toBe(false);
        expect(requests).toHaveLength(3);
        expect(sleeps).toEqual([200, 400]);
    });

    it('権限エラーなどはやり直さず FirestoreRestError', async () => {
        handler = () => errorResponse(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions.');
        const error = await newClient().doc('rateLimits/x').get().catch(e => e);
        expect(error).toBeInstanceOf(FirestoreRestError);
        expect(error).toMatchObject({ status: 'PERMISSION_DENIED', code: 7, httpStatus: 403 });
        expect(requests).toHaveLength(1);
    });

    it('応答の配列の途中のエラー要素は例外にする', async () => {
        handler = () => json([{ error: { code: 500, message: 'stream broke', status: 'INTERNAL' } }]);
        await expect(newClient().doc('rateLimits/x').get()).rejects.toMatchObject({ status: 'INTERNAL' });
    });

    it('文書・コレクションのパスを検査する', () => {
        const client = newClient();
        expect(() => client.doc('transcriptions')).toThrow();
        expect(() => client.doc('transcriptions/a/b')).toThrow();
        expect(() => client.doc('transcriptions/..')).toThrow();
        expect(() => client.doc('transcriptions//x')).toThrow();
        expect(() => client.doc('')).toThrow();
        expect(() => client.collection('transcriptions').doc('')).toThrow();
        expect(() => client.collection('transcriptions').doc('a/b')).toThrow();
        expect(() => client.collection('transcriptions').doc('.')).toThrow();
        expect(() => client.collection('transcriptions/doc-1')).toThrow();
        expect(client.collection('transcriptions').doc('a/b/c').path).toBe('transcriptions/a/b/c');
        expect(client.doc('rateLimits/guest:0123456789abcdef').id).toBe('guest:0123456789abcdef');
    });
});

describe('作成 (create / 自動採番)', () => {
    it('自動採番の ID は英数字 20 桁で、毎回違う', () => {
        const ids = new Set(Array.from({ length: 200 }, () => autoId()));
        expect(ids.size).toBe(200);
        for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9]{20}$/);
        const ref = newClient().collection('transcriptions').doc();
        expect(ref.id).toMatch(/^[A-Za-z0-9]{20}$/);
        expect(ref.path).toBe(`transcriptions/${ref.id}`);
    });

    it('create は currentDocument.exists=false を付ける (二重作成の防止)', async () => {
        await newClient().doc('transcriptionJobs/job-1').create({ status: 'running', createdAt: FieldValue.serverTimestamp() });
        expect(requests[0].url).toBe(`${BASE}/documents:commit`);
        expect(writesOf(requests[0])).toEqual([{
            update: { name: nameOf('transcriptionJobs/job-1'), fields: { status: { stringValue: 'running' } } },
            updateTransforms: [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }],
            currentDocument: { exists: false },
        }]);
    });

    it('既に在れば 409 ALREADY_EXISTS を投げる (やり直さない)', async () => {
        handler = () => errorResponse(409, 'ALREADY_EXISTS', 'Document already exists');
        const error = await newClient().doc('transcriptionJobs/job-1').create({ status: 'running' }).catch(e => e);
        expect(error).toBeInstanceOf(FirestoreRestError);
        expect(error).toMatchObject({ status: 'ALREADY_EXISTS', code: 6, httpStatus: 409 });
        expect(requests).toHaveLength(1);
    });

    it('add は自動採番 + exists=false で作り、参照を返す', async () => {
        const ref = await newClient().collection('transcriptions').add({ title: 't' });
        const [write] = writesOf(requests[0]);
        expect(write.update?.name).toBe(nameOf(`transcriptions/${ref.id}`));
        expect(write.currentDocument).toEqual({ exists: false });
    });
});

describe('書き込み (set / update / delete)', () => {
    it('set (merge なし): マスクを付けず文書を丸ごと置き換える。サーバ時刻は updateTransforms へ', async () => {
        await newClient().doc('rateLimits/uid-1').set({
            windowStartMs: 1_800_000_000_000, count: 2, limit: 50, updatedAt: FieldValue.serverTimestamp(),
        });
        const [write] = writesOf(requests[0]);
        expect(write).toEqual({
            update: {
                name: nameOf('rateLimits/uid-1'),
                fields: {
                    windowStartMs: { integerValue: '1800000000000' },
                    count: { integerValue: '2' },
                    limit: { integerValue: '50' },
                },
            },
            updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
        });
        expect(write.updateMask).toBeUndefined();
        expect(write.currentDocument).toBeUndefined();
    });

    it('set (merge なし) では FieldValue.delete() を使えない (firebase-admin と同じ)', async () => {
        await expect(newClient().doc('c/d').set({ gone: FieldValue.delete() })).rejects.toThrow(/delete/);
        expect(requests).toHaveLength(0);
    });

    it('set (merge): updateMask は葉の項目・サーバ時刻は REQUEST_TIME・削除はマスクに載せて fields から外す', async () => {
        await newClient().doc('transcriptions/doc-1').set({
            transcription: '本文',
            status: 'completed',
            processingProgress: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        expect(writesOf(requests[0])).toEqual([{
            update: {
                name: nameOf('transcriptions/doc-1'),
                fields: { transcription: { stringValue: '本文' }, status: { stringValue: 'completed' } },
            },
            updateMask: { fieldPaths: ['transcription', 'status', 'processingProgress'] },
            updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
        }]);
    });

    it('set (merge): 入れ子の map は葉まで降りる (同じ map の他の項目を消さない)', async () => {
        await newClient().doc('transcriptions/doc-1').set({
            jobId: 'job-1',
            processingProgress: {
                stage: 'transcribing',
                stageObservedAt: FieldValue.serverTimestamp(),
                audioSec: 600,
            },
            'odd-key': { '日本語': [1, 2] },
            emptied: {},
        }, { merge: true });
        const [write] = writesOf(requests[0]);
        expect(write.updateMask).toEqual({
            fieldPaths: [
                'jobId', 'processingProgress.stage', 'processingProgress.audioSec', '`odd-key`.`日本語`', 'emptied',
            ],
        });
        expect(write.updateTransforms).toEqual([
            { fieldPath: 'processingProgress.stageObservedAt', setToServerValue: 'REQUEST_TIME' },
        ]);
        expect(write.update?.fields.processingProgress).toEqual({
            mapValue: { fields: { stage: { stringValue: 'transcribing' }, audioSec: { integerValue: '600' } } },
        });
        expect(write.currentDocument).toBeUndefined();
    });

    it('set (merge): サーバ時刻だけのときも、空の updateMask を付ける (付けないと文書を丸ごと消す意味になる)', async () => {
        await newClient().doc('transcriptionJobs/job-1').set({ statusCheckedAt: FieldValue.serverTimestamp() }, { merge: true });
        expect(writesOf(requests[0])).toEqual([{
            update: { name: nameOf('transcriptionJobs/job-1'), fields: {} },
            updateMask: { fieldPaths: [] },
            updateTransforms: [{ fieldPath: 'statusCheckedAt', setToServerValue: 'REQUEST_TIME' }],
        }]);
    });

    it('update: 渡したキーだけをマスクにし、文書が在ることを前提条件にする', async () => {
        await newClient().doc('transcriptionJobs/job-1').update({
            status: 'finalizing',
            updatedAt: FieldValue.serverTimestamp(),
            error: FieldValue.delete(),
            'processingProgress.stage': 'importing',
            qualityFailure: { failedGates: ['G4'], charCount: 10 },
        });
        expect(writesOf(requests[0])).toEqual([{
            update: {
                name: nameOf('transcriptionJobs/job-1'),
                fields: {
                    status: { stringValue: 'finalizing' },
                    processingProgress: { mapValue: { fields: { stage: { stringValue: 'importing' } } } },
                    qualityFailure: {
                        mapValue: {
                            fields: {
                                failedGates: { arrayValue: { values: [{ stringValue: 'G4' }] } },
                                charCount: { integerValue: '10' },
                            },
                        },
                    },
                },
            },
            updateMask: { fieldPaths: ['status', 'error', 'processingProgress.stage', 'qualityFailure'] },
            updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
            currentDocument: { exists: true },
        }]);
    });

    it('update: 文書が無ければ NOT_FOUND', async () => {
        handler = () => errorResponse(404, 'NOT_FOUND', 'No document to update');
        await expect(newClient().doc('transcriptionJobs/missing').update({ status: 'running' }))
            .rejects.toMatchObject({ status: 'NOT_FOUND', code: 5, httpStatus: 404 });
    });

    it('update: 空のデータ・入れ子の中の削除は受け付けない', async () => {
        const ref = newClient().doc('c/d');
        await expect(ref.update({})).rejects.toThrow();
        await expect(ref.update({ a: { b: FieldValue.delete() } })).rejects.toThrow(/最上位/);
        expect(requests).toHaveLength(0);
    });

    it('delete', async () => {
        await newClient().doc('rateLimits/uid-1').delete();
        expect(writesOf(requests[0])).toEqual([{ delete: nameOf('rateLimits/uid-1') }]);
    });

    it('書き込みは通信エラーでやり直さない (届いたか分からないため)。503 だけやり直す', async () => {
        handler = () => { throw new TypeError('socket hang up'); };
        await expect(newClient().doc('c/d').set({ a: 1 })).rejects.toMatchObject({ status: 'UNAVAILABLE', httpStatus: 0 });
        expect(requests).toHaveLength(1);

        requests.length = 0;
        handler = (request, index) => index === 0 ? errorResponse(503, 'UNAVAILABLE') : defaultHandler(request, index);
        await expect(newClient().doc('c/d').set({ a: 1 })).resolves.toBeUndefined();
        expect(requests).toHaveLength(2);

        requests.length = 0;
        handler = () => errorResponse(500, 'INTERNAL');
        await expect(newClient().doc('c/d').set({ a: 1 })).rejects.toMatchObject({ status: 'INTERNAL' });
        expect(requests).toHaveLength(1);
    });
});

describe('runQuery', () => {
    it('等値の where を StructuredQuery にして送り、文書を復号する', async () => {
        handler = () => json([
            {
                document: {
                    name: nameOf('transcriptionJobs/job-a'),
                    fields: { docId: { stringValue: 'doc-1' }, audioSec: { integerValue: '120' } },
                    createTime: '2026-12-13T00:00:00Z', updateTime: '2026-12-13T00:00:00Z',
                },
                readTime: READ_TIME,
            },
            { document: { name: nameOf('transcriptionJobs/job-b'), fields: { docId: { stringValue: 'doc-1' } } }, readTime: READ_TIME },
        ]);
        const snapshot = await newClient().collection('transcriptionJobs').where('docId', '==', 'doc-1').get();
        expect(requests[0].url).toBe(`${BASE}/documents:runQuery`);
        expect(requests[0].body).toEqual({
            structuredQuery: {
                from: [{ collectionId: 'transcriptionJobs' }],
                where: { fieldFilter: { field: { fieldPath: 'docId' }, op: 'EQUAL', value: { stringValue: 'doc-1' } } },
            },
        });
        expect(snapshot.size).toBe(2);
        expect(snapshot.empty).toBe(false);
        expect(snapshot.docs.map(doc => doc.id)).toEqual(['job-a', 'job-b']);
        expect(snapshot.docs[0].ref.path).toBe('transcriptionJobs/job-a');
        expect(snapshot.docs[0].data()).toEqual({ docId: 'doc-1', audioSec: 120 });
    });

    it('該当なし (readTime だけの応答) は空', async () => {
        const snapshot = await newClient().collection('transcriptionJobs').where('docId', '==', 'none').get();
        expect(snapshot.empty).toBe(true);
        expect(snapshot.docs).toEqual([]);
    });

    it('複数条件・並び順・件数上限', async () => {
        await newClient().collection('users')
            .where('email', '==', 'a@example.com').where('age', '>=', 20)
            .orderBy('createdAt', 'desc').limit(1).get();
        expect(requests[0].body).toEqual({
            structuredQuery: {
                from: [{ collectionId: 'users' }],
                where: {
                    compositeFilter: {
                        op: 'AND',
                        filters: [
                            { fieldFilter: { field: { fieldPath: 'email' }, op: 'EQUAL', value: { stringValue: 'a@example.com' } } },
                            { fieldFilter: { field: { fieldPath: 'age' }, op: 'GREATER_THAN_OR_EQUAL', value: { integerValue: '20' } } },
                        ],
                    },
                },
                orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
                limit: 1,
            },
        });
    });

    it('サブコレクションは親の文書の下へ問い合わせる', async () => {
        await newClient().doc('users/u 1').collection('items').get();
        expect(requests[0].url).toBe(`${BASE}/documents/users/u%201:runQuery`);
        expect((requests[0].body.structuredQuery as { from: unknown }).from).toEqual([{ collectionId: 'items' }]);
    });
});

describe('runTransaction', () => {
    const jobFound = (request: RecordedRequest, status: string): Response => json(
        (request.body.documents as string[]).map(name => ({
            found: { name, fields: { status: { stringValue: status } } }, readTime: READ_TIME,
        })),
    );

    it('beginTransaction → batchGet (transaction つき) → commit の順に呼ぶ', async () => {
        handler = (request, index) => request.op === 'batchGet' ? jobFound(request, 'running') : defaultHandler(request, index);
        const client = newClient();
        const ref = client.collection('transcriptionJobs').doc('job-1');
        const result = await client.runTransaction(async tx => {
            const snapshot = await tx.get(ref);
            expect(snapshot.data()).toEqual({ status: 'running' });
            tx.update(ref, { status: 'finalizing', updatedAt: FieldValue.serverTimestamp() });
            return 'claimed';
        });
        expect(result).toBe('claimed');
        expect(ops()).toEqual(['beginTransaction', 'batchGet', 'commit']);
        expect(requests[0].body).toEqual({ options: { readWrite: {} } });
        // 🔴 トランザクション内の読みは batchGet + transaction (文書 GET に ?transaction= を付ける形はエミュレータで止まる)
        expect(requests[1].url).toBe(`${BASE}/documents:batchGet`);
        expect(requests[1].body).toEqual({ documents: [nameOf('transcriptionJobs/job-1')], transaction: 'tx-1' });
        expect(requests[2].body).toEqual({
            transaction: 'tx-1',
            writes: [{
                update: { name: nameOf('transcriptionJobs/job-1'), fields: { status: { stringValue: 'finalizing' } } },
                updateMask: { fieldPaths: ['status'] },
                updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
                currentDocument: { exists: true },
            }],
        });
        for (const request of requests) {
            expect(request.method).toBe('POST');
            expect(request.url).not.toContain('transaction=');
        }
    });

    it('複数の文書への書き込みを 1 回の commit にまとめる (set / merge / create / delete)', async () => {
        const client = newClient();
        await client.runTransaction(async tx => {
            tx.set(client.doc('rateLimits/guest:abc'), { count: 1 });
            tx.set(client.doc('rateLimits/guest-total'), { hour: { count: 1 } }, { merge: true });
            tx.create(client.doc('a/new'), { x: 1 });
            tx.delete(client.doc('a/old'));
        });
        const writes = writesOf(lastCommit());
        expect(writes.map(write => write.update?.name ?? write.delete)).toEqual([
            nameOf('rateLimits/guest:abc'), nameOf('rateLimits/guest-total'), nameOf('a/new'), nameOf('a/old'),
        ]);
        expect(writes[0].updateMask).toBeUndefined();
        expect(writes[1].updateMask).toEqual({ fieldPaths: ['hour.count'] });
        expect(writes[2].currentDocument).toEqual({ exists: false });
    });

    it('書き込みが無くても commit する (読み取りの錠を手放す)', async () => {
        const client = newClient();
        await expect(client.runTransaction(async tx => {
            await tx.get(client.doc('rateLimits/uid-1'));
            return null;
        })).resolves.toBeNull();
        expect(ops()).toEqual(['beginTransaction', 'batchGet', 'commit']);
        expect(lastCommit().body).toEqual({ transaction: 'tx-1', writes: [] });
    });

    it('書き込みの後の読み取りは拒否する (Firestore の制約。firebase-admin と同じ)', async () => {
        const client = newClient();
        const ref = client.doc('rateLimits/uid-1');
        await expect(client.runTransaction(async tx => {
            tx.set(ref, { count: 1 });
            await tx.get(ref);
        })).rejects.toThrow(/reads to be executed before all writes/);
        expect(ops()).toEqual(['beginTransaction', 'rollback']);
    });

    it('ABORTED は待ってから fn ごとやり直し、前回の transaction を retryTransaction に渡す', async () => {
        let commits = 0;
        handler = (request, index) => {
            if (request.op === 'commit') {
                commits += 1;
                return commits <= 2 ? errorResponse(409, 'ABORTED', 'contention') : json({});
            }
            return defaultHandler(request, index);
        };
        const client = newClient();
        const ref = client.doc('transcriptionJobs/job-1');
        const fn = vi.fn(async (tx: Transaction) => {
            await tx.get(ref);
            tx.set(ref, { status: 'finalizing' }, { merge: true });
            return 'done';
        });
        await expect(client.runTransaction(fn)).resolves.toBe('done');

        expect(fn).toHaveBeenCalledTimes(3);
        expect(ops()).toEqual([
            'beginTransaction', 'batchGet', 'commit', 'rollback',
            'beginTransaction', 'batchGet', 'commit', 'rollback',
            'beginTransaction', 'batchGet', 'commit',
        ]);
        const begins = requests.filter(r => r.op === 'beginTransaction').map(r => r.body);
        expect(begins).toEqual([
            { options: { readWrite: {} } },
            { options: { readWrite: { retryTransaction: 'tx-1' } } },
            { options: { readWrite: { retryTransaction: 'tx-2' } } },
        ]);
        expect(requests.filter(r => r.op === 'rollback').map(r => r.body)).toEqual([
            { transaction: 'tx-1' }, { transaction: 'tx-2' },
        ]);
        // 待ち時間は 1 秒 → 1.5 秒 (firebase-admin と同じ指数バックオフ。random=0.5 で揺らぎなし)
        expect(sleeps).toEqual([1000, 1500]);
        expect(doubles.logger.warn).toHaveBeenCalledTimes(2);
    });

    it('ABORTED が続けば 5 回で諦めて、そのエラーを投げる', async () => {
        handler = (request, index) => request.op === 'commit'
            ? errorResponse(409, 'ABORTED', 'contention')
            : defaultHandler(request, index);
        const client = newClient();
        const fn = vi.fn(async () => 'never');
        const error = await client.runTransaction(fn).catch(e => e);
        expect(error).toBeInstanceOf(FirestoreRestError);
        expect(error).toMatchObject({ status: 'ABORTED', code: 10, httpStatus: 409 });
        expect(fn).toHaveBeenCalledTimes(5);
        expect(ops().filter(op => op === 'beginTransaction')).toHaveLength(5);
        expect(ops().filter(op => op === 'rollback')).toHaveLength(5);
        expect(sleeps).toEqual([1000, 1500, 2250, 3375]);
    });

    it('読み取りが ABORTED になったときも、ロールバックしてやり直す', async () => {
        let reads = 0;
        handler = (request, index) => {
            if (request.op === 'batchGet') {
                reads += 1;
                return reads === 1 ? errorResponse(409, 'ABORTED', 'lock timeout') : jobFound(request, 'running');
            }
            return defaultHandler(request, index);
        };
        const client = newClient();
        const ref = client.doc('transcriptionJobs/job-1');
        await expect(client.runTransaction(async tx => (await tx.get(ref)).data()?.status)).resolves.toBe('running');
        expect(ops()).toEqual(['beginTransaction', 'batchGet', 'rollback', 'beginTransaction', 'batchGet', 'commit']);
    });

    it('fn が投げた例外はやり直さず、ロールバックしてそのまま投げる', async () => {
        const client = newClient();
        const boom = new Error('synthetic failure in fn');
        const fn = vi.fn(async () => { throw boom; });
        await expect(client.runTransaction(fn)).rejects.toBe(boom);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(ops()).toEqual(['beginTransaction', 'rollback']);
        expect(sleeps).toEqual([]);
    });

    it('前提条件の失敗 (ALREADY_EXISTS / NOT_FOUND) はやり直さない', async () => {
        handler = (request, index) => request.op === 'commit'
            ? errorResponse(409, 'ALREADY_EXISTS', 'Document already exists')
            : defaultHandler(request, index);
        const client = newClient();
        const fn = vi.fn(async (tx: Transaction) => {
            tx.create(client.doc('a/b'), { x: 1 });
        });
        await expect(client.runTransaction(fn)).rejects.toMatchObject({ status: 'ALREADY_EXISTS' });
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('ロールバックの失敗は握りつぶす (元のエラーを隠さない)', async () => {
        handler = (request, index) => {
            if (request.op === 'rollback') return errorResponse(400, 'INVALID_ARGUMENT', 'already aborted');
            return defaultHandler(request, index);
        };
        const boom = new Error('synthetic failure in fn');
        await expect(newClient().runTransaction(async () => { throw boom; })).rejects.toBe(boom);
    });

    it('maxAttempts を指定できる', async () => {
        handler = (request, index) => request.op === 'commit'
            ? errorResponse(409, 'ABORTED')
            : defaultHandler(request, index);
        const fn = vi.fn(async () => undefined);
        await expect(newClient().runTransaction(fn, { maxAttempts: 2 })).rejects.toMatchObject({ status: 'ABORTED' });
        expect(fn).toHaveBeenCalledTimes(2);
    });
});
