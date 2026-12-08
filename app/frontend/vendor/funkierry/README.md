# Funkierry / The Masses' Travels

原作者：Funkierry。原仓库：https://github.com/Funkierry/the-masses-travels

源提交：7ea40aea1ff28f84c20d58eae5f30497b093517d。经作者同意用于归序学生非盈利项目，并允许公开发布归序的移植版本，须标注出处。此许可不声明上游采用通用开源许可证，也不涵盖其游戏素材、美术版权、音频及第三方依赖。

- 四份 TypeScript 文件保留上游原样。在仓库根运行 node app/frontend/vendor/funkierry/render.mjs（Node 24），可离线重建原版 homePlate 的完整分层 SVG。仅把射线的基准填色移入样式表，以便悬停覆盖而无需 !important。
- 星盘使用上游的几何、配色、分层装配、旋转、视差与悬停扫描。不再挂载 FriksD 星盘或归序自行设计的扫描带。
- 归序仅将星盘居中挂在现有首页，将触发入口映射到「从这里开始」，保留宿主动效开关。未移植原网站导航、游戏素材、音频或 Three.js。
