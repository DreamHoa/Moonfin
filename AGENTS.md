# BU8000 分支协作规则

这是 [Moonfin Smart TV](https://github.com/Moonfin-Client/Smart-TV) 的个人分支，目标是在三星 BU8000（Tizen 6.5，Chromium 85）上稳定直放 Emby 视频、可靠显示字幕。用简体中文沟通。代码约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 分支

| 分支 | 用途 |
| --- | --- |
| `main` | 官方镜像。不在这里提交，也不向它提 PR |
| `bu8000` | 主线，默认分支。只收本地开发和真机验收通过的改动 |
| `cloud/任务名` | 云端任务，一个任务一个分支 |

## 分工

- **云端**是 Claude：写代码、提 PR，合并后检查 `bu8000` 的代码。动手前先看最新的 `bu8000`，本地修过的不重复修。
- **本地**是 ChatGPT：在电视上实测，负责合并。怎么测、怎么修由本地决定。

## 云端任务

1. 从最新的 `bu8000` 建 `cloud/任务名`，只推送这个分支。不推送 `bu8000`、`main` 和 tag，不强制推送。
2. 一个分支只解决一个问题。无关的重构和格式调整另开任务。
3. 提交前运行 `npm ci` 和 `node scripts/checks.mjs`，并为修复补上能在旧代码上失败的检查。
4. 向 `bu8000` 提 PR，写明现象、原因、改动和已运行的检查，不规定本地怎么测。
5. 云端没有电视。模拟通过只能写“模拟通过，待真机验收”，不能写成已修复。云端量的速度只供参考，以电视上的为准。

## 真机验收与合并

合并由本地完成。先把最新的 `bu8000` 并入任务分支，再构建、安装和实测。通过后让 `bu8000` 快进到实测的那个提交，不用 squash 或 rebase，保证提交号与电视上的包对应。

`tv-日期` tag 只标记电视上实际装过并通过短测的提交，说明里写安装包摘要、测试范围和已知问题。不使用 `3.2.0` 这类纯数字 tag，它会触发官方的发布构建。

## 边界

- 应用身份保持 `MOONFIN_FLAVOR=test`，即 `MnfnSolid1.Moonfin`。
- 三星接口放在 `src/platform/tizen/`，AVPlay 会话、时钟和恢复逻辑集中在 `src/state/videoEngine.js`。
- 仓库是公开的。不提交安装包、证书、令牌、服务器地址、片名和设备日志。

现状和历史见 [docs/bu8000-upstream.md](docs/bu8000-upstream.md)、[docs/bu8000-playback-speed.md](docs/bu8000-playback-speed.md)。
