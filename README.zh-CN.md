# ![Sabaki：面向更文明时代的优雅围棋（Go/Baduk/Weiqi）棋盘与 SGF 编辑器](./banner.png)

[English](README.md) · **简体中文**

> ## ⚠️ 个人分支 —— 学习项目，并非 Sabaki
>
> 本仓库是 [SabakiHQ/Sabaki](https://github.com/SabakiHQ/Sabaki) 的**分支（fork）**，
> 仅用于**自学**。它是用来试验代码的工作台，**不是维护中的发行版**。
>
> - **此处的改动并不稳定。** 提交可能被重写，功能可能失效或被移除，且未经任何人审核。
> - **任何认真用途 —— 对弈、复盘、注释棋谱 —— 请使用原项目 Sabaki：**
>   <https://github.com/SabakiHQ/Sabaki>。
> - **许可证遵循原项目：** MIT，见 [LICENSE.md](LICENSE.md)。
>   版权仍归 Yichuan Shen 与 Sabaki 贡献者所有；本分支不主张任何新的权利。
>
> ### 本分支新增的功能
>
> 注释工具、AI 对 AI 对局模式，以及若干易用性修正：
>
> - **彩色线与箭头** —— 选用「线」或「箭头」工具时提供六色调色板，颜色以可选的第三个
>   SGF 字段保存（`AR[dd:pq:red]`）。
> - **遮罩工具（SGF `DD`）** —— 拖出矩形把该区域变暗。使用标准的可继承 `DD` 属性，
>   颜色存放在私有的 `SBKDD` 伴生属性中，因此其他软件仍会遮罩正确区域。
> - **逐个删除** —— 右键删除鼠标所指的那条线段，或最上层（最新）的遮罩矩形。
> - **对话框记住文件夹** —— 「打开」与「另存为」会从上次所在的目录开始，
>   而不是回到系统默认位置。
> - **计分方式依棋谱规则而定** —— 带有 `RU[Chinese]` 的棋谱以「数子（Area）」开局，
>   `RU[Japanese]` 则以「数目（Territory）」开局。可在「对局 → 计分方式」
>   （`Ctrl+Alt+A` / `Ctrl+Alt+T`）或计分面板中覆盖；没有可用 `RU` 的棋谱沿用上次的选择。
> - **AI 对 AI 对局模式** —— 专用的设置与控制面板，在普通棋盘上让两个 GTP 引擎对弈
>   （选择引擎、棋盘大小、贴目、规则、双方用时/访问量，支持暂停/继续/停止、自动数子与
>   标准 SGF 元数据）。
> - **U 盘便携版** —— `web-portable/` 文件夹把设置与缓存保存在 exe 旁边
>   （`portable.marker`），可用 `npm run dist:web-portable` 重新生成。
>
> 其余部分均为上游 Sabaki，意图上未作改动。

**本分支发行版：** [Windows 安装包与便携压缩包](https://github.com/lots/my-Sabaki/releases) · [更新日志](CHANGELOG.md)

[![下载最新发行版](https://img.shields.io/github/downloads/SabakiHQ/Sabaki/latest/total?label=download)](https://github.com/SabakiHQ/Sabaki/releases)
[![CI](https://github.com/SabakiHQ/Sabaki/workflows/CI/badge.svg?branch=master&event=push)](https://github.com/SabakiHQ/Sabaki/actions)
[![赞助](https://img.shields.io/badge/donate-paypal-blue.svg)](https://www.paypal.me/yishn/5)

## 颜色与遮罩

![my-Sabaki 中的彩色线与箭头，以及遮罩区域](./img/markup-demo.png)

此图由 [`sgf/ff4_ex_new.sgf`](sgf/ff4_ex_new.sgf) 渲染而来 —— 也就是把 SGF FF[4]
一致性示例文件用 my-Sabaki 保存回来的结果 —— 因此它展示的正是程序实际写入磁盘的内容：

- **彩色线与箭头。** 图中的蓝色与红色标记就是普通的 `LN`／`AR` 值，只是在末尾附加了
  可选的颜色字段：`AR[ok:gq:red]`、`LN[ec:ak:blue]`。去掉这个后缀，文件又回到纯
  FF[4]，其他软件仍会照常绘制这些标记。
- **遮罩区域。** 矩形来自标准的可继承 `DD` 属性
  （`DD[kq:os][dq:hs][ad:cj][qd:sj]`）。颜色并没有塞进 `DD`，而是放在私有的 `SBKDD`
  伴生属性中（`SBKDD[blue:ad:cj][red:qd:sj]`）。因此只认识 `DD` 的软件依然会遮罩正确
  区域 —— 只是用它自己的颜色。底部两个矩形没有 `SBKDD` 条目，使用主题默认的遮罩色。
- **共存。** 未着色的线与箭头本来就在示例文件中；同一节点内，彩色与未着色标记可以自由
  混用。

## AI 对 AI 对局

my-Sabaki 提供专门的 AI 对 AI 模式，复用现有棋盘与 GTP 引擎层；不需要 MultiGo，
也不是独立应用。

打开 **引擎 → AI 对 AI 对局…**（`F5`），或点击「引擎」侧栏（`Ctrl+Shift+B` 显示）
里的闪电按钮。在面板中：

- 从 *偏好设置 → 引擎* 已配置的引擎里选择**黑方**与**白方**（同一引擎选两次即由
  一个进程同时执黑执白）；
- 选择 **9×9 / 13×13 / 19×19**、**贴目**与**规则**（Chinese / Japanese / AGA /
  New Zealand）；
- 可分别设置双方的**每步用时**（`time_settings 0 N 1`，不支持时尝试
  `time_per_move`；留空用引擎默认）与 KataGo 的**访问次数上限**
  （`kata-set-param maxVisits N`）。引擎不支持时会保留默认值，并在面板中提示；
- 设置单步**看门狗**超时（覆盖 prepare → sync → genmove），然后点击**开始对局**。
  会新建一局棋谱并写入标准 SGF 元数据 `SZ`、`KM`、`RU`、`PB`、`PW`、`GC`、`EV`、
  `GN`、`DT`。

对局进行期间棋盘处于锁定状态：落子、编辑、翻页、撤销/重做与打开文件都会被拒绝。
**暂停**会中断引擎并丢弃迟到的应答；**继续**会重新同步并再次向轮到的一方要棋；
**停止**结束对局且不记录结果；**新对局**回到设置表单。底部状态栏也会显示实时状态与
暂停/继续、停止、设置按钮。

结束方式：双方连续虚着（pass）后，程序向引擎查询 `final_score`（优先采用接受所选
规则的引擎），若没有可用的分数，则退回内置的蒙特卡洛死子估计 + 数子/数目计分，并在
注释里标明这是估算。`resign` 写入 `RE[W+Resign]`（或 `B+Resign`）。超时、崩溃或非法
着法会先同步并重试一次（若引擎无法结束正在进行的搜索则重启进程），仍失败则以
`+Time` / `+Forfeit` 判负。结果、规则、贴目与可读的对局摘要全部使用标准 FF[4] 属性
（`RE`、`RU`、`KM`、`PB`、`PW`、`GC`，并在最后一手节点写 `C` 注释），因此保存的
SGF 在 my-Sabaki 及其他 SGF 软件中都能正常打开。

旧的 `startEngineGame()` 接口（以及旧版侧栏按钮）现在走同一个控制器：从当前局面
继续，使用已经指派给黑白双方的引擎。

## 功能特性

- 落子位置轻微随机（fuzzy stone placement）
- 读写 SGF 棋谱与棋谱集，可打开 wBaduk NGF 与 Tygem GIB 文件
- 以
  [Markdown 子集](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/markdown.md)
  呈现格式化注释，并可标注棋盘位置与着法
- 通过
  [纹理与主题](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/theme-directory.md)
  个性化棋盘外观
- SGF 编辑工具，包含线与箭头的棋盘标记
- 复制与粘贴变化图
- 强大的撤销／重做
- 快速的对局树
- 形势判断与点目工具
- 按着法位置与注释文字查找
- 支持
  [GTP 引擎](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/engines.md)，
  并对支持的引擎提供
  [棋盘分析](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/engine-analysis-integration.md)
- 猜棋模式
- 自动播放棋谱

![截图](screenshot.png)

## 文档

更多信息请见
[文档](https://github.com/SabakiHQ/Sabaki/blob/master/docs/README.md)。欢迎为本项目
[贡献](https://github.com/SabakiHQ/Sabaki/blob/master/CONTRIBUTING.md)。

## 构建与测试

上游说明见
[构建与测试](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/building-tests.md)。
本分支常用命令：

```sh
npm run bundle               # `npm start` 使用的生产包
npm start                    # 从源码启动 my-Sabaki
npm test                     # mocha 单元测试（含 test/aiMatchTests.js）
npm run test:aimatch         # Playwright 端到端测试（确定性脚本引擎）
npm run test:aimatch:smoke   # 真实 9×9 冒烟：Fuego/Pachi（如有 GNU Go 也会探测）
```

真实冒烟会通过设置界面完整下一盘 9×9（验证虚着终局、分数与 SGF 保存/重开），然后
再开一局并在引擎思考时停止。它不需要 KataGo，且不属于 `npm test` 或默认端到端测试。
保存的 SGF 位于 `test-results/aimatch-smoke/`，可手动用 MultiGo 等其他软件打开检查。

## 许可证

本项目采用
[MIT 许可证](https://github.com/SabakiHQ/Sabaki/blob/master/LICENSE.md)。

本分支保持该许可证不变：以同样的 MIT 条款分发，[LICENSE.md](LICENSE.md) 中的原始版权
声明完全适用。使用本仓库并不授予超出原项目许可范围的任何 Sabaki 名称使用权。

## 捐赠者

感谢以下这些可爱的人：

- Eric Wainwright
- Michael Noll
- John Hager
- Azim Palmer
- Nicolas Puyaubreau
- Hans Christian Poerschke
- David Göbel
- Dominik Olszewski
- Brian Weaver
- Philippe Fanaro
- James Tudor
- Frank Orben
- Dekun Song
- Dimitri Rusin
- Andrew Thieman
- Adrian Petrescu
- Karlheinz Agsteiner
- Petr Růžička
- Sergio Villegas
- Jake Pivnik

## 相关项目

- [Shudan](https://github.com/SabakiHQ/Shudan) —— 高度可定制、底层的 Preact 棋盘组件。
- [boardmatcher](https://github.com/SabakiHQ/boardmatcher) —— 在棋盘布局中查找棋形，
  并为着法命名。
- [deadstones](https://github.com/SabakiHQ/deadstones) —— 用蒙特卡洛方法判断死子。
- [go-board](https://github.com/SabakiHQ/go-board) —— 围棋棋盘数据类型。
- [gtp](https://github.com/SabakiHQ/gtp) —— 处理 GTP 引擎的 Node.js 模块。
- [immutable-gametree](https://github.com/SabakiHQ/immutable-gametree) —— 不可变对局树
  数据类型。
- [influence](https://github.com/SabakiHQ/influence) —— 估算影响力分布的简单启发式方法。
- [sgf](https://github.com/SabakiHQ/sgf) —— 解析与生成 SGF 文件的库。
