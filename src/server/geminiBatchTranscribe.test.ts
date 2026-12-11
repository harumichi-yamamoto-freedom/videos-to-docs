import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildGeminiTranscribeRequest,
    normalizeTranscribeMimeType,
    TRANSCRIBE_API_KEY_HEADER,
    TRANSCRIBE_FILES_UPLOAD_URL,
    TRANSCRIBE_INTERACTIONS_URL,
    TRANSCRIBE_MODEL,
} from '@/lib/transcribeApiContract';
import {
    buildGeminiFileUrl,
    buildInteractionUrl,
    cleanupGeminiResources,
    deleteGeminiFile,
    deleteGeminiInteraction,
    extractOutputTokens,
    getGeminiInteraction,
    groupWordAnnotationsIntoParagraphs,
    parseGeminiInteractionResult,
    parseOffsetSeconds,
    submitGeminiTranscription,
    uploadMediaStreamToGeminiFiles,
} from './geminiBatchTranscribe';

const mockFetch = vi.fn<typeof fetch>();

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('契約・URL・MIME 正規化', () => {
    it('buildGeminiTranscribeRequest は話者分離なし・単語タイムスタンプあり・background:true で組む', () => {
        const body = buildGeminiTranscribeRequest('https://generativelanguage.googleapis.com/v1beta/files/abc', 'audio/x-m4a');
        expect(body).toEqual({
            model: TRANSCRIBE_MODEL,
            background: true,
            input: [{
                type: 'audio',
                uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc',
                mime_type: 'audio/m4a',
            }],
            generation_config: {
                transcription_config: {
                    language_codes: ['ja-JP'],
                    mode: {
                        type: 'verbatim',
                        timestamp_granularities: ['word'],
                    },
                },
            },
        });
        // 話者分離パラメータが入っていないことの錠
        expect(body.generation_config.transcription_config.mode).not.toHaveProperty('diarization_mode');
    });

    it.each([
        ['audio/mpeg', 'audio/mpeg'],
        ['audio/webm;codecs=opus', 'audio/webm'],
        ['audio/x-m4a', 'audio/m4a'],
        ['audio/mp4', 'audio/m4a'],
        ['audio/x-wav', 'audio/wav'],
        ['audio/l16;rate=16000', 'audio/l16;rate=16000'],
        ['', 'audio/mpeg'],
    ])('normalizeTranscribeMimeType(%s) => %s', (input, expected) => {
        expect(normalizeTranscribeMimeType(input)).toBe(expected);
    });

    it('buildGeminiTranscribeRequest は customVocabulary を渡したとき単語タイムスタンプと併用して送信する', () => {
        const body = buildGeminiTranscribeRequest(
            'https://generativelanguage.googleapis.com/v1beta/files/abc',
            'audio/mpeg',
            { customVocabulary: [' フリーダムアーキテクツ ', 'ランディ', 'ランディ', ''] },
        );
        expect(body.generation_config.transcription_config.custom_vocabulary).toEqual([
            'フリーダムアーキテクツ',
            'ランディ',
        ]);
        expect(body.generation_config.transcription_config.mode).toEqual({
            type: 'verbatim',
            timestamp_granularities: ['word'],
        });
    });

    it('buildInteractionUrl は v1_ 形式の生 ID でも interactions/ 接頭辞付きでも二重付与しない', () => {
        expect(buildInteractionUrl('v1_abc123')).toBe(`${TRANSCRIBE_INTERACTIONS_URL}/v1_abc123`);
        expect(buildInteractionUrl('interactions/v1_abc123')).toBe(`${TRANSCRIBE_INTERACTIONS_URL}/v1_abc123`);
        expect(buildInteractionUrl('/interactions/v1_abc123')).toBe(`${TRANSCRIBE_INTERACTIONS_URL}/v1_abc123`);
    });

    it('buildGeminiFileUrl は files/ 接頭辞の有無によらず正規化する', () => {
        expect(buildGeminiFileUrl('files/xyz789')).toBe('https://generativelanguage.googleapis.com/v1beta/files/xyz789');
        expect(buildGeminiFileUrl('xyz789')).toBe('https://generativelanguage.googleapis.com/v1beta/files/xyz789');
    });
});

describe('uploadMediaStreamToGeminiFiles（定数メモリ resumable upload）', () => {
    it('ストリームを複数チャンクに分割して start → upload → upload, finalize で転送する', async () => {
        const payload = Buffer.alloc(25, 0x61); // 25 bytes, chunkBytes = 10 -> 10 + 10 + 5
        for (let i = 0; i < payload.length; i += 1) payload[i] = 65 + i;
        const stream = Readable.from([payload.subarray(0, 7), payload.subarray(7, 18), payload.subarray(18)]);

        const receivedBytes: Uint8Array[] = [];
        mockFetch
            // 1. start
            .mockResolvedValueOnce(new Response('', {
                status: 200,
                headers: { 'x-goog-upload-url': 'https://upload.example.invalid/session/1' },
            }))
            // 2. chunk 1 (0..10)
            .mockImplementationOnce(async (_url, init) => {
                receivedBytes.push(new Uint8Array(init?.body as Uint8Array));
                return new Response('', { status: 200, headers: { 'x-goog-upload-status': 'active' } });
            })
            // 3. chunk 2 (10..20)
            .mockImplementationOnce(async (_url, init) => {
                receivedBytes.push(new Uint8Array(init?.body as Uint8Array));
                return new Response('', { status: 200, headers: { 'x-goog-upload-status': 'active' } });
            })
            // 4. final chunk (20..25)
            .mockImplementationOnce(async (_url, init) => {
                receivedBytes.push(new Uint8Array(init?.body as Uint8Array));
                return jsonResponse({
                    file: {
                        name: 'files/synth-1',
                        uri: 'https://generativelanguage.googleapis.com/v1beta/files/synth-1',
                        mimeType: 'audio/mpeg',
                        state: 'ACTIVE',
                    },
                });
            });

        const uploaded = await uploadMediaStreamToGeminiFiles({
            stream,
            sizeBytes: payload.length,
            mimeType: 'audio/mpeg',
            displayName: 'vtd:test.mp3',
            apiKey: 'test-key-never-logged',
            chunkBytes: 10,
        });

        expect(uploaded).toEqual({
            fileName: 'files/synth-1',
            fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/synth-1',
            mimeType: 'audio/mpeg',
        });

        expect(mockFetch).toHaveBeenCalledTimes(4);
        // start リクエストにヘッダ認証があり、URL クエリにはキーが無い
        expect(mockFetch.mock.calls[0][0]).toBe(TRANSCRIBE_FILES_UPLOAD_URL);
        expect(mockFetch.mock.calls[0][1]?.headers).toMatchObject({
            [TRANSCRIBE_API_KEY_HEADER]: 'test-key-never-logged',
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': '25',
            'X-Goog-Upload-Header-Content-Type': 'audio/mpeg',
        });

        // 各チャンクの offset と command を検証
        expect(mockFetch.mock.calls[1][1]?.headers).toMatchObject({
            'X-Goog-Upload-Offset': '0',
            'X-Goog-Upload-Command': 'upload',
            'Content-Length': '10',
        });
        expect(mockFetch.mock.calls[2][1]?.headers).toMatchObject({
            'X-Goog-Upload-Offset': '10',
            'X-Goog-Upload-Command': 'upload',
            'Content-Length': '10',
        });
        expect(mockFetch.mock.calls[3][1]?.headers).toMatchObject({
            'X-Goog-Upload-Offset': '20',
            'X-Goog-Upload-Command': 'upload, finalize',
            'Content-Length': '5',
        });

        // 転送された全バイトが元データと完全一致する
        expect(Buffer.concat(receivedBytes.map((b) => Buffer.from(b))).equals(payload)).toBe(true);
    });

    it('PROCESSING のファイルは ACTIVE になるまでポーリングする', async () => {
        const stream = Readable.from([Buffer.from('hello')]);
        mockFetch
            .mockResolvedValueOnce(new Response('', {
                status: 200,
                headers: { 'x-goog-upload-url': 'https://upload.example.invalid/s2' },
            }))
            .mockResolvedValueOnce(jsonResponse({
                file: {
                    name: 'files/proc-1',
                    uri: 'https://generativelanguage.googleapis.com/v1beta/files/proc-1',
                    mimeType: 'audio/mpeg',
                    state: 'PROCESSING',
                },
            }))
            .mockResolvedValueOnce(jsonResponse({
                name: 'files/proc-1',
                uri: 'https://generativelanguage.googleapis.com/v1beta/files/proc-1',
                mimeType: 'audio/mpeg',
                state: 'ACTIVE',
            }));

        const sleep = vi.fn(async () => undefined);
        const result = await uploadMediaStreamToGeminiFiles({
            stream,
            sizeBytes: 5,
            mimeType: 'audio/mpeg',
            displayName: 'vtd:a.mp3',
            apiKey: 'k',
            sleep,
        });

        expect(result.fileName).toBe('files/proc-1');
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[2][0]).toBe('https://generativelanguage.googleapis.com/v1beta/files/proc-1');
    });

    it('PROCESSING から FAILED になったら Files API のファイルを掃除して失敗する', async () => {
        const stream = Readable.from([Buffer.from('hello')]);
        mockFetch
            .mockResolvedValueOnce(new Response('', {
                status: 200,
                headers: { 'x-goog-upload-url': 'https://upload.example.invalid/s3' },
            }))
            .mockResolvedValueOnce(jsonResponse({
                file: { name: 'files/bad-1', uri: 'https://example/files/bad-1', state: 'FAILED' },
            }))
            .mockResolvedValueOnce(new Response('', { status: 200 })); // DELETE

        await expect(uploadMediaStreamToGeminiFiles({
            stream,
            sizeBytes: 5,
            mimeType: 'audio/mpeg',
            displayName: 'vtd:bad.mp3',
            apiKey: 'k',
        })).rejects.toMatchObject({ code: 'upstream_error' });

        expect(mockFetch).toHaveBeenLastCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/files/bad-1',
            expect.objectContaining({ method: 'DELETE' }),
        );
    });

    it('実ストリームが maxBytes を超えたら media_too_large で中断する', async () => {
        const stream = Readable.from([Buffer.alloc(12, 1)]);
        mockFetch.mockResolvedValueOnce(new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://upload.example.invalid/s4' },
        }));

        await expect(uploadMediaStreamToGeminiFiles({
            stream,
            sizeBytes: 10,
            maxBytes: 10,
            mimeType: 'audio/mpeg',
            displayName: 'vtd:big.mp3',
            apiKey: 'k',
            chunkBytes: 8,
        })).rejects.toMatchObject({ code: 'media_too_large' });
    });
});

describe('Interactions API 提出・状態確認・掃除', () => {
    it('submitGeminiTranscription は POST /v1beta/interactions で interactionId を返す', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'interactions/i-1', status: 'in_progress' }));
        const res = await submitGeminiTranscription(
            'https://generativelanguage.googleapis.com/v1beta/files/f-1',
            'audio/mpeg',
            'secret-key',
        );
        expect(res).toEqual({ interactionId: 'interactions/i-1', status: 'in_progress' });
        expect(mockFetch).toHaveBeenCalledWith(
            TRANSCRIBE_INTERACTIONS_URL,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ [TRANSCRIBE_API_KEY_HEADER]: 'secret-key' }),
            }),
        );
    });

    it('getGeminiInteraction は非同期エラー（HTTP 200 + status:failed + errors[]）を抽出する', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse({
            id: 'interactions/i-2',
            status: 'failed',
            errors: [{ code: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' }],
        }));

        const snap = await getGeminiInteraction('interactions/i-2', 'k');
        expect(snap.status).toBe('failed');
        expect(snap.errorCodes).toEqual(['RESOURCE_EXHAUSTED']);
        expect(snap.errorMessage).toContain('利用枠');
    });

    it('cleanupGeminiResources は Interaction と Files API の両方を DELETE し、404 や例外で落ちない', async () => {
        mockFetch
            .mockResolvedValueOnce(new Response('', { status: 404 }))
            .mockRejectedValueOnce(new Error('network down'));

        await expect(cleanupGeminiResources({
            interactionId: 'interactions/i-3',
            fileName: 'files/f-3',
        }, 'k')).resolves.toBeUndefined();

        expect(mockFetch).toHaveBeenCalledWith(
            `${TRANSCRIBE_INTERACTIONS_URL}/i-3`,
            expect.objectContaining({ method: 'DELETE' }),
        );
        expect(mockFetch).toHaveBeenCalledWith(
            'https://generativelanguage.googleapis.com/v1beta/files/f-3',
            expect.objectContaining({ method: 'DELETE' }),
        );
    });

    it('空 ID の delete は fetch を呼ばない', async () => {
        await deleteGeminiInteraction('', 'k');
        await deleteGeminiFile('   ', 'k');
        expect(mockFetch).not.toHaveBeenCalled();
    });
});

describe('parseGeminiInteractionResult（steps 解析・UTF-8 バイトオフセット・トークン抽出）', () => {
    it('🔴 GET 応答の先頭 user_input ステップを無視し、model_output のみを解析する', () => {
        const text = 'こんにちは、今日はよろしくお願いします。';
        const utf8 = Buffer.from(text, 'utf8');
        const idx = (sub: string) => {
            const start = utf8.indexOf(Buffer.from(sub, 'utf8'));
            return { start_index: start, end_index: start + Buffer.byteLength(sub, 'utf8') };
        };

        const raw = {
            id: 'interactions/ok-1',
            status: 'completed',
            steps: [
                {
                    id: 'step_000',
                    type: 'user_input',
                    content: [
                        { type: 'text', text: 'ユーザー入力のダミー文字（混入してはいけない）' },
                        { type: 'audio', uri: 'https://generativelanguage.googleapis.com/v1beta/files/f-1' },
                    ],
                },
                {
                    id: 'step_001',
                    type: 'model_output',
                    content: [
                        {
                            type: 'text',
                            text,
                            annotations: [
                                { type: 'word_info', text: 'こんにちは', ...idx('こんにちは'), start_offset: '0.100s', end_offset: '0.700s' },
                                { type: 'word_info', text: '今日は', ...idx('今日は'), start_offset: '0.900s', end_offset: '1.300s' },
                                { type: 'word_info', text: 'よろしくお願いします', ...idx('よろしくお願いします'), start_offset: '1.400s', end_offset: '2.500s' },
                            ],
                        },
                    ],
                },
            ],
            usage: {
                total_output_tokens: 0, // 3.5 の 0 返却バグ相当でも detailed 側を優先する
                model_invocation_token_counts: [
                    { candidates_tokens_details: [{ modality: 'text', tokenCount: 420 }] },
                ],
                total_cached_tokens: 0,
            },
        };

        const parsed = parseGeminiInteractionResult(raw, 60);
        expect(parsed.status).toBe('completed');
        expect(parsed.text).toBe(text);
        expect(parsed.text).not.toContain('ユーザー入力');
        expect(parsed.audioSec).toBe(60);
        expect(parsed.outputTokens).toBe(420);
        expect(parsed.droppedWords).toBe(0);
        // UTF-8 バイトオフセットにより句読点（、と。）が失われずに語へ結合される
        expect(parsed.wordAnnotations.map((w) => w.text)).toEqual([
            'こんにちは、',
            '今日は',
            'よろしくお願いします。',
        ]);
        expect(parsed.wordAnnotations.map((w) => [w.startSec, w.endSec, w.speaker])).toEqual([
            [0.1, 0.7, null],
            [0.9, 1.3, null],
            [1.4, 2.5, null],
        ]);
    });

    it('🔴 実物レスポンス相当: 日本語 1 文字単位 word_info＋句読点・空白省略＋ASCII 混在＋usage.total_output_tokens を正確に復元する', () => {
        const text = '本日は、API を確認します。 次の議題です。';
        const utf8 = Buffer.from(text, 'utf8');
        // 実測どおり、日本語は 1 文字ずつ・ASCII は文字ごと・句読点と空白は word_info に含まれない形を再現
        const tokens = ['本', '日', 'は', 'A', 'P', 'I', 'を', '確', '認', 'し', 'ま', 'す', '次', 'の', '議', '題', 'で', 'す'];
        let cursor = 0;
        const annotations = tokens.map((ch, i) => {
            const chBuf = Buffer.from(ch, 'utf8');
            const start = utf8.indexOf(chBuf, cursor);
            const end = start + chBuf.length;
            cursor = end;
            // 「次」の前に 2.5 秒の無音間隔を置く
            const baseSec = i >= 12 ? 5.0 + (i - 12) * 0.2 : 0.16 + i * 0.16;
            return {
                type: 'word_info',
                text: ch,
                start_index: start,
                end_index: end,
                start_offset: `${baseSec.toFixed(3)}s`,
                end_offset: `${(baseSec + 0.14).toFixed(3)}s`,
            };
        });

        const parsed = parseGeminiInteractionResult({
            id: 'v1_real_shape_001',
            status: 'completed',
            steps: [
                { id: 'step_0', type: 'user_input', content: [{ type: 'audio', uri: 'https://generativelanguage.googleapis.com/v1beta/files/f1' }] },
                { id: 'step_1', type: 'model_output', content: [{ type: 'text', text, annotations }] },
            ],
            usage: { total_input_tokens: 2305, total_output_tokens: 512 },
        }, 92.2);

        expect(parsed.exactSpacing).toBe(true);
        expect(parsed.outputTokens).toBe(512);
        const paragraphs = groupWordAnnotationsIntoParagraphs(parsed.wordAnnotations, {
            exactSpacing: parsed.exactSpacing,
        });
        expect(paragraphs).toHaveLength(2);
        // "API" が "A P I" に崩れず、句読点「、」「。」と自然な空白が保持される
        expect(paragraphs[0].text).toBe('本日は、API を確認します。');
        expect(paragraphs[1].text).toBe('次の議題です。');
    });

    it('時刻が不正・欠損した語は 0 埋めせず droppedWords に数える', () => {
        const raw = {
            status: 'completed',
            steps: [{
                type: 'model_output',
                content: [{
                    type: 'text',
                    text: '正常語 不正語',
                    annotations: [
                        { type: 'word_info', text: '正常語', start_offset: '1.0s', end_offset: '1.5s' },
                        { type: 'word_info', text: '不正語', start_offset: 'bad', end_offset: '2.0s' },
                        { type: 'word_info', text: '逆転語', start_offset: '3.0s', end_offset: '2.0s' },
                    ],
                }],
            }],
        };

        const parsed = parseGeminiInteractionResult(raw, 10);
        expect(parsed.wordAnnotations).toHaveLength(1);
        expect(parsed.droppedWords).toBe(2);
    });

    it('parseOffsetSeconds と extractOutputTokens の境界ケース', () => {
        expect(parseOffsetSeconds('3.900s')).toBe(3.9);
        expect(parseOffsetSeconds('0s')).toBe(0);
        expect(parseOffsetSeconds(12.5)).toBe(12.5);
        expect(parseOffsetSeconds('-1s')).toBeUndefined();
        expect(parseOffsetSeconds('abc')).toBeUndefined();
        expect(parseOffsetSeconds(Number.NaN)).toBeUndefined();

        expect(extractOutputTokens({ usage: { total_output_tokens: 123 } })).toBe(123);
        expect(extractOutputTokens({ usage: { total_output_tokens: 0 } })).toBeUndefined();
    });
});

describe('groupWordAnnotationsIntoParagraphs（話者分離なし時の段落分割）', () => {
    it('🔴 無音間隔（>= 2.0s）で段落を分け、1 段落の壁に潰さない', () => {
        const paragraphs = groupWordAnnotationsIntoParagraphs([
            { text: '本日は', startSec: 0.1, endSec: 0.5, speaker: null },
            { text: 'ありがとう。', startSec: 0.6, endSec: 1.2, speaker: null },
            // 2.5 秒の無音
            { text: 'こちらこそ', startSec: 3.7, endSec: 4.3, speaker: null },
            { text: 'お願いします。', startSec: 4.4, endSec: 5.2, speaker: null },
        ]);

        expect(paragraphs).toEqual([
            { text: '本日はありがとう。', startSec: 0.1, endSec: 1.2, speaker: null, phraseIndex: 0 },
            { text: 'こちらこそお願いします。', startSec: 3.7, endSec: 5.2, speaker: null, phraseIndex: 1 },
        ]);
    });

    it('文末句点＋長さ上限（softMaxChars）や時間上限（hardMaxSec）でも段落を区切る', () => {
        const words = [
            { text: 'あ'.repeat(70), startSec: 0, endSec: 5, speaker: null },
            { text: `${'い'.repeat(60)}。`, startSec: 5.1, endSec: 10, speaker: null },
            { text: '次の段落の文です。', startSec: 10.2, endSec: 12, speaker: null },
        ];
        const paragraphs = groupWordAnnotationsIntoParagraphs(words);
        expect(paragraphs).toHaveLength(2);
        expect(paragraphs[0].startSec).toBe(0);
        expect(paragraphs[1].startSec).toBe(10.2);
        expect(paragraphs[1].text).toBe('次の段落の文です。');
    });

    it('範囲外で時刻だけ剥がされた語は、壊れた時刻リンクを作らず本文だけ現在段落に残す', () => {
        const paragraphs = groupWordAnnotationsIntoParagraphs([
            { text: '先頭の語', startSec: 1.0, endSec: 1.5, speaker: null },
            { text: '隔離された語', speaker: null }, // startSec/endSec なし
            { text: '末尾の語。', startSec: 1.8, endSec: 2.3, speaker: null },
        ]);
        expect(paragraphs).toEqual([
            { text: '先頭の語隔離された語末尾の語。', startSec: 1.0, endSec: 2.3, speaker: null, phraseIndex: 0 },
        ]);
    });

    it('英数字の境目にだけ空白を挟み、日本語は詰めて連結する', () => {
        const paragraphs = groupWordAnnotationsIntoParagraphs([
            { text: 'Gemini', startSec: 0, endSec: 0.5, speaker: null },
            { text: 'Transcribe', startSec: 0.6, endSec: 1.0, speaker: null },
            { text: 'のテストです。', startSec: 1.1, endSec: 1.8, speaker: null },
        ]);
        expect(paragraphs[0].text).toBe('Gemini Transcribeのテストです。');
    });
});
