# 图标偏好：Lucide

项目需要通用操作图标、又没有既定图标库时，默认用 [Lucide](https://lucide.dev/icons/)。已有一致的图标系统就继续用，不为统一而重写，也不要给每个标签加图标。和 [Sunbeam 轻拟物指南](sunbeam/README.md) 搭配时，图标跟文字走 `currentColor`，不另加彩色底或阴影。

- **挑图标：** `FolderOpen` / `FileText` 表示目录和文件；`Terminal`、`Save`、`RefreshCw`、`X` 分别用于终端、保存、刷新、关闭。同一个动作在同一项目里固定一个图标；不熟悉的动作、关键操作和状态保留文字。
- **定尺寸：** 紧凑工具栏常用 `16–18 CSS px`，默认线宽 `2`；同组对齐、尺寸一致。图标的视觉大小不是点击区，手机触摸目标优先做到约 `44 × 44 CSS px`。
- **做好可访问性：** 图标加文字时图标是装饰，设 `aria-hidden="true"`；纯图标按钮给 `<button>` 本身写可访问名称（如 `aria-label="关闭文件"`）。不要拿颜色、图形或 tooltip 当唯一状态提示。
- **按需集成：** Preact 用 `lucide-preact`，React 用 `lucide-react`，不绑定前端框架时可直接选少量 SVG。静态具名导入，随项目本地构建，不动态加载全量图标、不依赖 CDN；少量 SVG 就够时不必另装整个包。
- **保留许可：** 分发打包图标或复制 SVG 时保留上游版权与许可通知；[Lucide LICENSE](https://github.com/lucide-icons/lucide/blob/main/LICENSE) 包括 Lucide 的 ISC 和部分来自 Feather 的 MIT 通知。

参考：[包列表](https://lucide.dev/packages) · [无障碍](https://lucide.dev/how-to/accessibility)
