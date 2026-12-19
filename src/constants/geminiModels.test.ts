import { describe, it, expect, vi } from 'vitest';
import {
    DEFAULT_GEMINI_MODEL,
    GEMINI_DEFAULT_MODEL_SENTINEL,
    GEMINI_MODEL_OPTIONS,
    canonicalizeGeminiModel,
    getGeminiModelLabel,
    getGeminiPricingLabelShort,
    hasIntroductoryPricing,
    isAllowedGeminiModel,
    isPricierThanDefaultGeminiModel,
    resolveGeminiModel,
    resolveGeminiModelForGuest,
} from './geminiModels';

vi.mock('@/constants/geminiModels', async () => import('./geminiModels'));
vi.mock('@/constants/geminiThinking', async () => import('./geminiThinking'));

vi.mock('@/lib/prompts', () => ({
    createPrompt: vi.fn(),
    updatePrompt: vi.fn(),
    deletePrompt: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ error: vi.fn() }),
}));

vi.mock('../components/ContentEditModal', () => ({
    ContentEditModal: () => null,
}));

import {
    effectiveThinkingLevel,
    getModelComboboxKeyTransition,
    getThinkingLevelOptionLabel,
    supportsThinkingLevel,
} from '../components/ModelComboboxSelect';
import {
    type PromptCreateDraft,
    hasPromptCreateDraft,
    reducePromptCreateDraft,
} from '../components/PromptCreateModal';
import {
    type PromptEditSessionState,
    type PromptEditValues,
    createPromptEditValues,
    createPromptEditSession,
    hasPromptEditChanges,
    reducePromptEditSession,
} from '../components/PromptEditModal';

describe('geminiModels', () => {
    it('デフォルト選択を保存するセンチネル値は default で固定する', () => {
        expect(GEMINI_DEFAULT_MODEL_SENTINEL).toBe('default');
    });

    describe('canonicalizeGeminiModel', () => {
        it.each([
            ['undefined', undefined],
            ['null', null],
            ['空文字', ''],
            ['空白のみの文字列', ' \t\n'],
            ['前後に空白のあるセンチネル', ' default '],
        ])('%s は canonical なセンチネルに揃える', (_name, model) => {
            expect(canonicalizeGeminiModel(model)).toBe(
                GEMINI_DEFAULT_MODEL_SENTINEL,
            );
        });

        it.each([
            ['既知の具体的なモデル ID', 'gemini-4-hydrogen'],
            ['未知の具体的なモデル ID', 'future-gemini-model'],
            ['前後に空白のある未知の具体的なモデル ID', '  future-gemini-model  '],
        ])('%s は加工しない', (_name, model) => {
            expect(canonicalizeGeminiModel(model)).toBe(model);
        });
    });

    describe('resolveGeminiModel', () => {
        it('デフォルトのセンチネルを現在の既定モデルに解決する', () => {
            expect(resolveGeminiModel(GEMINI_DEFAULT_MODEL_SENTINEL)).toBe(
                DEFAULT_GEMINI_MODEL,
            );
        });

        it.each([
            ['undefined', undefined],
            ['null', null],
            ['空文字', ''],
            ['空白のみの文字列', ' \t\n'],
            ['前後に空白のあるセンチネル', ' default '],
        ])('%s は現在の既定モデルに解決する', (_name, model) => {
            expect(resolveGeminiModel(model)).toBe(DEFAULT_GEMINI_MODEL);
        });

        it('既知の現行モデル ID はそのまま返す', () => {
            expect(resolveGeminiModel('gemini-4-hydrogen')).toBe('gemini-4-hydrogen');
            expect(resolveGeminiModel('gemini-4-neon')).toBe('gemini-4-neon');
            expect(resolveGeminiModel('gemini-4-carbon')).toBe('gemini-4-carbon');
            expect(resolveGeminiModel('gemini-3.8-flash')).toBe('gemini-3.8-flash');
            expect(resolveGeminiModel('gemini-3.5-flash-lite')).toBe('gemini-3.5-flash-lite');
            expect(resolveGeminiModel('gemini-2.5-flash-lite')).toBe('gemini-2.5-flash-lite');
        });

        it('未知の具体的なモデル ID は加工せずそのまま返す', () => {
            expect(resolveGeminiModel('  future-gemini-model  ')).toBe(
                '  future-gemini-model  ',
            );
        });
    });

    describe('getGeminiModelLabel', () => {
        it('既知のモデル ID（旧モデル含む）から表示用ラベルを返す', () => {
            expect(getGeminiModelLabel('gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
            expect(getGeminiModelLabel('gemini-4-neon')).toBe('Gemini 4 Neon');
            expect(getGeminiModelLabel('gemini-4-carbon')).toBe('Gemini 4 Carbon');
            expect(getGeminiModelLabel('gemini-3.8-flash')).toBe('Gemini 3.8 Flash');
            // 過去文書の履歴・PDF 表示用に退役モデルもラベルを保持する
            expect(getGeminiModelLabel('gemini-2.5-flash')).toBe('Gemini 2.5 Flash');
            expect(getGeminiModelLabel('gemini-2.5-pro')).toBe('Gemini 2.5 Pro');
            expect(getGeminiModelLabel('gemini-3.5-flash')).toBe('Gemini 3.5 Flash');
            expect(getGeminiModelLabel('gemini-3.7-flash')).toBe('Gemini 3.7 Flash');
        });

        it('未知のモデル ID は入力をそのまま返す', () => {
            expect(getGeminiModelLabel('unknown-model')).toBe('unknown-model');
        });

        it('デフォルトのセンチネルは現在の既定モデルのラベルを含めて返す', () => {
            const defaultOption = GEMINI_MODEL_OPTIONS.find(
                option => option.value === DEFAULT_GEMINI_MODEL,
            );
            expect(defaultOption).toBeDefined();
            expect(getGeminiModelLabel(GEMINI_DEFAULT_MODEL_SENTINEL)).toBe(
                `おまかせ（${defaultOption?.label}）`,
            );
        });

        it.each([
            ['undefined', undefined],
            ['null', null],
            ['空文字', ''],
            ['空白のみの文字列', ' \t\n'],
            ['前後に空白のあるセンチネル', ' default '],
        ])('%s はセンチネルと同じラベルを返す', (_name, model) => {
            expect(getGeminiModelLabel(model)).toBe(
                getGeminiModelLabel(GEMINI_DEFAULT_MODEL_SENTINEL),
            );
        });
    });

    describe('getGeminiPricingLabelShort', () => {
        it('入力/出力価格を USD 表記で返す', () => {
            expect(getGeminiPricingLabelShort('gemini-2.5-flash')).toBe(
                '入力 $0.30 / 出力 $2.50',
            );
            expect(getGeminiPricingLabelShort('gemini-3.7-flash')).toBe(
                '入力 $0.75 / 出力 $3.75',
            );
            expect(getGeminiPricingLabelShort('gemini-2.5-flash-lite')).toBe(
                '入力 $0.10（音声 $0.30） / 出力 $0.40',
            );
        });

        it('未知のモデルでは undefined を返す', () => {
            expect(getGeminiPricingLabelShort('unknown-model')).toBeUndefined();
        });

        it('デフォルトのセンチネルには現在の既定モデルの価格を返す', () => {
            const defaultPricingLabel = getGeminiPricingLabelShort(DEFAULT_GEMINI_MODEL);
            expect(defaultPricingLabel).toBeDefined();
            expect(getGeminiPricingLabelShort(GEMINI_DEFAULT_MODEL_SENTINEL)).toBe(
                defaultPricingLabel,
            );
        });
    });

    describe('GEMINI_MODEL_OPTIONS', () => {
        it('DEFAULT_GEMINI_MODEL が選択肢に含まれる', () => {
            expect(
                GEMINI_MODEL_OPTIONS.some(o => o.value === DEFAULT_GEMINI_MODEL),
            ).toBe(true);
        });

        it('全モデルに benchmark と pricing が定義されている', () => {
            for (const option of GEMINI_MODEL_OPTIONS) {
                expect(option.pricing, `${option.value} に pricing が必要`).toBeDefined();
                expect(option.benchmark, `${option.value} に benchmark が必要`).toBeDefined();
            }
        });

        // 公式 deprecations (2026-12-11): 終了・非推奨モデルは選択肢に出さない。
        it('提供終了・非推奨モデルは選択肢に出さない', () => {
            for (const retired of [
                'gemini-4-argon',
                'gemini-3.7-flash',
                'gemini-3.5-flash',
                'gemini-3-pro-preview',
                'gemini-2.5-pro',
                'gemini-2.5-flash',
            ]) {
                expect(GEMINI_MODEL_OPTIONS.some(o => o.value === retired)).toBe(false);
            }
        });

        it('保存済みプロンプトに残った提供終了・非推奨モデルは現行の後継へ読み替える', () => {
            // 読み替えないと、既存プロンプトが変換のたびに 404 や廃止モデル呼び出しになる
            const retiredMappings: Array<[string, string]> = [
                ['gemini-4-argon', 'gemini-4-carbon'],
                ['gemini-3.7-flash', 'gemini-3.8-flash'],
                ['gemini-3.5-flash', 'gemini-3.8-flash'],
                ['gemini-3-pro-preview', 'gemini-3.1-pro-preview'],
                ['gemini-2.5-pro', 'gemini-3.8-flash'],
                ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
            ];
            for (const [retired, replacement] of retiredMappings) {
                expect(resolveGeminiModel(retired)).toBe(replacement);
                // 読み替え先は実在する選択肢であること
                expect(
                    GEMINI_MODEL_OPTIONS.some(o => o.value === replacement),
                    `${retired} の読み替え先 ${replacement} が選択肢に存在すること`,
                ).toBe(true);
            }
            // 生きているモデルは素通し (読み替えが広がっていないこと)
            expect(resolveGeminiModel('gemini-3.1-pro-preview')).toBe('gemini-3.1-pro-preview');
            expect(resolveGeminiModel('gemini-4-hydrogen')).toBe('gemini-4-hydrogen');
        });
    });
});

describe('isAllowedGeminiModel (監査 H-4: /api/generate が受け付けるモデル指定)', () => {
    it.each([
        ['undefined', undefined],
        ['null', null],
        ['空文字', ''],
        ['空白のみ', ' \t\n'],
        ['センチネル', 'default'],
        ['前後に空白のあるセンチネル', ' default '],
    ])('未指定・既定は受け付ける: %s', (_name, model) => {
        expect(isAllowedGeminiModel(model)).toBe(true);
    });

    it('現行の選択肢は全て受け付ける', () => {
        for (const option of GEMINI_MODEL_OPTIONS) {
            expect(isAllowedGeminiModel(option.value), option.value).toBe(true);
        }
    });

    // 🔴 このアプリが過去に選択肢へ出した ID の全て (git 履歴の GEMINI_MODEL_OPTIONS から)。
    //    既存プロンプトに保存されていても変換できるよう、受け付けて現行モデルへ読み替える。
    const everOfferedButRetired = [
        'gemini-4-argon',
        'gemini-3.7-flash',
        'gemini-3.5-flash',
        'gemini-3-pro-preview',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
        'gemini-2.0-flash-lite',
        'gemini-1.5-pro',
        'gemini-1.5-flash',
    ];
    it.each(everOfferedButRetired)('過去に選択肢だった旧 ID は受け付け、現行の選択肢へ読み替える: %s', (model) => {
        expect(isAllowedGeminiModel(model)).toBe(true);
        const resolved = resolveGeminiModel(model);
        expect(GEMINI_MODEL_OPTIONS.some(option => option.value === resolved), `${model} → ${resolved}`).toBe(true);
        // 履歴・PDF の表示名も生の ID のままにしない
        expect(getGeminiModelLabel(model)).not.toBe(model);
    });

    it.each([
        ['選択肢に無い実在しそうな ID', 'gemini-4-carbon-ultra'],
        ['他社のモデル', 'gpt-6'],
        ['チューニング済みモデルのパス', 'tunedModels/my-model'],
        ['パス形式', 'models/gemini-4-carbon'],
        ['前後に空白のある既知の ID', ' gemini-4-hydrogen '],
        ['大文字小文字違い', 'Gemini-4-Hydrogen'],
        ['末尾に改行', 'gemini-4-hydrogen\n'],
        ['Object.prototype のキー', 'constructor'],
        ['__proto__', '__proto__'],
    ])('選択肢に無い ID は拒否する: %s', (_name, model) => {
        expect(isAllowedGeminiModel(model)).toBe(false);
    });

    it.each([
        ['数値', 4],
        ['真偽値', true],
        ['配列', ['gemini-4-hydrogen']],
        ['オブジェクト', { toString: () => 'gemini-4-hydrogen' }],
    ])('文字列以外は拒否する: %s', (_name, model) => {
        expect(isAllowedGeminiModel(model)).toBe(false);
    });
});

describe('未ログインの要求で使うモデル (監査 H-4: 未認証の経路から高額モデルを呼ばせない)', () => {
    it('既定モデルより単価が高い現行モデルは、既定モデルへ下げる', () => {
        for (const model of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-3.1-pro-preview']) {
            expect(isPricierThanDefaultGeminiModel(model), model).toBe(true);
            expect(resolveGeminiModelForGuest(model)).toEqual({ model: DEFAULT_GEMINI_MODEL, downgraded: true });
        }
    });

    it('既定モデル以下の単価のモデルは指定どおり (安いモデルを選んだ利用者を高い既定へ引き上げない)', () => {
        for (const model of ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite']) {
            expect(isPricierThanDefaultGeminiModel(model), model).toBe(false);
            expect(resolveGeminiModelForGuest(model)).toEqual({ model, downgraded: false });
        }
    });

    it('未指定・既定は既定モデル', () => {
        for (const model of [undefined, null, '', 'default']) {
            expect(resolveGeminiModelForGuest(model)).toEqual({ model: DEFAULT_GEMINI_MODEL, downgraded: false });
        }
    });

    it('旧 ID は読み替え先で判定する (高額な後継へ読み替わるものは既定へ下げる)', () => {
        expect(resolveGeminiModelForGuest('gemini-4-argon')).toEqual({ model: DEFAULT_GEMINI_MODEL, downgraded: true });
        expect(resolveGeminiModelForGuest('gemini-3-pro-preview')).toEqual({ model: DEFAULT_GEMINI_MODEL, downgraded: true });
        expect(resolveGeminiModelForGuest('gemini-2.5-flash')).toEqual({ model: 'gemini-3.5-flash-lite', downgraded: false });
    });

    it('単価が分からないモデルは高いものとして扱う (安全側)', () => {
        expect(isPricierThanDefaultGeminiModel('future-gemini-model')).toBe(true);
        expect(resolveGeminiModelForGuest('future-gemini-model')).toEqual({ model: DEFAULT_GEMINI_MODEL, downgraded: true });
    });

    it('全ての現行モデルについて、未ログインで使うモデルの単価は既定モデルを超えない', () => {
        const priceOf = (model: string) => GEMINI_MODEL_OPTIONS.find(option => option.value === model)!.pricing!;
        const base = priceOf(DEFAULT_GEMINI_MODEL);
        for (const option of GEMINI_MODEL_OPTIONS) {
            const used = priceOf(resolveGeminiModelForGuest(option.value).model);
            expect(used.inputPerMTok, option.value).toBeLessThanOrEqual(base.inputPerMTok);
            expect(used.outputPerMTok, option.value).toBeLessThanOrEqual(base.outputPerMTok);
            expect(used.longContext, option.value).toBeUndefined();
        }
    });
});

describe('getModelComboboxKeyTransition', () => {
    it('開いているときのEscはcomboboxだけで消費して閉じる', () => {
        expect(getModelComboboxKeyTransition(true, 'Escape')).toEqual({
            isOpen: false,
            shouldConsume: true,
        });
    });

    it('開いていてもEsc以外のキーは消費せず状態を維持する', () => {
        expect(getModelComboboxKeyTransition(true, 'Enter')).toEqual({
            isOpen: true,
            shouldConsume: false,
        });
    });

    it('閉じているときのEscは親へ伝播できる', () => {
        expect(getModelComboboxKeyTransition(false, 'Escape')).toEqual({
            isOpen: false,
            shouldConsume: false,
        });
    });
});

describe('思考レベルのモデル対応', () => {
    it('Gemini 4 系・3.8 Flash・3.1 Pro は対応、Flash Lite / 2.5 系は非対応として扱う', () => {
        expect(supportsThinkingLevel(GEMINI_DEFAULT_MODEL_SENTINEL)).toBe(true);
        expect(supportsThinkingLevel('gemini-helium')).toBe(true);
        expect(supportsThinkingLevel('gemini-4-hydrogen')).toBe(true);
        expect(supportsThinkingLevel('gemini-4-neon')).toBe(true);
        expect(supportsThinkingLevel('gemini-4-carbon')).toBe(true);
        expect(supportsThinkingLevel('gemini-3.8-flash')).toBe(true);
        expect(supportsThinkingLevel('gemini-3.1-pro-preview')).toBe(true);
        // 退役モデルも後継へ解決した上で対応可否を判定する
        expect(supportsThinkingLevel('gemini-3.7-flash')).toBe(true);
        expect(supportsThinkingLevel('gemini-2.5-flash')).toBe(false);
        // Flash Lite / 2.5 系は思考レベル指定の対象外
        expect(supportsThinkingLevel('gemini-3.5-flash-lite')).toBe(false);
        expect(supportsThinkingLevel('gemini-2.5-flash-lite')).toBe(false);
    });

    it('defaultを実際の挙動に合わせて標準（推奨）と表示する', () => {
        expect(getThinkingLevelOptionLabel({
            id: 'default',
            label: '自動',
            description: '標準・推奨',
        })).toBe('標準（推奨）');
    });
});

function createEmptyPromptDraft(): PromptCreateDraft {
    return {
        name: '',
        content: '',
        model: GEMINI_DEFAULT_MODEL_SENTINEL,
        thinkingLevel: 'default',
    };
}

describe('reducePromptCreateDraft', () => {
    it.each([
        ['名前', { type: 'nameChanged', name: '議事録' } as const],
        ['内容', { type: 'contentChanged', content: '要約してください。' } as const],
        ['モデル', { type: 'modelChanged', model: 'gemini-3.7-flash' } as const],
        ['思考レベル', { type: 'thinkingLevelChanged', thinkingLevel: 'high' } as const],
    ])('%sの変更をドラフトとして扱う', (_name, action) => {
        const state = reducePromptCreateDraft(createEmptyPromptDraft(), action);
        expect(hasPromptCreateDraft(state)).toBe(true);
    });

    it('非対応モデル選択中は実効の思考レベルをdefaultへ落とす', () => {
        const high = reducePromptCreateDraft(createEmptyPromptDraft(), {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'high',
        });
        const unsupported = reducePromptCreateDraft(high, {
            type: 'modelChanged',
            model: 'gemini-2.5-flash-lite',
        });

        expect(
            effectiveThinkingLevel(unsupported.model, unsupported.thinkingLevel),
        ).toBe('default');

        const attemptedChange = reducePromptCreateDraft(unsupported, {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'low',
        });
        expect(
            effectiveThinkingLevel(attemptedChange.model, attemptedChange.thinkingLevel),
        ).toBe('default');
    });

    it('非対応モデルを経由して戻ると選択済みの思考レベルを復元する', () => {
        const high = reducePromptCreateDraft(createEmptyPromptDraft(), {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'high',
        });
        const unsupported = reducePromptCreateDraft(high, {
            type: 'modelChanged',
            model: 'gemini-2.5-flash-lite',
        });
        const backToSupported = reducePromptCreateDraft(unsupported, {
            type: 'modelChanged',
            model: high.model,
        });

        expect(backToSupported.thinkingLevel).toBe('high');
        expect(
            effectiveThinkingLevel(backToSupported.model, backToSupported.thinkingLevel),
        ).toBe('high');
        expect(backToSupported).toEqual(high);
    });
});

const SAVED_VALUES: PromptEditValues = {
    title: '保存済みタイトル',
    content: '保存済み内容',
    model: GEMINI_DEFAULT_MODEL_SENTINEL,
    thinkingLevel: 'default',
};

function createEditSession(): PromptEditSessionState {
    return createPromptEditSession(SAVED_VALUES);
}

describe('reducePromptEditSession', () => {
    it('非対応モデルの保存済み思考レベルを初期化時にdefaultへ正規化する', () => {
        const values = createPromptEditValues({
            id: 'prompt-id',
            name: SAVED_VALUES.title,
            content: SAVED_VALUES.content,
            model: 'gemini-2.5-flash-lite',
            thinkingLevel: 'high',
            isDefault: false,
            ownerType: 'user',
            ownerId: 'owner-id',
            createdBy: 'owner-id',
            createdAt: new Date(0),
            updatedAt: new Date(0),
        });

        expect(values.thinkingLevel).toBe('default');
    });

    it.each([
        [
            'タイトル',
            { type: 'textChanged', title: '変更後', content: SAVED_VALUES.content } as const,
        ],
        [
            '本文',
            { type: 'textChanged', title: SAVED_VALUES.title, content: '変更後' } as const,
        ],
        [
            'モデル',
            { type: 'modelChanged', model: 'gemini-3.7-flash' } as const,
        ],
        [
            '思考レベル',
            { type: 'thinkingLevelChanged', thinkingLevel: 'high' } as const,
        ],
    ])('%sを単一セッションのdirty判定へ含める', (_name, action) => {
        const state = reducePromptEditSession(createEditSession(), action);

        expect(hasPromptEditChanges(state)).toBe(true);
    });

    it('破棄確定時に全フィールドを保存値へ一度に戻す', () => {
        const textChanged = reducePromptEditSession(createEditSession(), {
            type: 'textChanged',
            title: '変更後タイトル',
            content: '変更後本文',
        });
        const modelChanged = reducePromptEditSession(textChanged, {
            type: 'modelChanged',
            model: 'gemini-3.7-flash',
        });
        const thinkingChanged = reducePromptEditSession(modelChanged, {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'high',
        });
        const discarded = reducePromptEditSession(thinkingChanged, {
            type: 'discardChanges',
        });

        expect(discarded.draft).toEqual(SAVED_VALUES);
        expect(hasPromptEditChanges(discarded)).toBe(false);
    });

    it('保存成功時に全フィールドをsavedとdraftへ確定する', () => {
        const values: PromptEditValues = {
            title: '変更後タイトル',
            content: '変更後本文',
            model: 'gemini-3.7-flash',
            thinkingLevel: 'high',
        };
        const saved = reducePromptEditSession(createEditSession(), {
            type: 'saveSucceeded',
            values,
        });

        expect(saved).toEqual({ saved: values, draft: values });
        expect(hasPromptEditChanges(saved)).toBe(false);
    });

    it('非対応モデル選択中は実効の思考レベルをdefaultへ落とす', () => {
        const high = reducePromptEditSession(createEditSession(), {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'high',
        });
        const unsupported = reducePromptEditSession(high, {
            type: 'modelChanged',
            model: 'gemini-2.5-flash-lite',
        });

        expect(
            effectiveThinkingLevel(
                unsupported.draft.model,
                unsupported.draft.thinkingLevel,
            ),
        ).toBe('default');
        expect(hasPromptEditChanges(unsupported)).toBe(true);

        const attemptedChange = reducePromptEditSession(unsupported, {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'low',
        });
        expect(
            effectiveThinkingLevel(
                attemptedChange.draft.model,
                attemptedChange.draft.thinkingLevel,
            ),
        ).toBe('default');
    });

    it('非対応モデルの保存値へ戻ると画面に出ない思考レベルの差でdirtyにしない', () => {
        // Saved on a model which cannot use a level at all.
        const savedUnsupported = createPromptEditSession({
            ...SAVED_VALUES,
            model: 'gemini-2.5-flash-lite',
            thinkingLevel: 'default',
        });
        const onSupportedModel = reducePromptEditSession(savedUnsupported, {
            type: 'modelChanged',
            model: 'gemini-4-hydrogen',
        });
        const picked = reducePromptEditSession(onSupportedModel, {
            type: 'thinkingLevelChanged',
            thinkingLevel: 'high',
        });
        const backToSaved = reducePromptEditSession(picked, {
            type: 'modelChanged',
            model: 'gemini-2.5-flash-lite',
        });

        // The retained 'high' is not shown and would not be saved, so the
        // screen is identical to the saved prompt.
        expect(backToSaved.draft.thinkingLevel).toBe('high');
        expect(
            effectiveThinkingLevel(backToSaved.draft.model, backToSaved.draft.thinkingLevel),
        ).toBe('default');
        expect(hasPromptEditChanges(backToSaved)).toBe(false);
    });

    it('非対応モデルを経由して戻すと保存済みの思考レベルへ戻りdirtyも解消する', () => {
        const savedHigh = createPromptEditSession({
            ...SAVED_VALUES,
            model: 'gemini-4-hydrogen',
            thinkingLevel: 'high',
        });
        const unsupported = reducePromptEditSession(savedHigh, {
            type: 'modelChanged',
            model: 'gemini-2.5-flash-lite',
        });
        expect(hasPromptEditChanges(unsupported)).toBe(true);

        const backToSupported = reducePromptEditSession(unsupported, {
            type: 'modelChanged',
            model: 'gemini-4-hydrogen',
        });

        expect(backToSupported.draft.thinkingLevel).toBe('high');
        expect(hasPromptEditChanges(backToSupported)).toBe(false);
    });
});

describe('Gemini 4 世代の追加と★の再基準化 (2026-12-11)', () => {
    const stars = (value: string) => {
        const option = GEMINI_MODEL_OPTIONS.find(o => o.value === value);
        if (!option?.benchmark) throw new Error(`benchmark not found: ${value}`);
        return option.benchmark;
    };

    it('Gemini Helium が先頭の選択肢かつ既定モデルで、Hydrogen と Gemini 4 系がその下に並ぶ (2026-12-19)', () => {
        expect(GEMINI_MODEL_OPTIONS.slice(0, 4).map(o => o.value)).toEqual([
            'gemini-helium',
            'gemini-4-hydrogen',
            'gemini-4-neon',
            'gemini-4-carbon',
        ]);
        expect(DEFAULT_GEMINI_MODEL).toBe('gemini-helium');
        expect(resolveGeminiModel('default')).toBe('gemini-helium');
        expect(getGeminiModelLabel('default')).toBe('おまかせ（Gemini Helium）');
        expect(getGeminiModelLabel('gemini-helium')).toBe('Gemini Helium');
        expect(getGeminiPricingLabelShort('gemini-helium')).toBe('入力 $1.50 / 出力 $7.50');
        // Hydrogen は選べるまま残し、保存済みの指定はそのまま Hydrogen で呼ぶ（読み替えない）
        expect(resolveGeminiModel('gemini-4-hydrogen')).toBe('gemini-4-hydrogen');
        expect(isAllowedGeminiModel('gemini-4-hydrogen')).toBe(true);
        expect(getGeminiModelLabel('gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
        expect(getGeminiPricingLabelShort('gemini-4-hydrogen')).toBe('入力 $1.50 / 出力 $7.50');
        expect(getGeminiPricingLabelShort('gemini-4-neon')).toBe('入力 $3.00 / 出力 $15.00');
        expect(getGeminiPricingLabelShort('gemini-4-carbon')).toBe('入力 $4.00 / 出力 $20.00');
    });

    it('プロモ価格の注記は 3.8 Flash（および読み替え元の 3.7）に付き、Gemini 4 系や既定には付かない', () => {
        expect(hasIntroductoryPricing('gemini-3.8-flash')).toBe(true);
        expect(hasIntroductoryPricing('gemini-3.7-flash')).toBe(true);
        expect(hasIntroductoryPricing('gemini-helium')).toBe(false);
        expect(hasIntroductoryPricing('gemini-4-hydrogen')).toBe(false);
        expect(hasIntroductoryPricing('gemini-4-neon')).toBe(false);
        expect(hasIntroductoryPricing('gemini-4-carbon')).toBe(false);
        expect(hasIntroductoryPricing('gemini-3.5-flash-lite')).toBe(false);
        expect(hasIntroductoryPricing(DEFAULT_GEMINI_MODEL)).toBe(false);
    });

    it('★は Gemini 4 Neon/Carbon を最上位(5/5)として世代・クラス順に単調に並ぶ', () => {
        expect(stars('gemini-4-carbon')).toMatchObject({ recognitionQuality: 5, analysisQuality: 5 });
        expect(stars('gemini-4-neon')).toMatchObject({ recognitionQuality: 5, analysisQuality: 5 });
        expect(stars('gemini-helium')).toMatchObject({ recognitionQuality: 5, analysisQuality: 4 });
        expect(stars('gemini-4-hydrogen')).toMatchObject({ recognitionQuality: 5, analysisQuality: 4 });
        expect(stars('gemini-3.8-flash')).toMatchObject({ recognitionQuality: 4, analysisQuality: 4 });
        expect(stars('gemini-3.1-pro-preview').analysisQuality).toBe(3);
        expect(stars('gemini-3.5-flash-lite').analysisQuality).toBe(2);
        expect(stars('gemini-2.5-flash-lite').analysisQuality).toBe(1);

        // 世代順の単調性: Helium → 4 Hydrogen → 3.8 Flash → 3.5 Flash Lite → 2.5 Flash Lite
        const mainstreamGenerations = [
            'gemini-helium',
            'gemini-4-hydrogen',
            'gemini-3.8-flash',
            'gemini-3.5-flash-lite',
            'gemini-2.5-flash-lite',
        ];
        for (let i = 1; i < mainstreamGenerations.length; i += 1) {
            expect(stars(mainstreamGenerations[i]).analysisQuality).toBeLessThanOrEqual(
                stars(mainstreamGenerations[i - 1]).analysisQuality,
            );
            expect(stars(mainstreamGenerations[i]).recognitionQuality).toBeLessThanOrEqual(
                stars(mainstreamGenerations[i - 1]).recognitionQuality,
            );
        }

        // 「差が見える」錠: 3 モデル以上が両軸とも 5/5 で並ぶ状態にはしない
        const topTies = GEMINI_MODEL_OPTIONS.filter(
            o => o.benchmark?.recognitionQuality === 5 && o.benchmark?.analysisQuality === 5,
        );
        expect(topTies.map(o => o.value)).toEqual(['gemini-4-neon', 'gemini-4-carbon']);
    });

    it('Gemini 4 系は Hydrogen < Neon < Carbon の順に体感処理時間が長くなり、Helium は Neon より速い', () => {
        expect(stars('gemini-helium').estimatedSeconds).toBeLessThan(
            stars('gemini-4-neon').estimatedSeconds,
        );
        expect(stars('gemini-4-hydrogen').estimatedSeconds).toBeLessThan(
            stars('gemini-4-neon').estimatedSeconds,
        );
        expect(stars('gemini-4-neon').estimatedSeconds).toBeLessThan(
            stars('gemini-4-carbon').estimatedSeconds,
        );
    });
});
