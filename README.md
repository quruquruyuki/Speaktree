# マインドマップボイス

思いついたことを声で話すと、AIが中心のテーマ・大枝・小枝に分けたマインドマップにしてくれるWebアプリ（MindNodeの自作版）。iPhoneはホーム画面に追加して使う。

- 画面: GitHub Pages（index.html 1枚）。ログインはSupabaseのメール＋パスワード（ALLOWED_EMAIL のアカウントだけ）
- サーバー: Supabase Edge Function `mindmap-voice`（quruquruyuki's Project）
- 表: `mv_maps`（1マップ1行。tree は `{id, text, children:[...], collapsed?}` の入れ子、transcript は話した内容の記録）。RLS有効・ポリシーなし＝関数（service role）からだけ読み書き
- 使うシークレット: ALLOWED_EMAIL / ANTHROPIC_API_KEY / OPENAI_API_KEY（ほかのアプリと共通）。GEMINI_API_KEY があれば文字起こしの予備
- モデル: app_settings（app = mindmap）の `model`（整理、初期値 claude-sonnet-5-6）と `transcribe_model`（なければ議事録アプリ minutes の設定、初期値 gpt-4o-transcribe）

## できること
- 🎤 話す → 文字になる（直せる・続けて話せる・文章の貼り付けでも可）→「マップにする」
- 開いているマップで「続けて話す」→ AIが合う枝の下に足す（今ある枝は消さない。足した枝は黄色）
- 枝をタップで選ぶ → 子の枝／横の枝を足す・直す（ダブルタップでも）・上へ／下へ・移す・たたむ・消す。選んだ枝を引っぱって別の枝に重ねても移せる。↶で元に戻す
- 指で動かす・2本指で拡大、⤢で全体
- 表示は「マップ」と「箇条書き」。並べ方は両側／右だけ
- 書き出し: 画像（PNG）、箇条書きのコピー・共有、Markdown、OPML（MindNodeなどで開ける）
- 自動で保存。一覧から開き直せる

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
