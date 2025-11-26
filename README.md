# MyNest プロトタイプ API

install.md の要件を満たすための最小限の Web/API 実装です。ローカル NAS 管理用の WebUI/バックエンド下地として動作します。

## セットアップと起動
- 依存関係: Node.js 18 以降を想定。
- インストール済みのため `npm install` は不要です。更新が必要な場合のみ実行してください。
- サーバー起動: `npm start`（デフォルト: http://localhost:3000）
- 初期管理者: `admin` / `ChangeMeNow!`（起動後すぐに `/auth/password` で変更してください）
- 状態保存先: `data/state.json`（初回起動時に自動初期化）、セキュリティログ: `data/security.log`

## 主なエンドポイント
- `POST /auth/login` / `POST /auth/logout`: セッション管理（IP 固定）
- `POST /auth/password`: パスワード変更（初期 admin は強制変更推奨を保持）
- `POST /auth/secret-question` / `POST /auth/recover`: 秘密の質問によるリカバリ
- `POST /auth/recovery-token` / `POST /auth/use-recovery-token`: 復旧 USB 相当のリカバリコード発行/使用
- `GET /users` / `POST /users`: ユーザー管理（admin のみ）、通知設定 `PATCH /users/:id/notifications`
- `GET /storage`: ストレージ利用状況、`POST /storage/rescan`・`/mount`・`/raid`・`/smart-check`・`/smart-settings`（admin）、`POST /storage/:id/capacity`（実容量/使用量を反映・admin）、`POST /storage/detect`（node-disk-info による自動検出・admin）
- `GET /shares`: 共有フォルダ参照（オーナー/管理者）、`POST /shares` 作成（admin）、`/lock` ロック、ファイル登録・バージョン復元・ゴミ箱復元・検索・使用率しきい値設定
- `GET /usage`: 使用率一覧（ストレージ）
- `GET /backups` / `POST /backups`: バックアップジョブ作成（オーナー/管理者）、`POST /backups/:id/run` 実行、`/rescan` 再スキャン
- `GET /notifications` / `POST /notifications/settings`: 通知取得とオン/オフ（強制/重要は常時配信）
- `GET /logs`: UI ログ（admin のみ）

## 実装上のポイント
- admin ユーザーのみユーザー管理・ストレージ管理・RAID/SMART/バックアップ再スキャンを実行可能。
- セッションは IP バインド、critical 通知は強制配信。使用率しきい値はユーザー（admin 設定）/共有フォルダ（オーナー設定）で独立管理。
- バックアップ実行はメタデータ上の完了/失敗を記録し、失敗時のみ admin+user に通知。成功時はサイレント。
- ゴミ箱、バージョン管理、フォルダロック、最近のファイル、検索をメタデータで提供（実ファイルは取り扱いません）。
- SMART チェック結果は `/storage/:id/smart-check` にて記録し、必要に応じてユーザーへ強制通知。頻度/通知有無は `/smart-settings` で更新。

## WebUI
- ブラウザで `http://localhost:3000/` を開くとSPAのWebUIを利用できます（`public/` 配信）。
- admin: ストレージ/共有/バックアップ/通知/ログ参照に加え、共有作成やロック、バックアップ実行が可能。
- user: 自身の共有を参照し、ファイル追加（メタデータ版）、ゴミ箱復元、バージョン復元、検索が可能。
- ストレージ容量の反映: 使用率カードの「容量を反映」（adminのみ）で認識容量/使用量を手入力して即反映可能。
- ストレージ自動検出: 「実容量を自動取得」（adminのみ）で `node-disk-info` 経由の検出結果を反映（最大/第2位の容量をデータ/バックアップに割当、システムは / または C: を優先）。
- 初回パスワード変更: ログイン時に `requiresPasswordChange` が true の場合、パスワード変更カードが表示され、更新後に非表示になります（adminが作成した新規ユーザーも対象）。
- ユーザー作成: adminパネルから新規ユーザー（role: user/admin）を作成し、共有のオーナーに割当可能。
- 主要ビュー: 使用率サマリー、共有フォルダ一覧+詳細（ロック/バージョン/ゴミ箱/検索）、バックアップジョブ一覧+実行、通知一覧、管理者用UIログと共有作成フォーム。

## 制限事項
- 実ファイル操作・実ストレージ/RAID 設定・実バックアップコピーは行いません（メタデータでの管理のみ）。
- バックアップ/SMART の自動スケジュール実行は未実装。スケジュール値の保存と手動実行のみ提供しています。
- テストスイート（Jest 等）はハングする既知問題のため**実行しないでください**。ロジック確認は API 経由の手動操作またはコード確認で行ってください。
