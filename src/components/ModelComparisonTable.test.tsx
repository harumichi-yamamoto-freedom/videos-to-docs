import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GEMINI_MODEL_OPTIONS } from '../constants/geminiModels';
import { ModelComboboxSelect } from './ModelComboboxSelect';
import { ModelComparisonTable } from './ModelComparisonTable';

describe('ModelComparisonTable', () => {
    it('table semanticsを保ったままradioで選択できる', () => {
        const markup = renderToStaticMarkup(
            <ModelComparisonTable selectedModel="default" onSelect={vi.fn()} />,
        );

        expect(markup).toContain('<table');
        expect(markup).toContain('type="radio"');
        expect(markup).toContain('role="radiogroup"');
        expect(markup).toContain('<legend class="sr-only">モデルを選択</legend>');
        expect(markup).toContain('role="img"');
        expect(markup).not.toContain('role="listbox"');
        expect(markup).not.toContain('role="option"');
        expect(markup).not.toMatch(/<tr[^>]*tabindex=/);
    });

    it('20pxのradioを維持しつつlabelのヒット領域を44px以上にする', () => {
        const markup = renderToStaticMarkup(
            <ModelComparisonTable selectedModel="default" onSelect={vi.fn()} />,
        );
        const expectedRadioCount = (GEMINI_MODEL_OPTIONS.length + 1) * 2;
        const radioTags = markup.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
        const targetLabels = markup.match(/<label[^>]*class="[^"]*min-h-11[^"]*"[^>]*>/g) ?? [];

        expect(radioTags).toHaveLength(expectedRadioCount);
        radioTags.forEach(tag => {
            expect(tag).toMatch(/class="[^"]*h-5 w-5[^"]*"/);
        });
        expect(targetLabels).toHaveLength(expectedRadioCount);
    });

    it('mobile card表示と3.8 Flashのプロモ期限を示す', () => {
        const markup = renderToStaticMarkup(
            <ModelComparisonTable selectedModel="gemini-3.8-flash" />,
        );

        expect(markup).toContain('md:hidden');
        expect(markup).toContain('hidden overflow-x-auto md:block');
        expect(markup).toContain('期限2026/12/31');
        expect(markup.match(/<article/g)).toHaveLength(
            GEMINI_MODEL_OPTIONS.length + 1,
        );
    });
});

describe('ModelComboboxSelect', () => {
    it.each([
        { disabled: false, label: '選択可能' },
        { disabled: true, label: '閲覧専用' },
    ])('$labelの開閉トリガーに44px以上の高さを確保する', ({ disabled }) => {
        const markup = renderToStaticMarkup(
            <ModelComboboxSelect
                value="default"
                onChange={vi.fn()}
                disabled={disabled}
            />,
        );

        expect(markup).toMatch(/<button[^>]*class="[^"]*min-h-11[^"]*"/);
    });
});

describe('ModelComparisonTable: Gemini 4 世代と表幅 (2026-12-11)', () => {
    it('Gemini 4 系 3 モデルと既定のおまかせ表示を含み、プロモ期限は 3.8 Flash 行（mobile/desktop = 2 回）だけに付く', () => {
        const markup = renderToStaticMarkup(
            <ModelComparisonTable selectedModel="default" />,
        );
        expect(markup).toContain('おまかせ（現在: Gemini Helium）');
        expect(markup).toContain('Gemini Helium');
        expect(markup).toContain('Gemini 4 Hydrogen');
        expect(markup).toContain('Gemini 4 Neon');
        expect(markup).toContain('Gemini 4 Carbon');
        expect(markup).toContain('Gemini 3.8 Flash');
        const promoRows = ['gemini-3.8-flash'].length;
        expect(markup.match(/期限2026\/12\/31/g)).toHaveLength(promoRows * 2);
    });

    it('デスクトップ表の最小幅は 48rem（モーダル全幅 ≈844px に収まる）で、おすすめ列は min-w-48', () => {
        const markup = renderToStaticMarkup(
            <ModelComparisonTable selectedModel="default" />,
        );
        expect(markup).toContain('min-w-[48rem]');
        expect(markup).not.toContain('min-w-[56rem]');
        expect(markup).not.toContain('min-w-80');
    });
});
