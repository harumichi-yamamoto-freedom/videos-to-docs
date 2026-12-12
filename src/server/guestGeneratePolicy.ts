/**
 * 未ログインの文書生成に掛ける上限（監査 H-4・2026-12-12）。
 *
 * `/api/generate` は未ログインでも呼べる（アプリの仕様）。要求の中身は呼び出し側が自由に決められるので、
 * 未認証の経路から発生し得る 1 件あたりの費用に天井を置く:
 *   - モデル: 既定モデルより単価が高いモデルは既定モデルへ下げる（安いモデルは指定どおり）
 *   - 思考レベル: 'high' は 'medium' へ下げる（思考トークンは出力単価で課金される）
 *   - プロンプト長: GUEST_MAX_PROMPT_CONTENT_CHARS 文字まで（超えたら 400）
 * 件数の天井は rateLimit.ts（送信元 IP ごと + 未ログイン全体の 1 時間・1 日）。
 *
 * 🔴 拒否ではなく「下げる」のは、未ログインで高いモデルを選んだ既存のプロンプトを止めないため。
 *    実際に使ったモデルと思考レベルは応答の usedModel / thinkingLevel に入り、文書にもその値が保存される。
 * ログイン利用者には何も掛けない（uid ごとの時間あたり上限だけ）。
 */
import { resolveGeminiModel, resolveGeminiModelForGuest } from '@/constants/geminiModels';
import type { GenerateRequestPrompt } from '@/lib/generateApiContract';
import { GenerateApiError } from './errors';

/**
 * 未ログインのプロンプト本文の上限（文字数）。
 * クライアント側の保存上限は管理画面の maxPromptSize（既定 50,000 バイト）。文字数はバイト数以下なので、
 * 既定の設定で保存できるプロンプトは必ずこの内側に入る。
 */
export const GUEST_MAX_PROMPT_CONTENT_CHARS = 100_000;

export interface GuestGeneratePolicyResult {
    prompt: GenerateRequestPrompt;
    /** 下げたときだけ入る（ログ用。利用者の入力そのものは入れない） */
    adjustments: {
        /** 下げる前の、読み替え後のモデル ID */
        modelDowngradedFrom?: string;
        thinkingLoweredFrom?: 'high';
    };
}

export function applyGuestGeneratePolicy(prompt: GenerateRequestPrompt): GuestGeneratePolicyResult {
    if (prompt.content.length > GUEST_MAX_PROMPT_CONTENT_CHARS) {
        throw new GenerateApiError(
            'invalid_request',
            'ログインせずに使う場合のプロンプトの長さの上限を超えています。'
            + 'プロンプト本文を短くするか、ログインしてから再試行してください。',
        );
    }

    const adjustments: GuestGeneratePolicyResult['adjustments'] = {};
    const guestModel = resolveGeminiModelForGuest(prompt.model);
    if (guestModel.downgraded) {
        adjustments.modelDowngradedFrom = resolveGeminiModel(prompt.model);
    }
    let thinkingLevel = prompt.thinkingLevel;
    if (thinkingLevel === 'high') {
        thinkingLevel = 'medium';
        adjustments.thinkingLoweredFrom = 'high';
    }

    return {
        // 下げないときは要求のモデル指定をそのまま通す（'default' の保存表現を具体的な ID に変えない）
        prompt: { ...prompt, model: guestModel.downgraded ? guestModel.model : prompt.model, thinkingLevel },
        adjustments,
    };
}
