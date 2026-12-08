# Funkierry / The Masses' Travels

原作者：Funkierry。原仓库：https://github.com/Funkierry/the-masses-travels

源提交：7ea40aea1ff28f84c20d58eae5f30497b093517d。经作者同意用于归序学生非盈利项目，并允许公开发布归序的移植版本，须标注出处。此许可不声明上游采用通用开源许可证，也不涵盖其游戏素材、美术版权、音频及第三方依赖。

- 四份 TypeScript 文件保留上游原样。当前仅从原 homePlate 函数提取构造线、尺寸框和标注；上游底盘和装饰未挂载。
- 在仓库根执行 node app/frontend/vendor/funkierry/render.mjs（Node 24）可离线重建图纸 SVG。只平移坐标，不改线条几何。
- 悬停退出的 260 ms 延迟、扫描线配色和 FriksD 元素的视差系数源自上游 main.ts、graphic.css、style.css。扫描关键帧由归序改为单一时钟，同时驱动纸色遮罩、标注尾迹和扫描线。常态、入场和悬停共用归序的同一个 FriksD 圆盘。
