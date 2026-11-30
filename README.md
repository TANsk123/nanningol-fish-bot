# 南宁Online · 自动钓鱼助手

一个油猴（Tampermonkey）脚本：在 [nanningol.com](https://nanningol.com/) 的邕江钓鱼玩法里，
读取游戏界面上的钓鱼相位，自动完成**抛竿 / 扬竿 / 收线 / 控竿**，带页内控制面板和收益统计。

## 安装

需要先装 [Tampermonkey](https://www.tampermonkey.net/)（篡改猴）。

然后点这个链接，篡改猴会弹出安装页：

```
https://cdn.jsdelivr.net/gh/TANsk123/nanningol-fish-bot@main/nanningol-fish-bot.user.js
```

> 国内访问 GitHub 的 `raw.githubusercontent.com` 经常超时，所以这里用 jsDelivr CDN。
> 如果 jsDelivr 也打不开，可以换这个镜像：
> `https://gh-proxy.com/https://raw.githubusercontent.com/TANsk123/nanningol-fish-bot/main/nanningol-fish-bot.user.js`

装好后打开游戏页，按 **F6** 调出面板。

## 使用

1. 走到江边钓点，按 `E` 入座
2. 面板「相位」显示 **待抛竿**
3. 点 **启动**
4. 收工点 **停止**，或直接走开（离开钓点 8 秒自动暂停）

面板 `F6` 收起 / 展开，`—` 只收内容，标题栏可以拖动、双击回左下角。

## 原理

游戏把钓鱼状态写在 DOM 上：

```html
<section id="fishing-ui">
  <div class="fish-live" data-phase="fight" data-load="safe">
    <span data-tension-label>63%</span>
    <div data-direction>鱼向右游 · 向左控竿 A</div>
  </div>
</section>
```

相位只会是 `ready → cast → wait → nibble → bite → fight → landed / lost`。
脚本做三件事：**读相位 → 派发键盘事件 → 等相位变化**，不自己构造网络请求。

抛竿、扬竿、收线走的都是游戏原本的按键路径（游戏监听 `window` capture，认 `event.code`，
且不校验 `isTrusted`），所以节奏带了随机抖动，避免刷成 429。

**结果是服务端结算的**，脚本只能按得快、按得准，改不了鱼种、重量和收益。

## 已知限制

- 站点的钓鱼玩法版本可能比脚本更新的版本高。如果「相位」一直读取不到，
  说明游戏改动了 DOM 结构，需要重新适配选择器。
- **验证码识别默认关闭**：游戏偶尔会弹「在场确认」五位数字验证码，
  这个功能需要自建本地 OCR 服务（Windows 自带 OCR + 一个本地 HTTP 服务），
  脚本里的 `ocrUrl` 默认为空，不配置就不会触发。
- **战报同步默认关闭**：`syncUrl` 默认为空。这个功能需要自建一个本地统计服务。
- 鱼护满了会自动整护出售，可在面板里关掉。

## 风险提示

- 这是**客户端自动化**，多数游戏的服务规则里算违规，**风险在你自己账号上**。
- 脚本不伪造坐标、不改服务端数据、不绕过付费内容，但**会自动按键**。
- 请自己衡量是否使用。作者不对因使用本脚本导致的任何账号处罚或损失负责。

## 许可

[MIT](LICENSE)
