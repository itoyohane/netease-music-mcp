import {createHash} from 'node:crypto';
import {songView} from './core.mjs';
import {readDailyMixLibrary} from './daily-mix-library.mjs';

const SEARCH_TERMS = 4;
const SEARCH_RESULTS = 20;
const PLAYLISTS = 6;
const PLAYLIST_TRACKS = 80;
const SEEDS = 5;
const SOURCE_SONGS = 80;
const DETAIL_BATCH = 100;
const DETAIL_BATCHES = 3;

const canonical = value => String(value ?? '').normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const list = (...values) => values.find(Array.isArray);
function idOf(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function topicMatchers(genre) {
  const aliases = new Map();
  for (const label of [genre.name, ...(genre.aliases ?? [])]) {
    const value = canonical(label);
    if (value && !aliases.has(value)) aliases.set(value, label.trim());
  }
  return [...aliases].map(([alias, label]) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const start = '(?<![\\p{L}\\p{N}\\p{M}])|(?<=精选|推荐|必听|私藏|每日)';
    const end = '(?![\\p{L}\\p{N}\\p{M}])|(?=精选|歌单|合集|专题|推荐|选集)';
    return {alias, label, title: new RegExp(`(?:${start})${escaped}(?:${end})`, 'u')};
  });
}

function topicMatch(playlist, topics) {
  const tags = (list(playlist.tags, playlist.tagList) ?? [])
    .map(tag => canonical(typeof tag === 'string' ? tag : tag?.name ?? tag?.tagName));
  const tag = topics.find(topic => tags.includes(topic.alias));
  if (tag) return {match: 'tag', alias: tag.label};
  const title = canonical(playlist.name ?? playlist.title);
  const topic = topics.find(entry => entry.title.test(title));
  return topic && {match: 'title', alias: topic.label};
}

function curatorId(playlist) {
  return idOf(playlist.creator?.userId ?? playlist.userId ?? playlist.creatorId ?? playlist.creator?.id);
}

function prioritizedPlaylists(entries) {
  const prioritized = [];
  const repeated = [];
  const curators = new Set();
  const byTag = entries.sort((a, b) => Number(b.topic.match === 'tag') - Number(a.topic.match === 'tag'));
  for (const entry of byTag) {
    const curator = curatorId(entry.playlist);
    if (curator && curators.has(curator)) repeated.push(entry);
    else prioritized.push(entry);
    if (curator) curators.add(curator);
  }
  return [...prioritized, ...repeated].slice(0, PLAYLISTS);
}

function trackIdentity(entry) {
  const song = entry?.song ?? entry?.songData ?? entry?.songInfo ?? entry?.simpleSong ?? entry?.resource ?? entry;
  if (typeof song !== 'object' || song === null) return {id: idOf(song)};
  const id = idOf(song.songId ?? song.id ?? entry?.songId);
  if (!id) return {};
  const name = (song.name ?? song.songName)?.trim?.();
  if (!name) return {id};
  const artists = list(song.ar, song.artists) ?? [];
  const normalizedArtists = artists
    .map(artist => typeof artist === 'string' ? artist : artist?.name)
    .filter(artist => typeof artist === 'string' && artist.trim())
    .map(artist => ({name: artist.trim()}));
  return {id, track: songView({...song, id, name, ar: normalizedArtists})};
}

function songList(body) {
  return list(body?.songs, body?.data?.songs, body?.data?.songList, body?.data?.list,
    body?.data?.records, body?.result?.songs, body?.data);
}

function strength(candidate) {
  if (candidate.style) return 4;
  if (candidate.curators.size >= 2) return 3;
  if (candidate.playlists.size && candidate.similar.size) return 2;
  return candidate.playlists.size ? 1 : 0;
}

function proportionalQuotas(genres, count) {
  const total = genres.reduce((sum, genre) => sum + genre.weight, 0);
  const ideals = genres.map(genre => count * genre.weight / total);
  const quotas = ideals.map(Math.floor);
  const remainderOrder = ideals.map((ideal, index) => ({index, remainder: ideal - quotas[index]}))
    .sort((a, b) => b.remainder - a.remainder);
  const unassigned = count - quotas.reduce((sum, quota) => sum + quota, 0);
  for (const {index} of remainderOrder.slice(0, unassigned)) quotas[index]++;
  const coverage = Math.min(count, genres.length);
  while (quotas.filter(Boolean).length < coverage) {
    const receiver = quotas.reduce((best, quota, index) =>
      quota === 0 && (best === -1 || ideals[index] > ideals[best]) ? index : best, -1);
    const donor = quotas.reduce((best, quota, index) =>
      quota > 1 && (best === -1 || quota - ideals[index] > quotas[best] - ideals[best]) ? index : best, -1);
    quotas[receiver]++;
    quotas[donor]--;
  }
  return quotas;
}

function allocate(rows, count, explorationBudget, maximizeCount = false) {
  const assigned = [];
  const owners = new Map();
  const zero = {exploration: 0, evidence: 0, rank: 0};
  const less = (a, b) => !b || (a.exploration - b.exploration || a.evidence - b.evidence || a.rank - b.rank) < 0;
  let usedExploration = 0;
  for (const row of rows) row.selected = 0;

  function findPath(row, limit) {
    // Find the cheapest augmenting path through earlier picks. Moving an exploratory
    // pick to a grounded one gives back a slot in the exploration budget.
    const distances = new Map([[row, zero]]);
    const previous = new Map();
    const queue = new Set([row]);
    let best;
    while (queue.size) {
      const [current] = queue;
      queue.delete(current);
      const distance = distances.get(current);
      for (const candidate of current.ranked) {
        const owner = owners.get(candidate.id);
        if (owner?.row === current) continue;
        const cost = {
          exploration: distance.exploration + candidate.cost.exploration - (owner?.track.cost.exploration ?? 0),
          evidence: distance.evidence + candidate.cost.evidence - (owner?.track.cost.evidence ?? 0),
          rank: distance.rank + candidate.cost.rank - (owner?.track.cost.rank ?? 0),
        };
        if (!owner) {
          if (less(cost, best?.cost)) best = {row: current, candidate, cost};
        } else if (less(cost, distances.get(owner.row))) {
          distances.set(owner.row, cost);
          previous.set(owner.row, {row: current, candidate});
          queue.add(owner.row);
        }
      }
    }
    if (best && usedExploration + best.cost.exploration <= limit) return {best, previous};
  }

  function commit(row, {best, previous}) {
    let step = best;
    while (step.row !== row) {
      const preceding = previous.get(step.row);
      const shifted = owners.get(preceding.candidate.id);
      shifted.track = step.candidate;
      owners.set(step.candidate.id, shifted);
      step = preceding;
    }
    const slot = {row, track: step.candidate};
    owners.set(step.candidate.id, slot);
    assigned.push(slot);
    row.selected++;
    usedExploration += best.cost.exploration;
  }

  function add(row, allowExploration = false) {
    if (assigned.length === count) return false;
    const path = findPath(row, allowExploration ? explorationBudget : usedExploration);
    if (!path) return false;
    commit(row, path);
    return true;
  }

  const requested = rows.filter(row => row.quota > 0);
  for (const row of requested) add(row);
  for (const row of requested) if (!row.selected) add(row, true);

  if (maximizeCount) {
    // Filling weighted extras early can spend exploration on tracks that another
    // genre could take with stronger evidence. Retry from coverage and minimize
    // exploration across all eligible genres at each step.
    while (assigned.length < count) {
      const available = rows.flatMap(row => {
        const path = findPath(row, explorationBudget);
        return path ? [{row, path}] : [];
      });
      available.sort((a, b) => a.path.best.cost.exploration - b.path.best.cost.exploration
        || Number(a.row.selected >= a.row.quota) - Number(b.row.selected >= b.row.quota)
        || a.path.best.cost.evidence - b.path.best.cost.evidence
        || a.row.selected / a.row.genre.weight - b.row.selected / b.row.genre.weight
        || a.path.best.cost.rank - b.path.best.cost.rank);
      if (!available.length) break;
      commit(available[0].row, available[0].path);
    }
    return assigned;
  }

  for (let level = 2; level <= Math.max(...rows.map(row => row.quota)); level++) {
    for (const row of requested) if (row.quota >= level && row.selected < level) add(row);
  }
  for (const row of requested) {
    while (row.selected < row.quota && add(row, true)) {}
  }
  for (const exploration of [false, true]) {
    while (assigned.length < count) {
      const ranked = [...rows].sort((a, b) => Number(a.selected > 0) - Number(b.selected > 0)
        || a.selected / a.genre.weight - b.selected / b.genre.weight);
      if (!ranked.some(row => add(row, exploration))) break;
    }
  }
  return assigned;
}

function renderTrack(slot, details, dailyIds) {
  const {track: candidate, row: {genre}} = slot;
  const exploration = candidate.strength === 0;
  const evidence = [
    ...(candidate.style ? [candidate.style] : []),
    ...candidate.playlists.values(),
    ...candidate.similar.values(),
  ];
  const inDaily = dailyIds.has(candidate.id);
  if (inDaily) evidence.push({source: 'official_daily'});
  let reason = `收录于与 ${genre.name} 主题匹配的歌单。`;
  if (candidate.style) reason = `收录于网易云音乐的 ${genre.name} 曲风标签。`;
  else if (candidate.curators.size >= 2) reason = `由 ${candidate.curators.size} 位不同策展人的 ${genre.name} 主题歌单共同收录。`;
  else if (candidate.playlists.size && candidate.similar.size) reason = `收录于 ${genre.name} 主题歌单，也与该流派的种子曲相似。`;
  else if (exploration) reason = `与 ${genre.name} 的种子曲相似，作为探索推荐。`;
  if (inDaily) reason += '也出现在官方日推中。';
  return {...details.get(candidate.id), genre: genre.name, reason, evidence, exploration};
}

export async function selectDailyMix(music, spec, {seed, recentIds = [], accountId, library} = {}) {
  const accountLibrary = library ?? await readDailyMixLibrary(music, accountId);
  const warnings = new Set(accountLibrary.warnings);
  const recent = new Set([...recentIds].map(idOf));
  const details = new Map();
  const playlists = new Map();

  async function read(endpoint, args, parse, context, auth = false) {
    try {
      const parsed = parse(await music.call(endpoint, args, auth));
      if (parsed != null) return parsed;
    } catch {
      // The public warning identifies the unavailable source without including session data.
    }
    warnings.add(`${context}（${endpoint}）：来源不可用或响应格式异常。`);
    return undefined;
  }

  function remember(entry) {
    const {id, track} = trackIdentity(entry);
    const previous = details.get(id);
    if (track && (!previous || track.artists.length > previous.artists.length)) details.set(id, track);
    return id;
  }

  const daily = read('recommend_songs', {}, body => list(body?.data?.dailySongs, body?.recommend), '官方日推', true);
  const quotas = proportionalQuotas(spec.genres, spec.count);
  const rows = [];
  for (const [index, genre] of spec.genres.entries()) {
    const topics = topicMatchers(genre);
    const excluded = new Set((genre.exclude_song_ids ?? []).map(idOf));
    const found = new Map();
    const candidates = new Map();

    function include(entry, evidence) {
      const id = remember(entry);
      if (!id || accountLibrary.ids.has(id) || excluded.has(id) || (spec.exclude_recent && recent.has(id))) return;
      if (!candidates.has(id)) candidates.set(id, {id, playlists: new Map(), curators: new Set(), similar: new Map()});
      const candidate = candidates.get(id);
      if (evidence.source === 'style_tag') candidate.style = evidence;
      else if (evidence.source === 'similar_song') candidate.similar.set(evidence.seed_song_id, evidence);
      else {
        candidate.playlists.set(evidence.playlist_id, evidence);
        if (evidence.curator_id) candidate.curators.add(evidence.curator_id);
      }
    }

    const results = await Promise.all(topics.slice(0, SEARCH_TERMS).map(({label}) =>
      read('cloudsearch', {keywords: label, type: 1000, limit: SEARCH_RESULTS},
        body => list(body?.result?.playlists, body?.playlists)
          ?? (body?.result?.playlistCount === 0 ? [] : undefined),
        `${genre.name} 搜索「${label}」`)));
    for (const entries of results) {
      for (const playlist of (entries ?? []).slice(0, SEARCH_RESULTS)) {
        const id = idOf(playlist?.id);
        const topic = playlist && topicMatch(playlist, topics);
        if (id && topic && !found.has(id)) found.set(id, {id, playlist, topic});
      }
    }

    const matchedPlaylists = prioritizedPlaylists([...found.values()]);
    const style = genre.style_tag_id
      ? read('style_song', {tagId: genre.style_tag_id, size: SOURCE_SONGS}, body => {
        const returnedTag = idOf(body?.data?.tagId ?? body?.tagId);
        return !returnedTag || returnedTag === genre.style_tag_id ? songList(body) : undefined;
      }, `${genre.name} 曲风标签 ${genre.style_tag_id}`)
      : undefined;
    const related = [...new Set(genre.seed_song_ids ?? [])].slice(0, SEEDS);
    const [playlistDetails, styleSongs, similarResults] = await Promise.all([
      Promise.all(matchedPlaylists.map(({id}) => {
        if (!playlists.has(id)) {
          playlists.set(id, read('playlist_detail', {id}, body => body?.playlist, `歌单 ${id}`));
        }
        return playlists.get(id);
      })),
      style,
      Promise.all(related.map(id =>
        read('simi_song', {id, limit: SOURCE_SONGS}, songList, `${genre.name} 种子曲 ${id}`))),
    ]);

    for (const [i, playlist] of playlistDetails.entries()) {
      if (!playlist) continue;
      const entry = matchedPlaylists[i];
      const returnedId = idOf(playlist.id);
      const tracks = list(playlist.tracks, playlist.songs);
      const trackIds = list(playlist.trackIds);
      if ((returnedId && returnedId !== entry.id) || (!tracks && !trackIds)) {
        warnings.add(`歌单 ${entry.id}（playlist_detail）：无法验证歌单曲目。`);
        continue;
      }
      const metadata = {...entry.playlist, ...playlist};
      const topic = topicMatch(metadata, topics);
      if (!topic) continue;
      const curator = curatorId(metadata);
      const evidence = {source: 'playlist', playlist_id: entry.id,
        playlist_name: metadata.name ?? metadata.title, ...(curator ? {curator_id: curator} : {}), ...topic};
      for (const item of [tracks, trackIds].flatMap(items => items?.slice(0, PLAYLIST_TRACKS) ?? [])) {
        include(item, evidence);
      }
    }
    for (const item of (styleSongs ?? []).slice(0, SOURCE_SONGS)) {
      include(item, {source: 'style_tag', tag_id: genre.style_tag_id});
    }
    for (const [i, entries] of similarResults.entries()) {
      for (const item of (entries ?? []).slice(0, SOURCE_SONGS)) {
        if (trackIdentity(item).id !== related[i]) include(item, {source: 'similar_song', seed_song_id: related[i]});
      }
    }

    rows.push({genre, quota: quotas[index], selected: 0, candidates: [...candidates.values()]});
  }

  const dailyIds = new Set(((await daily) ?? []).map(remember).filter(Boolean));
  for (const row of rows) {
    for (const candidate of row.candidates) {
      candidate.strength = strength(candidate);
      candidate.tie = createHash('sha256')
        .update(JSON.stringify([String(seed ?? ''), spec.profile_id, spec.date, row.genre.name, candidate.id]))
        .digest().readUInt32BE();
    }
    row.ranked = row.candidates.filter(candidate => candidate.strength || spec.exploration_count > 0)
      .sort((a, b) => b.strength - a.strength || Number(dailyIds.has(b.id)) - Number(dailyIds.has(a.id))
        || Number(recent.has(a.id)) - Number(recent.has(b.id)) || a.tie - b.tie || a.id - b.id);
    const missing = row.ranked.filter(({id}) => !details.has(id)).slice(0, DETAIL_BATCH * DETAIL_BATCHES);
    for (let i = 0; i < missing.length; i += DETAIL_BATCH) {
      const batch = missing.slice(i, i + DETAIL_BATCH).map(({id}) => id);
      const wanted = new Set(batch);
      const songs = await read('song_detail', {ids: batch.join(',')}, songList, `${row.genre.name} 曲目信息`);
      for (const song of songs ?? []) if (wanted.has(trackIdentity(song).id)) remember(song);
    }
    if (missing.some(({id}) => !details.has(id))) warnings.add(`${row.genre.name} 的部分候选缺少曲目信息。`);
  }
  for (const row of rows) {
    row.ranked = row.ranked.filter(candidate => details.has(candidate.id));
    for (const [rank, candidate] of row.ranked.entries()) {
      candidate.cost = {rank, evidence: 4 - candidate.strength, exploration: Number(candidate.strength === 0)};
    }
  }

  const explorationBudget = spec.exploration_count ?? 0;
  let selectedMix = allocate(rows, spec.count, explorationBudget);
  if (selectedMix.length < spec.count && explorationBudget) {
    const retry = allocate(rows, spec.count, explorationBudget, true);
    if (retry.length > selectedMix.length) selectedMix = retry;
  }
  const tracks = selectedMix.map(slot => renderTrack(slot, details, dailyIds));
  const distribution = Object.fromEntries(rows.map(row => [row.genre.name, 0]));
  for (const track of tracks) distribution[track.genre]++;
  for (const {genre, quota} of rows) {
    const selected = distribution[genre.name];
    if (!selected) warnings.add(`${genre.name} 未获得符合条件的推荐。`);
    else if (selected < quota) warnings.add(`${genre.name} 的目标是 ${quota} 首，实际选中 ${selected} 首。`);
  }
  if (tracks.length < spec.count) warnings.add(`需要 ${spec.count} 首，实际选中 ${tracks.length} 首。`);
  return {tracks, distribution, warnings: [...warnings].sort(),
    complete: tracks.length === spec.count && Object.values(distribution).every(selected => selected > 0)};
}
