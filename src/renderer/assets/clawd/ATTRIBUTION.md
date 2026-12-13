# Clawd pixel animations

The GIFs in this folder are from **Clawd 400** by 风花叶 ([khiqwq/clawd-400](https://github.com/khiqwq/clawd-400), <https://khiqwq.github.io/clawd-400/>). They are licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

They were taken as prepared by [agent-island](https://github.com/Catabaka/agent-island) v0.2.0 (`src/assets/clawd/`), which made these changes:

- Each animation was cropped to its bounding box across all frames.
- Each was stored at native resolution: one file pixel per art pixel, downsampled 12× from the 480×480 originals by sampling block centres.
- Alpha was made binary, and each animation was given a single shared palette.

Frames and frame timing are otherwise unchanged. This project uses agent-island's 25 working clips, unmodified. The agent capsule plays one per agent state, chosen in 设置 → Agent → Clawd 动作 (defaults in bold):

| File | An agent is… | Upstream | Name |
|---|---|---|---|
| **`laptop.gif`** | working | `173_dev_laptop_front` | Laptop typing (front) / 笔记本打字 |
| `desk_typing.gif` | working | `018_desk_typing` | Typing at the desk / 书桌打字 |
| `coffee_code.gif` | working | `186_dev_coffee_to_code` | Coffee in, code out / 咖啡变代码 |
| `wrench.gif` | working | `191_dev_wrench_gear` | Tool use: wrench / 扳手拧齿轮 |
| `keyboard_smash.gif` | working | `187_dev_keyboard_smash` | Keyboard smash / 暴躁砸键盘 |
| `bug_hunt.gif` | working | `177_dev_bug_hunt` | Bug hunt / 放大镜找bug |
| **`desk_think.gif`** | thinking or writing its answer | `019_desk_think` | Thinking at the desk / 书桌前思考 |
| `rubber_duck.gif` | thinking or writing its answer | `184_dev_rubber_duck` | Rubber duck debugging / 小黄鸭调试 |
| `idea.gif` | thinking or writing its answer | `036_idea_bulb` | Idea! / 灵光一闪 |
| `thinking.gif` | thinking or writing its answer | `190_dev_thinking` | Thinking... / 思考中 |
| **`hourglass.gif`** | waiting for you | `189_dev_hourglass` | Hourglass wait / 沙漏等待 |
| `tapping.gif` | waiting for you | `093_emo_impatient` | Impatient tapping / 不耐烦 |
| `confused.gif` | waiting for you | `101_emo_confused` | Confused head tilt / 一脸问号 |
| `microwave.gif` | waiting for you | `133_life_microwave_wait` | Microwave countdown / 等微波炉 |
| `pretty_please.gif` | waiting for you | `087_emo_pretty_please` | Pretty please / 可怜巴巴 |
| **`happy_skip.gif`** | just finished | `055_emo_happy_skip` | Happy skip / 蹦蹦跳跳 |
| `victory.gif` | just finished | `056_emo_victory_dance` | Victory dance / 胜利之舞 |
| `thumbs_up.gif` | just finished | `062_emo_thumbs_up` | Thumbs up / 点个赞 |
| `ship_it.gif` | just finished | `196_dev_ship_it` | Ship it! / 打包发货 |
| `lgtm.gif` | just finished | `193_dev_lgtm` | LGTM stamp / 盖章通过 |
| **`dizzy.gif`** | stopped with an error | `100_emo_dizzy` | Dizzy / 晕头转向 |
| `this_is_fine.gif` | stopped with an error | `185_dev_this_is_fine` | This is fine / 服务器着火没事 |
| `facepalm.gif` | stopped with an error | `107_emo_facepalm` | Facepalm / 捂脸无语 |
| `sob.gif` | stopped with an error | `086_emo_sob_fountain` | Sobbing fountains / 嚎啕大哭 |
| `panic.gif` | stopped with an error | `098_emo_panic_circles` | Panic circles / 慌得团团转 |
