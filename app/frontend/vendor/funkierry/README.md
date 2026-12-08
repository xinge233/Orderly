# Funkierry / The Masses' Travels

原作者：Funkierry。原仓库：https://github.com/Funkierry/the-masses-travels

源提交：7ea40aea1ff28f84c20d58eae5f30497b093517d。经作者同意用于归序学生非盈利项目，并允许公开发布归序的移植版本，须标注出处。此许可不声明上游采用通用开源许可证，也不涵盖其游戏素材、美术版权、音频及第三方依赖。

- 四份 TypeScript 文件保留上游原样。当前从原 homePlate 函数提取构造线、尺寸框、标注、中心印章线稿和圆盘的双笔手绘轮廓；上游底盘和装饰未挂载。
- 在仓库根执行 node app/frontend/vendor/funkierry/render.mjs（Node 24）可离线重建图纸 SVG。平移坐标并把原印章换成上游蓝图模式的蓝墨（#1d2c6a）；扫描带另使用基于原版纸色（#c6d0d2）调出的冷蓝纸色（#b4c5de），点阵沿用归序常态圆盘的 9 单位网格与点位置，扫描带内只改为空心描边，不改线条几何。
- 扫描线配色源自上游 main.ts、graphic.css、style.css。归序以固定圆心为基准实现最大 2、4、7 像素的视差；图纸与圆盘共用同一移动层，悬停区不动。扫描路径沿用上游缓动 cubic-bezier(.6,0,.3,1)；归序同步驱动纸色遮罩和扫描线，另为扫到的标注保留短暂的可读时间。每次鼠标进入只扫一遍；离开或在播放时移回均不会重置。常态、入场和悬停共用归序的同一个 FriksD 圆盘。
