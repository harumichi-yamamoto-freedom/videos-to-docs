/**
 * Firestore の REST クライアント (firebase-admin/firestore の置き換え)。
 *
 * `fetch` だけで動くので、Node (Vercel) と Cloudflare Workers の両方で使える。
 * 呼び出し側のロジックを変えずに移すため、Admin SDK と同じ形の薄い窓口を用意している:
 *
 *   const db = getFirestoreRest();
 *   const ref = db.collection('transcriptionJobs').doc(jobId);
 *   await db.runTransaction(async tx => {
 *       const snap = await tx.get(ref);
 *       tx.set(ref, { status: 'finalizing', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
 *   });
 *
 * Admin SDK との対応:
 *   | Admin SDK                          | REST                                                              |
 *   | ref.get() / tx.get(ref)            | `documents:batchGet` (トランザクション内は `transaction` を付ける)  |
 *   | ref.set(data)                      | `documents:commit` の `update` (マスク無し = 文書を丸ごと置き換え)  |
 *   | ref.set(data, { merge: true })     | `update` + `updateMask` (葉の項目だけ。SDK の DocumentMask と同じ)  |
 *   | ref.update(data)                   | `update` + `updateMask` + `currentDocument.exists = true`          |
 *   | ref.create(data)                   | `update` + `currentDocument.exists = false` (在れば 409 ALREADY_EXISTS) |
 *   | FieldValue.serverTimestamp()       | `updateTransforms: [{ fieldPath, setToServerValue: 'REQUEST_TIME' }]` |
 *   | FieldValue.delete()                | `updateMask` に載せて `fields` から外す                             |
 *   | query.where(...).get()             | `documents:runQuery`                                               |
 *   | db.runTransaction(fn)              | `:beginTransaction` → fn → `:commit`。ABORTED 等は待ってやり直す (最大 5 回)。失敗時は `:rollback` |
 *
 * 🔴 文書のパスは URL に載せず、必ず JSON の本文 (`documents` / `writes[].update.name`) で渡す。
 *    利用者が指定した文書 ID が URL のパスとして解釈される余地を無くすため。
 *    (Phase 0 の実測: エミュレータは `GET …/documents/<path>?transaction=<id>` に応答を返さず止まる。
 *    トランザクション内の読みは必ず `documents:batchGet` を使う。Admin SDK も BatchGetDocuments を使う)
 * 🔴 `FIRESTORE_EMULATOR_HOST` が在るときは `http://<host>` へ `Authorization: Bearer owner` で繋ぐ。
 */
import { createLogger } from '@/lib/logger';
import { getGoogleAccessToken, invalidateGoogleAccessToken } from './accessToken';
import { EMULATOR_BEARER_TOKEN, getFirestoreEmulatorHost, getGoogleProjectId } from './config';

const logger = createLogger('server/google/firestoreRest');

const FIRESTORE_ORIGIN = 'https://firestore.googleapis.com';
const DEFAULT_DATABASE_ID = '(default)';
const REQUEST_TIMEOUT_MS = 30_000;
/** 読み取り系の一時失敗 (通信エラー・5xx) をやり直す回数 (初回を含む) */
const READ_ATTEMPTS = 3;
const READ_RETRY_BASE_MS = 200;

/** トランザクションの最大試行回数 (Admin SDK の既定と同じ) */
export const DEFAULT_TRANSACTION_MAX_ATTEMPTS = 5;
/** やり直しの待ち時間 (Admin SDK の ExponentialBackoff と同じ値: 初回 1 秒・1.5 倍・上限 60 秒・±50% の揺らぎ) */
const BACKOFF_INITIAL_MS = 1000;
const BACKOFF_FACTOR = 1.5;
const BACKOFF_MAX_MS = 60_000;

/** Firestore の文書データ (Admin SDK の DocumentData と同じく、項目の型は呼び出し側が確かめる) */
export type DocumentData = { [field: string]: any };

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

/** gRPC のステータス名 → 番号 (Admin SDK のエラーの `code` と同じ番号) */
const GRPC_CODE: Record<string, number> = {
    CANCELLED: 1, UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, NOT_FOUND: 5, ALREADY_EXISTS: 6,
    PERMISSION_DENIED: 7, RESOURCE_EXHAUSTED: 8, FAILED_PRECONDITION: 9, ABORTED: 10, OUT_OF_RANGE: 11,
    UNIMPLEMENTED: 12, INTERNAL: 13, UNAVAILABLE: 14, DATA_LOSS: 15, UNAUTHENTICATED: 16,
};

/** 本文に status が無いときの HTTP ステータス → gRPC ステータス名 */
const statusFromHttp = (httpStatus: number): string => {
    switch (httpStatus) {
        case 400: return 'INVALID_ARGUMENT';
        case 401: return 'UNAUTHENTICATED';
        case 403: return 'PERMISSION_DENIED';
        case 404: return 'NOT_FOUND';
        case 409: return 'ABORTED';
        case 429: return 'RESOURCE_EXHAUSTED';
        case 499: return 'CANCELLED';
        case 501: return 'UNIMPLEMENTED';
        case 503: return 'UNAVAILABLE';
        case 504: return 'DEADLINE_EXCEEDED';
        default: return httpStatus >= 500 ? 'INTERNAL' : 'UNKNOWN';
    }
};

export class FirestoreRestError extends Error {
    /** gRPC のステータス名 (`ABORTED`・`ALREADY_EXISTS`・`NOT_FOUND` など) */
    readonly status: string;
    /** gRPC のステータス番号 (Admin SDK のエラーの `code` と同じ) */
    readonly code: number;
    /** HTTP ステータス。通信そのものに失敗したときは 0 */
    readonly httpStatus: number;

    constructor(status: string, message: string, httpStatus: number, options: { cause?: unknown } = {}) {
        super(`${status}: ${message}`, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'FirestoreRestError';
        this.status = status;
        this.code = GRPC_CODE[status] ?? GRPC_CODE.UNKNOWN;
        this.httpStatus = httpStatus;
    }
}

/**
 * トランザクション全体をやり直してよい失敗 (Admin SDK の runTransaction と同じ集合)。
 * ABORTED は競合。他は一時的な失敗で、やり直しても fn が今の状態を読み直すので安全。
 */
const TRANSACTION_RETRY_STATUSES = new Set([
    'ABORTED', 'CANCELLED', 'UNKNOWN', 'DEADLINE_EXCEEDED', 'INTERNAL', 'UNAVAILABLE', 'RESOURCE_EXHAUSTED',
]);

const isTransactionRetryable = (error: unknown): boolean =>
    error instanceof FirestoreRestError && TRANSACTION_RETRY_STATUSES.has(error.status);

// ---------------------------------------------------------------------------
// Timestamp / FieldValue
// ---------------------------------------------------------------------------

const MS_TO_NANOS = 1_000_000;
/** 0001-01-01T00:00:00Z 〜 9999-12-31T23:59:59Z (Firestore が受け付ける範囲) */
const MIN_SECONDS = -62135596800;
const MAX_SECONDS = 253402300799;

/**
 * Firestore のタイムスタンプ (Admin SDK の Timestamp と同じ形: `_seconds` / `_nanoseconds` と `toMillis()` / `toDate()`)。
 * 🔴 `JSON.stringify` したときの形も SDK と揃えている (文書サイズの見積もりが変わらないように)。
 */
export class Timestamp {
    readonly _seconds: number;
    readonly _nanoseconds: number;

    constructor(seconds: number, nanoseconds: number) {
        if (!Number.isInteger(seconds) || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
            throw new RangeError(`Timestamp の seconds が範囲外です: ${seconds}`);
        }
        if (!Number.isInteger(nanoseconds) || nanoseconds < 0 || nanoseconds > 999_999_999) {
            throw new RangeError(`Timestamp の nanoseconds が範囲外です: ${nanoseconds}`);
        }
        this._seconds = seconds;
        this._nanoseconds = nanoseconds;
    }

    get seconds(): number { return this._seconds; }
    get nanoseconds(): number { return this._nanoseconds; }

    static now(): Timestamp { return Timestamp.fromMillis(Date.now()); }

    static fromDate(date: Date): Timestamp { return Timestamp.fromMillis(date.getTime()); }

    static fromMillis(milliseconds: number): Timestamp {
        const seconds = Math.floor(milliseconds / 1000);
        const nanoseconds = Math.floor((milliseconds - seconds * 1000) * MS_TO_NANOS);
        return new Timestamp(seconds, nanoseconds);
    }

    /** SDK と同じく、Date へはナノ秒を四捨五入する (toMillis は切り捨て) */
    toDate(): Date { return new Date(this._seconds * 1000 + Math.round(this._nanoseconds / MS_TO_NANOS)); }

    toMillis(): number { return this._seconds * 1000 + Math.floor(this._nanoseconds / MS_TO_NANOS); }

    isEqual(other: Timestamp): boolean {
        return other instanceof Timestamp
            && other._seconds === this._seconds && other._nanoseconds === this._nanoseconds;
    }

    /** RFC 3339 (ナノ秒まで)。REST の `timestampValue` に使う */
    toRfc3339(): string {
        const base = new Date(this._seconds * 1000).toISOString().replace(/\.\d{3}Z$/, '');
        const fraction = this._nanoseconds === 0
            ? ''
            : `.${String(this._nanoseconds).padStart(9, '0').replace(/0+$/, '')}`;
        return `${base}${fraction}Z`;
    }

    /** RFC 3339 の文字列を読む。小数部は 9 桁 (ナノ秒) まで保つ */
    static fromRfc3339(text: string): Timestamp {
        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i.exec(text.trim());
        const millis = match ? Date.parse(`${match[1]}${match[3].toUpperCase()}`) : NaN;
        if (!match || !Number.isFinite(millis)) {
            throw new Error(`timestampValue を解釈できません: ${text}`);
        }
        const nanoseconds = match[2] ? Number(match[2].padEnd(9, '0')) : 0;
        return new Timestamp(Math.floor(millis / 1000), nanoseconds);
    }
}

type FieldValueKind = 'serverTimestamp' | 'delete';

/** 書き込み時の特別な値 (Admin SDK の FieldValue のうち、このアプリが使う 2 つ) */
export class FieldValue {
    private static serverTimestampSentinel?: FieldValue;
    private static deleteSentinel?: FieldValue;

    private constructor(readonly kind: FieldValueKind) {}

    /** 書き込みを受け付けたサーバの時刻を入れる (`updateTransforms` の `REQUEST_TIME`) */
    static serverTimestamp(): FieldValue {
        return (FieldValue.serverTimestampSentinel ??= new FieldValue('serverTimestamp'));
    }

    /** 項目を消す。`update()` か `set(..., { merge: true })` の最上位でだけ使える */
    static delete(): FieldValue {
        return (FieldValue.deleteSentinel ??= new FieldValue('delete'));
    }

    isEqual(other: FieldValue): boolean {
        return other instanceof FieldValue && other.kind === this.kind;
    }
}

// ---------------------------------------------------------------------------
// 値コーデック (REST の Value ⇔ JS の値)
// ---------------------------------------------------------------------------

/** REST の `Value` (https://firebase.google.com/docs/firestore/reference/rest/v1/Value) */
export interface FirestoreValue {
    nullValue?: null;
    booleanValue?: boolean;
    /** int64 は JSON では文字列で来る */
    integerValue?: string | number;
    /** NaN / Infinity は文字列で来る */
    doubleValue?: number | string;
    timestampValue?: string;
    stringValue?: string;
    /** base64 */
    bytesValue?: string;
    referenceValue?: string;
    geoPointValue?: { latitude?: number; longitude?: number };
    arrayValue?: { values?: FirestoreValue[] };
    mapValue?: { fields?: Record<string, FirestoreValue> };
}

export type FirestoreFields = Record<string, FirestoreValue>;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

const describePath = (path: readonly string[]): string => (path.length > 0 ? path.join('.') : '(root)');

/**
 * JS の値を REST の Value にする。
 * 数値は Admin SDK と同じ規則: 安全な整数は `integerValue` (文字列)、それ以外は `doubleValue`。
 * `undefined` と FieldValue は受け付けない (SDK と同じ。FieldValue は書き込みの組み立て側が先に取り除く)。
 */
export function encodeValue(value: unknown, path: readonly string[] = []): FirestoreValue {
    if (value === null) return { nullValue: null };
    if (value === undefined) {
        throw new Error(`Firestore の値に undefined は使えません (項目: ${describePath(path)})`);
    }
    if (typeof value === 'boolean') return { booleanValue: value };
    if (typeof value === 'string') return { stringValue: value };
    if (typeof value === 'number') {
        if (Number.isSafeInteger(value) && !Object.is(value, -0)) return { integerValue: String(value) };
        if (Number.isNaN(value)) return { doubleValue: 'NaN' };
        if (value === Infinity) return { doubleValue: 'Infinity' };
        if (value === -Infinity) return { doubleValue: '-Infinity' };
        if (Object.is(value, -0)) return { doubleValue: '-0' };
        return { doubleValue: value };
    }
    if (typeof value === 'bigint') return { integerValue: value.toString() };
    if (value instanceof Timestamp) return { timestampValue: value.toRfc3339() };
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
            throw new Error(`Firestore の値に不正な Date は使えません (項目: ${describePath(path)})`);
        }
        return { timestampValue: Timestamp.fromDate(value).toRfc3339() };
    }
    if (value instanceof FieldValue) {
        throw new Error(
            `FieldValue.${value.kind}() はこの位置では使えません (項目: ${describePath(path)}。配列の中では使えません)`,
        );
    }
    if (value instanceof Uint8Array) return { bytesValue: Buffer.from(value).toString('base64') };
    if (Array.isArray(value)) {
        return { arrayValue: { values: value.map((item, index) => encodeValue(item, [...path, String(index)])) } };
    }
    if (isPlainObject(value)) {
        return { mapValue: { fields: encodeFields(value, path) } };
    }
    throw new Error(`Firestore の値に変換できない型です (項目: ${describePath(path)})`);
}

/** プレーンなオブジェクトを REST の `fields` にする (FieldValue を含まないこと) */
export function encodeFields(data: Record<string, unknown>, path: readonly string[] = []): FirestoreFields {
    const fields: FirestoreFields = {};
    for (const [key, value] of Object.entries(data)) {
        fields[key] = encodeValue(value, [...path, key]);
    }
    return fields;
}

const decodeDouble = (raw: number | string): number => {
    if (typeof raw === 'number') return raw;
    if (raw === 'NaN') return NaN;
    if (raw === 'Infinity') return Infinity;
    if (raw === '-Infinity') return -Infinity;
    return Number(raw);
};

/**
 * REST の Value を JS の値にする。
 * `integerValue` は数値へ (Admin SDK と同じく 2^53 を超える値は精度を失う)、`timestampValue` は `Timestamp` へ。
 * `referenceValue` は文書のリソース名 (文字列) のまま、`bytesValue` は Buffer、`geoPointValue` は `{ latitude, longitude }`。
 */
export function decodeValue(value: FirestoreValue): unknown {
    if ('nullValue' in value) return null;
    if (value.booleanValue !== undefined) return value.booleanValue;
    if (value.integerValue !== undefined) return Number(value.integerValue);
    if (value.doubleValue !== undefined) return decodeDouble(value.doubleValue);
    if (value.timestampValue !== undefined) return Timestamp.fromRfc3339(value.timestampValue);
    if (value.stringValue !== undefined) return value.stringValue;
    if (value.bytesValue !== undefined) return Buffer.from(value.bytesValue, 'base64');
    if (value.referenceValue !== undefined) return value.referenceValue;
    if (value.geoPointValue !== undefined) {
        return { latitude: value.geoPointValue.latitude ?? 0, longitude: value.geoPointValue.longitude ?? 0 };
    }
    if (value.arrayValue !== undefined) return (value.arrayValue.values ?? []).map(decodeValue);
    if (value.mapValue !== undefined) return decodeFields(value.mapValue.fields);
    throw new Error(`未知の Firestore の値です: ${Object.keys(value).join(',') || '(空)'}`);
}

export function decodeFields(fields: FirestoreFields | undefined): DocumentData {
    const data: DocumentData = {};
    for (const [key, value] of Object.entries(fields ?? {})) {
        data[key] = decodeValue(value);
    }
    return data;
}

// ---------------------------------------------------------------------------
// 書き込みの組み立て
// ---------------------------------------------------------------------------

const SIMPLE_FIELD_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 項目パスを REST の表記にする (英数字と `_` 以外を含むセグメントはバッククォートで囲む) */
export function encodeFieldPath(segments: readonly string[]): string {
    return segments
        .map(segment => (SIMPLE_FIELD_SEGMENT.test(segment)
            ? segment
            : `\`${segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``))
        .join('.');
}

export interface FirestoreWrite {
    update?: { name: string; fields: FirestoreFields };
    delete?: string;
    updateMask?: { fieldPaths: string[] };
    updateTransforms?: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }>;
    currentDocument?: { exists?: boolean; updateTime?: string };
}

export interface SetOptions {
    /** true: 渡した項目だけを書き換える (他の項目は保つ) */
    merge?: boolean;
}

interface PreparedData {
    fields: FirestoreFields;
    /** サーバ時刻を入れる項目 */
    transforms: string[][];
    /** merge / update のときだけ: 書き換える項目 */
    mask: string[][];
}

type WriteMode = 'set' | 'merge' | 'update';

/**
 * データを `fields` に変換しながら、FieldValue (サーバ時刻・削除) を取り出す。
 * マスクは Admin SDK の `DocumentMask.fromObject` と同じ: 葉の項目だけ (入れ子の map は中へ降りる)。
 * サーバ時刻はマスクに入れない。削除はマスクに入れて `fields` から外す。空の map は map ごとマスクに入れる。
 */
function prepareMap(
    data: Record<string, unknown>,
    path: readonly string[],
    mode: WriteMode,
    out: PreparedData,
    collectMask: boolean,
): FirestoreFields {
    const fields: FirestoreFields = {};
    const keys = Object.keys(data);
    for (const key of keys) {
        const value = data[key];
        const childPath = [...path, key];
        if (value instanceof FieldValue) {
            if (value.kind === 'serverTimestamp') {
                out.transforms.push(childPath);
            } else {
                // SDK と同じ制約: 削除は merge の set か update の最上位でしか使えない
                if (mode === 'set') {
                    throw new Error(
                        `FieldValue.delete() は update() か set(..., { merge: true }) でしか使えません (項目: ${describePath(childPath)})`,
                    );
                }
                if (mode === 'update' && path.length > 0) {
                    throw new Error(`FieldValue.delete() は最上位の項目にしか使えません (項目: ${describePath(childPath)})`);
                }
                if (collectMask) out.mask.push(childPath);
            }
            continue;
        }
        if (isPlainObject(value)) {
            fields[key] = { mapValue: { fields: prepareMap(value, childPath, mode, out, collectMask) } };
            continue;
        }
        fields[key] = encodeValue(value, childPath);
        if (collectMask) out.mask.push(childPath);
    }
    // 明示的に渡された空の map は、その map ごと書き換える
    if (collectMask && path.length > 0 && keys.length === 0) out.mask.push([...path]);
    return fields;
}

const setNestedField = (fields: FirestoreFields, segments: readonly string[], value: FirestoreValue): void => {
    let current = fields;
    for (let i = 0; i < segments.length - 1; i++) {
        const existing = current[segments[i]];
        if (!existing || existing.mapValue === undefined) {
            current[segments[i]] = { mapValue: { fields: {} } };
        }
        const map = current[segments[i]].mapValue as { fields?: FirestoreFields };
        map.fields ??= {};
        current = map.fields;
    }
    current[segments[segments.length - 1]] = value;
};

function prepareSet(data: Record<string, unknown>, merge: boolean): PreparedData {
    const out: PreparedData = { fields: {}, transforms: [], mask: [] };
    out.fields = prepareMap(data, [], merge ? 'merge' : 'set', out, merge);
    return out;
}

/**
 * `update()` 用。キーは項目パス (`a.b` は入れ子の項目 `a` の中の `b`)。
 * 値の map は丸ごと置き換える (マスクは渡したキーだけ。SDK の update と同じ)。
 */
function prepareUpdate(data: Record<string, unknown>): PreparedData {
    const out: PreparedData = { fields: {}, transforms: [], mask: [] };
    for (const [key, value] of Object.entries(data)) {
        const segments = key.split('.');
        if (segments.some(segment => segment.length === 0)) {
            throw new Error(`update() の項目パスが不正です: ${key}`);
        }
        if (value instanceof FieldValue) {
            if (value.kind === 'serverTimestamp') out.transforms.push(segments);
            else out.mask.push(segments);
            continue;
        }
        out.mask.push(segments);
        if (isPlainObject(value)) {
            // 入れ子の中のサーバ時刻は取り出す (マスクは増やさない)
            const nested: PreparedData = { fields: {}, transforms: out.transforms, mask: [] };
            setNestedField(out.fields, segments, {
                mapValue: { fields: prepareMap(value, segments, 'update', nested, false) },
            });
        } else {
            setNestedField(out.fields, segments, encodeValue(value, segments));
        }
    }
    return out;
}

const toTransforms = (paths: string[][]): FirestoreWrite['updateTransforms'] =>
    paths.map(path => ({ fieldPath: encodeFieldPath(path), setToServerValue: 'REQUEST_TIME' as const }));

function buildWrite(name: string, prepared: PreparedData, options: {
    withMask: boolean; exists?: boolean;
}): FirestoreWrite {
    return {
        update: { name, fields: prepared.fields },
        // 🔴 マスクが空でも `updateMask` 自体は付ける。無いと「文書を丸ごと置き換える」意味になる
        ...(options.withMask && { updateMask: { fieldPaths: prepared.mask.map(encodeFieldPath) } }),
        ...(prepared.transforms.length > 0 && { updateTransforms: toTransforms(prepared.transforms) }),
        ...(options.exists !== undefined && { currentDocument: { exists: options.exists } }),
    };
}

// ---------------------------------------------------------------------------
// パス
// ---------------------------------------------------------------------------

/** 文書・コレクションのパスを検査する (空・`.`・`..` のセグメントを拒否) */
function splitPath(path: string, what: string): string[] {
    if (typeof path !== 'string' || path.length === 0) {
        throw new Error(`${what}のパスが空です`);
    }
    const segments = path.split('/');
    for (const segment of segments) {
        if (segment.length === 0 || segment === '.' || segment === '..') {
            throw new Error(`${what}のパスが不正です`);
        }
    }
    return segments;
}

const AUTO_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const AUTO_ID_LENGTH = 20;

/** Admin SDK の自動採番と同じ形 (英数字 20 桁・クライアント側で作る) */
export function autoId(): string {
    let id = '';
    // 62 の倍数未満だけを採る (偏りを作らない)
    const maxUnbiased = 256 - (256 % AUTO_ID_ALPHABET.length);
    while (id.length < AUTO_ID_LENGTH) {
        const bytes = crypto.getRandomValues(new Uint8Array(AUTO_ID_LENGTH * 2));
        for (const byte of bytes) {
            if (id.length >= AUTO_ID_LENGTH) break;
            if (byte < maxUnbiased) id += AUTO_ID_ALPHABET.charAt(byte % AUTO_ID_ALPHABET.length);
        }
    }
    return id;
}

// ---------------------------------------------------------------------------
// 参照・スナップショット・クエリ
// ---------------------------------------------------------------------------

export class DocumentSnapshot {
    constructor(
        readonly ref: DocumentReference,
        private readonly fields: FirestoreFields | undefined,
        readonly createTime?: Timestamp,
        readonly updateTime?: Timestamp,
        readonly readTime?: Timestamp,
    ) {}

    get id(): string { return this.ref.id; }

    get exists(): boolean { return this.fields !== undefined; }

    /** 文書のデータ (無ければ undefined)。呼ぶたびに新しいオブジェクトを返す */
    data(): DocumentData | undefined {
        return this.fields === undefined ? undefined : decodeFields(this.fields);
    }
}

export class QuerySnapshot {
    constructor(readonly docs: DocumentSnapshot[], readonly readTime?: Timestamp) {}

    get size(): number { return this.docs.length; }

    get empty(): boolean { return this.docs.length === 0; }

    forEach(callback: (doc: DocumentSnapshot) => void): void { this.docs.forEach(callback); }
}

export class DocumentReference {
    readonly id: string;

    constructor(private readonly client: FirestoreRestClient, readonly path: string) {
        const segments = splitPath(path, '文書');
        if (segments.length % 2 !== 0) {
            throw new Error('文書のパスはコレクションと文書 ID の組でなければなりません');
        }
        this.id = segments[segments.length - 1];
    }

    get parent(): CollectionReference {
        return new CollectionReference(this.client, this.path.split('/').slice(0, -1).join('/'));
    }

    collection(collectionPath: string): CollectionReference {
        return new CollectionReference(this.client, `${this.path}/${collectionPath}`);
    }

    async get(): Promise<DocumentSnapshot> {
        const [snapshot] = await this.client.batchGet([this]);
        return snapshot;
    }

    /** 文書を書く。merge が無ければ丸ごと置き換え、在れば渡した項目だけを書き換える */
    async set(data: Record<string, unknown>, options: SetOptions = {}): Promise<void> {
        await this.client.commit([this.client.setWrite(this, data, options)]);
    }

    /** 既に在る文書の、渡した項目だけを書き換える。無ければ NOT_FOUND */
    async update(data: Record<string, unknown>): Promise<void> {
        await this.client.commit([this.client.updateWrite(this, data)]);
    }

    /** 無いときだけ作る。在れば ALREADY_EXISTS (HTTP 409) */
    async create(data: Record<string, unknown>): Promise<void> {
        await this.client.commit([this.client.createWrite(this, data)]);
    }

    async delete(): Promise<void> {
        await this.client.commit([this.client.deleteWrite(this)]);
    }
}

export type WhereOperator =
    | '==' | '!=' | '<' | '<=' | '>' | '>='
    | 'array-contains' | 'array-contains-any' | 'in' | 'not-in';

const FIELD_FILTER_OPERATORS: Record<WhereOperator, string> = {
    '==': 'EQUAL',
    '!=': 'NOT_EQUAL',
    '<': 'LESS_THAN',
    '<=': 'LESS_THAN_OR_EQUAL',
    '>': 'GREATER_THAN',
    '>=': 'GREATER_THAN_OR_EQUAL',
    'array-contains': 'ARRAY_CONTAINS',
    'array-contains-any': 'ARRAY_CONTAINS_ANY',
    in: 'IN',
    'not-in': 'NOT_IN',
};

interface QueryFilter { field: string; op: WhereOperator; value: unknown }
interface QueryOrder { field: string; direction: 'asc' | 'desc' }

export class Query {
    constructor(
        protected readonly client: FirestoreRestClient,
        /** コレクションのパス (`transcriptionJobs` や `users/u1/items`) */
        readonly path: string,
        private readonly filters: readonly QueryFilter[] = [],
        private readonly orders: readonly QueryOrder[] = [],
        private readonly limitCount?: number,
    ) {}

    where(field: string, op: WhereOperator, value: unknown): Query {
        return new Query(this.client, this.path, [...this.filters, { field, op, value }], this.orders, this.limitCount);
    }

    orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): Query {
        return new Query(this.client, this.path, this.filters, [...this.orders, { field, direction }], this.limitCount);
    }

    limit(count: number): Query {
        if (!Number.isInteger(count) || count <= 0) throw new Error('limit は 1 以上の整数でなければなりません');
        return new Query(this.client, this.path, this.filters, this.orders, count);
    }

    /** `documents:runQuery` に渡す StructuredQuery */
    toStructuredQuery(): Record<string, unknown> {
        const segments = this.path.split('/');
        const filters = this.filters.map(filter => ({
            fieldFilter: {
                field: { fieldPath: encodeFieldPath(filter.field.split('.')) },
                op: FIELD_FILTER_OPERATORS[filter.op],
                value: encodeValue(filter.value, [filter.field]),
            },
        }));
        return {
            from: [{ collectionId: segments[segments.length - 1] }],
            ...(filters.length === 1 && { where: filters[0] }),
            ...(filters.length > 1 && { where: { compositeFilter: { op: 'AND', filters } } }),
            ...(this.orders.length > 0 && {
                orderBy: this.orders.map(order => ({
                    field: { fieldPath: encodeFieldPath(order.field.split('.')) },
                    direction: order.direction === 'desc' ? 'DESCENDING' : 'ASCENDING',
                })),
            }),
            ...(this.limitCount !== undefined && { limit: this.limitCount }),
        };
    }

    get(): Promise<QuerySnapshot> {
        return this.client.runQuery(this);
    }
}

export class CollectionReference extends Query {
    readonly id: string;

    constructor(client: FirestoreRestClient, path: string) {
        const segments = splitPath(path, 'コレクション');
        if (segments.length % 2 !== 1) {
            throw new Error('コレクションのパスは奇数個のセグメントでなければなりません');
        }
        super(client, path);
        this.id = segments[segments.length - 1];
    }

    /** 文書の参照。ID を省くと自動採番 (Admin SDK と同じ英数字 20 桁) */
    doc(documentId?: string): DocumentReference {
        if (documentId !== undefined && (typeof documentId !== 'string' || documentId.length === 0)) {
            throw new Error('文書 ID が空です');
        }
        return new DocumentReference(this.client, `${this.path}/${documentId ?? autoId()}`);
    }

    /** 自動採番の文書を作る (`exists = false` の前提条件つき) */
    async add(data: Record<string, unknown>): Promise<DocumentReference> {
        const ref = this.doc();
        await ref.create(data);
        return ref;
    }
}

// ---------------------------------------------------------------------------
// トランザクション
// ---------------------------------------------------------------------------

export class Transaction {
    private readonly writes: FirestoreWrite[] = [];

    constructor(private readonly client: FirestoreRestClient, readonly id: string) {}

    /** 🔴 読み取りは `documents:batchGet` + `transaction` (文書 GET に `?transaction=` を付ける形は使わない) */
    async get(ref: DocumentReference): Promise<DocumentSnapshot> {
        const [snapshot] = await this.getAll(ref);
        return snapshot;
    }

    async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
        if (this.writes.length > 0) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
        }
        return this.client.batchGet(refs, this.id);
    }

    set(ref: DocumentReference, data: Record<string, unknown>, options: SetOptions = {}): this {
        this.writes.push(this.client.setWrite(ref, data, options));
        return this;
    }

    update(ref: DocumentReference, data: Record<string, unknown>): this {
        this.writes.push(this.client.updateWrite(ref, data));
        return this;
    }

    create(ref: DocumentReference, data: Record<string, unknown>): this {
        this.writes.push(this.client.createWrite(ref, data));
        return this;
    }

    delete(ref: DocumentReference): this {
        this.writes.push(this.client.deleteWrite(ref));
        return this;
    }

    /** 内部用: 溜めた書き込み */
    pendingWrites(): FirestoreWrite[] {
        return this.writes;
    }
}

// ---------------------------------------------------------------------------
// クライアント
// ---------------------------------------------------------------------------

export interface FirestoreRestClientOptions {
    /** 既定は `(default)` */
    databaseId?: string;
    /** テスト用: 待ち時間の差し替え */
    sleep?: (ms: number) => Promise<void>;
    /** テスト用: 揺らぎの差し替え (0 以上 1 未満) */
    random?: () => number;
}

export interface RunTransactionOptions {
    maxAttempts?: number;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;

const optionalTimestamp = (value: unknown): Timestamp | undefined => {
    if (typeof value !== 'string') return undefined;
    try {
        return Timestamp.fromRfc3339(value);
    } catch {
        return undefined;
    }
};

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type RetryPolicy = 'read' | 'write';

export class FirestoreRestClient {
    private readonly databaseId: string;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly random: () => number;

    constructor(options: FirestoreRestClientOptions = {}) {
        this.databaseId = options.databaseId ?? DEFAULT_DATABASE_ID;
        this.sleep = options.sleep ?? defaultSleep;
        this.random = options.random ?? Math.random;
    }

    // ---- 参照 ----

    doc(documentPath: string): DocumentReference {
        return new DocumentReference(this, documentPath);
    }

    collection(collectionPath: string): CollectionReference {
        return new CollectionReference(this, collectionPath);
    }

    // ---- 書き込みの組み立て ----

    setWrite(ref: DocumentReference, data: Record<string, unknown>, options: SetOptions = {}): FirestoreWrite {
        const merge = options.merge === true;
        return buildWrite(this.documentName(ref.path), prepareSet(data, merge), { withMask: merge });
    }

    updateWrite(ref: DocumentReference, data: Record<string, unknown>): FirestoreWrite {
        if (Object.keys(data).length === 0) {
            throw new Error('update() には 1 つ以上の項目が必要です');
        }
        return buildWrite(this.documentName(ref.path), prepareUpdate(data), { withMask: true, exists: true });
    }

    createWrite(ref: DocumentReference, data: Record<string, unknown>): FirestoreWrite {
        return buildWrite(this.documentName(ref.path), prepareSet(data, false), { withMask: false, exists: false });
    }

    deleteWrite(ref: DocumentReference): FirestoreWrite {
        return { delete: this.documentName(ref.path) };
    }

    // ---- REST ----

    /** 文書をまとめて読む。返り値は渡した順 (無い文書は `exists = false`) */
    async batchGet(refs: DocumentReference[], transaction?: string): Promise<DocumentSnapshot[]> {
        if (refs.length === 0) return [];
        const names = refs.map(ref => this.documentName(ref.path));
        const response = await this.request('documents:batchGet', {
            documents: names,
            ...(transaction !== undefined && { transaction }),
        }, 'read');

        interface Found { fields?: FirestoreFields; createTime?: Timestamp; updateTime?: Timestamp; readTime?: Timestamp }
        const found = new Map<string, Found>();
        for (const entry of this.streamEntries(response)) {
            const readTime = optionalTimestamp(entry.readTime);
            const document = asRecord(entry.found);
            if (document && typeof document.name === 'string') {
                found.set(document.name, {
                    fields: (asRecord(document.fields) ?? {}) as FirestoreFields,
                    createTime: optionalTimestamp(document.createTime),
                    updateTime: optionalTimestamp(document.updateTime),
                    readTime,
                });
            } else if (typeof entry.missing === 'string') {
                found.set(entry.missing, { readTime });
            }
        }
        // 応答の順序は保証されないので、名前で引き直して渡した順に返す
        return names.map((name, index) => {
            const result = found.get(name);
            if (!result) {
                throw new FirestoreRestError('INTERNAL', 'batchGet の応答に要求した文書がありません', 200);
            }
            return new DocumentSnapshot(refs[index], result.fields, result.createTime, result.updateTime, result.readTime);
        });
    }

    async commit(writes: FirestoreWrite[], transaction?: string): Promise<void> {
        await this.request('documents:commit', {
            writes,
            ...(transaction !== undefined && { transaction }),
        }, 'write');
    }

    /** トランザクションを始めて ID を返す。やり直しのときは前回の ID を渡す (サーバが優先度を引き継ぐ) */
    async beginTransaction(retryTransaction?: string): Promise<string> {
        const response = asRecord(await this.request('documents:beginTransaction', {
            options: { readWrite: retryTransaction !== undefined ? { retryTransaction } : {} },
        }, 'read'));
        const id = response?.transaction;
        if (typeof id !== 'string' || id.length === 0) {
            throw new FirestoreRestError('INTERNAL', 'beginTransaction の応答に transaction がありません', 200);
        }
        return id;
    }

    async rollback(transaction: string): Promise<void> {
        await this.request('documents:rollback', { transaction }, 'write');
    }

    async runQuery(query: Query): Promise<QuerySnapshot> {
        const segments = query.path.split('/');
        // サブコレクションのときだけ、親の文書のパスが URL に入る (コードが決めた値。念のため符号化する)
        const parentPath = segments.slice(0, -1).map(encodeURIComponent).join('/');
        const response = await this.request(
            `documents${parentPath ? `/${parentPath}` : ''}:runQuery`,
            { structuredQuery: query.toStructuredQuery() },
            'read',
        );
        const docs: DocumentSnapshot[] = [];
        let readTime: Timestamp | undefined;
        const prefix = `${this.databasePath()}/documents/`;
        for (const entry of this.streamEntries(response)) {
            readTime = optionalTimestamp(entry.readTime) ?? readTime;
            const document = asRecord(entry.document);
            if (!document || typeof document.name !== 'string' || !document.name.startsWith(prefix)) continue;
            docs.push(new DocumentSnapshot(
                new DocumentReference(this, document.name.slice(prefix.length)),
                (asRecord(document.fields) ?? {}) as FirestoreFields,
                optionalTimestamp(document.createTime),
                optionalTimestamp(document.updateTime),
                optionalTimestamp(entry.readTime),
            ));
        }
        return new QuerySnapshot(docs, readTime);
    }

    /**
     * トランザクション。`fn` の中の読み取りは全て書き込みより先に行うこと (Firestore の制約)。
     * 競合 (ABORTED) や一時的な失敗のときは、待ってから `fn` ごとやり直す (既定で最大 5 回)。
     * `fn` が投げた例外はやり直さず、ロールバックしてそのまま投げる。
     */
    async runTransaction<T>(
        fn: (transaction: Transaction) => Promise<T>,
        options: RunTransactionOptions = {},
    ): Promise<T> {
        const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_TRANSACTION_MAX_ATTEMPTS);
        let previousTransactionId: string | undefined;
        let lastError: unknown;
        let backoffMs = 0;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (attempt > 0) {
                backoffMs = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_INITIAL_MS, backoffMs * BACKOFF_FACTOR));
                // ±50% の揺らぎ (同時に失敗した要求が同じ間隔でぶつかり続けないように)
                await this.sleep(Math.round(backoffMs * (0.5 + this.random())));
            }

            let transactionId: string | undefined;
            try {
                transactionId = await this.beginTransaction(previousTransactionId);
                const transaction = new Transaction(this, transactionId);
                const result = await fn(transaction);
                await this.commit(transaction.pendingWrites(), transactionId);
                return result;
            } catch (error) {
                lastError = error;
                if (transactionId !== undefined) {
                    previousTransactionId = transactionId;
                    // 失敗したトランザクションの錠を早く手放す。ロールバック自体の失敗は握りつぶす
                    await this.rollback(transactionId).catch(() => undefined);
                }
                if (!isTransactionRetryable(error)) throw error;
                logger.warn('トランザクションをやり直す', {
                    attempt: attempt + 1, maxAttempts, status: (error as FirestoreRestError).status,
                });
            }
        }
        throw lastError;
    }

    // ---- 内部 ----

    private databasePath(): string {
        return `projects/${getGoogleProjectId()}/databases/${this.databaseId}`;
    }

    /** 文書のリソース名 (`projects/<p>/databases/(default)/documents/<path>`)。JSON の本文で使う */
    documentName(documentPath: string): string {
        return `${this.databasePath()}/documents/${documentPath}`;
    }

    /** batchGet / runQuery の応答 (JSON の配列) を 1 件ずつにする。途中のエラー要素は例外にする */
    private streamEntries(response: unknown): Array<Record<string, unknown>> {
        const entries = Array.isArray(response) ? response : [response];
        const result: Array<Record<string, unknown>> = [];
        for (const raw of entries) {
            const entry = asRecord(raw);
            if (!entry) continue;
            const error = asRecord(entry.error);
            // 配列の中のエラーは HTTP 200 で届く。本文の code (HTTP 相当の番号) を使う
            if (error) throw this.toError(error, typeof error.code === 'number' ? error.code : 0);
            result.push(entry);
        }
        return result;
    }

    private toError(error: Record<string, unknown> | undefined, httpStatus: number): FirestoreRestError {
        const status = typeof error?.status === 'string' && error.status
            ? error.status
            : statusFromHttp(httpStatus);
        const message = typeof error?.message === 'string' && error.message ? error.message : `HTTP ${httpStatus}`;
        return new FirestoreRestError(status, message, httpStatus);
    }

    private async authorization(): Promise<{ header: string; token: string | null }> {
        if (getFirestoreEmulatorHost()) return { header: `Bearer ${EMULATOR_BEARER_TOKEN}`, token: null };
        const token = await getGoogleAccessToken();
        return { header: `Bearer ${token}`, token };
    }

    /**
     * POST `<base>/<databasePath>/<method>`。
     *   - 401 はトークンを作り直して 1 回だけやり直す (失効・時計のずれ)。
     *   - 読み取り系は通信エラーと 5xx をやり直す。書き込み系は 503 (サーバが受け付けていない) だけをやり直す
     *     (通信が途中で切れたときは、書き込みが届いたか分からないのでやり直さない)。
     */
    private async request(method: string, body: unknown, policy: RetryPolicy): Promise<unknown> {
        const emulatorHost = getFirestoreEmulatorHost();
        const origin = emulatorHost ? `http://${emulatorHost}` : FIRESTORE_ORIGIN;
        const url = `${origin}/v1/${this.databasePath()}/${method}`;
        const payload = JSON.stringify(body);
        const operation = method.slice(method.lastIndexOf(':') + 1);

        let refreshedToken = false;
        let lastError: FirestoreRestError | null = null;
        for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
            if (attempt > 0) await this.sleep(READ_RETRY_BASE_MS * 2 ** (attempt - 1));

            const auth = await this.authorization();
            let response: Response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    headers: { authorization: auth.header, 'content-type': 'application/json' },
                    body: payload,
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });
            } catch (error) {
                const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
                lastError = new FirestoreRestError(
                    timedOut ? 'DEADLINE_EXCEEDED' : 'UNAVAILABLE',
                    `Firestore への通信に失敗しました (${operation})`,
                    0,
                    { cause: error },
                );
                if (policy === 'read') continue;
                throw lastError;
            }

            if (response.ok) {
                const text = await response.text();
                return text ? JSON.parse(text) as unknown : {};
            }

            let errorBody: unknown;
            try {
                errorBody = await response.json();
            } catch {
                errorBody = undefined;
            }
            // 配列で返る API (batchGet / runQuery) は、エラーも配列に包まれて返る
            const first = Array.isArray(errorBody) ? errorBody[0] : errorBody;
            lastError = this.toError(asRecord(asRecord(first)?.error), response.status);

            if (response.status === 401 && auth.token !== null && !refreshedToken) {
                refreshedToken = true;
                invalidateGoogleAccessToken(auth.token);
                attempt--; // トークンの作り直しは試行回数に数えない
                continue;
            }
            const transient = policy === 'read' ? response.status >= 500 : response.status === 503;
            if (transient) continue;
            throw lastError;
        }
        throw lastError ?? new FirestoreRestError('UNKNOWN', `Firestore の呼び出しに失敗しました (${operation})`, 0);
    }
}

let sharedClient: FirestoreRestClient | null = null;

/** サーバ共通の Firestore クライアント (以前の `getAdminFirestore()` の置き換え) */
export function getFirestoreRest(): FirestoreRestClient {
    return (sharedClient ??= new FirestoreRestClient());
}
