export interface GeminiModelPricing {
    inputPerMTok: number;
    outputPerMTok: number;
    /** 音声入力の単価がテキスト/動画と異なるモデルのみ指定（例: 2.5 Flash Lite は音声 $0.30/1M） */
    audioInputPerMTok?: number;
    longContext?: {
        inputPerMTok: number;
        outputPerMTok: number;
        thresholdTokens: number;
    };
}

// 各モデルのベンチマーク評価。当サービス（音声/動画 → 文書）で重要な軸に絞っている。
// ★は「現時点の最上位モデルを5とした相対評価」。新世代が出たら全体を再基準化する（最終再基準化: 2026-12-11、Gemini 4 世代追加時。
// 2026-12-19 の Gemini Helium 追加では最上位（Neon / Carbon）が変わらないため再基準化していない）。
//
// recognitionQuality（動画・音声の認識力）: ★1〜5
//   Gemini 4 / 3 系は公式に独立の音声ベンチを公開していないため、公式ドキュメントおよびモデルカードの
//   マルチモーダル理解（動画・図表・ドキュメント統合、Agentic video understanding 対応有無）で相対順位を決める。
//   - Gemini 4 系（Carbon / Neon / Hydrogen）と Gemini Helium: 統合 1M コンテキスト・Agentic video understanding 対応・
//     マルチモーダル知識業務の根拠整合性を強化（Hydrogen は 3.8 Flash 比で誤生成を 5 倍以上削減） → ★5
//   - Gemini 3.8 Flash: LVBench 87.1 / CharXiv 86.2（3.x Flash 世代最上位、Gemini 4 登場に伴い相対 ★4）
//   - Gemini 3.1 Pro (Preview): 前世代 Pro プレビュー → ★4
//   - Gemini 3.5 Flash Lite: 軽量マルチモーダル → ★3
//   - Gemini 2.5 Flash Lite: Gemini 2.5 技術レポート (arxiv:2507.06261) の従来評価を据え置き → ★2
//   出典: Gemini Developer API Docs（aistudio.google.com/docs/models, choosing-a-model, whats-new-gemini-4-*、2026-12-11 取得。
//   Helium は models/gemini-helium, whats-new-gemini-helium, choosing-a-model を 2026-12-19 取得）。
//
// analysisQuality（分析・出力品質）: ★1〜5
//   Gemini 4 世代の公式位置づけおよび Artificial Analysis Intelligence Index（2026-12 時点の推論あり評価）をもとに相対評価:
//   - Gemini 4 Carbon / Neon: フロンティア推論クラス（AA Intelligence Index ≈60〜62）→ ★5
//   - Gemini Helium / 4 Hydrogen / 3.8 Flash: 汎用主力・高速推論クラス（Hydrogen は AA Index 51〜54・誤生成 5 倍以上削減）→ ★4
//     Helium（2026-12-18 GA）は公式に Hydrogen の後継・「Neon は Helium より深い推論」とあるため Neon 未満の ★4。
//     外部の評価値は 2026-12-19 時点で未確認。
//   - Gemini 3.1 Pro (Preview): 前世代 Pro プレビュー → ★3
//   - Gemini 3.5 Flash Lite: 軽量モデル → ★2
//   - Gemini 2.5 Flash Lite: 旧世代軽量モデル → ★1
//   ⚠ 外部ベンチマークはコーディング/エージェント課題の比重が大きく、「音声→議事録」の品質そのものではない。
//
// estimatedSeconds（速度の素データ）: 「2時間音声 → A4 1〜2枚」の体感処理時間（秒）
//   計算式: 入力処理時間（18s 固定） + 思考時間（TTFT） + 出力 3,000 tokens ÷ 出力 tok/s
//   - 入力: 音声 32 tokens/sec × 7,200秒 = 230,400 tokens（Gemini API 公式レート）
//   - 出力: 約 3,000 tokens 想定（A4 1〜2枚相当）
//   - 公式 Choosing a model の速度区分および Artificial Analysis 出力速度実測:
//     - 2.5 Flash Lite / 3.5 Flash Lite: Fastest（30s / 34s → ★5）
//     - 3.8 Flash / 4 Hydrogen / Helium: Fast（41s / 45s / 45s、Helium は数値未公表のため Hydrogen と同値、Hydrogen は 155〜185 tok/s・既定 medium 思考想定 → ★4）
//     - 4 Neon / 3.1 Pro Preview: Moderate（65s / 70s、Neon は 100〜110 tok/s → ★3）
//     - 4 Carbon: Deliberate（90s、55〜57 tok/s・深い思考トークン消費 → ★2）
//   表示時は ModelComparisonTable 内の speedRatingFromSeconds で★に変換。
export interface GeminiModelBenchmark {
    recognitionQuality: 1 | 2 | 3 | 4 | 5;
    analysisQuality: 1 | 2 | 3 | 4 | 5;
    estimatedSeconds: number;
    recommendedFor: string;
}

export interface GeminiModelOption {
    value: string;
    label: string;
    description: string;
    pricing?: GeminiModelPricing;
    benchmark?: GeminiModelBenchmark;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-helium';
export const GEMINI_DEFAULT_MODEL_SENTINEL = 'default';

/**
 * Firestore/UI で扱うモデル値を canonical な保存表現へ揃える。
 * 具体的なモデル ID は未知の値や前後空白も含め、入力を加工しない。
 */
export function canonicalizeGeminiModel(model?: string | null): string {
    if (model == null) {
        return GEMINI_DEFAULT_MODEL_SENTINEL;
    }

    const normalizedModel = model.trim();
    if (!normalizedModel || normalizedModel === GEMINI_DEFAULT_MODEL_SENTINEL) {
        return GEMINI_DEFAULT_MODEL_SENTINEL;
    }
    return model;
}

/**
 * 提供が終了・非推奨となったモデル → 現行の後継モデル（2026-12-11 公式 deprecations 確認済）。
 *
 * 選択肢からは外したが、既存プロンプトに保存済みの旧モデル ID が残っていると
 * 404 や非推奨エンドポイント呼び出しになるため、API 実行時に現行の後継モデルへ読み替える。
 * - gemini-4-argon: 2026-12-15 廃止、gemini-4-carbon へ自動ルーティング
 * - gemini-3.7-flash: AI Studio から削除済、gemini-3.8-flash へ自動ルーティング
 * - gemini-3.5-flash: AI Studio から削除済、gemini-3.6-flash へ自動ルーティング（当アプリは同価格で上位の gemini-3.8-flash へ）
 * - gemini-3-pro-preview: 2026-03-09 終了（404）、後継 gemini-3.1-pro-preview
 * - gemini-2.5-pro: 2026-12-01 終了、gemini-3.8-flash へ自動ルーティング
 * - gemini-2.5-flash: 2026-12-01 終了、gemini-3.5-flash-lite へ自動ルーティング
 *
 * 🔴 このアプリが選択肢に出したことのある ID は、外すときに必ずここへ残す（監査 H-4・2026-12-12）。
 *    `/api/generate` は「現行の選択肢 + この表のキー」以外のモデル ID を 400 で拒否するので、
 *    ここから漏れた ID が既存プロンプトに保存されていると、そのプロンプトは変換できなくなる。
 *    下の 3 つは最初期（2.5 世代へ更新する前）に選択肢だった ID。公式の自動ルーティング先は未確認で、
 *    同じ系統の後継（Pro → 2.5 Pro と同じ読み替え先・Flash / Flash Lite → 軽量モデル）へ当アプリ側で読み替える。
 */
const RETIRED_GEMINI_MODELS = new Map<string, string>([
    ['gemini-4-argon', 'gemini-4-carbon'],
    ['gemini-3.7-flash', 'gemini-3.8-flash'],
    ['gemini-3.5-flash', 'gemini-3.8-flash'],
    ['gemini-3-pro-preview', 'gemini-3.1-pro-preview'],
    ['gemini-2.5-pro', 'gemini-3.8-flash'],
    ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
    ['gemini-2.0-flash-lite', 'gemini-3.5-flash-lite'],
    ['gemini-1.5-pro', 'gemini-3.8-flash'],
    ['gemini-1.5-flash', 'gemini-3.5-flash-lite'],
]);

/**
 * 選択肢から外した旧モデル ID の表示ラベル（過去文書の履歴・PDF ヘッダ表示用）。
 */
const RETIRED_GEMINI_MODEL_LABELS = new Map<string, string>([
    ['gemini-4-argon', 'Gemini 4 Argon'],
    ['gemini-3.7-flash', 'Gemini 3.7 Flash'],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ['gemini-3-pro-preview', 'Gemini 3 Pro (Preview)'],
    ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
    ['gemini-2.0-flash-lite', 'Gemini 2.0 Flash Lite'],
    ['gemini-1.5-pro', 'Gemini 1.5 Pro'],
    ['gemini-1.5-flash', 'Gemini 1.5 Flash'],
]);

export function resolveGeminiModel(model?: string | null): string {
    const canonicalModel = canonicalizeGeminiModel(model);
    if (canonicalModel === GEMINI_DEFAULT_MODEL_SENTINEL) {
        return DEFAULT_GEMINI_MODEL;
    }
    return RETIRED_GEMINI_MODELS.get(canonicalModel) ?? canonicalModel;
}

// 配列順 = ドロップダウン・比較表での表示順。新しい世代・実用途で推奨度の高いモデルを上に並べる。
export const GEMINI_MODEL_OPTIONS: GeminiModelOption[] = [
    {
        value: 'gemini-helium',
        label: 'Gemini Helium',
        description: 'Google最新の汎用主力モデル（2026-12-18 GA、4 Hydrogen の公式後継）。動画・音声・PDF入力対応、統合1Mコンテキスト。Hydrogen と同額で、速度と出力効率を改善',
        pricing: {
            inputPerMTok: 1.5,
            outputPerMTok: 7.5,
        },
        benchmark: {
            recognitionQuality: 5,
            analysisQuality: 4,
            // 公式 Choosing a model の速度区分は Hydrogen と同じ Fast（「Hydrogen より高速」と記載があるが数値は未公表）。
            // 2026-12-19 時点で外部の実測値が無いため、Hydrogen と同じ 45s に据え置く（★4）。
            estimatedSeconds: 45,
            recommendedFor: '動画・音声→文書の総合おすすめ。現行の既定モデル（おまかせ）',
        },
    },
    {
        value: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        description: '前の汎用主力モデル（2026-11-12 GA、後継は Gemini Helium）。動画・音声・PDF入力対応、統合1Mコンテキスト。3.8 Flash比で誤生成（ハルシネーション）を5倍以上削減',
        pricing: {
            inputPerMTok: 1.5,
            outputPerMTok: 7.5,
        },
        benchmark: {
            recognitionQuality: 5,
            analysisQuality: 4,
            // 出力 155〜185 tok/s（Artificial Analysis 2026-12）。当アプリ既定の思考レベル medium で 45s 想定（★4）。
            estimatedSeconds: 45,
            recommendedFor: '前の既定モデル。Helium へ切り替える前と同じ結果を得たい場合',
        },
    },
    {
        value: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        description: '推論力と処理効率を両立したGemini 4中上位モデル（2026-11-18 GA、有料階層専用）。動画・音声・PDF入力対応、統合1Mコンテキスト。Carbon並みの分析精度を高速・低コストに実現',
        pricing: {
            inputPerMTok: 3.0,
            outputPerMTok: 15.0,
        },
        benchmark: {
            recognitionQuality: 5,
            analysisQuality: 5,
            // 出力 100〜110 tok/s（Artificial Analysis 2026-12）。Moderate 帯 65s 想定（★3）。
            estimatedSeconds: 65,
            recommendedFor: '複雑な商談分析・専門資料など、最高クラスの精度と実用速度の両立',
        },
    },
    {
        value: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        description: 'Gemini 4世代の最上位フラッグシップ推論モデル（2026-11-10 GA、有料階層専用）。動画・音声・PDF入力対応、統合1Mコンテキスト。徹底的な検証が必要な最難関タスク向け',
        pricing: {
            inputPerMTok: 4.0,
            outputPerMTok: 20.0,
        },
        benchmark: {
            recognitionQuality: 5,
            analysisQuality: 5,
            // 出力 55〜57 tok/s（Artificial Analysis 2026-12）。Deliberate 帯 90s 想定（★2）。
            estimatedSeconds: 90,
            recommendedFor: '徹底的な検証・最高精度の深掘り分析向け（低速・高価格）',
        },
    },
    {
        value: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        description: '前世代のFlash（2026-09-02 GA）。動画・音声・PDF入力対応、1Mコンテキスト。2026-12-31までプロモ価格、2027-01-01以降は Helium / 4 Hydrogen と同額（$1.50/$7.50）',
        // ⚠️ プロモ価格: 2026-12-31 まで。2027-01-01 から入力 $1.50 / 出力 $7.50 に倍額（公式料金表に明記）。
        pricing: {
            inputPerMTok: 0.75,
            outputPerMTok: 3.75,
        },
        benchmark: {
            recognitionQuality: 4,
            analysisQuality: 4,
            // 出力 ≈302 tok/s・TTFT 13.3s（Artificial Analysis 2026-09-03）。思考レベルは low/medium/high（minimal 不可）。
            estimatedSeconds: 41,
            recommendedFor: '年内プロモ価格でコストを抑えたい場合・前世代互換（2027/1以降は Helium / 4 Hydrogen と同額）',
        },
    },
    {
        value: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash Lite',
        description: '公式推奨の最速・低コストモデル（2026-07-21 GA）。テキスト・画像・動画・音声とも同一単価、1M入力コンテキスト対応',
        pricing: {
            inputPerMTok: 0.3,
            outputPerMTok: 2.5,
        },
        benchmark: {
            // 347 tok/s・TTFT 7.6s（既定 minimal 思考）→ ★5
            recognitionQuality: 3,
            analysisQuality: 2,
            estimatedSeconds: 34,
            recommendedFor: '大量バッチ処理・コスト重視・最速運用',
        },
    },
    {
        value: 'gemini-3.1-pro-preview',
        label: 'Gemini 3.1 Pro (Preview)',
        description: '前世代のProプレビュー（2026-02-19 Preview、有料階層専用）。200K超の長時間音声では $4.00/$18.00 となり 4 Neon より割高',
        pricing: {
            inputPerMTok: 2.0,
            outputPerMTok: 12.0,
            longContext: {
                inputPerMTok: 4.0,
                outputPerMTok: 18.0,
                thresholdTokens: 200_000,
            },
        },
        benchmark: {
            // 102 tok/s・TTFT 22.2s → ★3
            recognitionQuality: 4,
            analysisQuality: 3,
            estimatedSeconds: 70,
            recommendedFor: '前世代Proの互換用途（新規は Gemini 4 Neon を推奨）',
        },
    },
    {
        value: 'gemini-2.5-flash-lite',
        label: 'Gemini 2.5 Flash Lite',
        description: '旧2.5世代の超低コスト軽量モデル（過去2.5利用実績のあるアカウント限定、音声入力は$0.30/1M）。ドラフト生成や最安運用向け',
        pricing: {
            inputPerMTok: 0.1,
            audioInputPerMTok: 0.3,
            outputPerMTok: 0.4,
        },
        benchmark: {
            recognitionQuality: 2,
            analysisQuality: 1,
            estimatedSeconds: 30,
            recommendedFor: '最安運用・旧2.5世代の互換用途（新規は 3.5 Flash Lite を推奨）',
        },
    },
];

const GEMINI_MODEL_MAP = new Map(GEMINI_MODEL_OPTIONS.map(option => [option.value, option]));

/**
 * `/api/generate` が受け付けるモデル指定か（監査 H-4）。
 *
 * 受け付けるのは「未指定・空・'default'」「現行の選択肢の ID」「読み替え表にある旧 ID」だけ。
 * 具体的な ID は**完全一致**で比べる（前後の空白や大文字小文字の違いは別物として拒否する）。
 * これが無いと、要求の `model` がそのまま Gemini へ渡り、選択肢に無い高額なモデルを
 * 呼び出し側が自由に指定できる。
 */
export function isAllowedGeminiModel(model: unknown): boolean {
    if (model === undefined || model === null) {
        return true;
    }
    if (typeof model !== 'string') {
        return false;
    }
    const canonicalModel = canonicalizeGeminiModel(model);
    if (canonicalModel === GEMINI_DEFAULT_MODEL_SENTINEL) {
        return true;
    }
    return GEMINI_MODEL_MAP.has(canonicalModel) || RETIRED_GEMINI_MODELS.has(canonicalModel);
}

/**
 * 既定モデルより単価が高いか（入力・出力・長文脈の単価のどれか 1 つでも上回れば高い）。
 * 単価が分からないモデルは「高い」として扱う（安全側）。引数は読み替え後のモデル ID。
 */
export function isPricierThanDefaultGeminiModel(resolvedModelId: string): boolean {
    if (resolvedModelId === DEFAULT_GEMINI_MODEL) {
        return false;
    }
    const base = GEMINI_MODEL_MAP.get(DEFAULT_GEMINI_MODEL)?.pricing;
    const pricing = GEMINI_MODEL_MAP.get(resolvedModelId)?.pricing;
    if (!base || !pricing) {
        return true;
    }
    const maxInput = Math.max(
        pricing.inputPerMTok,
        pricing.audioInputPerMTok ?? 0,
        pricing.longContext?.inputPerMTok ?? 0,
    );
    const maxOutput = Math.max(pricing.outputPerMTok, pricing.longContext?.outputPerMTok ?? 0);
    const baseMaxInput = Math.max(
        base.inputPerMTok,
        base.audioInputPerMTok ?? 0,
        base.longContext?.inputPerMTok ?? 0,
    );
    const baseMaxOutput = Math.max(base.outputPerMTok, base.longContext?.outputPerMTok ?? 0);
    return maxInput > baseMaxInput || maxOutput > baseMaxOutput;
}

/**
 * 未ログインの要求で実際に使うモデル（監査 H-4: 未認証の経路から高額モデルを呼ばせない）。
 *
 * 既定モデルより単価が高いモデルは既定モデルへ下げる。既定モデル以下の単価のモデルは指定どおり
 * （安いモデルを選んだ利用者を、高い既定モデルへ引き上げない）。戻り値は読み替え後の具体的な ID。
 */
export function resolveGeminiModelForGuest(model?: string | null): { model: string; downgraded: boolean } {
    const resolvedModel = resolveGeminiModel(model);
    if (isPricierThanDefaultGeminiModel(resolvedModel)) {
        return { model: DEFAULT_GEMINI_MODEL, downgraded: true };
    }
    return { model: resolvedModel, downgraded: false };
}

export function getGeminiModelLabel(model?: string | null): string {
    const canonicalModel = canonicalizeGeminiModel(model);
    if (canonicalModel === GEMINI_DEFAULT_MODEL_SENTINEL) {
        const defaultModelLabel = GEMINI_MODEL_MAP.get(DEFAULT_GEMINI_MODEL)?.label
            ?? DEFAULT_GEMINI_MODEL;
        return `おまかせ（${defaultModelLabel}）`;
    }
    return GEMINI_MODEL_MAP.get(canonicalModel)?.label
        ?? RETIRED_GEMINI_MODEL_LABELS.get(canonicalModel)
        ?? canonicalModel;
}

const PRICE_FORMATTER = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
});

export function getGeminiPricingLabelShort(model: string): string | undefined {
    const pricing = GEMINI_MODEL_MAP.get(resolveGeminiModel(model))?.pricing;
    if (!pricing) return undefined;
    const inputLabel = pricing.audioInputPerMTok !== undefined
        ? `${PRICE_FORMATTER.format(pricing.inputPerMTok)}（音声 ${PRICE_FORMATTER.format(pricing.audioInputPerMTok)}）`
        : PRICE_FORMATTER.format(pricing.inputPerMTok);
    return `入力 ${inputLabel} / 出力 ${PRICE_FORMATTER.format(pricing.outputPerMTok)}`;
}

/**
 * プロモ価格（2026-12-31 まで）が適用されるモデル。
 * 2027-01-01 に入力 $1.50 / 出力 $7.50 へ倍額（公式料金表に明記）。
 */
const INTRODUCTORY_PRICING_MODELS = new Set(['gemini-3.8-flash']);

export function hasIntroductoryPricing(model: string): boolean {
    return INTRODUCTORY_PRICING_MODELS.has(resolveGeminiModel(model));
}
