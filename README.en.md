# NetEase Cloud Music MCP

[简体中文](README.md) · English

Ask your coding assistant to find a particular recording, pull today's recommendations, or tell you which artists appear most in a playlist. This unofficial MCP server runs on your computer, so it can also save an authorized download or convert a local NCM file in the folder you choose.

## Install from chat

With Git and Node.js 22+ installed, paste this into Codex, Claude Code, Cursor, Gemini CLI or VS Code Copilot in agent mode:

> Follow https://github.com/itoyohane/netease-music-mcp/blob/main/INSTALL.md to install netease-music for my current assistant, preserve existing settings, and call its status tool to verify the connection.

For manual installation, run these commands and [register the server in your client](INSTALL.md).

```sh
git clone https://github.com/itoyohane/netease-music-mcp.git
cd netease-music-mcp
npm ci --ignore-scripts
npm run doctor
```

> [!TIP]
> A successful call to `status` from your assistant confirms the connection. If `logged_in` is false, try “Find Ten Years by Eason Chan and show me the album.” Search works before sign-in.

## Use your music account

Ask the assistant to show a login QR code. Scan it in the NetEase Cloud Music mobile app, confirm on your phone, then ask the assistant to check the result. On Windows you can also sign in through a separate Edge or Chrome window.

| Try asking | Tools |
| --- | --- |
| Show today's recommendations in order, with artist names. | `daily` |
| Preview a daily mix of dream pop and shoegaze, then let me review the tracks before creating a private playlist. | `daily_mix_preview`, `daily_mix_publish` |
| Read every page of my commute playlist. Which five artists appear most often? | `playlists`, `playlist` |
| Find the version of Ten Years on Black, White & Grey and download it to `D:\Music` | `search`, `download` |
| Convert `D:\Music\demo.ncm` → `D:\Music\Converted` | `convert_ncm` |

Downloads require permission for the selected track. For NCM conversion, install [ncmdump](https://github.com/taurusxin/ncmdump/releases) on PATH or set `NCMDUMP_PATH` to the executable. The output retains the original MP3 or FLAC encoding and the source file stays in place.

Downloads use `Artist - Title` filenames. MP3 and FLAC files include the title, artists, album and track number when supplied by NetEase. If the same name already exists, choose a different output folder.

If the download endpoint fails or does not provide a complete-track URL, `download` automatically tries the NetEase desktop player endpoint using the approach described by [DownList](https://github.com/xxxkjing/DownList). It reuses the local session and requested quality, rejects trials, checks the track ID and duration (within two seconds), then verifies file size, MD5 and actual format. This does not reset account quotas or guarantee availability. Set `playback_fallback: false` to disable it. Results expose `source` (`download` or `downlist_player`) and, when applicable, `primary_failure` for batch reporting.

## Build a custom daily mix

Call `daily_mix_preview` while signed in. Use your local date and keep the same `profile_id` on later days to reuse the mix's publication history.

The preview first verifies and excludes every track in your NetEase likes. It also excludes tracks found in your owned and saved playlists. The playlist scan checks up to five pages of 50 playlists, reads up to 40 playlist details, and examines up to 10,000 playlist track IDs in total, with no cap on verified likes. Coverage gaps in the playlist scan appear in `warnings`. If the tool cannot verify your full likes list, it stops and reports an error.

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

`genres` takes 1–20 distinct subgenre or topic names. For each one, you can add up to three `aliases`, up to five known `seed_song_ids` for similar-track lookup, and a `style_tag_id` if you have verified the corresponding NetEase style tag. The default `weight` is 1. `count` defaults to 20 and must be at least the number of genres and at most 100. `exploration_count` caps exploration tracks, defaults to 0, and must be at most `count`. With `exclude_recent` enabled, the preview omits tracks published for this account and profile during the preceding seven dates.

To leave a song out of Liquid DnB, ask your assistant to save its ID under that genre's `exclude_song_ids` for future previews. Each genre accepts up to 100 excluded IDs. The song remains eligible under other genres if it passes the account library filter and has matching evidence.

The preview saves a local plan and returns `plan_id`, `profile_id`, `date`, `count`, `tracks`, `distribution`, `warnings`, and `complete`. Each track lists its assigned genre, reason, and evidence, such as a matching playlist or an explicitly supplied style tag. `distribution` shows the selected track count per genre. A complete plan fills the requested count and includes every genre. Before publication starts, previewing again with the same inputs rechecks the library. If the tracks change, use the new `plan_id`.

Run `daily_mix_publish` with `{"plan_id":"<plan_id from preview>"}` to publish a complete plan as a private playlist in the same account. The first publish checks the library again. If it finds a planned track already in your library, it asks you to run a fresh preview. On retry, the tool rechecks only the missing tracks against your library. If you have since saved one of them, it pauses and preserves the partial playlist. After verifying that all planned IDs are present, the tool saves a receipt with `plan_id`, `playlist_id`, `url`, and `track_count`. Later calls with the same plan ID return the saved receipt.

A scheduler can call the tools for a new local date each day. Pass the same JSON immediately after either CLI command name, for example `node src/cli.mjs daily_mix_publish '{"plan_id":"<plan_id from preview>"}'`.

## Session storage and development

Login tools are `login_qr`, `login_check` and `login_browser`. The session and QR images live in `~/.netease-music-plugin`; set `NETEASE_STATE_DIR` to choose a different private directory. Windows encrypts the session using DPAPI. Other platforms use owner-only file permissions. Use `logout` to clear the saved session.

The stdio entry point is [src/server.mjs](src/server.mjs). Run `npm test` for offline tests, including MCP client discovery. See the [requirements and acceptance criteria (Chinese)](docs/requirements.md) for pagination, download checks and file handling.
