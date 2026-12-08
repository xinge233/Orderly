# Funkierry / The Masses' Travels

原作者：Funkierry。原仓库：https://github.com/Funkierry/the-masses-travels

源提交：7ea40aea1ff28f84c20d58eae5f30497b093517d。经作者同意用于归序学生非盈利项目，并允许公开发布归序的移植版本，须标注出处。此许可不声明上游采用通用开源许可证，也不涵盖其游戏素材、美术版权、音频及第三方依赖。

- 四份 TypeScript 文件从上述提交原样下载。路径、构造线和分层由原 homePlate 函数生成。
- render.mjs 可用 Node 24 离线从本目录生成 app/frontend/src/chronicle-funkierry-plate.js；在仓库根运行。可选传入已下载的同一提交 src 目录，同时生成主题中的上游 CSS 片段。
- 悬停状态、260 ms 延迟退出、1.8 s 扫描、分层装配及位移系数来自上游 main.ts、graphic.css、style.css。归序只更改作用域、容器布局、命名冲突和入口，并在用户输入、切页或关闭动效时遵守归序现有的规则。移除上游 !important，将基础填色移入对应规则，保持视觉优先级。
