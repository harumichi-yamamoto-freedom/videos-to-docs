export type GeminiThinkingLevel = 'default' | 'low' | 'medium' | 'high';

export interface GeminiThinkingLevelOption {
    id: GeminiThinkingLevel;
    label: string;
    description: string;
}

export const THINKING_LEVELS: GeminiThinkingLevelOption[] = [
    {
        id: 'default',
        label: '自動',
        description: '標準・推奨',
    },
    {
        id: 'low',
        label: '低',
        description: '高速・単純抽出向け',
    },
    {
        id: 'medium',
        label: '標準',
        description: '',
    },
    {
        id: 'high',
        label: '高',
        description: '多段推論向け・低速高コスト',
    },
];

const DEFAULT_THINKING_LEVEL: GeminiThinkingLevel = 'default';
const THINKING_LEVEL_IDS = new Set<string>(THINKING_LEVELS.map(level => level.id));

// 思考レベル指定（low / medium / high）に対応するモデル世代。対応モデルが増えたら prefix を追加する。
// - Gemini 4 系（gemini-4-hydrogen / neon / carbon 等）: low / medium / high に対応
//   （Hydrogen / Neon は xhigh も持つが、タイムアウト防止と全 Gemini 4 共通仕様のため low / medium / high を使用。
//    default 時は UI 表示「標準（推奨）」に合わせ MEDIUM を明示送信する）
// - Gemini Helium（gemini-helium・2026-12-18 GA）: minimal / low / medium / high（既定）/ xhigh に対応。
//   ID に 'gemini-4-' が付かないため個別に足す。Gemini 4 系と同じく low / medium / high を使い、
//   default 時は MEDIUM を明示送信する（API 既定の high のままだと Vercel 300 秒上限で遅延・コスト増のおそれ）
// - Gemini 3.8 / 3.7 / 3.6 系、Gemini 3.1 Pro 系: low / medium / high に対応
// - Gemini 3.5 Flash Lite: 既定 minimal（最速・最安）を維持するため思考レベル未指定のままにする
// - Gemini 2.5 系: thinkingLevel 非対応（thinkingBudget 専用、送ると 400）
const THINKING_LEVEL_MODEL_PREFIXES = [
    'gemini-4-',
    'gemini-helium',
    'gemini-3.8-',
    'gemini-3.7-',
    'gemini-3.6-',
    'gemini-3.1-pro-',
] as const;

/**
 * Firestore/UI で扱う思考レベルを canonical な保存表現へ揃える。
 * 空値や未知の値はデフォルト選択へフォールバックする。
 */
export function canonicalizeThinkingLevel(level?: string | null): GeminiThinkingLevel {
    if (level == null) {
        return DEFAULT_THINKING_LEVEL;
    }

    const normalizedLevel = level.trim();
    if (!THINKING_LEVEL_IDS.has(normalizedLevel)) {
        return DEFAULT_THINKING_LEVEL;
    }

    return normalizedLevel as GeminiThinkingLevel;
}

/**
 * 対応モデルに渡す API 用の思考レベルを返す。
 * 非対応モデルでは thinkingConfig 自体を設定しないため undefined を返す。
 */
export function resolveThinkingLevelForModel(
    level: string | null | undefined,
    resolvedModelId: string,
): 'LOW' | 'MEDIUM' | 'HIGH' | undefined {
    const supportsThinkingLevel = THINKING_LEVEL_MODEL_PREFIXES.some(prefix =>
        resolvedModelId.startsWith(prefix),
    );
    if (!supportsThinkingLevel) {
        return undefined;
    }

    const canonicalLevel = canonicalizeThinkingLevel(level);
    switch (canonicalLevel) {
        case 'low':
            return 'LOW';
        case 'high':
            return 'HIGH';
        case 'default':
        case 'medium':
            return 'MEDIUM';
    }
}
