/**
 * テスト専用: Firestore REST と Cloud Storage JSON API の、メモリ上の最小の代役 (`fetch` の差し替え)。
 *
 * ルートの統合寄りのテストで、`src/server/**` を実物のまま `fetch` の縁まで通すために使う
 * (以前は firebase-admin の SDK を縁として差し替えていた)。
 * 実物の意味論の確認は Firestore エミュレータのテスト (`rules-tests/server-firestore-rest.test.ts`) が担う。
 * ここは「REST 層が送った要求を、素直に解釈して状態へ反映する」だけ。
 *
 * 使い方:
 *   const fake = createFakeGoogleApis();
 *   vi.stubGlobal('fetch', fake.fetch);
 *   process.env.FIRESTORE_EMULATOR_HOST = FAKE_FIRESTORE_HOST;
 *   process.env.FIREBASE_STORAGE_EMULATOR_HOST = FAKE_STORAGE_HOST;
 */
import {
    decodeFields, decodeValue, encodeFields, Timestamp,
    type DocumentData, type FirestoreFields, type FirestoreValue, type FirestoreWrite,
} from './firestoreRest';

export const FAKE_FIRESTORE_HOST = 'firestore.fake.test:8080';
export const FAKE_STORAGE_HOST = 'storage.fake.test:9199';

export interface FakeStorageObject {
    /** null のときは本文の取得を 403 で失敗させる (想定外の失敗の再現用) */
    bytes: Buffer | null;
    /** メタデータの size (省略時は bytes の長さ)。メタと実体のずれを再現するために上書きできる */
    size?: string;
    contentType?: string;
}

export interface FakeGoogleApis {
    fetch: typeof fetch;
    /** 文書のパス (`rateLimits/uid-1`) → データ */
    docs: Map<string, DocumentData>;
    /** オブジェクト名 (`audio/GUEST/rec.mp3`) → 内容 */
    files: Map<string, FakeStorageObject>;
    /** 受けた要求の記録 */
    requests: Array<{ method: string; url: string; body?: unknown; authorization: string | null }>;
    reset(): void;
}

const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const errorJson = (httpStatus: number, status: string, message: string): Response =>
    json({ error: { code: httpStatus, message, status } }, httpStatus);

const getAtPath = (data: DocumentData, segments: string[]): unknown => {
    let current: unknown = data;
    for (const segment of segments) {
        if (current === null || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[segment];
    }
    return current;
};

const setAtPath = (data: DocumentData, segments: string[], value: unknown): void => {
    let current: Record<string, unknown> = data;
    for (const segment of segments.slice(0, -1)) {
        const next = current[segment];
        if (next === null || typeof next !== 'object' || Array.isArray(next)) current[segment] = {};
        current = current[segment] as Record<string, unknown>;
    }
    current[segments[segments.length - 1]] = value;
};

const deleteAtPath = (data: DocumentData, segments: string[]): void => {
    let current: unknown = data;
    for (const segment of segments.slice(0, -1)) {
        if (current === null || typeof current !== 'object') return;
        current = (current as Record<string, unknown>)[segment];
    }
    if (current !== null && typeof current === 'object') {
        delete (current as Record<string, unknown>)[segments[segments.length - 1]];
    }
};

export function createFakeGoogleApis(): FakeGoogleApis {
    const docs = new Map<string, DocumentData>();
    const files = new Map<string, FakeStorageObject>();
    const requests: FakeGoogleApis['requests'] = [];
    let transactionSeq = 0;

    const pathOf = (name: string): string => name.slice(name.indexOf('/documents/') + '/documents/'.length);

    const applyWrite = (write: FirestoreWrite): Response | null => {
        if (write.delete !== undefined) {
            docs.delete(pathOf(write.delete));
            return null;
        }
        if (!write.update) return errorJson(400, 'INVALID_ARGUMENT', 'unsupported write');
        const path = pathOf(write.update.name);
        const existing = docs.get(path);
        if (write.currentDocument?.exists === false && existing !== undefined) {
            return errorJson(409, 'ALREADY_EXISTS', 'Document already exists');
        }
        if (write.currentDocument?.exists === true && existing === undefined) {
            return errorJson(404, 'NOT_FOUND', 'No document to update');
        }
        const incoming = decodeFields(write.update.fields as FirestoreFields);
        let next: DocumentData;
        if (write.updateMask) {
            next = structuredCloneData(existing ?? {});
            for (const fieldPath of write.updateMask.fieldPaths ?? []) {
                const segments = fieldPath.split('.');
                const value = getAtPath(incoming, segments);
                if (value === undefined) deleteAtPath(next, segments);
                else setAtPath(next, segments, value);
            }
        } else {
            next = incoming;
        }
        for (const transform of write.updateTransforms ?? []) {
            setAtPath(next, transform.fieldPath.split('.'), Timestamp.fromMillis(Date.now()));
        }
        docs.set(path, next);
        return null;
    };

    const handleFirestore = (url: URL, body: Record<string, unknown>): Response => {
        const method = url.pathname.slice(url.pathname.lastIndexOf(':') + 1);
        if (method === 'batchGet') {
            const names = Array.isArray(body.documents) ? body.documents as string[] : [];
            const readTime = new Date(Date.now()).toISOString();
            return json(names.map(name => {
                const data = docs.get(pathOf(name));
                return data === undefined
                    ? { missing: name, readTime }
                    : { found: { name, fields: encodeFields(data), createTime: readTime, updateTime: readTime }, readTime };
            }));
        }
        if (method === 'beginTransaction') {
            transactionSeq += 1;
            return json({ transaction: Buffer.from(`fake-tx-${transactionSeq}`).toString('base64') });
        }
        if (method === 'rollback') return json({});
        if (method === 'commit') {
            const writes = Array.isArray(body.writes) ? body.writes as FirestoreWrite[] : [];
            // 途中で失敗したら全て取り消す (commit は全か無か)
            const snapshot = new Map([...docs].map(([key, value]) => [key, structuredCloneData(value)]));
            for (const write of writes) {
                const failure = applyWrite(write);
                if (failure) {
                    docs.clear();
                    for (const [key, value] of snapshot) docs.set(key, value);
                    return failure;
                }
            }
            return json({ commitTime: new Date(Date.now()).toISOString() });
        }
        if (method === 'runQuery') {
            const query = body.structuredQuery as {
                from?: Array<{ collectionId?: string }>;
                where?: { fieldFilter?: { field?: { fieldPath?: string }; value?: FirestoreValue } };
            };
            const collectionId = query.from?.[0]?.collectionId ?? '';
            const filter = query.where?.fieldFilter;
            const readTime = new Date(Date.now()).toISOString();
            const prefix = url.pathname.slice(url.pathname.indexOf('/v1/') + 4, url.pathname.lastIndexOf(':'));
            const results = [...docs]
                .filter(([path]) => path.split('/').length === 2 && path.startsWith(`${collectionId}/`))
                .filter(([, data]) => !filter
                    || getAtPath(data, (filter.field?.fieldPath ?? '').split('.')) === decodeValue(filter.value ?? {}))
                .map(([path, data]) => ({
                    document: {
                        name: `${prefix}/${path}`, fields: encodeFields(data), createTime: readTime, updateTime: readTime,
                    },
                    readTime,
                }));
            return json(results.length > 0 ? results : [{ readTime }]);
        }
        return errorJson(404, 'NOT_FOUND', `unknown method ${method}`);
    };

    const handleStorage = (url: URL): Response => {
        const match = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
        if (!match) return errorJson(404, 'NOT_FOUND', 'unknown storage path');
        const objectName = decodeURIComponent(match[2]);
        const file = files.get(objectName);
        if (!file) return errorJson(404, 'NOT_FOUND', 'No such object');
        if (url.searchParams.get('alt') === 'media') {
            if (file.bytes === null) return errorJson(403, 'PERMISSION_DENIED', 'forbidden (fake)');
            return new Response(new Uint8Array(file.bytes), {
                status: 200,
                headers: {
                    'content-type': file.contentType ?? 'application/octet-stream',
                    'content-length': String(file.bytes.length),
                },
            });
        }
        return json({
            kind: 'storage#object',
            bucket: decodeURIComponent(match[1]),
            name: objectName,
            size: file.size ?? String(file.bytes?.length ?? 0),
            ...(file.contentType !== undefined && { contentType: file.contentType }),
        });
    };

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) as unknown : undefined;
        requests.push({ method, url: url.toString(), body, authorization: headers.get('authorization') });

        if (url.host === FAKE_FIRESTORE_HOST && method === 'POST') {
            return handleFirestore(url, (body ?? {}) as Record<string, unknown>);
        }
        if (url.host === FAKE_STORAGE_HOST && method === 'GET') {
            return handleStorage(url);
        }
        throw new TypeError(`fakeGoogleApis: 想定外の要求 ${method} ${url.toString()}`);
    }) as typeof fetch;

    return {
        fetch: fakeFetch,
        docs,
        files,
        requests,
        reset() {
            docs.clear();
            files.clear();
            requests.length = 0;
            transactionSeq = 0;
        },
    };
}

/** Timestamp を保ったまま入れ子ごと複製する (structuredClone はクラスのインスタンスを素のオブジェクトにする) */
function structuredCloneData<T>(value: T): T {
    if (value instanceof Timestamp || value instanceof Uint8Array || value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) return value.map(structuredCloneData) as unknown as T;
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        copy[key] = structuredCloneData(item);
    }
    return copy as T;
}
