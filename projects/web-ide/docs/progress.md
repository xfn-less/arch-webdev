# 进度与交接

按工作轮次追加。写明改动、理由、验证和待复核项；未上线不写成已部署。不要记录密码、密钥或敏感配置。

## 2026-12-13 · 首版最小闭环

- 已实现：登录、按需浏览目录、读写已有文本文件、多标签编辑、保存冲突保留草稿、单个真 PTY 终端。`-root` 限制文件 API，不限制 Shell 权限。终端由人手动操作，不做重连、回放或自动执行。
- 验证：Go 测试及 `go vet`、前端测试、独立 Helium 配置的浏览器联调通过；覆盖登录、浏览、保存、冲突、草稿、真实 Shell 输出、退出和窄屏辅助键。未部署；未在真机 iPhone Safari 验证软键盘和中文输入。

## 2026-12-13 · 确认通用定位，修复 Firefox 登录

- 原则已写入 `AGENTS.md` 和 `docs/design-v1.md`：现有方式能用就不新增功能。静态站点沿用 `static-site-ops/.command/`；Xray 管理机只读核对，实际工作区是 `/root/xray`，不是远端 `~/arch-work/xray-manager/`。本机 `~/arch-work/xray-manager/` 是单向备份。现有文件和脚本已经覆盖浏览、编辑、人工执行的需求；未执行业务脚本、修改远端或接入 IDE。不要把含密钥的备份整目录当共享工作区，也不要用 root 运行 IDE。
- 登录故障：旧二进制在独立 Firefox 配置复现「请求来源不受信任」。页面的 `Referrer-Policy: no-referrer` 与 `fetch` 的 `mode: 'same-origin'` 组合会令写请求发出 `Origin: null`。`web/src/api.js` 改用 `mode: 'cors'`，仍用相对 API 路径和 `credentials: 'same-origin'`；服务端严格 `Host` / `Origin` 校验、来源策略和 CSP 均未放宽。测试增加前端请求选项及服务端拒绝 `Origin: null` 的断言。
- 验证：`npm test --prefix web`、`make build`、`go test -race ./...`、`go vet ./...` 均通过。新二进制在 Firefox 验证登录、实际保存、终端连接、退出；Helium 桌面及窄屏联调再次通过。浏览器联调用临时工作区，不依赖线上服务。
- 待复核：可在任意测试目录从 `./bin/web-ide` 启动，按日志中的准确地址打开 Firefox，验证登录、保存和退出；`localhost` 不等于 `127.0.0.1`。本机原有进程未重启，不会自动用上新二进制；iPhone 真机与 HTTPS 部署尚未验证。

## 2026-12-13 · 应用 Sunbeam 与 Lucide

- 按 `all-wiki/sunbeam/README.md` 实现材质层级：登录卡片及按钮有浅浮雕，文件栏、标签、编辑器和终端仍是平面工作区。明暗跟随系统，Sunbeam 黄用于登录和可用的保存按钮；终端保留深色画布。常用控件使用本地 Lucide 图标，保留可访问名称；可复用规则记录在 `all-wiki/lucide.md`。不改文件 API、保存冲突处理或 PTY 行为。
- 验证：`npm test --prefix web`、`make build`、`go test -race ./...`、`go vet ./...` 通过。独立 Helium 用模拟 HTTP/WS 覆盖明暗桌面、390/320px 窄屏与强制颜色，检查登录、键盘焦点、浏览、编辑搜索（桌面）、冲突不丢草稿、终端界面及退出。本轮未重测真实 PTY 或 iPhone Safari。
- 已构建本地 `bin/web-ide`，没有重启现有进程或部署。

## 2026-12-13 · 本机改为 Wi-Fi 直连

- 加了显式 `-lan`：只接受具体的私有 IPv4 监听地址，须提供工作区外的私有口令文件，可用短口令；不与 `-origin` 混用。回环默认值、HTTPS 入口策略和 Host/Origin 校验不变。
- 原实例已重启，仍用 `static-site-ops/`、端口 `8080` 和真实 PTY，改绑当前 Wi-Fi IPv4 地址。只有一个实例，未改防火墙，未部署到远端；本轮未改 UI。由临时用户服务 `web-ide-lan.service` 托管，可用 `systemctl --user stop web-ide-lan.service` 关闭。
- `go test -race ./...`、`go vet ./...` 和构建通过。走局域网地址在本机 Helium 390px 视口验证登录、打开现有文件、真实 PTY 输出和退出；未验证手机真机连通性。

## 2026-12-13 · 文件树和单行工作栏

- 去掉品牌栏、编辑路径及状态栏、文件区标题和「工作区」面包屑。标签单行滚动，保存固定在右侧；同名文件在标签中附目录。保留原保存快捷键、版本冲突处理和各文件草稿。
- 文件区改成按需展开的目录树，每个展开目录独立读取；刷新只重取当前已展开的分支，不预扫。刷新和退出放文件区底部。右下角为有高光、短阴影和按压反馈的终端入口；手机切走后保留已打开的连接，点终端底部关闭按钮才结束这次会话。
- `npm test --prefix web`、`make build`、`go test -race ./...`、`go vet ./...` 通过。独立 Helium 用模拟 HTTP/WS 测 1200px 明亮桌面、320px 暗色窄屏、390px 强制颜色，覆盖按需目录请求、多标签横滚和固定保存、快捷键、冲突保留草稿、手机终端面板切换不新开连接。随后重启原 `web-ide-lan.service`，在原局域网地址用 390px Helium 验证新版文件树、单行保存和真实 PTY，切去文件再返回仍保留输出。未写真实工作区文件，未做手机真机验证。
