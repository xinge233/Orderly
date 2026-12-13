# 星盘素材许可

星盘、刻度和边饰来自 Masses’ Travels Codex Theme 1.0.1 的 MIT 授权原创图形。归序将图层导出为 WebP，并替换了其中的原作专名。

常态星盘的底图、印刷细节、刻度、铭文和光环分别从 FriksD 同一版本的原始矢量图导出，底盘着色与网点由主题 CSS 绘制。悬停图纸及视差所用的 Funkierry 源码另见下方「Funkierry 源码移植」。

[原项目](https://github.com/FriksD/masses-travels-codex-theme)

## 原始许可

MIT License

Copyright (c) 2026 Masses' Travels Codex Theme contributors
Portions copyright (c) 2026 Galaxy-2001 (Rhine Lab Codex Theme, MIT)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## Funkierry 源码移植

悬停的构造线、尺寸标注、扫描和鼠标视差自 [Funkierry / the-masses-travels](https://github.com/Funkierry/the-masses-travels) 移植，经作者同意并保留出处。当前仅挂载原版构造线，不挂载上游底盘。生成器与适配见 app/frontend/vendor/funkierry/README.md。未引入游戏素材、音频或 Three.js。


桌面星盘的三片拆合、黄金矩形与螺线、扫描、缓转、羽兽、印章及准星继承自上述 MIT 项目 [原版星盘](https://github.com/FriksD/masses-travels-codex-theme/blob/main/runtime/assets/sanctum-light.svg)（资源 Git blob 29371f7615a69422761ea8e5242630c3b3e5c663）。归序调整了命名、图层透明度和暂停方式；没有引入 Codex 启动器、注入器或第三方游戏素材。

扫描带和普通盘面共用一套轮廓：中央印章保留 Funkierry 的形状，外缘及其余装饰沿用 FriksD。两侧只切换颜色和笔触；Funkierry 的施工线及尺寸标注独立叠加。

首页视差沿用 Funkierry 的视口坐标映射、反向移动和缓动。归序用自己的盘面、刻度光环、飞鸟卡片构成三层，并单独设定位移幅度。

首页鼠标定位移植自 Funkierry 的《众生行记》离线交互参考中的 Reticle：原样沿用蓝点、四角框、坐标标尺和锁定／按压样式，以及指数追随系数；归序调整了作用范围、原生文本光标和边缘防裁切。该次交互移植未包含原站背景或其他功能。

首页鼠标定位线移植自同一 Funkierry 离线交互参考的 Node Field：保留原首页节点种子、近邻连线、末端圆、十字和跟随公式；仅调整挂载、坐标基准、明度与工作台交互范围，并去除原站叙事图注。

首页点击反馈直接移植同一离线参考的 ripple（原 b_ 函数及动画样式），保留环形扩散、十字、字母和坐标及原时长；仅调整名称、挂载范围和动效开关。

首页圣堂背景来自同一 Funkierry 离线参考。原站以 WebGL 实时渲染圣堂和水面，没有独立的首页背景图片；归序只将原站首页的 #world 与 .world-veil 渲染为静态 1600×900 WebP（减淡雾层以保留左侧柱身、柱脚），不含原站星盘、界面或文字。主题以高透明度使用该静帧，不引入 Three.js、模型或音频。参考 HTML SHA-256：CA345BE12F2F03DE73994337B0303D2990D247F5746B36EE244BFDEE96D65201。

## Bodoni Moda

The unmodified Latin variable WOFF2 is distributed under the SIL Open Font License 1.1. See [license](assets/fonts/Bodoni-Moda-OFL.txt) and [source](assets/fonts/Bodoni-Moda.source.md).

## Orderly Archive Serif

The archival body font is a renamed WOFF2 derived from Adobe Source Han Serif CN Regular under the SIL Open Font License 1.1. See [license](assets/fonts/Source-Han-Serif-OFL.txt) and [source](assets/fonts/Source-Han-Serif.source.md).
