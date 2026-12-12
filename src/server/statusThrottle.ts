/**
 * `/api/transcribe/status` の最小限の防御（監査 M-10・2026-12-12）。
 *
 * status は未ログインでも呼べる（未ログインのジョブは誰でも参照できる）。1 回ごとに Firestore の
 * トランザクションと Gemini への GET が走っていたので、連打で費用と呼び出し枠を消費させられた。
 * 2 つの仕組みで抑える:
 *
 * 1. 直近の観測の再利用 (isFreshInProgressObservation)
 *    「実行中」のジョブで、最後に Gemini を確認してから STATUS_OBSERVATION_FRESH_MS 以内なら、
 *    保存済みの観測をそのまま返す（トランザクションも Gemini への GET も走らせない）。
 *    観測の時刻は **本当に Gemini を確認したときだけ**進むので、連打しても観測が古くなるのを
 *    止められない（5 秒経てば次の要求が必ず Gemini を確認する）。正規のクライアントの確認間隔は
 *    15 秒 (hooks/batchTranscriptionClient.ts STATUS_POLL_INTERVAL_MS) なので、1 つのタブからの
 *    確認がこの再利用に当たることは無い。複数のタブ・複数の利用者が同じジョブを見ているときは
 *    当たるが、返すのは 5 秒以内の正しい状態。
 *
 * 2. 主体ごとの流量の上限 (consumeStatusThrottle)
 *    uid（未ログインは送信元 IP）ごとに 1 分 STATUS_THROTTLE_MAX_PER_WINDOW 回まで。超えたら 429 +
 *    Retry-After（クライアントは Retry-After を待って再開する）。
 *    🔴 上限は「正規の利用では届かない」値にしてある: 1 ジョブ 1 タブで 1 分 4 回なので、1,200 回は
 *       同時に 300 ジョブ分。未ログインは同じ事業所の全員が 1 つの IP を共有し、しかも全員が
 *       未ログインの文書を見られる（同じジョブを複数人が確認する）ので、低い値にすると正規の確認を止める。
 *    🔴 計数はこのサーバのインスタンスのメモリ上だけ（インスタンスをまたいで合算しない）。
 *       Firestore で数えると、確認 1 回ごとに書き込みが増えて本末転倒になる。極端な連打を各インスタンスで
 *       打ち切るための最後の歯止めで、費用の上限そのものは 1. と確定権 (claimJobForFinalize) が決める。
 */
import { createHash } from 'node:crypto';
import type { RequestSubject } from './auth';

/** 最後に Gemini を確認してからこの時間内は、保存済みの観測を返す。確認間隔 (15 秒) より十分短くする */
export const STATUS_OBSERVATION_FRESH_MS = 5_000;

export const STATUS_THROTTLE_WINDOW_MS = 60_000;
export const STATUS_THROTTLE_MAX_PER_WINDOW = 1_200;

/** メモリに抱える主体数の上限（超えたら期限切れを捨て、それでも多ければ全て捨てる） */
const MAX_TRACKED_SUBJECTS = 10_000;

interface FreshnessInput {
    status: string;
    upstreamStatus?: string;
    statusCheckedAtMs?: number;
}

/**
 * 「実行中」かつ「直近に Gemini が in_progress だと確認済み」か。
 * 時刻が未来（時計のずれ）・欠落・不正のときは false（= 通常どおり Gemini を確認する。安全側）。
 * in_progress 以外（completed を観測済みで取り込みを再試行中など）は再利用しない。
 */
export function isFreshInProgressObservation(job: FreshnessInput, nowMs: number): boolean {
    if (job.status !== 'running' || job.upstreamStatus !== 'in_progress') return false;
    const checkedAtMs = job.statusCheckedAtMs;
    if (typeof checkedAtMs !== 'number' || !Number.isFinite(checkedAtMs) || checkedAtMs <= 0) return false;
    const ageMs = nowMs - checkedAtMs;
    return ageMs >= 0 && ageMs < STATUS_OBSERVATION_FRESH_MS;
}

/** 計数の鍵: ログイン利用者は uid、未ログインは送信元 IP のハッシュ（生の IP をメモリに持たない） */
export function statusThrottleKey(subject: RequestSubject, ip: string): string {
    return subject.kind === 'user'
        ? `user:${subject.uid}`
        : `guest:${createHash('sha256').update(ip).digest('hex').slice(0, 16)}`;
}

const windows = new Map<string, { windowStartMs: number; count: number }>();

function prune(nowMs: number): void {
    for (const [key, window] of windows) {
        if (nowMs - window.windowStartMs >= STATUS_THROTTLE_WINDOW_MS || nowMs < window.windowStartMs) {
            windows.delete(key);
        }
    }
    if (windows.size >= MAX_TRACKED_SUBJECTS) windows.clear();
}

export type StatusThrottleDecision =
    | { allowed: true; count: number }
    | { allowed: false; count: number; retryAfterSec: number };

/** 固定 1 分窓で 1 回分を数える。上限を超えた要求は数えずに拒否する */
export function consumeStatusThrottle(key: string, nowMs: number = Date.now()): StatusThrottleDecision {
    const current = windows.get(key);
    const inWindow = current !== undefined
        && nowMs >= current.windowStartMs
        && nowMs - current.windowStartMs < STATUS_THROTTLE_WINDOW_MS;
    if (!inWindow) {
        if (current === undefined && windows.size >= MAX_TRACKED_SUBJECTS) prune(nowMs);
        windows.set(key, { windowStartMs: nowMs, count: 1 });
        return { allowed: true, count: 1 };
    }
    if (current.count >= STATUS_THROTTLE_MAX_PER_WINDOW) {
        const retryAfterSec = Math.max(1, Math.ceil((current.windowStartMs + STATUS_THROTTLE_WINDOW_MS - nowMs) / 1000));
        return { allowed: false, count: current.count, retryAfterSec };
    }
    current.count += 1;
    return { allowed: true, count: current.count };
}

/** テスト用: 計数を全て捨てる */
export function resetStatusThrottleForTests(): void {
    windows.clear();
}

/** テスト用: 抱えている主体数 */
export function statusThrottleSizeForTests(): number {
    return windows.size;
}
