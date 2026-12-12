import { expect, test } from '@playwright/test';
import { openHome, resetEmulators } from '../helpers';

/**
 * 初回訪問（ゲスト共有プロンプトがまだ 1 件も無い）で、右の「プロンプトの管理」が既定プロンプトを自動生成したあと、
 * 左の「適用するプロンプトを選ぶ」にもそれが現れること。
 *
 * 🔴 2026-09-22 の実測で、自動生成後も左は「全文文字起こし」だけのまま止まっていた（2 つの読み込みが独立していた）。
 *    PromptListSidebar.onDefaultsInitialized → usePromptManagement.reloadPrompts で直した。この検査はその回帰。
 *
 * 🔴 2026-12-12（監査 M-7）: 未ログインの利用者は「既定」(isDefault: true) のプロンプトを作れない
 *    （firestore.rules）。未ログインの初回訪問が自動生成するのはテンプレートの写し (isDefault: false) で、
 *    自動選択はされない（自動選択は管理者が配った既定だけ = usePromptManagement）。
 *    管理者が管理画面で既定プロンプトを保存すると、同じ文書が既定に昇格して自動選択されるようになる。
 */
test.beforeEach(async () => {
    await resetEmulators(); // 種まきしない = 空の DB
});

test('空の DB でも、自動生成されたテンプレートのプロンプトが選択肢に現れる（未ログインが作った写しは自動選択しない）', async ({ page }) => {
    await openHome(page);
    const fieldset = page.getByRole('group', { name: '適用するプロンプトを選ぶ' });
    // 右の一覧が自動生成を終える
    await expect(page.getByText(/[1-9]\d*件のプロンプト/)).toBeVisible({ timeout: 30_000 });
    // 左にも同じプロンプトが出る（テンプレート名の 1 つ）。選べる状態になっている
    const template = fieldset.getByLabel('お客様情報');
    await expect(template).toBeVisible({ timeout: 30_000 });
    await expect(template).toBeEnabled();
    // 未ログインが作った写しは既定ではないので、勝手には選ばれない（監査 M-7）
    expect(await fieldset.getByRole('checkbox', { checked: true }).count()).toBe(0);
    // 利用者が選べば選択される
    await template.check();
    expect(await fieldset.getByRole('checkbox', { checked: true }).count()).toBe(1);
});

test('プロンプトを新規作成すると、選択肢と一覧の両方に即座に出る', async ({ page }) => {
    await openHome(page);
    await expect(page.getByText(/[1-9]\d*件のプロンプト/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: '新規プロンプト' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(/プロンプト名|名前/).fill('e2e 追加プロンプト');
    await dialog.getByLabel(/プロンプト内容|内容|本文/).fill('e2e 用の本文です。');
    await dialog.getByRole('button', { name: /保存|作成/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('group', { name: '適用するプロンプトを選ぶ' }).getByLabel('e2e 追加プロンプト')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'e2e 追加プロンプト' }).or(page.getByText('e2e 追加プロンプト').nth(1))).toBeVisible();
});
