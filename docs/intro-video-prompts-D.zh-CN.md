# 方案 D 生成提示词包：《人在路上，台在干活》

> 依据 [intro-video-creative-D.zh-CN.md](intro-video-creative-D.zh-CN.md)（2026-12-17 修正稿）编写，供 Flova 连接恢复后直接提交。
> 生成语言：视觉提示词用英文（模型稳定），旁白/字幕文案固定为中文原文，不得改写。
> 本片全程无真实截屏：所有"手机里的工作台"一律为动画化道具（手绘卡片、发光气泡、图标流），提示词中禁止出现 screenshot / real UI capture 字样。

## 0. 提交计划（连接后按此推进）

1. **项目制**承载全片（8 分镜需统一女主形象与色调）；先只提交 A0 角色参考图，用户锁脸后再铺开。
2. 阶段二：S2（npx 闪回）、S3（掌心工作台）、S4（海边语音）三张关键静帧，确认美术方向。
3. 阶段三：逐镜生成视频片段（16:9），同步产出 S3+S4 的 9:16 竖版剪辑段落（15–30s 短视频素材）。
4. 阶段四：落版 E1 + 彩蛋 E2，声音设计（done-chime、蝉鸣）作为约束交 Flova Agent 统筹。
5. 烧录字幕/字幕文件 Flova 不直接交付，旁白文案与时间点仅作为创作约束传给项目，交付时另行说明。

## 1. 全局风格圣经（每个提示词前置）

```
STYLE: Makoto Shinkai summer-travel 2D anime. Hand-painted scenery, backlit
cumulus clouds, lens flare, sea-surface reflections, cicada-summer light.
Soft cel shading, warm teal-and-gold palette, shallow depth of field,
gentle film grain. Mobile-first framing, portrait-friendly composition.
NO real UI screenshots — phone screens show stylized animated props:
simplified hand-drawn cards, glowing bubbles, floating icon streams.
```

三色图例彩蛋（贯穿全片）：背包挂件与标题字幕使用 ⚪🔵🟢 三个圆点（灰/蓝/绿），自研功能标绿。

## 2. 角色设定（A0，先出、锁脸用）

- 名字：女主（独立开发者，放假中）
- 外形：20 多岁东亚女性，齐肩黑发空气感刘海，素颜感；**现代机能休闲装**（勿用复古/古早造型，用户已否决背带裤+胶片机的怀旧感）：米色机能短袖 T + 浅卡其衬衫外搭、深灰速干短裤、白色老爹鞋+中筒袜、藏青轻量日用背包（挂 ⚪🔵🟢 三色挂件），手持最新款智能手机，便携微单相机配现代织带背带。
- 表演基调：全程松弛，只有三件事——遇到问题、说一句话、继续玩。表情戏走动漫式竖瞳高光。
- 已定稿参考图：`vibe_images/A0-protagonist-reference-sheet-v2_1797498444015_612adb5c.png`（v2 为锁脸基准，v1 复古版作废）。

A0 提示词（v2，现代版）：

```
Character reference sheet, single consistent protagonist: East Asian woman
in her mid-20s, indie developer on vacation, MODERN casual tech-wear look
(not vintage, no retro clothing). Shoulder-length black hair with soft airy
bangs, natural no-makeup face. Outfit: oversized cream technical T-shirt
tucked into slate-grey quick-dry shorts, lightweight open overshirt, white
sneakers with crew socks, modern minimalist navy daypack with three small
round charms (grey, blue, green), latest-generation smartphone in hand,
compact mirrorless camera on a modern webbing strap. Front view / side view
/ expression set (calm, curious wide-eye anime highlight, quiet smile).
Makoto Shinkai summer-travel 2D anime style, hand-painted, teal-gold palette.
White background sheet for face-lock reference.
```

## 3. 分镜提示词（S1–S7 + 落版 E1/E2）

### S1 · 0:00–0:12 开场（无旁白）

画面：列车窗外海面反光；背包、相机、冰咖啡静物特写；字幕浮现「放假第一天。」

```
Slow dolly shot inside a coastal train, camera looking out the window:
sun-glitter on the sea racing past, backlit cumulus clouds. Foreground
still-life on the seat: modern navy daypack with three round charms
(grey/blue/green), compact mirrorless camera, iced coffee sweating in the
light. Title card space at lower
third, empty for Chinese subtitle "放假第一天。". No dialogue, ambient only.
```

音频：铁轨声、蝉鸣，无旁白。

### S2 · 0:12–0:25 出发前闪回

画面：暖色回忆调，终端里敲下 `npx @aiti-ai/pi-web`，浏览器弹出工作台（动画化）。旁白："出门前，一行命令把工作台留在家里。"

```
Warm flashback cut, home desk at dusk. Close-up on a terminal window drawn
as a stylized anime prop: one glowing command line, text "npx @aiti-ai/pi-web"
typed with a soft keystroke shimmer. The browser opens as a paper-like panel
unfolding, revealing a cozy animated "workbench" of floating cards and a
small pulsing status dot. Vignette + slight bloom to read as memory.
```

道具约束：终端命令文本必须逐字符为 `npx @aiti-ai/pi-web`；工作台是手绘卡片流，不是真实截屏。

### S3 · 0:25–0:40 民宿檐下 · 掌心工作台

画面：她刷手机看到旧项目 bug 讨论帖／灵感突现，动漫式竖瞳高光特写；点开工作台图标，会话列表像抽屉在掌心摊开，一枚"运行中"徽标亮着。旁白："打开手机，工作台就在掌心。" 音效：轻"叮"。

```
Under the eaves of a seaside guesthouse, cicada-light. She scrolls her phone,
sees a discussion about an old project's bug (shown as a flutter of stylized
note cards), sudden realization — extreme close-up of her eye with an anime
vertical-pupil highlight. She taps a small glowing workbench icon; the session
list unfolds like a paper drawer fanning open across her palm, one tiny
"running" badge breathing with light. Soft chime accent.
```

道具约束：手机进入方式为**直接点开工作台图标**，无扫码、无配对环节（产品事实，勿加）。

### S4 · 0:40–0:58 核心镜头 · 海边语音指令

画面：堤坝上她对手机说话（不打字），语气像交代顺手的事。语音波形画成一条游动的鱼形光带钻回手机；消息队列卡片逐张浮出、排队。旁白："剩下交给它。" 彩蛋：完成时产品真实 done-chime。

```
On a seaside embankment at golden hour, she speaks into her phone casually,
like telling a friend to handle one small thing — voice, not typing. Her
speech renders as a fish-shaped ribbon of light that swims down and dives
into the phone screen; queue cards float up inside the screen like bubbles
falling into line. Sea wind, hair movement, wide lens flare.
```

台词（字幕级文案，抽象、不指定业务场景）："这个问题帮我看一下，修完把测试也跑了。"

### S5 · 0:58–1:18 游玩蒙太奇（情绪主体）

画面：登山、吃拉面、泡温泉、夜市四景；每景边缘一枚极小"运行中"光点伴随；包里手机屏幕朝下只透一角微光；温泉里听到"叮"，看一眼，笑，翻身继续泡。旁白只一句："你在看风景的时候，它在看代码。"

```
Montage of four summer scenes, each keeping her small glowing companion dot
at the frame edge: mountain trail with clouds below, ramen counter steam,
open-air hot spring with steam and fireflies, night market lanterns. In every
shot her bagged phone lies face-down leaking only a corner of light. Final
beat in the hot spring: a soft chime, one glance, a smile, she rolls over
and keeps soaking.
```

旁白约束：本段旁白仅此一句，其余留白给画面。

### S6 · 1:18–1:35 回家书桌 · 工作台全貌（唯一完整呈现，仍动画化）

画面：侧边栏会话一排对勾；git 提交像一列小火车进站；桑基图化作夜空流光水系；报表数字轻跳。她只做一件事：点了"部署"。旁白："出门前是一个想法，回来时是一排绿色的对勾。"

```
Night, back at the home desk — the only full view of the workbench, still
pure animated style: sidebar sessions marked by a row of green checkmarks;
git commits arrive as a tiny train pulling into a station; a sankey diagram
flows across the dark like a luminous river in the night sky; report numbers
gently hop. She does exactly one thing: taps "部署" (deploy). Warm screen
glow on a satisfied face.
```

### S7 · 1:35–1:48 拉远过场

画面：镜头从书桌升起穿窗，飞越海面与山脉，回到那台列车；工作台光点分布在地图上她到过的每一处。旁白："崩溃带不走任务，距离也不行。会话脱离进程活着，你在哪儿都行。"

```
Continuous pull-back: rising from the desk, through the window, over the
night sea and moonlit mountains, back to the same coastal train from the
opening — circular return. Tiny glowing workbench dots scatter across a
map of everywhere she traveled, all still quietly alive.
```

### E1 · 1:48–2:00 落版

画面：logo + 一行命令直接打在画面上：`npx @aiti-ai/pi-web`。口播："一行命令，跑起你自己的工作台。AITI——自托管 AI 开发工作台。"

```
End card on the same hand-painted summer sky: AITI logo centered, the single
command line "npx @aiti-ai/pi-web" typed onto the frame with the keystroke
shimmer from S2 (bookend rhyme), three charms ⚪🔵🟢 as a quiet footer mark.
```

CTA 约束：主 CTA 只能是 `npx @aiti-ai/pi-web`，不得出现 demo.aiti.pw（demo 站不承载真实工作）。

### E2 · 最后 2 秒彩蛋

画面：手机一角露出她在温泉边用工作台 TUI 面板玩了把井字棋（文档 tic-tac-toe 图例的动画化重绘）。

```
Post-credit corner beat: phone edge in the hot spring steam, its screen
showing a hand-drawn animated TUI-style tic-tac-toe board mid-game, a small
victory pulse of light. Playful wink, no explanation.
```

## 4. 旁白总表（全片 5 句，逐字使用）

| 镜 | 旁白 |
|---|---|
| S2 | 出门前，一行命令把工作台留在家里。 |
| S3 | 打开手机，工作台就在掌心。 |
| S4 | 剩下交给它。 |
| S5 | 你在看风景的时候，它在看代码。 |
| S6 | 出门前是一个想法，回来时是一排绿色的对勾。 |
| S7 | 崩溃带不走任务，距离也不行。会话脱离进程活着，你在哪儿都行。 |
| E1 | 一行命令，跑起你自己的工作台。AITI——自托管 AI 开发工作台。 |

（S7+E1 计为留白策略下的收束句；如需压到 5 句内，优先删 S3 旁白。）

## 5. 声音设计约束

- 环境声占一半说服力：蝉鸣、风、铁轨、温泉蒸汽、夜市人声。
- 两处"叮"必须使用产品真实 done-chime 录音（素材需用户上传，走 `creation_upload_ticket` 链路上传后作为参考音频传给 Flova）。
- S4 语音台词女声自然口语，不加旁白腔。

## 6. 规格

- 成片：16:9，120s，24fps 动漫质感。
- 竖版衍生：9:16，优先剪 S3+S4（0:25–0:58），天然成立为 15–30s 投放段落。
- 全片女主形象以 A0 参考图锁脸，所有分镜提交时附 A0 `file_ref`。
