# Funkierry / The Masses' Travels

原作者：Funkierry。原仓库：https://github.com/Funkierry/the-masses-travels

源提交：7ea40aea1ff28f84c20d58eae5f30497b093517d。经作者同意用于归序学生非盈利项目，并允许公开发布归序的移植版本，须标注出处。此许可不声明上游采用通用开源许可证，也不涵盖其游戏素材、美术版权、音频及第三方依赖。

- 四份 TypeScript 文件保留上游原样。当前仅从原 homePlate 函数提取构造线、尺寸框和标注；上游底盘和装饰未挂载。
- 在仓库根执行 node app/frontend/vendor/funkierry/render.mjs（Node 24）可离线重建图纸 SVG。只平移坐标，不改线条几何。
- 260 ms 悬停退出、1.8 s 扫描及 FriksD 元素的视差系数取自上游 main.ts、graphic.css、style.css；扫描关键帧保留，命名限定在主题内。常态、入场和悬停共用归序的同一个 FriksD 圆盘。
