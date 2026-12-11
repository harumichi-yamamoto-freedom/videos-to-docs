/**
 * Gemini Transcribe 1 (`gemini-transcribe-1`) + Interactions API (`background: true`) の契約。
 * 型と定数・純粋なビルダーだけを持ち、I/O 実装は持たない。
 *
 * 背景 (2026-12 移行):
 *   Azure Speech Batch から Google の `gemini-transcribe-1`（話者分離なし・`GEMINI_API_KEY` 一本化）へ移行。
 *   公式一次仕様 (ai.google.dev/gemini-api/docs/models/gemini-transcribe-1 & speech-to-text):
 *   - 話者分離 OFF なら、文字起こし＋単語タイムスタンプ (`timestamp_granularities: ["word"]`) が
 *     単一リクエストで最長 8 時間まで対応（話者分離 ON は 15 分上限）。
 *   - Batch API は非対応だが、Interactions API (`POST /v1beta/interactions` の `background: true`) ＋
 *     `GET /v1beta/interactions/{id}` ポーリングが長尺音声（1〜8 時間）の公式推奨非同期経路。
 *   - 入力トークン上限 1,048,576 / 出力トークン上限 262,144。
 *
 * 🔴 このファイルが「1 か所」である理由:
 *   `timestamp_granularities` 等の値は誤綴り時に API 側で silent fail-open し得るため、
 *   文字列リテラルをコード中に散らさず、必ずここの定数と `buildGeminiTranscribeRequest` を使う。
 */

/** Interactions API のベースエンドポイント */
export const TRANSCRIBE_INTERACTIONS_URL =
    'https://generativelanguage.googleapis.com/v1beta/interactions';

/** Gemini Files API の resumable upload エンドポイント（最大 2GB / `GEMINI_API_KEY` のみで動作） */
export const TRANSCRIBE_FILES_UPLOAD_URL =
    'https://generativelanguage.googleapis.com/upload/v1beta/files';

/** Gemini Files API のファイル照会・削除ベース URL（`files/<id>` を末尾に繋ぐ） */
export const TRANSCRIBE_FILES_BASE_URL =
    'https://generativelanguage.googleapis.com/v1beta';

/** 文字起こし専用モデル（GA） */
export const TRANSCRIBE_MODEL = 'gemini-transcribe-1';

/** 文書メタ情報（使用モデル欄）に出す表示名。話者分離なし・信頼度判定対象外であることを明示する。 */
export const TRANSCRIBE_MODEL_DISPLAY_LABEL = 'Gemini Transcribe 1（話者分離なし・信頼度判定対象外）';

/** プロンプト選択欄に出す短い表示名。 */
export const TRANSCRIBE_PROMPT_MODEL_LABEL = 'Gemini Transcribe 1（話者分離なし）';

/** 認証は Gemini API キーのヘッダ渡し（URL クエリには載せない） */
export const TRANSCRIBE_API_KEY_HEADER = 'x-goog-api-key';

/** 言語ヒント（BCP-47・配列で渡す） */
export const TRANSCRIBE_LANGUAGE_CODES = ['ja-JP'] as const;

/**
 * 🔴 話者分離は OFF（`diarization_mode` は送らない）。
 * 話者分離 ON は 15 分上限だが、OFF なら単語タイムスタンプ付きで最長 8 時間まで単一リクエストで処理可能。
 * `mode.type` は `'verbatim'` 必須（`'smart'` は `timestamp_granularities` と排他）。
 */
export const TRANSCRIBE_MODE_TYPE = 'verbatim';
export const TRANSCRIBE_TIMESTAMP_GRANULARITIES = ['word'] as const;

/** `gemini-transcribe-1` の公式出力トークン上限（品質ゲート G1 で使用） */
export const TRANSCRIBE_OUTPUT_TOKEN_LIMIT = 262_144;

/** `gemini-transcribe-1` のカスタム語彙上限（`timestamp_granularities: ["word"]` と併用可能・実測確認済み） */
export const TRANSCRIBE_MAX_CUSTOM_VOCABULARY = 1000;

/**
 * 全文文字起こしで受け付ける音声の上限。
 * - 長さ: 240 分（4 時間）。`gemini-transcribe-1`（話者分離なし）の上限 8 時間の内側で、
 *   既存 UI の案内（`ConversionSettings` / `retryBitrate`）および実務要件と整合。
 * - サイズ: 500 MB。Firebase Storage ルール上限（`GENERATE_MAX_MEDIA_BYTES`）と一致し、
 *   Gemini Files API 上限（2 GB）の内側。
 */
export const TRANSCRIBE_MAX_AUDIO_SEC = 240 * 60;
export const TRANSCRIBE_MAX_AUDIO_BYTES = 500 * 1024 * 1024;

/** 音声をどの経路で送ったか（型互換のために保持） */
export type TranscribeTransport = 'files_api';

/**
 * Interactions API の公式ステータス列挙（ai.google.dev/api-reference/interactions-api）。
 * - `in_progress`: 非同期処理中
 * - `completed`: 完了（出力が利用可能。ただし品質ゲートで空・反復崩壊・時刻欠落を必ず検査する）
 * - `failed` / `cancelled` / `incomplete` / `requires_action` / `requires_continuation`: 異常または未完終端
 */
export type GeminiInteractionStatus =
    | 'in_progress'
    | 'requires_action'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'incomplete'
    | 'requires_continuation';

const KNOWN_INTERACTION_STATUSES: ReadonlySet<string> = new Set([
    'in_progress',
    'requires_action',
    'completed',
    'failed',
    'cancelled',
    'incomplete',
    'requires_continuation',
]);

export const isKnownInteractionStatus = (value: unknown): value is GeminiInteractionStatus =>
    typeof value === 'string' && KNOWN_INTERACTION_STATUSES.has(value);

/** `in_progress` 以外の既知ステータスは終端として扱う（ポーリングを無限継続しない）。 */
export const isTerminalInteractionStatus = (
    status: string | undefined,
): status is Exclude<GeminiInteractionStatus, 'in_progress'> =>
    isKnownInteractionStatus(status) && status !== 'in_progress';

/**
 * `gemini-transcribe-1` が受け付ける MIME タイプへ正規化する。
 * ブラウザが付与する `;codecs=...` 等を落とし（`audio/l16;rate=...` は例外）、
 * よくある別名（`audio/x-m4a`, `audio/mp4` 等）を公式リストに揃える。
 */
export function normalizeTranscribeMimeType(mimeType: string): string {
    const trimmed = mimeType.trim().toLowerCase();
    if (!trimmed) return 'audio/mpeg';
    if (trimmed.startsWith('audio/l16;')) return trimmed;
    const base = trimmed.split(';')[0].trim();
    switch (base) {
        case 'audio/x-m4a':
        case 'audio/mp4':
            return 'audio/m4a';
        case 'audio/x-wav':
        case 'audio/wave':
            return 'audio/wav';
        case 'audio/x-flac':
            return 'audio/flac';
        case 'audio/x-aac':
            return 'audio/aac';
        case 'audio/x-mpeg':
            return 'audio/mpeg';
        default:
            return base || 'audio/mpeg';
    }
}

/** `POST /v1beta/interactions` のリクエスト JSON（話者分離なし・単語タイムスタンプあり・非同期） */
export interface TranscribeRequestBody {
    model: string;
    background: true;
    input: Array<{
        type: 'audio';
        uri: string;
        mime_type: string;
    }>;
    generation_config: {
        transcription_config: {
            language_codes: readonly string[];
            custom_vocabulary?: string[];
            mode: {
                type: string;
                timestamp_granularities: readonly string[];
            };
        };
    };
}

export interface BuildGeminiTranscribeRequestOptions {
    /** 任意のカスタム語彙（最大 1,000 語。`gemini-transcribe-1` は単語タイムスタンプと併用可能） */
    customVocabulary?: readonly string[];
}

/** 提出リクエストを 1 か所で組み立てる（リテラルを散らさない）。 */
export const buildGeminiTranscribeRequest = (
    fileUri: string,
    mimeType: string,
    options: BuildGeminiTranscribeRequestOptions = {},
): TranscribeRequestBody => {
    const vocabulary = options.customVocabulary
        ? [...new Set(options.customVocabulary.map((term) => term.trim()).filter(Boolean))]
            .slice(0, TRANSCRIBE_MAX_CUSTOM_VOCABULARY)
        : [];
    return {
        model: TRANSCRIBE_MODEL,
        background: true,
        input: [
            {
                type: 'audio',
                uri: fileUri,
                mime_type: normalizeTranscribeMimeType(mimeType),
            },
        ],
        generation_config: {
            transcription_config: {
                language_codes: [...TRANSCRIBE_LANGUAGE_CODES],
                ...(vocabulary.length > 0 && { custom_vocabulary: vocabulary }),
                mode: {
                    type: TRANSCRIBE_MODE_TYPE,
                    timestamp_granularities: [...TRANSCRIBE_TIMESTAMP_GRANULARITIES],
                },
            },
        },
    };
};

/**
 * 語単位の注釈。`start_index` / `end_index` は `content.text` 上の UTF-8 バイトオフセット、
 * `start_offset` / `end_offset` は `"3.900s"` 形式の文字列。
 */
export interface RawTranscriptAnnotation {
    start_index?: number;
    end_index?: number;
    text?: string;
    start_offset?: string | number;
    end_offset?: string | number;
    speaker?: string | null;
    language_code?: string;
    type?: string;
}

/** 呼び出し側（品質ゲート・整形）が使う形。オフセットは秒に直してある */
export interface TranscriptAnnotation {
    /** 連結後の本文テキスト上の開始位置 */
    startIndex?: number;
    /** 連結後の本文テキスト上の終了位置 */
    endIndex?: number;
    text?: string;
    /** 秒。`"3.900s"` を数値に直したもの。読めなければ undefined */
    startSec?: number;
    endSec?: number;
    /** `"spk:0"` など。話者分離 OFF（`gemini-transcribe-1`）では常に null */
    speaker?: string | null;
    type?: string;
    /** 旧 Azure バッチ経路の品質素材（後方互換のため型だけ保持。Gemini 経路では付与しない） */
    confidence?: number;
    /** 旧 Azure バッチ経路の句 `recognitionStatus`（後方互換のため型だけ保持） */
    recognitionStatus?: string;
    /** 句／段落の配列 index */
    phraseIndex?: number;
}

/**
 * 文字起こし結果。品質ゲート (`src/lib/transcriptQuality.ts`) が必要とする形。
 */
export interface TranscribeChunkResult {
    /** API の `status` をそのまま (`"completed"` / `"incomplete"` など)。無ければ `'unknown'` */
    status: string;
    /** `steps[].content[].text` を連結した本文 */
    text: string;
    /** `steps[].content[].annotations[]` を連結・秒変換したもの。0 件もそのまま 0 件 */
    annotations: TranscriptAnnotation[];
    /** 音声長（秒）。呼び出し側指定が無ければ注釈の最大 `endSec` から導く。導けなければ undefined */
    audioSec?: number;
    /** 出力トークン数。取れなければ undefined（0 に丸めない） */
    outputTokens?: number;
    /** 暗黙キャッシュの検出用。`usage.total_cached_tokens` をそのまま。無ければ undefined */
    cachedTokens?: number;
    transport: TranscribeTransport;
}
