# 网易云音乐 MCP

简体中文 · [English](README.en.md)

在编程助手里找一首歌的指定版本、查看今天的日推，或统计一张歌单里出现最多的歌手。这个非官方 MCP 服务运行在本机，也能把账号有权下载的曲目保存到指定目录，或转换已有的 NCM 文件。

## 一句话安装

准备好 Git 和 Node.js 22 或更高版本，在 Codex、Claude Code、Cursor、Gemini CLI 或 VS Code Copilot 的 Agent 模式中发送：

> 请按 https://github.com/itoyohane/netease-music-mcp/blob/main/INSTALL.md 在当前助手中安装 netease-music，保留已有配置，并调用 status 工具验证连接。

手动安装可运行以下命令，再按[客户端配置指南](INSTALL.md)注册服务。

```sh
git clone https://github.com/itoyohane/netease-music-mcp.git
cd netease-music-mcp
npm ci --ignore-scripts
npm run doctor
```

> [!TIP]
> 在助手里调用 `status` 并收到结果，即表示客户端已连接。即使 `logged_in` 为 false，也可以先试一句「搜索陈奕迅的《十年》，列出歌名和专辑」。

## 使用你的音乐账号

让助手「显示网易云音乐登录二维码」，用手机网易云音乐 App 扫码确认，再让助手检查登录结果。Windows 用户也可以让助手打开独立的 Edge 或 Chrome 窗口登录。

| 可以这样问 | 对应工具 |
| --- | --- |
| 按原顺序列出今天的日推，附上歌手名。 | `daily` |
| 预览一张梦幻流行和盯鞋混合歌单，等我看过曲目再创建私人歌单。 | `daily_mix_preview`, `daily_mix_publish` |
| 读完我的「通勤」歌单，哪五位歌手出现最多？ | `playlists`, `playlist` |
| 找到《黑白灰》专辑里的《十年》，下载到 `D:\Music` | `search`, `download` |
| 转换 `D:\Music\demo.ncm` → `D:\Music\Converted` | `convert_ncm` |

下载权限取决于账号和曲目。转换 NCM 时需将 [ncmdump](https://github.com/taurusxin/ncmdump/releases) 加入 PATH，或用 `NCMDUMP_PATH` 指向其可执行文件。输出沿用源音频的 MP3 或 FLAC 编码，原文件会保留。

下载文件以 `歌手 - 歌名` 命名。MP3 和 FLAC 会写入歌名、歌手、专辑及网易云提供的曲序，方便播放器识别。遇到同名文件时可另选目录。

下载接口报错、额度受限或未返回完整曲目地址时，`download` 默认按 [DownList](https://github.com/xxxkjing/DownList) 的思路尝试网易云桌面播放接口。回退沿用本机登录和请求音质，校验歌曲 ID、试听标记与原曲时长（允许 2 秒误差），随后检查文件大小、MD5 和实际格式。它不重置账号额度，也不保证每首歌可用。传入 `playback_fallback: false` 可关闭回退。返回的 `source` 为 `download` 或 `downlist_player`；回退结果附带 `primary_failure`，便于批量任务准确汇总失败。

## 生成自定义每日混合歌单

登录后调用 `daily_mix_preview`。使用本地日期，之后继续使用同一个 `profile_id` 可沿用这个混合配置的发布记录。

预览会先核实并排除网易云「我喜欢的音乐」中的全部曲目，也会排除在自建及收藏歌单中查到的曲目。普通歌单最多检查 5 页，每页 50 张，读取最多 40 张歌单的详情，合计最多检查 10,000 个曲目 ID。已核实的喜欢曲目没有数量上限。普通歌单的扫描范围有缺口时会在 `warnings` 中说明。无法核实完整的喜欢曲目列表时，工具会停止并返回错误。

```json
{
  "profile_id": "evenings",
  "date": "2026-12-02",
  "genres": [
    {"name": "Dream Pop", "aliases": ["梦幻流行"], "weight": 2},
    {"name": "Shoegaze", "aliases": ["盯鞋"], "weight": 1}
  ],
  "count": 20,
  "exploration_count": 2,
  "exclude_recent": true
}
```

`genres` 接受 1–20 个名称各异的子流派或主题。每个流派可提供最多三个 `aliases`（别名）、最多五个 `seed_song_ids`（用于查找相似歌曲的种子曲目 ID），以及已核实对应关系的 `style_tag_id`（网易云风格标签 ID）。`weight` 默认为 1。`count` 默认为 20，至少等于流派数，最多为 100。`exploration_count` 限制探索曲目的数量，默认为 0，最大为 `count`。启用 `exclude_recent` 后，预览会排除同一账号、同一混合配置在此前七天发布过的曲目。

要在 Liquid DnB 中排除某首歌，可以让助手把曲目 ID 记入这个流派的 `exclude_song_ids`，供之后预览时使用。每个流派最多排除 100 个曲目 ID。通过账号曲库过滤且有相应选曲依据时，这首歌仍可出现在其他流派中。

预览会保存本地计划，并返回 `plan_id`、`profile_id`、`date`、`count`、`tracks`、`distribution`、`warnings` 和 `complete`。`tracks` 中包含曲目所属流派、理由和依据，例如匹配的主题歌单或指定的风格标签。`distribution` 显示各流派实际选中的曲目数。完整计划达到目标曲目数且涵盖每个流派。开始发布前，用相同参数再次预览会重新检查曲库。若选曲有变，请使用新的 `plan_id`。

确认完整计划后，将 `{"plan_id":"<预览返回的 plan_id>"}` 传给 `daily_mix_publish`，即可在同一账号中创建私人歌单。首次发布会重新检查曲库。若发现计划中的曲目已在曲库里，工具会要求重新预览。重试未完成的发布时，工具只检查待补入的曲目。如果其中有新收藏的歌，工具会暂停补歌并保留现有歌单。核实全部计划曲目均已加入后，工具保存包含 `plan_id`、`playlist_id`、`url` 和 `track_count` 的发布结果。之后用同一计划 ID 调用会返回已保存的结果。

可由外部调度器每天用新的本地日期调用工具。CLI 也接受相同的 JSON 参数，例如 `node src/cli.mjs daily_mix_publish '{"plan_id":"<预览返回的 plan_id>"}'`。

## 会话存储与开发

登录工具为 `login_qr`、`login_check` 和 `login_browser`。会话和二维码默认保存在 `~/.netease-music-plugin`，可用 `NETEASE_STATE_DIR` 指定其他私有目录。Windows 使用 DPAPI 加密会话，其他平台通过文件权限限制为仅当前用户可读写。调用 `logout` 可清除已保存的会话。

stdio 服务入口是 [src/server.mjs](src/server.mjs)。运行 `npm test` 可执行离线测试，包括 MCP 客户端发现工具的检查。分页统计、下载校验和文件处理的约定见[需求与验收条件](docs/requirements.md)。
