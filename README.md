# @auto-mas/auto-mas-plugin-adapter-bettergi

通过 BetterGI 运行原神一条龙任务。

> **仅支持 Windows。** 在其他系统上，添加和运行托管时都会报错。

## 在桌面分身中运行

桌面分身是 Windows 的子会话，仅支持 Windows。需要 BetterGI 0.63 以上，并以管理员身份运行 MASuzuran。

- 分身由 MASuzuran 的桌面分身插件打开和注销，不要同时打开 BetterGI 自带的分身。Windows 只允许有一个分身。
- 主桌面和分身共用同一份 BetterGI 配置。主桌面正在运行同一个 BetterGI 时，任务报错并提示先关闭它。反过来也一样。
- 主桌面和分身是两个 Windows 会话，插件按会话区分进程，任务只结束自己所在桌面的 BetterGI 和原神客户端。
- 由 MASuzuran 启动游戏时，自动追加无边框和 1920×1080 参数。游戏配置已填写窗口大小时使用填写的值。

## 开发

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `bettergi` 的官方开发工作区登记到 MASuzuran，即可在「插件管理 → 加载插件」中使用。

源码取自 [AUTO-MAS-Cordis-Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/bettergi)，本仓独立维护。
