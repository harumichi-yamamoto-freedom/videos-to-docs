/**
 * 時間あたり上限のサーバ強制。
 *   - 上限値: Firestore `adminSettings/config` の `rateLimit.documentsPerHour` (読取失敗・不正値は既定 50 + warn)
 *   - 計数: `rateLimits/{subject}` に「固定 1 時間窓の開始時刻と件数」を admin SDK のトランザクションで更新
 *   - subject: uid、未ログインは `guest:<sha256(送信元 IP) 先頭 16 桁>`
 *
 * 🔴 未ログイン全体の上限 (監査 H-4・2026-12-12)
 *   未ログインの枠は送信元 IP ごとなので、IP を替えれば枠が増える。未認証の経路から Gemini の課金を
 *   際限なく発生させられないよう、**未ログイン全体**で 1 時間あたり・1 日あたりの件数にも上限を置く
 *   (`rateLimits/guest-total`)。ログイン利用者はこの上限の対象外 (uid ごとの枠だけ)。
 *   - 上限値: `adminSettings/config` の `rateLimit.guestTotalPerHour` / `rateLimit.guestTotalPerDay`
 *     (0 は「未ログインの利用を止める」として尊重)。未設定のときは既定 200 / 1000 を下限に、
 *     管理者が決めた 1 主体あたりの上限 (`documentsPerHour`) の 4 倍 / その 5 倍まで自動で広げる
 *     (管理者が 1 主体の上限を上げたときに、1 つの送信元だけで全体の枠を使い切れる状態にしない)。
 *   - IP ごとの枠と同じトランザクションで数える。どちらかが上限なら、どちらも進めない
 *     (IP ごとの枠で拒否された要求が全体の枠を食い潰すと、1 つの送信元が全ゲストを止められる)。
 */
import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { GUEST_RATE_LIMIT_SUBJECT_PREFIX } from '@/lib/generateApiContract';
import { createLogger } from '@/lib/logger';
import type { RequestSubject } from './auth';
import { GenerateApiError } from './errors';
import { getAdminFirestore } from './firebaseAdmin';

const logger = createLogger('server/rateLimit');

export const DEFAULT_DOCUMENTS_PER_HOUR = 50;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
export const RATE_LIMITS_COLLECTION = 'rateLimits';
export const ADMIN_SETTINGS_DOC_PATH = 'adminSettings/config';

/** 未ログイン全体の既定の上限 (件 = /api/generate と /api/transcribe/submit の受理 1 回) */
export const DEFAULT_GUEST_TOTAL_PER_HOUR = 200;
export const DEFAULT_GUEST_TOTAL_PER_DAY = 1000;
/** 未設定のとき: 全体の 1 時間の枠は、1 主体の上限のこの倍数を下回らない */
export const GUEST_TOTAL_HOUR_SUBJECT_MULTIPLE = 4;
/** 未設定のとき: 全体の 1 日の枠は、全体の 1 時間の枠のこの倍数を下回らない */
export const GUEST_TOTAL_DAY_HOUR_MULTIPLE = 5;
export const GUEST_TOTAL_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 未ログイン全体の計数 doc。IP ごとの subject (`guest:<16 桁>`) とは衝突しない名前にする */
export const GUEST_TOTAL_RATE_LIMIT_SUBJECT = 'guest-total';

/** 拒否の理由: その主体の枠か、未ログイン全体の枠か */
export type RateLimitScope = 'subject' | 'guest_total';

export interface RateLimitDecision {
    allowed: boolean;
    subject: string;
    limit: number;
    /** 窓内で使った件数 (許可時は今回分を含む) */
    count: number;
    /** 拒否時: 窓が開くまでの秒数 (1 以上) */
    retryAfterSec?: number;
    /** 拒否時: どの枠で止まったか (未ログイン全体の枠で止まったときだけ 'guest_total') */
    scope?: RateLimitScope;
}

export interface RateLimitSettings {
    documentsPerHour: number;
    guestTotalPerHour: number;
    guestTotalPerDay: number;
}

interface RateLimitDoc {
    windowStartMs: number;
    count: number;
}

/** 送信元 IP: `x-forwarded-for` の先頭 (Vercel が付ける)。無ければ x-real-ip、それも無ければ 'unknown' */
export function clientIpFromHeaders(headers: Headers): string {
    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
        const first = forwarded.split(',')[0]?.trim();
        if (first) return first;
    }
    const real = headers.get('x-real-ip')?.trim();
    return real || 'unknown';
}

export const hashIpForSubject = (ip: string): string =>
    createHash('sha256').update(ip).digest('hex').slice(0, 16);

export function rateLimitSubjectFor(subject: RequestSubject, ip: string): string {
    return subject.kind === 'user'
        ? subject.uid
        : `${GUEST_RATE_LIMIT_SUBJECT_PREFIX}${hashIpForSubject(ip)}`;
}

/** 設定値の解釈: 0 以上の有限数だけ採用 (0 は「全停止」として尊重)。それ以外は既定値 */
export function coerceDocumentsPerHour(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return Math.floor(value);
}

/**
 * 未ログイン全体の上限値の解釈。未設定 (undefined) は既定値を黙って使う (設定しないのが通常)。
 * 値が在って不正なときだけ warn して既定値。0 は「未ログインの利用を止める」として尊重。
 */
function resolveGuestTotalLimit(raw: unknown, fallback: number, field: string): number {
    if (raw === undefined) return fallback;
    const limit = coerceDocumentsPerHour(raw);
    if (limit === null) {
        logger.warn(`adminSettings/config の rateLimit.${field} が不正。既定値を使う`, { raw, fallback });
        return fallback;
    }
    return limit;
}

/** 上限の設定を 1 回の読み取りでまとめて取る (読取失敗・不正値は既定値 + warn) */
export async function readRateLimitSettings(): Promise<RateLimitSettings> {
    try {
        const snapshot = await getAdminFirestore().doc(ADMIN_SETTINGS_DOC_PATH).get();
        const data = snapshot.exists ? snapshot.data() : undefined;
        const rateLimit = data?.rateLimit as {
            documentsPerHour?: unknown; guestTotalPerHour?: unknown; guestTotalPerDay?: unknown;
        } | undefined;
        let documentsPerHour = coerceDocumentsPerHour(rateLimit?.documentsPerHour);
        if (documentsPerHour === null) {
            logger.warn('adminSettings/config の rateLimit.documentsPerHour が無いか不正。既定値を使う', {
                raw: rateLimit?.documentsPerHour,
                fallback: DEFAULT_DOCUMENTS_PER_HOUR,
            });
            documentsPerHour = DEFAULT_DOCUMENTS_PER_HOUR;
        }
        const guestTotalPerHour = resolveGuestTotalLimit(
            rateLimit?.guestTotalPerHour,
            Math.max(DEFAULT_GUEST_TOTAL_PER_HOUR, documentsPerHour * GUEST_TOTAL_HOUR_SUBJECT_MULTIPLE),
            'guestTotalPerHour',
        );
        const guestTotalPerDay = resolveGuestTotalLimit(
            rateLimit?.guestTotalPerDay,
            Math.max(DEFAULT_GUEST_TOTAL_PER_DAY, guestTotalPerHour * GUEST_TOTAL_DAY_HOUR_MULTIPLE),
            'guestTotalPerDay',
        );
        return { documentsPerHour, guestTotalPerHour, guestTotalPerDay };
    } catch (error) {
        logger.warn('adminSettings/config の読取に失敗。既定値を使う', {
            error: error instanceof Error ? error.message : String(error),
            fallback: DEFAULT_DOCUMENTS_PER_HOUR,
        });
        return {
            documentsPerHour: DEFAULT_DOCUMENTS_PER_HOUR,
            guestTotalPerHour: DEFAULT_GUEST_TOTAL_PER_HOUR,
            guestTotalPerDay: DEFAULT_GUEST_TOTAL_PER_DAY,
        };
    }
}

export async function readDocumentsPerHour(): Promise<number> {
    return (await readRateLimitSettings()).documentsPerHour;
}

const parseDoc = (raw: FirebaseFirestore.DocumentData | undefined): RateLimitDoc | null => {
    if (!raw) return null;
    const windowStartMs = typeof raw.windowStartMs === 'number' ? raw.windowStartMs : NaN;
    const count = typeof raw.count === 'number' ? raw.count : NaN;
    if (!Number.isFinite(windowStartMs) || !Number.isFinite(count)) return null;
    return { windowStartMs, count };
};

/**
 * 窓の純粋な判定 (トランザクション内から呼ぶ)。書き戻す新状態を返す。拒否時は null (書かない)。
 * `windowMs` は固定窓の長さ (既定 1 時間。未ログイン全体の 1 日の枠だけ 24 時間を渡す)。
 */
export function decideWindow(
    current: RateLimitDoc | null,
    nowMs: number,
    limit: number,
    windowMs: number = RATE_LIMIT_WINDOW_MS,
): { next: RateLimitDoc | null; decision: Omit<RateLimitDecision, 'subject'> } {
    const inWindow = current !== null && nowMs - current.windowStartMs < windowMs && nowMs >= current.windowStartMs;
    const windowStartMs = inWindow ? current.windowStartMs : nowMs;
    const used = inWindow ? current.count : 0;
    if (used >= limit) {
        const retryAfterSec = Math.max(1, Math.ceil((windowStartMs + windowMs - nowMs) / 1000));
        return { next: null, decision: { allowed: false, limit, count: used, retryAfterSec } };
    }
    return {
        next: { windowStartMs, count: used + 1 },
        decision: { allowed: true, limit, count: used + 1 },
    };
}

export interface ConsumeRateLimitOptions {
    nowMs?: number;
    limit?: number;
}

/** 1 件分を消費する。上限内なら count を進めて allowed、超過なら書かずに retryAfterSec つきで拒否 */
export async function consumeRateLimit(
    subject: string,
    options: ConsumeRateLimitOptions = {},
): Promise<RateLimitDecision> {
    const nowMs = options.nowMs ?? Date.now();
    const limit = options.limit ?? await readDocumentsPerHour();
    const db = getAdminFirestore();
    const ref = db.collection(RATE_LIMITS_COLLECTION).doc(subject);

    const decision = await db.runTransaction(async tx => {
        const snapshot = await tx.get(ref);
        const current = parseDoc(snapshot.exists ? snapshot.data() : undefined);
        const { next, decision: partial } = decideWindow(current, nowMs, limit);
        if (next) {
            tx.set(ref, {
                windowStartMs: next.windowStartMs,
                count: next.count,
                limit,
                updatedAt: FieldValue.serverTimestamp(),
            });
        }
        return { ...partial, subject };
    });

    if (!decision.allowed) {
        logger.warn('時間あたり上限を超過', {
            subject, limit, count: decision.count, retryAfterSec: decision.retryAfterSec,
        });
    }
    return decision;
}

export interface ConsumeGuestRateLimitOptions extends ConsumeRateLimitOptions {
    guestTotalPerHour?: number;
    guestTotalPerDay?: number;
}

/**
 * 未ログインの 1 件分を消費する。IP ごとの枠 (`guest:<hash>`) と未ログイン全体の枠 (`guest-total`) を
 * **同じトランザクション**で読み、3 つの窓 (IP の 1 時間・全体の 1 時間・全体の 1 日) が全て空いている
 * ときだけ 3 つとも進める。どれかが上限なら何も書かない。
 */
export async function consumeGuestRateLimit(
    subject: string,
    options: ConsumeGuestRateLimitOptions = {},
): Promise<RateLimitDecision> {
    const nowMs = options.nowMs ?? Date.now();
    const needsSettings = options.limit === undefined
        || options.guestTotalPerHour === undefined
        || options.guestTotalPerDay === undefined;
    const settings = needsSettings ? await readRateLimitSettings() : null;
    const limit = options.limit ?? (settings as RateLimitSettings).documentsPerHour;
    const hourLimit = options.guestTotalPerHour ?? (settings as RateLimitSettings).guestTotalPerHour;
    const dayLimit = options.guestTotalPerDay ?? (settings as RateLimitSettings).guestTotalPerDay;

    const db = getAdminFirestore();
    const ownRef = db.collection(RATE_LIMITS_COLLECTION).doc(subject);
    const totalRef = db.collection(RATE_LIMITS_COLLECTION).doc(GUEST_TOTAL_RATE_LIMIT_SUBJECT);

    const decision = await db.runTransaction(async (tx): Promise<RateLimitDecision> => {
        // 読み取りは全て書き込みより先に済ませる (Firestore のトランザクションの制約)
        const ownSnapshot = await tx.get(ownRef);
        const totalSnapshot = await tx.get(totalRef);

        const own = decideWindow(parseDoc(ownSnapshot.exists ? ownSnapshot.data() : undefined), nowMs, limit);
        if (!own.next) {
            return { ...own.decision, subject, scope: 'subject' };
        }

        const totalData = totalSnapshot.exists ? totalSnapshot.data() : undefined;
        const hour = decideWindow(parseDoc(totalData?.hour), nowMs, hourLimit);
        const day = decideWindow(parseDoc(totalData?.day), nowMs, dayLimit, GUEST_TOTAL_DAY_WINDOW_MS);
        if (!hour.next || !day.next) {
            // 両方が上限なら、両方が開くまで待つ必要がある (長い方)
            const blocked = [hour, day].filter(window => !window.next).map(window => window.decision);
            const retryAfterSec = Math.max(...blocked.map(window => window.retryAfterSec ?? 1));
            const reported = !day.next ? day.decision : hour.decision;
            return {
                allowed: false, subject: GUEST_TOTAL_RATE_LIMIT_SUBJECT,
                limit: reported.limit, count: reported.count, retryAfterSec, scope: 'guest_total',
            };
        }

        tx.set(ownRef, {
            windowStartMs: own.next.windowStartMs,
            count: own.next.count,
            limit,
            updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(totalRef, {
            hour: hour.next,
            day: day.next,
            hourLimit,
            dayLimit,
            updatedAt: FieldValue.serverTimestamp(),
        });
        return { ...own.decision, subject };
    });

    if (!decision.allowed) {
        logger.warn(decision.scope === 'guest_total' ? '未ログイン全体の上限を超過' : '時間あたり上限を超過', {
            subject, scope: decision.scope, limit: decision.limit, count: decision.count,
            retryAfterSec: decision.retryAfterSec,
        });
    }
    return decision;
}

/** 待ち時間は本文に書かない (クライアントが retryAfterSec から「約N秒後」を付加するため二重になる) */
const RATE_LIMITED_MESSAGE = '時間あたりの上限に達しました。しばらく待ってから再度お試しください。';

/**
 * 未ログイン全体の枠で止まったときの文言。本人の使いすぎではないので、次の手 (ログイン) を伝える。
 * ログイン利用者は uid ごとの枠だけで数えるので、この上限には掛からない。
 */
const GUEST_TOTAL_RATE_LIMITED_MESSAGE =
    'ログインせずに使える回数が、全体の上限に達しました。ログインすると続けて利用できます。'
    + 'ログインせずに使う場合は、しばらく待ってから再度お試しください。';

/** ルート用: 主体と IP から subject を作り、超過なら 429 の GenerateApiError を投げる */
export async function enforceRateLimit(
    subject: RequestSubject,
    ip: string,
    options: ConsumeGuestRateLimitOptions = {},
): Promise<RateLimitDecision> {
    const rateSubject = rateLimitSubjectFor(subject, ip);
    const decision = subject.kind === 'guest'
        ? await consumeGuestRateLimit(rateSubject, options)
        : await consumeRateLimit(rateSubject, options);
    if (!decision.allowed) {
        const retryAfterSec = decision.retryAfterSec ?? Math.ceil(RATE_LIMIT_WINDOW_MS / 1000);
        throw new GenerateApiError(
            'rate_limited',
            decision.scope === 'guest_total' ? GUEST_TOTAL_RATE_LIMITED_MESSAGE : RATE_LIMITED_MESSAGE,
            { retryAfterSec },
        );
    }
    return decision;
}
