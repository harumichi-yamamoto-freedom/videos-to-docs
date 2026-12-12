# `POST /api/generate` — サーバ経由の文書生成 API

契約の正は `src/lib/generateApiContract.ts` (型と定数のみ)。この文書はその人間向けの説明で、契約と食い違ったら契約側が正。対象 issue: #4 (S1-2 Gemini 呼び出しのサーバ経由化)。

## 1. 目的

以前はブラウザが Gemini API を直接呼んでいたため、API キー (`NEXT_PUBLIC_GEMINI_API_KEY`) が公開 JS に埋め込まれ、誰でも取り出して使えた (課金暴走の経路)。

本 API 以降:

- ブラウザは音声/動画を **Firebase Storage に上げるだけ**。Gemini を直接呼ばない。
- ブラウザは自社サーバ (Next.js Route Handler) に「**どの Storage ファイルを、どのプロンプトで**」だけ頼む。
- サーバが **認証・所有権・時間あたり上限** を確認してから Storage を読み、Gemini を呼ぶ。
- Gemini API キーは **サーバ専用の環境変数 `GEMINI_API_KEY`** にだけ置く。`NEXT_PUBLIC_` は付けない = ブラウザのバンドルには入らない。

## 2. 流れ

1. ブラウザ: (動画なら FFmpeg.wasm で音声に変換し) `audio/{ownerId}/{timestamp}_{name}.mp3` として Firebase Storage にアップロード (`storage.rules` で 100MB・`audio/*` に制限)。
2. ブラウザ: `POST /api/generate` に JSON (下記 3.1) を送る。ログイン中なら `Authorization: Bearer <Firebase ID token>` を付ける。未ログインなら付けない。
3. サーバ (`src/app/api/generate/route.ts`):
   0. 本文を検査する。`prompt.model` は許可リスト (下記 3.1) に無ければ **400**。
   1. ヘッダにトークンがあれば `jose` で検証して uid を得る (Google の公開鍵で署名を確かめ、`iss` / `aud` / `exp` / `sub` / `iat` / `auth_time` を見る。`src/server/google/idToken.ts`)。無ければ GUEST として扱う。トークンがあって無効なら **401**。未ログインには費用の上限を掛ける (下記 6.1)。
   2. `storagePath` が `audio/{ownerId}/{name}` 形式で、ownerId が「自分の uid」(ログイン) または `GUEST` (未ログイン) と一致するか確認。不一致は **403**。
   3. Firestore `adminSettings/config` の `rateLimit.documentsPerHour` を読み、`rateLimits/{subject}` の固定窓カウンタをトランザクションで更新。超過は **429**。未ログインは、未ログイン全体の枠 (`rateLimits/guest-total`) も同じトランザクションで数える (下記 7)。
   4. Cloud Storage の JSON API (REST) でファイルを読む。無ければ **404**、100MB 超なら **413**。
   5. サイズが inline 予算 (16MiB = `src/lib/inlineMediaBudget.ts` の `INLINE_REQUEST_BUDGET_BYTES`) 以内なら `inlineData` で、超えれば Files API (upload → ACTIVE 待ち → 生成 → 削除) で Gemini を呼ぶ。
   6. 成功したら本文と使用モデル・トークン使用量を返し、観測ログを 1 行出す (下記 8)。
4. ブラウザ: 返ってきた `text` を Firestore `transcriptions` に保存する (ここは従来どおりクライアント側)。

サーバは Firestore への文書保存を行わない。生成結果の保存・履歴は従来どおりブラウザの責務。

## 3. リクエスト

- メソッド/パス: `POST /api/generate` (`GENERATE_API_PATH`)
- `Content-Type: application/json`
- 認証ヘッダ: `Authorization: Bearer <Firebase ID token>` (ログイン時のみ。`GENERATE_AUTH_HEADER`)

### 3.1 本文 (`GenerateRequestBody`)

| フィールド | 型 | 説明 |
|---|---|---|
| `storagePath` | `string` | Firebase Storage 上のパス。`audio/{ownerId}/{name}` 形式。ownerId は自分の uid (ログイン) か `GUEST` (未ログイン) |
| `fileName` | `string` | 元ファイル名。ログとエラー文言用 |
| `mimeType` | `string` | 元ファイルの MIME。`audio/*` か `video/*` (`GENERATE_ALLOWED_MIME_PREFIXES`)。Gemini にこの種別で渡す |
| `prompt` | `GenerateRequestPrompt` | 下記 |

`GenerateRequestPrompt`:

| フィールド | 型 | 説明 |
|---|---|---|
| `name` | `string` | 表示名 (監査ログ・エラー文言用) |
| `content` | `string` | プロンプト本文 |
| `model` | `string` (省略可) | 保存表現。省略・空・`'default'` は既定モデル。それ以外は **現行の選択肢 (`GEMINI_MODEL_OPTIONS` の `value`) か、読み替え表 (`RETIRED_GEMINI_MODELS`) にある旧 ID に完全一致するものだけ**受け付ける (`isAllowedGeminiModel`)。それ以外は 400。サーバ側で `resolveGeminiModel` する |
| `thinkingLevel` | `GeminiThinkingLevel` | `'default' \| 'low' \| 'medium' \| 'high'`。サーバ側で `resolveThinkingLevelForModel` する |

「動画を直接送信する (試験的)」の場合、Storage には `audio/mpeg` の contentType で上がっているが、`mimeType` には `video/mp4` 等の元種別を渡す。サーバは Storage の contentType ではなくこの値を Gemini に渡す。

例:

```json
{
  "storagePath": "audio/GUEST/1725340000000_meeting.mp3",
  "fileName": "meeting.mp4",
  "mimeType": "audio/mpeg",
  "prompt": {
    "name": "議事録形式",
    "content": "以下の音声を議事録にしてください…",
    "model": "default",
    "thinkingLevel": "default"
  }
}
```

## 4. レスポンス (200)

`GenerateResponseBody`:

| フィールド | 型 | 説明 |
|---|---|---|
| `text` | `string` | 生成された文書 (Markdown) |
| `usedModel` | `string` | 実際に使ったモデル ID (センチネル解決後) |
| `thinkingLevel` | `string` | 実際に使った思考レベル (`LOW` / `MEDIUM` / `HIGH` / `NONE` 相当) |
| `transport` | `'inline' \| 'files_api'` | 実際に使った送信経路 (`GenerateTransport`) |
| `usage` | `GenerateUsage` | `promptTokenCount` / `candidatesTokenCount` / `thoughtsTokenCount` / `totalTokenCount` (いずれも任意) |
| `elapsedMs` | `number` | サーバ側の処理時間 (ms) |

## 5. エラー (`GenerateErrorBody`)

本文は `{ error, message, retryAfterSec? }`。`message` は利用者にそのまま見せてよい日本語で、「次に何をすべきか」を含む。Gemini の生の英文はサーバのログにだけ残す。

| HTTP | `error` (`GenerateErrorCode`) | 意味 | 利用者が次にすること |
|---|---|---|---|
| 400 | `invalid_request` | 入力不正 (パス形式・MIME・本文欠落・選択肢に無いモデル ID・未ログインのプロンプト長超) | 画面を再読み込みしてやり直す。モデルの場合はプロンプトの編集画面で選び直す。続くなら不具合報告 |
| 401 | `unauthorized` | ID トークンが無効/期限切れ (未ログインは 401 ではなく GUEST 扱い) | ログインし直す |
| 403 | `forbidden` | `storagePath` の所有者が呼び出し主体と一致しない | 自分のファイルを選び直す。ログイン状態を確認 |
| 404 | `media_not_found` | Storage にファイルが無い | もう一度アップロードからやり直す |
| 413 | `media_too_large` | `GENERATE_MAX_MEDIA_BYTES` (100MB) 超 | ビットレートを下げるかファイルを分割 |
| 429 | `rate_limited` | 時間あたり上限 (`adminSettings.rateLimit.documentsPerHour`) 超、または未ログイン全体の上限超。`retryAfterSec` あり | `retryAfterSec` 秒後に再試行。未ログイン全体の上限のときはログインすれば続けられる (文言で案内) |
| 502 | `upstream_error` | Gemini 側のエラー (利用者向けに読み替え済み) | しばらくして再試行。続くなら管理者へ |
| 503 | `not_configured` | サーバに `GEMINI_API_KEY` / 管理資格情報が無い | 管理者が Vercel の環境変数を確認 (runbook §5) |
| 504 | `upstream_timeout` | Gemini / Files API の待ち時間超過 | ファイルを小さくして再試行 |

## 6. 認証と所有権

| 呼び出し主体 | ヘッダ | 許される `storagePath` |
|---|---|---|
| ログインユーザー (uid) | `Authorization: Bearer <ID token>` | `audio/<uid>/…` のみ。`audio/GUEST/…` は 403 |
| 未ログイン (GUEST) | 無し | `audio/GUEST/…` のみ |
| トークン付きだが無効 | — | 401 (GUEST に格下げしない) |

未ログイン利用は製品仕様として維持する。GUEST ディレクトリは `storage.rules` でも誰でも読み書きできる共有領域なので、サーバ側の所有権チェックは「ログインユーザーが他人のディレクトリや GUEST を指せない」ことを担保する。

### 6.1 未ログインの費用の上限 (監査 H-4・2026-12-12)

未ログインの要求は、中身を呼び出し側が自由に決められる。未認証の経路から発生し得る費用に天井を置く (`src/server/guestGeneratePolicy.ts`)。**ログイン利用者には掛けない。**

| 項目 | 未ログインの扱い | 理由 |
|---|---|---|
| モデル | 既定モデルより単価が高いモデル (入力・出力・長文脈のどれかが上回る) は**既定モデルへ下げる**。既定モデル以下の単価のモデルは指定どおり | 高額モデルを未認証で呼ばせない。安いモデルを選んだ人を高い既定へ引き上げない |
| 思考レベル | `high` は `medium` へ下げる | 思考トークンは出力単価で課金される |
| プロンプト本文 | 100,000 字まで。超えたら 400 | 管理画面の保存上限 (既定 50,000 バイト) で保存できる本文は必ず内側に入る |
| 件数 | 送信元 IP ごとの時間あたり上限 + 未ログイン全体の 1 時間・1 日の上限 (下記 7) | IP を替えても枠が増えないようにする |

モデルと思考レベルは**拒否ではなく下げる** (未ログインで高いモデルを選んだ既存のプロンプトを止めないため)。実際に使った値は応答の `usedModel` / `thinkingLevel` に入り、文書にもその値が保存される。下げたときは計器ログ (`generate.success`) に `guestPolicy: { modelDowngradedFrom?, thinkingLoweredFrom? }` が付く。

## 7. 時間あたり上限 (rate limit)

- 上限値: Firestore `adminSettings/config` の `rateLimit.documentsPerHour` (管理画面で変更可)。読み取りに失敗したら既定値 **50/時** で通し、警告ログを出す (fail-closed にはしない)。
- 主体 (subject):
  - ログイン: `uid`
  - 未ログイン: `guest:<送信元アドレスの SHA-256 先頭 16 桁>` (`GUEST_RATE_LIMIT_SUBJECT_PREFIX`)
- 記録: Firestore `rateLimits/{subject}` に「1 時間の固定窓の開始時刻と件数」。Firestore REST のトランザクションで更新する (`src/server/google/firestoreRest.ts`。競合時は最大 5 回やり直す)。`firestore.rules` の `rateLimits` は `allow read, write: if false` = クライアントからは読めない・書けない。
- 超過時: 429 + `retryAfterSec` (窓の終わりまでの秒数)。

### 7.1 未ログイン全体の上限 (監査 H-4・2026-12-12)

未ログインの枠は送信元 IP ごとなので、IP を替えれば枠が増える。未ログイン**全体**で 1 時間あたり・1 日あたりの件数にも上限を置く。対象は `/api/generate` と `/api/transcribe/submit` の受理 1 回 = 1 件。ログイン利用者は対象外 (uid ごとの枠だけ)。

- 上限値: `adminSettings/config` の `rateLimit.guestTotalPerHour` / `rateLimit.guestTotalPerDay`。**管理画面に入力欄は無い**ので、変えるときは Firebase Console で `adminSettings/config` の `rateLimit` マップに数値のフィールドを足す (管理画面の保存は merge なので消えない)。`0` は「未ログインの利用を止める」。
- 未設定のとき: 1 時間 = `max(200, documentsPerHour × 4)`、1 日 = `max(1000, 1 時間の値 × 5)`。管理者が 1 主体の上限を上げても、1 つの送信元だけで全体の枠を使い切れない。
- 記録: `rateLimits/guest-total` に `{ hour: { windowStartMs, count }, day: { windowStartMs, count } }`。IP ごとの枠と**同じトランザクション**で数え、どれかが上限なら何も進めない (IP ごとの枠で拒否された要求が全体の枠を食い潰さない)。
- 超過時: 429 + `retryAfterSec`。文言は「ログインすると続けて利用できます」と次の手を伝える。警告ログ `未ログイン全体の上限を超過` (`scope: 'guest_total'`) が出る。**これが出たら、正規の利用が増えたのか・踏み台にされているのかを Vercel のログ (`generate.success` の `subjectKind: 'guest'`) で確かめてから上限を見直す。**

## 8. inline / Files API の切替と時間の上限

| 条件 | 経路 (`transport`) | 挙動 |
|---|---|---|
| Base64 化したサイズ + プロンプトが 16MiB (`INLINE_REQUEST_BUDGET_BYTES`) 以内 | `inline` | `inlineData` で 1 回の `generateContent` |
| 超える | `files_api` | Files API に upload → 状態が ACTIVE になるまでポーリング → `generateContent` → upload したファイルを削除 (失敗しても 48 時間で自動削除) |

- Route Handler は `export const runtime = 'nodejs'`、`export const maxDuration = 300`。**Vercel Hobby の上限が 300 秒**なので、Files API の ACTIVE 待ちを含めて 300 秒以内に収まらない処理は 504 になる。長い動画は音声に変換してから送る (README の推奨設定)。
- ブラウザ側は `AbortController` で fetch を切れるが、**サーバ側の処理は継続し得る** (中止しても Gemini の課金・上限カウントは消費されることがある)。

## 9. 観測ログ

成功時、サーバは次の JSON を **1 行** で `console.log` する。Vercel → Project → Logs (runtime logs) で検索できる。サーバ側で初めて取れる計器なので、コスト/レイテンシの実測はここから始める。

```json
{"usedModel":"gemini-3.8-flash","transport":"inline","usage":{"promptTokenCount":12345,"candidatesTokenCount":2345,"thoughtsTokenCount":512,"totalTokenCount":15202},"elapsedMs":18420}
```

失敗時は `createLogger('api/generate')` 系のログにエラーコードと Gemini の生メッセージを残す (利用者には返さない)。

## 10. 環境変数 (サーバ専用)

| 変数 | 必須 | 説明 |
|---|---|---|
| `GEMINI_API_KEY` | 必須 | Gemini API キー。無ければ全リクエストが 503 `not_configured` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | 本番では必須 | サービスアカウント JSON を **そのまま 1 行** か **base64**。この鍵で署名した JWT を Google のアクセストークンに交換し、Firestore / Storage の REST を呼ぶ (`src/server/google/accessToken.ts`)。無ければ下の個別の変数 → Application Default Credentials のファイル (`GOOGLE_APPLICATION_CREDENTIALS` か gcloud の既定の場所。ローカル開発用) の順にフォールバック |
| `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` | 任意 | 上の JSON の代わりに、`client_email` と `private_key` を 2 つの変数に分けて置く形 (`private_key` の改行は `\n` の文字のままでよい)。`FIREBASE_SERVICE_ACCOUNT_JSON` が在ればそちらを優先 |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | 必須 | サーバが使う Firebase の projectId (ブラウザと共用)。ID トークンの `aud` / `iss` の照合にも使う |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | 必須 | サーバが読む Storage バケット (ブラウザと共用) |
| `FIRESTORE_EMULATOR_HOST` / `FIREBASE_AUTH_EMULATOR_HOST` / `FIREBASE_STORAGE_EMULATOR_HOST` | ローカルのみ | 設定されていればサーバはエミュレータを向く (Firestore / Storage は `Bearer owner`、Auth はエミュレータの署名なしトークンを受ける)。**Vercel には設定しない**。本番のデプロイ (`VERCEL_ENV=production`) では、`FIREBASE_AUTH_EMULATOR_HOST` が在っても署名なしトークンは必ず拒否する |

一覧と例は `.env.example`。Vercel への設定手順・キーのローテーションは `docs/ops-runbook.md` §5。

## 11. ローカルでの動かし方 (エミュレータ)

```bash
# 別ターミナルで
firebase emulators:start --only auth,firestore,storage --project <NEXT_PUBLIC_FIREBASE_PROJECT_ID>

# .env.local に (.env.example のコメントを参照)
#   GEMINI_API_KEY=<開発用キー>
#   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
#   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
#   FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199
npm run dev

# 疎通 (GUEST・ファイルは事前にエミュレータの Storage に置く)
curl -s -X POST http://localhost:3000/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"storagePath":"audio/GUEST/x.mp3","fileName":"x.mp3","mimeType":"audio/mpeg","prompt":{"name":"t","content":"要約して","model":"default","thinkingLevel":"default"}}'
```

Gemini 自体はエミュレートできないので、`GEMINI_API_KEY` には開発用の (本番と別の) キーを使う。
