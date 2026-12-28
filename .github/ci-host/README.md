# CI host-contract pin lockfiles

本目录中的 `package.json` 与 `package-lock.json` 必须成对提交。它们是
`.github/workflows/ci.yml` 中 `host-contract` job 的宿主安装锁：

- `0.3/`：DSH `0.3.0-rc.3`、cordis `4.2.1`、cordis 插件家族 `1.2.1`
- `0.4/`：DSH `0.4.0-alpha.1`、cordis `4.2.2-alpha.4`、cordis 插件家族 `1.2.2-alpha.4`

每个 leg：

- `package.json` 固定契约测试所需的 11 个根包精确版本（与 matrix 的 `host`、
  `cordis`、`cordisPlugins` 一一对应）。
- `package-lock.json` 是 npm lockfile v3，包含完整传递依赖、`https://registry.npmjs.org`
  的 tarball URL 和 sha512 integrity，不含本机路径、代理或认证 token。

workflow 把这两个文件复制到 `$RUNNER_TEMP/dsh-host` 后执行
`npm ci --prefix "$host_dir" --no-audit --no-fund --ignore-scripts`；`npm ci` 只按
lockfile 安装，因此传递依赖不会再随 registry 新版本漂移。不要在 CI 里改回
`npm install`。

## 升级 pin / 重新生成 lockfile

1. 同步修改 `.github/workflows/ci.yml` 的 `host-contract` matrix（`host`、`leg`、
   `cordis`、`cordisPlugins`）与对应 `.github/ci-host/<leg>/package.json` 的版本；
   两个 leg 保持相同的 11 个包名。`leg` 必须与 `host` 的 `major.minor` 一致。
2. 用官方源重新生成 lockfile（需要代理时设置 `HTTP_PROXY`/`HTTPS_PROXY` 或传
   `--proxy http://<host>:<port>`）：

   ```sh
   node scripts/update-ci-host-lockfiles.mjs
   # 只更新一个 leg：
   node scripts/update-ci-host-lockfiles.mjs --leg 0.4
   ```

3. 不要手改 `package-lock.json`。提交前离线验证与文档/配置闸：

   ```sh
   node --test test/ci-host-lockfile.test.js
   npm run verify:install
   ```

4. 把 workflow、leg 的 `package.json`、`package-lock.json` 一起提交；不要提交
   `node_modules` 或任何带 token/本机路径的文件。
