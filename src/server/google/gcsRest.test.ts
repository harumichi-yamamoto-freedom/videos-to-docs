/**
 * Cloud Storage JSON API クライアント。`fetch` を差し替えて、送った要求と応答の解釈を確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
    getGoogleAccessToken: vi.fn(),
    invalidateGoogleAccessToken: vi.fn(),
}));

vi.mock('./accessToken', () => ({
    getGoogleAccessToken: doubles.getGoogleAccessToken,
    invalidateGoogleAccessToken: doubles.invalidateGoogleAccessToken,
}));

import { downloadObject, GcsRestError, getObjectMetadata, openObjectStream } from './gcsRest';

const BUCKET = 'synthetic-project.appspot.com';
const OBJECT = 'audio/GUEST/1700000000_会議 #1.mp3';
const ENCODED_OBJECT = encodeURIComponent(OBJECT);

interface RecordedRequest { url: string; method: string; authorization: string | null }
const requests: RecordedRequest[] = [];
let handler: (request: RecordedRequest, index: number) => Response | Promise<Response>;
const env = { ...process.env };

const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const mediaResponse = (chunks: string[], headers: Record<string, string> = {}): Response => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
        },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg', ...headers } });
};

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const reader = stream.getReader();
    const parts: Buffer[] = [];
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts).toString('utf8');
};

beforeEach(() => {
    vi.clearAllMocks();
    requests.length = 0;
    handler = () => json({});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = {
            url: String(input),
            method: init?.method ?? 'GET',
            authorization: new Headers(init?.headers).get('authorization'),
        };
        requests.push(request);
        return handler(request, requests.length - 1);
    }));
    doubles.getGoogleAccessToken.mockResolvedValue('access-token-1');
    delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    delete process.env.STORAGE_EMULATOR_HOST;
});

afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('getObjectMetadata', () => {
    it('object 名を 1 セグメントに符号化して問い合わせ、size を数値にして返す', async () => {
        handler = () => json({
            kind: 'storage#object', bucket: BUCKET, name: OBJECT, size: '8000000', contentType: 'audio/mpeg',
            generation: '1700000000000000', crc32c: 'AAAAAA==',
        });
        const metadata = await getObjectMetadata(BUCKET, OBJECT);
        expect(requests).toEqual([{
            url: `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${ENCODED_OBJECT}`,
            method: 'GET',
            authorization: 'Bearer access-token-1',
        }]);
        // `/` も %2F にする (符号化しないと別の API のパスとして解釈されうる)
        expect(requests[0].url).toContain('audio%2FGUEST%2F');
        expect(requests[0].url).not.toContain('alt=media');
        expect(metadata).toMatchObject({ bucket: BUCKET, name: OBJECT, sizeBytes: 8_000_000, contentType: 'audio/mpeg' });
        expect(metadata?.raw.generation).toBe('1700000000000000');
    });

    it('無ければ null (例外にしない)', async () => {
        handler = () => json({ error: { code: 404, message: 'No such object' } }, 404);
        await expect(getObjectMetadata(BUCKET, OBJECT)).resolves.toBeNull();
        expect(requests).toHaveLength(1);
    });

    it('size が読めなければ 0、contentType が無ければ省く', async () => {
        handler = () => json({ name: OBJECT, size: 'not-a-number' });
        const metadata = await getObjectMetadata(BUCKET, OBJECT);
        expect(metadata?.sizeBytes).toBe(0);
        expect(metadata?.contentType).toBeUndefined();
        expect(metadata?.bucket).toBe(BUCKET);
    });

    it('権限エラーは GcsRestError (やり直さない)', async () => {
        handler = () => json({ error: { code: 403, message: 'sa does not have storage.objects.get access' } }, 403);
        const error = await getObjectMetadata(BUCKET, OBJECT).catch(e => e);
        expect(error).toBeInstanceOf(GcsRestError);
        expect(error.httpStatus).toBe(403);
        expect(error.message).toContain('storage.objects.get');
        expect(requests).toHaveLength(1);
    });

    it('一時的な失敗 (5xx・429・通信エラー) はやり直す', async () => {
        vi.useFakeTimers();
        handler = (_request, index) => {
            if (index === 0) return json({ error: { message: 'backend error' } }, 503);
            if (index === 1) throw new TypeError('fetch failed');
            return json({ name: OBJECT, size: '5' });
        };
        const pending = getObjectMetadata(BUCKET, OBJECT);
        await vi.advanceTimersByTimeAsync(2000);
        await expect(pending).resolves.toMatchObject({ sizeBytes: 5 });
        expect(requests).toHaveLength(3);
    });

    it('一時的な失敗が続けば GcsRestError', async () => {
        vi.useFakeTimers();
        handler = () => json({ error: { message: 'backend error' } }, 500);
        const pending = getObjectMetadata(BUCKET, OBJECT).catch(e => e);
        await vi.advanceTimersByTimeAsync(2000);
        const error = await pending;
        expect(error).toBeInstanceOf(GcsRestError);
        expect(error.httpStatus).toBe(500);
        expect(requests).toHaveLength(3);
    });

    it('401 はトークンを作り直して 1 回だけやり直す', async () => {
        doubles.getGoogleAccessToken.mockResolvedValueOnce('stale-token').mockResolvedValue('fresh-token');
        handler = (request) => request.authorization === 'Bearer stale-token'
            ? json({ error: { message: 'Invalid Credentials' } }, 401)
            : json({ name: OBJECT, size: '1' });
        await expect(getObjectMetadata(BUCKET, OBJECT)).resolves.toMatchObject({ sizeBytes: 1 });
        expect(doubles.invalidateGoogleAccessToken).toHaveBeenCalledWith('stale-token');
        expect(requests.map(r => r.authorization)).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
    });

    it('メタデータの応答が JSON でなければ GcsRestError', async () => {
        handler = () => new Response('<html>', { status: 200 });
        await expect(getObjectMetadata(BUCKET, OBJECT)).rejects.toBeInstanceOf(GcsRestError);
    });
});

describe('openObjectStream', () => {
    it('?alt=media の response.body をそのまま返す (全量をメモリに載せない)', async () => {
        handler = () => mediaResponse(['chunk-1/', 'chunk-2/', 'chunk-3'], { 'content-length': '23' });
        const stream = await openObjectStream(BUCKET, OBJECT);
        expect(requests[0].url).toBe(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${ENCODED_OBJECT}?alt=media`);
        expect(stream.contentLength).toBe(23);
        expect(stream.contentType).toBe('audio/mpeg');
        expect(stream.body).toBeInstanceOf(ReadableStream);
        await expect(readAll(stream.body)).resolves.toBe('chunk-1/chunk-2/chunk-3');
    });

    it('Content-Length が無い・圧縮されているときは contentLength を返さない', async () => {
        handler = () => mediaResponse(['x']);
        expect((await openObjectStream(BUCKET, OBJECT)).contentLength).toBeUndefined();
        handler = () => mediaResponse(['x'], { 'content-length': '1', 'content-encoding': 'gzip' });
        expect((await openObjectStream(BUCKET, OBJECT)).contentLength).toBeUndefined();
    });

    it('無ければ GcsRestError (404)', async () => {
        handler = () => json({ error: { code: 404, message: 'No such object' } }, 404);
        const error = await openObjectStream(BUCKET, OBJECT).catch(e => e);
        expect(error).toBeInstanceOf(GcsRestError);
        expect(error.httpStatus).toBe(404);
    });

    it('権限エラーは GcsRestError (403)', async () => {
        handler = () => json({ error: { code: 403, message: 'forbidden' } }, 403);
        await expect(openObjectStream(BUCKET, OBJECT)).rejects.toMatchObject({ name: 'GcsRestError', httpStatus: 403 });
    });
});

describe('downloadObject', () => {
    it('本文を全て読んで Buffer で返す', async () => {
        handler = () => mediaResponse(['hello ', 'world'], { 'content-length': '11' });
        const bytes = await downloadObject(BUCKET, OBJECT);
        expect(Buffer.isBuffer(bytes)).toBe(true);
        expect(bytes.toString('utf8')).toBe('hello world');
    });

    it('空のオブジェクトは長さ 0 の Buffer', async () => {
        handler = () => mediaResponse([], { 'content-length': '0' });
        await expect(downloadObject(BUCKET, OBJECT)).resolves.toHaveLength(0);
    });

    it('途中で切れた本文 (Content-Length と合わない) は例外にする', async () => {
        handler = () => mediaResponse(['short'], { 'content-length': '500' });
        await expect(downloadObject(BUCKET, OBJECT)).rejects.toBeInstanceOf(GcsRestError);
    });

    it('読み取り中に通信が切れたら GcsRestError', async () => {
        handler = () => new Response(new ReadableStream<Uint8Array>({
            pull(controller) { controller.error(new TypeError('terminated')); },
        }), { status: 200 });
        await expect(downloadObject(BUCKET, OBJECT)).rejects.toBeInstanceOf(GcsRestError);
    });
});

describe('Storage エミュレータ', () => {
    it('FIREBASE_STORAGE_EMULATOR_HOST: http で繋ぎ、Bearer owner (トークンを取りに行かない)', async () => {
        process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
        handler = (request) => request.url.includes('alt=media')
            ? mediaResponse(['emulated'])
            : json({ name: OBJECT, size: '8' });
        await expect(getObjectMetadata(BUCKET, OBJECT)).resolves.toMatchObject({ sizeBytes: 8 });
        await expect(downloadObject(BUCKET, OBJECT)).resolves.toEqual(Buffer.from('emulated'));
        expect(requests.map(r => r.url)).toEqual([
            `http://127.0.0.1:9199/storage/v1/b/${BUCKET}/o/${ENCODED_OBJECT}`,
            `http://127.0.0.1:9199/storage/v1/b/${BUCKET}/o/${ENCODED_OBJECT}?alt=media`,
        ]);
        expect(requests.map(r => r.authorization)).toEqual(['Bearer owner', 'Bearer owner']);
        expect(doubles.getGoogleAccessToken).not.toHaveBeenCalled();
    });

    it('STORAGE_EMULATOR_HOST (スキームつき) も受ける', async () => {
        process.env.STORAGE_EMULATOR_HOST = 'http://localhost:9199/';
        handler = () => json({ name: OBJECT, size: '1' });
        await getObjectMetadata(BUCKET, OBJECT);
        expect(requests[0].url).toBe(`http://localhost:9199/storage/v1/b/${BUCKET}/o/${ENCODED_OBJECT}`);
    });
});
