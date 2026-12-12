import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const doubles = vi.hoisted(() => ({
    configData: undefined as Record<string, unknown> | undefined,
    configThrows: false,
    rateDocs: new Map<string, Record<string, unknown>>(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => doubles.logger }));
vi.mock('firebase-admin/firestore', () => ({
    FieldValue: { serverTimestamp: () => 'SERVER_TS' },
}));
vi.mock('./firebaseAdmin', () => ({
    getAdminFirestore: () => ({
        doc: (path: string) => ({
            get: async () => {
                if (doubles.configThrows) throw new Error('firestore unavailable');
                expect(path).toBe('adminSettings/config');
                return { exists: doubles.configData !== undefined, data: () => doubles.configData };
            },
        }),
        collection: (name: string) => ({ doc: (id: string) => ({ id: `${name}/${id}` }) }),
        runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
            get: async (ref: { id: string }) => {
                const d = doubles.rateDocs.get(ref.id);
                return { exists: d !== undefined, data: () => d };
            },
            set: (ref: { id: string }, data: Record<string, unknown>) => { doubles.rateDocs.set(ref.id, data); },
        }),
    }),
}));

import {
    DEFAULT_DOCUMENTS_PER_HOUR,
    DEFAULT_GUEST_TOTAL_PER_DAY,
    DEFAULT_GUEST_TOTAL_PER_HOUR,
    GUEST_TOTAL_DAY_WINDOW_MS,
    RATE_LIMIT_WINDOW_MS,
    clientIpFromHeaders,
    coerceDocumentsPerHour,
    consumeRateLimit,
    decideWindow,
    enforceRateLimit,
    rateLimitSubjectFor,
    readDocumentsPerHour,
    readRateLimitSettings,
} from './rateLimit';

const GUEST_TOTAL_KEY = 'rateLimits/guest-total';
const guestKeys = () => [...doubles.rateDocs.keys()].filter(k => k !== GUEST_TOTAL_KEY);

beforeEach(() => {
    doubles.configData = undefined;
    doubles.configThrows = false;
    doubles.rateDocs.clear();
    vi.clearAllMocks();
});

describe('subject / ip', () => {
    it('x-forwarded-for の先頭を IP にする', () => {
        expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }))).toBe('203.0.113.5');
        expect(clientIpFromHeaders(new Headers({ 'x-real-ip': '198.51.100.7' }))).toBe('198.51.100.7');
        expect(clientIpFromHeaders(new Headers())).toBe('unknown');
    });
    it('uid はそのまま、guest は guest:<sha256 先頭16>', () => {
        expect(rateLimitSubjectFor({ kind: 'user', uid: 'uid-1' }, '1.1.1.1')).toBe('uid-1');
        const expected = createHash('sha256').update('1.1.1.1').digest('hex').slice(0, 16);
        expect(rateLimitSubjectFor({ kind: 'guest' }, '1.1.1.1')).toBe(`guest:${expected}`);
        expect(rateLimitSubjectFor({ kind: 'guest' }, '1.1.1.1')).not.toBe(rateLimitSubjectFor({ kind: 'guest' }, '1.1.1.2'));
    });
});

describe('readDocumentsPerHour', () => {
    it('設定値を読む', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 7 } };
        await expect(readDocumentsPerHour()).resolves.toBe(7);
        expect(doubles.logger.warn).not.toHaveBeenCalled();
    });
    it.each([
        ['doc 無し', undefined],
        ['rateLimit 無し', {}],
        ['文字列', { rateLimit: { documentsPerHour: '50' } }],
        ['負数', { rateLimit: { documentsPerHour: -1 } }],
        ['NaN', { rateLimit: { documentsPerHour: NaN } }],
    ])('不正値は既定 50 + warn: %s', async (_label, data) => {
        doubles.configData = data;
        await expect(readDocumentsPerHour()).resolves.toBe(DEFAULT_DOCUMENTS_PER_HOUR);
        expect(doubles.logger.warn).toHaveBeenCalledTimes(1);
    });
    it('読取失敗も既定 50 + warn', async () => {
        doubles.configThrows = true;
        await expect(readDocumentsPerHour()).resolves.toBe(DEFAULT_DOCUMENTS_PER_HOUR);
        expect(doubles.logger.warn).toHaveBeenCalledTimes(1);
    });
    it('小数は切り捨て、0 は 0 として尊重', () => {
        expect(coerceDocumentsPerHour(2.9)).toBe(2);
        expect(coerceDocumentsPerHour(0)).toBe(0);
    });
});

describe('decideWindow (純関数)', () => {
    const T0 = 1_700_000_000_000;
    it('doc 無しは新しい窓で count=1', () => {
        expect(decideWindow(null, T0, 3)).toEqual({ next: { windowStartMs: T0, count: 1 }, decision: { allowed: true, limit: 3, count: 1 } });
    });
    it('窓内は count を進める', () => {
        expect(decideWindow({ windowStartMs: T0, count: 1 }, T0 + 1000, 3).next).toEqual({ windowStartMs: T0, count: 2 });
    });
    it('上限到達で拒否・書かない・retryAfterSec は窓の残り', () => {
        const r = decideWindow({ windowStartMs: T0, count: 3 }, T0 + 10 * 60 * 1000, 3);
        expect(r.next).toBeNull();
        expect(r.decision).toEqual({ allowed: false, limit: 3, count: 3, retryAfterSec: 50 * 60 });
    });
    it('境界: 窓が丸 1 時間経過したら新しい窓', () => {
        const r = decideWindow({ windowStartMs: T0, count: 3 }, T0 + RATE_LIMIT_WINDOW_MS, 3);
        expect(r.next).toEqual({ windowStartMs: T0 + RATE_LIMIT_WINDOW_MS, count: 1 });
        const still = decideWindow({ windowStartMs: T0, count: 3 }, T0 + RATE_LIMIT_WINDOW_MS - 1, 3);
        expect(still.next).toBeNull();
        expect(still.decision.retryAfterSec).toBe(1);
    });
    it('limit 0 は常に拒否', () => {
        const r = decideWindow(null, T0, 0);
        expect(r.decision.allowed).toBe(false);
        expect(r.decision.retryAfterSec).toBe(3600);
    });
    it('未来の windowStart (時計ずれ) は新しい窓として扱う', () => {
        expect(decideWindow({ windowStartMs: T0 + 5000, count: 99 }, T0, 3).decision.allowed).toBe(true);
    });
});

describe('consumeRateLimit / enforceRateLimit (transaction)', () => {
    it('設定上限まで許可し、次で 429', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 2 } };
        const now = 1_700_000_000_000;
        await expect(consumeRateLimit('uid-1', { nowMs: now })).resolves.toMatchObject({ allowed: true, count: 1 });
        await expect(consumeRateLimit('uid-1', { nowMs: now + 1 })).resolves.toMatchObject({ allowed: true, count: 2 });
        expect(doubles.rateDocs.get('rateLimits/uid-1')).toEqual({ windowStartMs: now, count: 2, limit: 2, updatedAt: 'SERVER_TS' });
        const rejected = await enforceRateLimit({ kind: 'user', uid: 'uid-1' }, '1.1.1.1', { nowMs: now + 2 }).catch(e => e);
        expect(rejected).toMatchObject({ code: 'rate_limited', status: 429, retryAfterSec: 3600 });
        // 待ち時間は message に書かない (クライアントが retryAfterSec から付加する)
        expect(rejected.message).toBe('時間あたりの上限に達しました。しばらく待ってから再度お試しください。');
        expect(rejected.message).not.toMatch(/[0-9０-９]/);
        // 拒否時は書かない
        expect(doubles.rateDocs.get('rateLimits/uid-1')?.count).toBe(2);
    });

    it('guest は IP ハッシュの subject で別々に数える', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 1 } };
        await enforceRateLimit({ kind: 'guest' }, '1.1.1.1');
        await expect(enforceRateLimit({ kind: 'guest' }, '1.1.1.1')).rejects.toMatchObject({ code: 'rate_limited' });
        await expect(enforceRateLimit({ kind: 'guest' }, '1.1.1.2')).resolves.toMatchObject({ allowed: true });
        // IP ごとの doc が 2 つ + 未ログイン全体の doc が 1 つ
        expect(guestKeys()).toHaveLength(2);
        expect(guestKeys().every(k => /^rateLimits\/guest:[0-9a-f]{16}$/.test(k))).toBe(true);
        expect(doubles.rateDocs.has(GUEST_TOTAL_KEY)).toBe(true);
    });

    it('壊れた doc は新しい窓として扱う', async () => {
        doubles.rateDocs.set('rateLimits/uid-1', { count: 'many' });
        await expect(consumeRateLimit('uid-1', { limit: 1 })).resolves.toMatchObject({ allowed: true, count: 1 });
    });
});

describe('readRateLimitSettings (未ログイン全体の上限)', () => {
    it('未設定は既定値を黙って使う (設定しないのが通常なので warn しない)', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 7 } };
        await expect(readRateLimitSettings()).resolves.toEqual({
            documentsPerHour: 7,
            guestTotalPerHour: DEFAULT_GUEST_TOTAL_PER_HOUR,
            guestTotalPerDay: DEFAULT_GUEST_TOTAL_PER_DAY,
        });
        expect(doubles.logger.warn).not.toHaveBeenCalled();
    });
    it('設定値を読む。0 は「未ログインの利用を止める」として尊重', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 7, guestTotalPerHour: 30, guestTotalPerDay: 0 } };
        await expect(readRateLimitSettings()).resolves.toEqual({ documentsPerHour: 7, guestTotalPerHour: 30, guestTotalPerDay: 0 });
        expect(doubles.logger.warn).not.toHaveBeenCalled();
    });
    it('不正値は既定値 + warn', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 7, guestTotalPerHour: '30', guestTotalPerDay: -5 } };
        await expect(readRateLimitSettings()).resolves.toEqual({
            documentsPerHour: 7,
            guestTotalPerHour: DEFAULT_GUEST_TOTAL_PER_HOUR,
            guestTotalPerDay: DEFAULT_GUEST_TOTAL_PER_DAY,
        });
        expect(doubles.logger.warn).toHaveBeenCalledTimes(2);
    });
    it('未設定のとき、1 主体の上限を上げると全体の枠も広がる (1 つの送信元だけで全体を使い切れない)', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 500 } };
        await expect(readRateLimitSettings()).resolves.toEqual({ documentsPerHour: 500, guestTotalPerHour: 2000, guestTotalPerDay: 10000 });
        // 明示した値はそのまま (自動で広げない)
        doubles.configData = { rateLimit: { documentsPerHour: 500, guestTotalPerHour: 300 } };
        await expect(readRateLimitSettings()).resolves.toEqual({ documentsPerHour: 500, guestTotalPerHour: 300, guestTotalPerDay: 1500 });
        doubles.configData = { rateLimit: { documentsPerHour: 500, guestTotalPerHour: 300, guestTotalPerDay: 400 } };
        await expect(readRateLimitSettings()).resolves.toEqual({ documentsPerHour: 500, guestTotalPerHour: 300, guestTotalPerDay: 400 });
        expect(doubles.logger.warn).not.toHaveBeenCalled();
    });
    it('読取失敗は 3 つとも既定値', async () => {
        doubles.configThrows = true;
        await expect(readRateLimitSettings()).resolves.toEqual({
            documentsPerHour: DEFAULT_DOCUMENTS_PER_HOUR,
            guestTotalPerHour: DEFAULT_GUEST_TOTAL_PER_HOUR,
            guestTotalPerDay: DEFAULT_GUEST_TOTAL_PER_DAY,
        });
    });
    it('既定値: IP ごとの枠 (50) より全体の枠の方が大きい (1 人の正規利用で全体が止まらない)', () => {
        expect(DEFAULT_GUEST_TOTAL_PER_HOUR).toBeGreaterThan(DEFAULT_DOCUMENTS_PER_HOUR);
        expect(DEFAULT_GUEST_TOTAL_PER_DAY).toBeGreaterThan(DEFAULT_GUEST_TOTAL_PER_HOUR);
    });
});

describe('未ログイン全体の上限 (監査 H-4: IP を替えても課金を際限なく発生させられない)', () => {
    const T0 = 1_700_000_000_000;
    const guest = { kind: 'guest' } as const;

    it('IP を替えても、全体の 1 時間の上限で止まる', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 50, guestTotalPerHour: 3, guestTotalPerDay: 100 } };
        for (let i = 0; i < 3; i++) {
            await expect(enforceRateLimit(guest, `198.51.100.${i}`, { nowMs: T0 + i })).resolves.toMatchObject({ allowed: true, count: 1 });
        }
        const rejected = await enforceRateLimit(guest, '198.51.100.99', { nowMs: T0 + 10 * 60 * 1000 }).catch(e => e);
        expect(rejected).toMatchObject({ code: 'rate_limited', status: 429, retryAfterSec: 50 * 60 });
        // 本人の使いすぎではないので、次の手 (ログイン) を伝える。待ち時間は書かない
        expect(rejected.message).toContain('ログイン');
        expect(rejected.message).not.toMatch(/[0-9０-９]/);
        // 拒否された要求は IP ごとの枠も全体の枠も進めない
        expect(guestKeys()).toHaveLength(3);
        expect(doubles.rateDocs.get(GUEST_TOTAL_KEY)).toMatchObject({
            hour: { windowStartMs: T0, count: 3 },
            day: { windowStartMs: T0, count: 3 },
            hourLimit: 3,
            dayLimit: 100,
        });
        expect(doubles.logger.warn).toHaveBeenCalledWith('未ログイン全体の上限を超過', expect.objectContaining({ scope: 'guest_total' }));
    });

    it('1 時間の窓が開いても、1 日の上限は残る', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 50, guestTotalPerHour: 2, guestTotalPerDay: 3 } };
        await enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 });
        await enforceRateLimit(guest, '198.51.100.2', { nowMs: T0 + 1 });
        // 1 時間後: 時間の窓は新しくなるが、1 日の窓は 2 件のまま
        await expect(enforceRateLimit(guest, '198.51.100.3', { nowMs: T0 + RATE_LIMIT_WINDOW_MS })).resolves.toMatchObject({ allowed: true });
        expect(doubles.rateDocs.get(GUEST_TOTAL_KEY)).toMatchObject({
            hour: { windowStartMs: T0 + RATE_LIMIT_WINDOW_MS, count: 1 },
            day: { windowStartMs: T0, count: 3 },
        });
        const rejected = await enforceRateLimit(guest, '198.51.100.4', { nowMs: T0 + 2 * RATE_LIMIT_WINDOW_MS }).catch(e => e);
        expect(rejected).toMatchObject({ code: 'rate_limited', retryAfterSec: 22 * 60 * 60 });
        // 丸 1 日経てば新しい窓
        await expect(enforceRateLimit(guest, '198.51.100.4', { nowMs: T0 + GUEST_TOTAL_DAY_WINDOW_MS })).resolves.toMatchObject({ allowed: true });
    });

    it('IP ごとの枠で拒否された要求は、全体の枠を消費しない (1 つの送信元が全ゲストを止められない)', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 1, guestTotalPerHour: 3, guestTotalPerDay: 100 } };
        await enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 });
        for (let i = 0; i < 20; i++) {
            const rejected = await enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 + 1 + i }).catch(e => e);
            expect(rejected).toMatchObject({ code: 'rate_limited' });
            // 本人の枠で止まったときは従来の文言
            expect(rejected.message).toBe('時間あたりの上限に達しました。しばらく待ってから再度お試しください。');
        }
        expect(doubles.rateDocs.get(GUEST_TOTAL_KEY)).toMatchObject({ hour: { count: 1 }, day: { count: 1 } });
        await expect(enforceRateLimit(guest, '198.51.100.2', { nowMs: T0 + 100 })).resolves.toMatchObject({ allowed: true });
    });

    it('ログイン利用者は未ログイン全体の上限の対象外', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 50, guestTotalPerHour: 0, guestTotalPerDay: 0 } };
        await expect(enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 })).rejects.toMatchObject({ code: 'rate_limited' });
        await expect(enforceRateLimit({ kind: 'user', uid: 'uid-1' }, '198.51.100.1', { nowMs: T0 })).resolves.toMatchObject({ allowed: true, count: 1 });
        expect([...doubles.rateDocs.keys()]).toEqual(['rateLimits/uid-1']);
    });

    it('全体の doc が壊れていても新しい窓として扱う', async () => {
        doubles.configData = { rateLimit: { documentsPerHour: 50, guestTotalPerHour: 5, guestTotalPerDay: 5 } };
        doubles.rateDocs.set(GUEST_TOTAL_KEY, { hour: 'broken', day: { windowStartMs: 'x', count: -1 } });
        await expect(enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 })).resolves.toMatchObject({ allowed: true });
        expect(doubles.rateDocs.get(GUEST_TOTAL_KEY)).toMatchObject({ hour: { windowStartMs: T0, count: 1 }, day: { windowStartMs: T0, count: 1 } });
    });

    it('既定値のままでも、1 つの IP の正規利用 (既定 50 件/時) は全体の枠に阻まれない', async () => {
        for (let i = 0; i < DEFAULT_DOCUMENTS_PER_HOUR; i++) {
            await expect(enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 + i })).resolves.toMatchObject({ allowed: true });
        }
        await expect(enforceRateLimit(guest, '198.51.100.1', { nowMs: T0 + 100 })).rejects.toMatchObject({ code: 'rate_limited' });
        await expect(enforceRateLimit(guest, '198.51.100.2', { nowMs: T0 + 101 })).resolves.toMatchObject({ allowed: true });
    });
});
