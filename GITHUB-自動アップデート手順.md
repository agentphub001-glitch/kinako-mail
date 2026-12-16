# GitHub自動アップデート手順

## 初回だけ
1. GitHubで公開リポジトリ `kinako-mail` を作る
2. このソース一式をリポジトリへpushする（package.json の publish.owner を自分のユーザー名に変更）
3. バージョンタグを付けてpushする（例: v0.10.0）
4. GitHub Actions（Windows）がインストーラーと latest.yml を作り、Releasesへ公開する
5. Releasesからインストーラー（きなこメール Setup x.y.z.exe）をダウンロードしてインストールする

## 以後の更新
1. package.json の version を上げる
2. タグ vX.Y.Z をpushする
3. アプリ起動時に自動で新版を確認し、画面の案内で更新できる

## データについて
アカウント・暗号化キャッシュ・電話帳は %APPDATA%\きなこメール に保存され、
アプリの更新や再インストールでは消えない。
