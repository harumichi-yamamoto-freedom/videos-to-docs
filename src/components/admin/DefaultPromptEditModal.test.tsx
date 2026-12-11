// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import DefaultPromptEditModal from './DefaultPromptEditModal';

// The component only needs the DefaultPromptTemplate type, but a stray value
// import would drag Firebase in; stub the module so the test proves it stays out.
vi.mock('@/lib/adminSettings', () => ({
    getAdminSettings: vi.fn(),
    getDefaultPrompts: vi.fn(),
}));

vi.mock('@/lib/firebase', () => ({
    auth: { currentUser: null },
    db: {},
}));

vi.mock('@/lib/auth', () => ({
    updateUserDisplayName: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const originalShowModal = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    'showModal',
);
const originalClose = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    'close',
);

const savedPrompt = {
    name: '保存済みプロンプト',
    content: '保存済みの本文',
    model: 'default',
    thinkingLevel: 'default' as const,
};

function spyOnConfirm() {
    return vi.spyOn(window, 'confirm').mockReturnValue(true);
}

function spyOnAlert() {
    return vi.spyOn(window, 'alert').mockImplementation(() => undefined);
}

function setNativeValue(
    element: HTMLInputElement | HTMLTextAreaElement,
    value: string,
): void {
    const prototype = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const valueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    valueSetter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(element: HTMLSelectElement, value: string): void {
    const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        'value',
    )?.set;
    valueSetter?.call(element, value);
    element.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('DefaultPromptEditModal', () => {
    let container: HTMLDivElement;
    let root: Root;
    let onClose: ReturnType<typeof vi.fn>;
    let onSave: ReturnType<typeof vi.fn>;
    let onDelete: ReturnType<typeof vi.fn>;
    let confirmSpy: ReturnType<typeof spyOnConfirm>;
    let alertSpy: ReturnType<typeof spyOnAlert>;

    beforeAll(() => {
        Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
            configurable: true,
            value(this: HTMLDialogElement) {
                this.setAttribute('open', '');
            },
        });
        Object.defineProperty(HTMLDialogElement.prototype, 'close', {
            configurable: true,
            value(this: HTMLDialogElement) {
                if (!this.open) return;
                this.removeAttribute('open');
                queueMicrotask(() => {
                    this.dispatchEvent(new Event('close'));
                });
            },
        });
        (
            globalThis as typeof globalThis & {
                IS_REACT_ACT_ENVIRONMENT?: boolean;
            }
        ).IS_REACT_ACT_ENVIRONMENT = true;
    });

    beforeEach(() => {
        onClose = vi.fn();
        onSave = vi.fn();
        onDelete = vi.fn();
        confirmSpy = spyOnConfirm();
        alertSpy = spyOnAlert();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        // 確認も結果表示もダイアログ内で完結する。ネイティブの confirm()/alert()
        // へ退行したらどのテストでもここで落ちる。
        expect(confirmSpy).not.toHaveBeenCalled();
        expect(alertSpy).not.toHaveBeenCalled();
        confirmSpy.mockRestore();
        alertSpy.mockRestore();
    });

    afterAll(() => {
        if (originalShowModal) {
            Object.defineProperty(
                HTMLDialogElement.prototype,
                'showModal',
                originalShowModal,
            );
        } else {
            delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
        }
        if (originalClose) {
            Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose);
        } else {
            delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
        }
        (
            globalThis as typeof globalThis & {
                IS_REACT_ACT_ENVIRONMENT?: boolean;
            }
        ).IS_REACT_ACT_ENVIRONMENT = false;
    });

    async function renderEditMode(isOpen = true): Promise<void> {
        await act(async () => {
            root.render(
                <DefaultPromptEditModal
                    isOpen={isOpen}
                    onClose={onClose}
                    prompt={savedPrompt}
                    onSave={onSave}
                    onDelete={onDelete}
                    mode="edit"
                />,
            );
        });
    }

    async function renderCreateMode(): Promise<void> {
        await act(async () => {
            root.render(
                <DefaultPromptEditModal
                    isOpen
                    onClose={onClose}
                    prompt={null}
                    onSave={onSave}
                    mode="create"
                />,
            );
        });
    }

    function dialogElement(): HTMLDialogElement {
        const dialog = container.querySelector('dialog');
        if (!dialog) throw new Error('dialog not found');
        return dialog;
    }

    function labelledHeading(): HTMLElement {
        const labelledBy = dialogElement().getAttribute('aria-labelledby');
        expect(labelledBy).toBeTruthy();
        const heading = document.getElementById(labelledBy!);
        if (!heading) throw new Error('labelling heading not found');
        return heading;
    }

    // 操作可能なボタンだけを掴む（確認パネル表示中の hidden+inert 側を除外）。
    function findButton(name: string): HTMLButtonElement {
        const button = Array.from(container.querySelectorAll('button')).find(
            candidate => candidate.textContent?.trim() === name
                && !candidate.closest('[inert]'),
        );
        if (!button) throw new Error(`button not found: ${name}`);
        return button;
    }

    function closeButton(): HTMLButtonElement {
        const button = container.querySelector<HTMLButtonElement>(
            'button[aria-label="閉じる"]',
        );
        if (!button) throw new Error('close button not found');
        return button;
    }

    async function switchToEditMode(): Promise<void> {
        await act(async () => {
            findButton('編集').click();
        });
    }

    it('native dialogをmodalとして開き、見出しでラベル付けする', async () => {
        await renderEditMode();

        const dialog = dialogElement();
        expect(dialog.open).toBe(true);
        expect(dialog.getAttribute('role')).toBe('dialog');
        expect(dialog.getAttribute('aria-modal')).toBe('true');

        const heading = labelledHeading();
        expect(dialog.contains(heading)).toBe(true);
        expect(heading.tagName).toBe('H2');
        expect(heading.textContent).toBe('保存済みプロンプト');

        // 自前のオーバーレイdivは残さない（backdropはDialogが持つ）。
        expect(container.querySelector('div.fixed.inset-0')).toBeNull();
    });

    it('閉じるボタンは44pxのタップ標的でaria-labelを持ち、押すとonCloseを1回呼ぶ', async () => {
        await renderEditMode();

        const button = closeButton();
        expect(button.classList.contains('min-h-11')).toBe(true);
        expect(button.classList.contains('min-w-11')).toBe(true);

        await act(async () => {
            button.click();
        });

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('変更がないときEscで確認パネルを出さずにonCloseを1回呼ぶ', async () => {
        await renderEditMode();

        await act(async () => {
            dialogElement().dispatchEvent(new Event('cancel', { cancelable: true }));
        });

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(container.textContent).not.toContain('未保存の変更があります');
    });

    it('編集中に未保存の変更があるとEscはダイアログ内の破棄確認を出し、拒否すれば閉じない', async () => {
        await renderEditMode();
        await switchToEditMode();

        const textarea = container.querySelector('textarea');
        if (!textarea) throw new Error('textarea not found');
        await act(async () => {
            setNativeValue(textarea, '編集中の本文');
        });

        await act(async () => {
            dialogElement().dispatchEvent(new Event('cancel', { cancelable: true }));
        });

        expect(dialogElement().getAttribute('role')).toBe('alertdialog');
        expect(container.textContent).toContain('未保存の変更があります');
        expect(container.textContent).toContain('閉じると、保存していない変更は失われます。');
        expect(onClose).not.toHaveBeenCalled();
        expect(dialogElement().open).toBe(true);
        // 安全な選択肢へ初期フォーカスが移り、背後のフォームは操作から外れる。
        expect(document.activeElement).toBe(findButton('編集を続ける'));
        expect(container.querySelector('[inert]')?.getAttribute('aria-hidden')).toBe('true');

        // 「編集を続ける」で編集内容が残ったまま戻る。
        await act(async () => {
            findButton('編集を続ける').click();
        });
        expect(dialogElement().getAttribute('role')).toBe('dialog');
        expect(onClose).not.toHaveBeenCalled();
        expect(container.querySelector('textarea')?.value).toBe('編集中の本文');

        // もう一度 Esc から破棄を選べば閉じる。
        await act(async () => {
            dialogElement().dispatchEvent(new Event('cancel', { cancelable: true }));
        });
        await act(async () => {
            findButton('変更を破棄して閉じる').click();
        });

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('破棄確認中のEscは確認だけを畳み、編集フォームへ戻す（閉じない）', async () => {
        await renderEditMode();
        await switchToEditMode();
        const textarea = container.querySelector('textarea');
        if (!textarea) throw new Error('textarea not found');
        await act(async () => {
            setNativeValue(textarea, '編集中の本文');
        });
        await act(async () => {
            dialogElement().dispatchEvent(new Event('cancel', { cancelable: true }));
        });
        expect(container.textContent).toContain('未保存の変更があります');

        await act(async () => {
            dialogElement().dispatchEvent(new Event('cancel', { cancelable: true }));
        });

        expect(container.textContent).not.toContain('未保存の変更があります');
        expect(onClose).not.toHaveBeenCalled();
        expect(container.querySelector('textarea')?.value).toBe('編集中の本文');
    });

    it('削除はダイアログ内で対象名を含む確認を出し、承諾でonDelete→onCloseを呼ぶ', async () => {
        await renderEditMode();

        await act(async () => {
            findButton('削除').click();
        });

        expect(onDelete).not.toHaveBeenCalled();
        expect(dialogElement().getAttribute('role')).toBe('alertdialog');
        expect(container.textContent).toContain('「保存済みプロンプト」を削除しますか？');
        expect(container.textContent).toContain('削除したテンプレートは元に戻せません。');

        await act(async () => {
            findButton('削除する').click();
        });

        expect(onDelete).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('削除確認をキャンセルすると削除せずに表示へ戻る', async () => {
        await renderEditMode();

        await act(async () => {
            findButton('削除').click();
        });
        await act(async () => {
            findButton('キャンセル').click();
        });

        expect(onDelete).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(dialogElement().getAttribute('role')).toBe('dialog');
    });

    it('名前や内容が空の保存はダイアログ内のrole=alertで伝え、onSaveを呼ばない', async () => {
        await renderCreateMode();

        await act(async () => {
            findButton('追加').click();
        });

        expect(onSave).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        const alert = container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain('名前と内容を入力してください。');
        expect(dialogElement().open).toBe(true);

        // 入力すると古いエラーは消える。
        const titleInput = container.querySelector<HTMLInputElement>('input[type="text"]');
        await act(async () => {
            setNativeValue(titleInput!, '名前');
        });
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it('タイトル編集中もダイアログ名を保つ見出しを置き、タイトル入力へ初期フォーカスする', async () => {
        await renderCreateMode();

        // 追加モードは最初から編集状態＝タイトルはinputで描かれるが、
        // aria-labelledbyの参照先の見出しは常に存在する。
        const heading = labelledHeading();
        expect(heading.tagName).toBe('H2');
        expect(heading.textContent?.trim()).not.toBe('');
        expect(heading.classList.contains('sr-only')).toBe(true);

        const titleInput = container.querySelector<HTMLInputElement>('input[type="text"]');
        expect(titleInput).not.toBeNull();
        expect(document.activeElement).toBe(titleInput);
        expect(titleInput!.hasAttribute('autofocus')).toBe(false);
    });

    it('表示モードでは見出しへ初期フォーカスする', async () => {
        await renderEditMode();

        expect(container.querySelector('input[type="text"]')).toBeNull();
        expect(document.activeElement).toBe(labelledHeading());
    });

    it('promptがnullの追加モードでも描画し、保存でトリム済みの値を渡す', async () => {
        await renderCreateMode();

        const titleInput = container.querySelector<HTMLInputElement>('input[type="text"]');
        const textarea = container.querySelector('textarea');
        if (!titleInput || !textarea) throw new Error('create form not found');

        await act(async () => {
            setNativeValue(titleInput, '  新しいプロンプト  ');
        });
        await act(async () => {
            setNativeValue(textarea, '  新しい本文  ');
        });
        await act(async () => {
            findButton('追加').click();
        });

        expect(alertSpy).not.toHaveBeenCalled();
        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({
            name: '新しいプロンプト',
            content: '新しい本文',
            model: 'default',
            thinkingLevel: 'default',
        });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('非対応モデルでは思考レベルを無効化し、実効値だけを保存する', async () => {
        await renderCreateMode();

        const titleInput = container.querySelector<HTMLInputElement>('input[type="text"]');
        const textarea = container.querySelector('textarea');
        const thinkingLevel = container.querySelector('select');
        if (!titleInput || !textarea || !thinkingLevel) {
            throw new Error('create form not found');
        }

        await act(async () => {
            setNativeValue(titleInput, 'プロンプト');
        });
        await act(async () => {
            setNativeValue(textarea, '本文');
        });
        await act(async () => {
            setSelectValue(thinkingLevel, 'high');
        });
        expect(thinkingLevel.value).toBe('high');

        const modelTrigger = container.querySelector<HTMLButtonElement>(
            'button[aria-expanded="false"][aria-controls]',
        );
        if (!modelTrigger) throw new Error('model trigger not found');
        await act(async () => {
            modelTrigger.click();
        });
        const unsupported = Array.from(
            container.querySelectorAll<HTMLInputElement>(
                'input[type="radio"][value="gemini-2.5-flash-lite"]',
            ),
        ).find(input => !input.disabled);
        if (!unsupported) throw new Error('unsupported model option not found');
        await act(async () => {
            unsupported.click();
        });

        const selectAfter = container.querySelector('select');
        expect(selectAfter?.value).toBe('default');
        expect(selectAfter?.disabled).toBe(true);
        expect(container.textContent).toContain('このモデルでは思考レベルを指定できません。');

        await act(async () => {
            findButton('追加').click();
        });

        expect(onSave).toHaveBeenCalledWith({
            name: 'プロンプト',
            content: '本文',
            model: 'gemini-2.5-flash-lite',
            thinkingLevel: 'default',
        });
    });

    it('isOpen=falseでもDialogはマウントされたまま閉じ、onCloseは呼ばない', async () => {
        await renderEditMode(false);

        const dialog = container.querySelector('dialog');
        expect(dialog).not.toBeNull();
        expect(dialog?.open).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
    });
});
