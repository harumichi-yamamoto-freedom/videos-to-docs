import { beforeEach, describe, expect, it } from 'vitest';
import {
    STATUS_OBSERVATION_FRESH_MS,
    STATUS_THROTTLE_MAX_PER_WINDOW,
    STATUS_THROTTLE_WINDOW_MS,
    consumeStatusThrottle,
    isFreshInProgressObservation,
    resetStatusThrottleForTests,
    statusThrottleKey,
    statusThrottleSizeForTests,
} from './statusThrottle';

/** 正規のクライアントの確認間隔 (hooks/batchTranscriptionClient.ts STATUS_POLL_INTERVAL_MS と同じ値) */
const CLIENT_POLL_INTERVAL_MS = 15_000;
const T0 = 1_788_000_000_000;

beforeEach(() => {
    resetStatusThrottleForTests();
});

describe('isFreshInProgressObservation (監査 M-10: 直近の観測の再利用)', () => {
    const job = (patch: Record<string, unknown> = {}) => ({
        status: 'running', upstreamStatus: 'in_progress', statusCheckedAtMs: T0, ...patch,
    });

    it('実行中で、in_progress を 5 秒以内に確認済みなら再利用する', () => {
        expect(isFreshInProgressObservation(job(), T0)).toBe(true);
        expect(isFreshInProgressObservation(job(), T0 + STATUS_OBSERVATION_FRESH_MS - 1)).toBe(true);
    });

    it('境界: ちょうど 5 秒で再利用をやめる', () => {
        expect(isFreshInProgressObservation(job(), T0 + STATUS_OBSERVATION_FRESH_MS)).toBe(false);
    });

    it('🔴 再利用する時間は、正規の確認間隔 (15 秒) より十分短い', () => {
        expect(STATUS_OBSERVATION_FRESH_MS * 2).toBeLessThanOrEqual(CLIENT_POLL_INTERVAL_MS);
        expect(isFreshInProgressObservation(job(), T0 + CLIENT_POLL_INTERVAL_MS)).toBe(false);
    });

    it.each([
        ['確定処理中', { status: 'finalizing' }],
        ['成功済み', { status: 'succeeded' }],
        ['失敗済み', { status: 'failed' }],
        ['completed を観測済み', { upstreamStatus: 'completed' }],
        ['failed を観測済み', { upstreamStatus: 'failed' }],
        ['観測なし', { upstreamStatus: undefined }],
        ['観測の時刻なし', { statusCheckedAtMs: undefined }],
        ['観測の時刻が 0', { statusCheckedAtMs: 0 }],
        ['観測の時刻が NaN', { statusCheckedAtMs: NaN }],
        ['観測の時刻が未来 (時計のずれ)', { statusCheckedAtMs: T0 + 1 }],
    ])('再利用しない (= 通常どおり Gemini を確認する): %s', (_label, patch) => {
        expect(isFreshInProgressObservation(job(patch), T0)).toBe(false);
    });
});

describe('statusThrottleKey', () => {
    it('ログイン利用者は uid、未ログインは送信元 IP のハッシュ (生の IP を持たない)', () => {
        expect(statusThrottleKey({ kind: 'user', uid: 'uid-1' }, '203.0.113.1')).toBe('user:uid-1');
        const guestKey = statusThrottleKey({ kind: 'guest' }, '203.0.113.1');
        expect(guestKey).toMatch(/^guest:[0-9a-f]{16}$/);
        expect(guestKey).not.toContain('203.0.113.1');
        expect(statusThrottleKey({ kind: 'guest' }, '203.0.113.2')).not.toBe(guestKey);
        // 同じ IP のログイン利用者と未ログインは別の鍵
        expect(statusThrottleKey({ kind: 'user', uid: 'guest' }, '203.0.113.1')).not.toBe(guestKey);
    });
});

describe('consumeStatusThrottle (監査 M-10: 主体ごとの流量の上限)', () => {
    it('1 分の上限まで許可し、次で拒否する。拒否は数えない', () => {
        for (let i = 1; i <= STATUS_THROTTLE_MAX_PER_WINDOW; i += 1) {
            expect(consumeStatusThrottle('guest:a', T0)).toEqual({ allowed: true, count: i });
        }
        expect(consumeStatusThrottle('guest:a', T0 + 30_000)).toEqual({
            allowed: false, count: STATUS_THROTTLE_MAX_PER_WINDOW, retryAfterSec: 30,
        });
        expect(consumeStatusThrottle('guest:a', T0 + STATUS_THROTTLE_WINDOW_MS - 1)).toMatchObject({ allowed: false, retryAfterSec: 1 });
    });

    it('窓が丸 1 分経てば新しい窓', () => {
        for (let i = 0; i < STATUS_THROTTLE_MAX_PER_WINDOW; i += 1) consumeStatusThrottle('guest:a', T0);
        expect(consumeStatusThrottle('guest:a', T0 + STATUS_THROTTLE_WINDOW_MS)).toEqual({ allowed: true, count: 1 });
    });

    it('主体ごとに別々に数える', () => {
        for (let i = 0; i < STATUS_THROTTLE_MAX_PER_WINDOW; i += 1) consumeStatusThrottle('guest:a', T0);
        expect(consumeStatusThrottle('guest:a', T0).allowed).toBe(false);
        expect(consumeStatusThrottle('guest:b', T0)).toEqual({ allowed: true, count: 1 });
        expect(consumeStatusThrottle('user:uid-1', T0)).toEqual({ allowed: true, count: 1 });
    });

    it('時計が巻き戻ったら新しい窓として扱う (拒否し続けない)', () => {
        for (let i = 0; i < STATUS_THROTTLE_MAX_PER_WINDOW; i += 1) consumeStatusThrottle('guest:a', T0);
        expect(consumeStatusThrottle('guest:a', T0 - 5_000)).toEqual({ allowed: true, count: 1 });
    });

    it('🔴 上限は正規の利用が届かない値: 1 つの主体が同時に 200 ジョブを 15 秒ごとに確認しても拒否しない', () => {
        const perMinutePerJob = STATUS_THROTTLE_WINDOW_MS / CLIENT_POLL_INTERVAL_MS;
        expect(STATUS_THROTTLE_MAX_PER_WINDOW).toBeGreaterThanOrEqual(200 * perMinutePerJob);
        for (let tick = 0; tick < 240; tick += 1) {
            for (let jobIndex = 0; jobIndex < 200; jobIndex += 1) {
                expect(consumeStatusThrottle('guest:office', T0 + tick * CLIENT_POLL_INTERVAL_MS).allowed).toBe(true);
            }
        }
    });

    it('抱える主体数に上限がある (メモリを食い潰さない)', () => {
        for (let i = 0; i < 25_000; i += 1) consumeStatusThrottle(`guest:${i}`, T0 + i);
        expect(statusThrottleSizeForTests()).toBeLessThanOrEqual(10_000);
        // 捨てた後も数え直せる
        expect(consumeStatusThrottle('guest:new', T0 + 30_000)).toEqual({ allowed: true, count: 1 });
    });
});
