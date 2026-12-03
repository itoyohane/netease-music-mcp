const PAGE_SIZE = 50;
const PAGES = 5;
const DETAILS = 40;
const ORDINARY_IDS = 10_000;
const LIKED_TYPE = 5;

function integer(value) {
  const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function idOf(value) {
  const id = integer(value);
  return id > 0 ? id : undefined;
}

function ownerIds(playlist) {
  return [playlist?.userId, playlist?.creator?.userId]
    .filter(value => value != null)
    .map(idOf);
}

function ownedLikedPlaylist(playlist, account) {
  const owners = ownerIds(playlist);
  return owners.length > 0 && owners.every(owner => owner === account)
    && integer(playlist.specialType) === LIKED_TYPE;
}

function collectIds(entries, target, limit = Infinity) {
  const ids = new Set();
  let valid = 0;
  const examined = Math.min(entries.length, limit);
  for (let i = 0; i < examined; i++) {
    const value = entries[i];
    const id = idOf(value?.id ?? value);
    if (!id) continue;
    valid++;
    ids.add(id);
    target.add(id);
  }
  return {ids, examined, valid};
}

async function readLikes(music, account, ids) {
  let result;
  try {
    result = await music.call('likelist', {uid: account});
  } catch {
    return false;
  }
  const body = Array.isArray(result?.ids) ? result : result?.data;
  const owners = [body?.uid, body?.userId, result?.uid, result?.userId].filter(value => value != null);
  if (!Array.isArray(body?.ids) || owners.some(owner => idOf(owner) !== account)) return false;
  const collected = collectIds(body.ids, ids);
  const reported = body.total ?? body.count ?? result?.total ?? result?.count;
  return collected.valid === body.ids.length
    && (reported == null || integer(reported) === collected.ids.size)
    && !body.more && !body.hasMore && !result?.more && !result?.hasMore;
}

async function listPlaylists(music, account) {
  const playlists = new Map();
  const liked = new Map();
  let offset = 0;
  let incomplete = false;
  for (let page = 0; page < PAGES; page++) {
    let result;
    try {
      result = await music.call('user_playlist', {uid: account, offset, limit: PAGE_SIZE});
    } catch {
      return {playlists, liked, complete: false};
    }
    if (!Array.isArray(result?.playlist)) return {playlists, liked, complete: false};
    const entries = result.playlist.slice(0, PAGE_SIZE);
    if (entries.length < result.playlist.length) incomplete = true;
    for (const entry of entries) {
      const id = idOf(entry?.id);
      if (!id) {
        incomplete = true;
        continue;
      }
      if (!playlists.has(id)) playlists.set(id, entry);
      if (ownedLikedPlaylist(entry, account)) liked.set(id, entry);
    }
    if (result.more === false || (result.more == null && entries.length < PAGE_SIZE)) {
      return {playlists, liked, complete: !incomplete};
    }
    if (!entries.length) break;
    offset += entries.length;
  }
  return {playlists, liked, complete: false};
}

function trackCount(value) {
  return integer(value?.trackCount);
}

export async function readDailyMixLibrary(music, account) {
  if (!Number.isSafeInteger(account) || account <= 0) {
    throw new Error('无法验证当前网易云音乐账号，请重新登录。');
  }
  const ids = new Set();
  const directLikes = await readLikes(music, account, ids);
  const library = await listPlaylists(music, account);
  let detailsRemaining = DETAILS;

  async function readPlaylist(id) {
    if (!detailsRemaining) return undefined;
    detailsRemaining--;
    try {
      const {playlist} = await music.call('playlist_detail', {id});
      if (idOf(playlist?.id) === id) return playlist;
    } catch {
      // Other playlists are useful even if one disappears or becomes inaccessible.
    }
    return undefined;
  }

  if (!directLikes) {
    const [likedEntry] = library.liked;
    const [id, summary] = likedEntry ?? [];
    const playlist = library.liked.size === 1 ? await readPlaylist(id) : undefined;
    const completeCount = trackCount(playlist) ?? trackCount(summary);
    const matchingLiked = playlist && ownerIds(playlist).every(owner => owner === account)
      && (playlist.specialType == null || integer(playlist.specialType) === LIKED_TYPE);
    if (!matchingLiked || !Array.isArray(playlist.trackIds)
      || completeCount !== playlist.trackIds.length
      || collectIds(playlist.trackIds, ids).ids.size !== completeCount) {
      throw new Error('无法完整核实当前账号「我喜欢的音乐」的曲目，暂时无法生成或更新日常混合歌单。');
    }
  }

  let coveragePartial = !library.complete;
  let remaining = ORDINARY_IDS;
  let scannedPlaylists = 0;
  for (const [id, summary] of library.playlists) {
    if (library.liked.has(id)) continue;
    const expected = trackCount(summary);
    if (!remaining || !detailsRemaining || (expected != null && expected > remaining)) {
      coveragePartial = true;
      continue;
    }
    const playlist = await readPlaylist(id);
    if (!Array.isArray(playlist?.trackIds)) {
      coveragePartial = true;
      continue;
    }
    scannedPlaylists++;
    const {ids: checked, examined} = collectIds(playlist.trackIds, ids, remaining);
    remaining -= examined;
    const completeCount = trackCount(playlist) ?? expected;
    if (checked.size !== playlist.trackIds.length || (completeCount != null && checked.size !== completeCount)) {
      coveragePartial = true;
    }
  }
  const warnings = [];
  if (coveragePartial) {
    warnings.push(`自建和收藏歌单未能完整检查，已扫描 ${scannedPlaylists} 个歌单的 ${ORDINARY_IDS - remaining} 个曲目条目。已排除核实到的曲目及「我喜欢的音乐」的全部曲目。`);
  }
  return {ids, warnings};
}
