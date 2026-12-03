import {createHash, randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DAILY_MIX_PLAN_ID_PATTERN} from './daily-mix-input.mjs';
import {readDailyMixLibrary} from './daily-mix-library.mjs';
import {selectDailyMix} from './daily-mix-selection.mjs';

const DAY = 24 * 60 * 60 * 1000;
const LOCK_OWNER = /^([1-9]\d*)\.(\d+|unknown)\.[a-f0-9-]+$/;
const hash = value => createHash('sha256').update(value).digest('hex');

function positiveId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function canonicalSpec(spec) {
  return JSON.stringify(spec, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

async function accountId(music) {
  const id = positiveId((await music.call('login_status')).data?.profile?.userId);
  if (!id) throw new Error('无法验证当前网易云音乐账号，请重新登录。');
  return id;
}

async function linuxProcess(pid) {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return {state: fields[0], start: fields[19]};
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return undefined;
  }
}

async function staleOwner(owner) {
  const match = LOCK_OWNER.exec(owner);
  if (!match) throw new Error('日常混合歌单状态锁格式异常。');
  const pid = Number(match[1]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    if (error.code !== 'EPERM') throw error;
  }
  const current = await linuxProcess(pid);
  return current?.state === 'Z' || (match[2] !== 'unknown' && current?.start !== undefined && match[2] !== current.start);
}

async function removeEmptyLock(lock) {
  try { await fs.rmdir(lock); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function reapLock(lock) {
  let owners;
  try { owners = await fs.readdir(lock); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  for (const owner of owners) {
    if (await staleOwner(owner)) await fs.rm(path.join(lock, owner), {force: true});
  }
  await removeEmptyLock(lock);
  return true;
}

async function underLock(lock, work) {
  const owner = `${process.pid}.${(await linuxProcess(process.pid))?.start ?? 'unknown'}.${randomUUID()}`;
  const staging = await fs.mkdtemp(`${lock}-`);
  let held = false;
  let missingLock = false;
  try {
    // Publish a nonempty directory in one operation. Reapers can remove only the
    // old owner's unique marker and an empty directory, even after losing a race.
    await fs.writeFile(path.join(staging, owner), '', {mode: 0o600, flag: 'wx'});
    while (!held) {
      try {
        await fs.rename(staging, lock);
        held = true;
      } catch (error) {
        const denied = ['EPERM', 'EACCES'].includes(error.code);
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) && !(process.platform === 'win32' && denied)) throw error;
        const found = await reapLock(lock);
        if (denied && !found && missingLock) throw error;
        missingLock = !found;
        await delay(50);
      }
    }
    return await work();
  } finally {
    if (held) {
      await fs.rm(path.join(lock, owner), {force: true});
      await removeEmptyLock(lock);
    } else {
      await fs.rm(staging, {recursive: true, force: true});
    }
  }
}

async function readPlans(file) {
  try {
    const plans = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!plans || typeof plans !== 'object' || Array.isArray(plans)) throw new Error('日常混合计划缓存格式异常。');
    return plans;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function writePlans(file, plans) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(plans));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
    if (process.platform !== 'win32') {
      const directory = await fs.open(path.dirname(file), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally {
    await fs.rm(temp, {force: true});
  }
}

async function withPlans(music, stateDir, work) {
  const account = await accountId(music);
  const directory = path.join(stateDir, 'daily-mix');
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  const prefix = path.join(directory, hash(String(account)));
  const file = `${prefix}.json`;
  return underLock(`${prefix}.lock`, async () => {
    const plans = await readPlans(file);
    return work(account, plans, () => writePlans(file, plans));
  });
}

function recentTracks(plans, spec) {
  const date = Date.parse(spec.date);
  const ids = new Set();
  for (const {preview, publication} of Object.values(plans)) {
    const age = date - Date.parse(preview.date);
    if (publication?.complete && preview.profile_id === spec.profile_id && age > 0 && age <= 7 * DAY) {
      for (const track of preview.tracks) ids.add(positiveId(track.id));
    }
  }
  return ids;
}

export function previewDailyMix(music, spec, stateDir) {
  return withPlans(music, stateDir, async (account, plans, save) => {
    const key = hash(JSON.stringify([spec.profile_id, spec.date]));
    const existing = plans[key];
    const specJson = canonicalSpec(spec);
    if (existing && existing.spec !== specJson) {
      throw new Error('同一账号、配置档案和日期已有不同参数的日常混合计划。');
    }
    if (existing?.publication) return existing.preview;

    const library = await readDailyMixLibrary(music, account);
    const previousIds = existing?.preview.tracks.map(track => positiveId(track.id));
    if (existing?.preview.complete && existing.library_checked === true &&
      !previousIds.some(id => library.ids.has(id)) &&
      JSON.stringify(existing.library_warnings) === JSON.stringify(library.warnings)) {
      return existing.preview;
    }

    const seed = hash(JSON.stringify(['daily-mix', account, spec.profile_id, spec.date]));
    const selected = await selectDailyMix(music, spec, {seed, recentIds: recentTracks(plans, spec), accountId: account, library});
    const unchanged = previousIds?.length === selected.tracks.length &&
      selected.tracks.every((track, index) => positiveId(track.id) === previousIds[index]);
    // Use the JSON shape for both the first response and replays from disk.
    const preview = JSON.parse(JSON.stringify({
      plan_id: unchanged ? existing.preview.plan_id : randomBytes(32).toString('hex'),
      profile_id: spec.profile_id,
      date: spec.date,
      count: spec.count,
      tracks: selected.tracks,
      distribution: selected.distribution,
      warnings: selected.warnings,
      complete: selected.complete,
    }));
    plans[key] = {spec: specJson, preview, library_checked: true, library_warnings: library.warnings};
    await save();
    return preview;
  });
}

function ownerOf(playlist) {
  const creator = positiveId(playlist?.creator?.userId);
  const user = positiveId(playlist?.userId);
  return creator && user && creator !== user ? undefined : creator ?? user;
}

async function recoverPlaylist(music, account, name) {
  const candidates = new Set();
  const seen = new Set();
  const limit = 50;
  let offset = 0;
  for (;;) {
    const page = await music.call('user_playlist', {uid: account, offset, limit});
    if (!Array.isArray(page.playlist)) throw new Error('网易云未返回可验证的歌单列表。');
    let advanced = false;
    for (const playlist of page.playlist) {
      const id = positiveId(playlist?.id);
      if (!id) throw new Error('网易云歌单列表含无效 ID。');
      if (!seen.has(id)) advanced = true;
      seen.add(id);
      if (ownerOf(playlist) === account && playlist.name === name) candidates.add(id);
    }
    if (!page.more) break;
    if (!advanced) throw new Error('无法完整检查网易云歌单列表，请重试发布。');
    offset += page.playlist.length;
  }
  if (candidates.size !== 1) {
    throw new Error(`创建结果待确认：找到 ${candidates.size} 个由当前账号拥有且匹配计划标记的歌单，请确认后重试发布。`);
  }
  return [...candidates][0];
}

async function createPlaylist(music, name) {
  try {
    const created = await music.call('playlist_create', {name, privacy: 10});
    const playlistId = positiveId(created.playlist?.id);
    const id = positiveId(created.id);
    const receiptName = created.playlist?.name;
    if ((!playlistId && !id) || (playlistId && id && playlistId !== id) ||
      (created.playlist?.id != null && !playlistId) || (created.id != null && !id) ||
      (receiptName != null && receiptName !== name)) throw new Error();
    return {id: playlistId ?? id, markerInReceipt: receiptName === name};
  } catch {
    throw new Error('创建歌单结果待确认，请使用同一计划 ID 重试发布以查找对应歌单。');
  }
}

async function verifiedPlaylist(music, account, {id, recovered, expectedName, markerInReceipt = false}) {
  const {playlist} = await music.call('playlist_detail', {id});
  if (positiveId(playlist?.id) !== id || ownerOf(playlist) !== account) {
    throw new Error('无法验证目标歌单 ID 和所有者。');
  }
  if (expectedName && playlist.name !== expectedName && (playlist.name != null || !markerInReceipt)) {
    throw new Error('无法验证目标歌单的计划标记，请使用同一计划 ID 重试发布。');
  }
  if ((recovered || playlist.privacy != null) && Number(playlist.privacy) !== 10) {
    throw new Error('无法验证目标歌单的私密状态。');
  }
  return playlist;
}

async function playlistTracks(music, account, target) {
  const playlist = await verifiedPlaylist(music, account, target);
  if (!Array.isArray(playlist.trackIds) || Number(playlist.trackCount) > playlist.trackIds.length) {
    throw new Error('无法读取目标歌单的完整曲目 ID。');
  }
  const ids = playlist.trackIds.map(track => positiveId(track?.id));
  if (ids.includes(undefined)) throw new Error('目标歌单含无效曲目 ID。');
  return new Set(ids);
}

function plannedTracks(preview) {
  if (preview.complete !== true) throw new Error('计划曲目不足，请重新预览以获得完整计划。');
  if (!Array.isArray(preview.tracks)) throw new Error('计划曲目缓存格式异常。');
  const ids = preview.tracks.map(track => positiveId(track?.id));
  if (ids.length !== preview.count || new Set(ids).size !== ids.length || ids.includes(undefined)) {
    throw new Error('计划曲目 ID 无效，请检查本地状态。');
  }
  return ids;
}

export async function publishDailyMix(music, {plan_id: planId}, stateDir) {
  if (typeof planId !== 'string' || !DAILY_MIX_PLAN_ID_PATTERN.test(planId)) throw new Error('无效的日常混合计划 ID。');
  return withPlans(music, stateDir, async (account, plans, save) => {
    const plan = Object.values(plans).find(entry => entry?.preview?.plan_id === planId);
    if (!plan) throw new Error('当前账号下找不到此日常混合计划。');
    const ids = plannedTracks(plan.preview);
    const title = `Daily Mix ${plan.preview.date}`;
    const name = `${title} [${planId.slice(0, 16)}]`;
    const publication = plan.publication;
    let id = positiveId(publication?.id);
    if (publication !== undefined && (publication?.name !== name ||
      (publication.id !== undefined && !id) || (publication.complete === true && !id))) {
      throw new Error('日常混合发布缓存格式异常。');
    }
    let present;
    if (!id) {
      const recovered = publication !== undefined;
      let candidate;
      if (recovered) {
        candidate = {id: await recoverPlaylist(music, account, name)};
      } else {
        const library = await readDailyMixLibrary(music, account);
        if (ids.some(trackId => library.ids.has(trackId))) {
          throw new Error('计划中已有曲目进入当前音乐库，请重新预览日常混合计划后再发布。');
        }
        plan.publication = {name};
        await save();
        candidate = await createPlaylist(music, name);
        // Save the receipt separately from the verified binding. If validation
        // fails, a later attempt must recover by marker rather than reuse this ID.
        plan.publication.created_id = candidate.id;
        await save();
      }
      present = await playlistTracks(music, account, {...candidate, recovered, expectedName: name});
      id = candidate.id;
      plan.publication = {name, id, recovered};
      await save();
    }
    const target = {id, recovered: plan.publication.recovered};
    if (plan.publication.title_finalized !== true) {
      const playlist = await verifiedPlaylist(music, account, target);
      if (typeof playlist.name !== 'string' || !playlist.name.trim()) {
        throw new Error('未能核实歌单名称，请使用同一计划 ID 重试发布。');
      }
      if (playlist.name === name) {
        try {
          await music.call('playlist_name_update', {id, name: title});
        } catch {
          // The rename may have been applied even if the response was lost.
        }
        if ((await verifiedPlaylist(music, account, target)).name !== title) {
          throw new Error('未能确认歌单已移除计划编号，请使用同一计划 ID 重试发布。');
        }
      }
      plan.publication.title_finalized = true;
      await save();
    }
    if (plan.publication.complete !== true) {
      present ??= await playlistTracks(music, account, target);
      const missing = ids.filter(trackId => !present.has(trackId));
      if (missing.length) {
        if (publication) {
          const library = await readDailyMixLibrary(music, account);
          if (missing.some(trackId => library.ids.has(trackId))) {
            throw new Error('待补入的曲目已在当前音乐库中，已暂停补歌并保留现有歌单。');
          }
        }
        try {
          await music.call('playlist_tracks', {op: 'add', pid: id, tracks: missing.join(',')});
        } catch {
          // An error can arrive after the server applied some or all of the write.
        }
        present = await playlistTracks(music, account, target);
      }
      if (ids.some(trackId => !present.has(trackId))) {
        throw new Error('未确认所有曲目已加入歌单，请使用同一计划 ID 重试发布。');
      }
      plan.publication.complete = true;
      await save();
    }
    return {plan_id: planId, playlist_id: id, url: `https://music.163.com/#/playlist?id=${id}`, track_count: ids.length};
  });
}
