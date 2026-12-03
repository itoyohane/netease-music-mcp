import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readDailyMixLibrary} from '../src/daily-mix-library.mjs';
import {selectDailyMix} from '../src/daily-mix-selection.mjs';

const account = 42;
function musicFixture({likeList, playlistPage = () => ({playlist: [], more: false}), detail} = {}) {
  const calls = [];
  const music = {async call(endpoint, args) {
    calls.push({endpoint, args});
    if (endpoint === 'likelist') return likeList();
    if (endpoint === 'user_playlist') return playlistPage(args);
    if (endpoint === 'playlist_detail') return detail(args.id);
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  }};
  return {music, calls};
}
const ids = (start, count) => Array.from({length: count}, (_, i) => i + start);
const detailWithTracks = (id, trackIds, extra) => ({
  playlist: {id, trackCount: trackIds.length, trackIds: trackIds.map(trackId => ({id: trackId})), ...extra},
});

test('keeps all likes and caps ordinary reads by the actual number of track IDs', async () => {
  const {music, calls} = musicFixture({
    likeList: () => ({ids: ids(1, 10_500)}),
    playlistPage: () => ({playlist: [{id: 11, trackCount: 20_000}, {id: 12}, {id: 13, trackCount: 1}], more: false}),
    detail: id => detailWithTracks(id, ids(20_001, 10_005)),
  });
  const result = await readDailyMixLibrary(music, account);
  assert.equal(result.ids.size, 20_500);
  assert.equal(result.ids.has(10_500), true);
  assert.equal(result.ids.has(30_000), true);
  assert.equal(result.ids.has(30_001), false);
  assert.deepEqual(calls.filter(call => call.endpoint === 'playlist_detail').map(call => call.args.id), [12]);
  assert.match(result.warnings[0], /1 个歌单的 10000 个曲目条目/);
});

test('checks paginated listings and deduplicates detail reads within both API budgets', async () => {
  const {music, calls} = musicFixture({
    likeList: () => ({ids: []}),
    playlistPage: ({offset, limit}) => ({
      playlist: (offset ? [1, ...ids(offset + 2, limit - 1)] : Array.from({length: limit}, (_, i) => i % 10 + 1))
        .map(id => ({id, trackCount: 1})), more: true,
    }),
    detail: id => detailWithTracks(id, [1000 + id]),
  });
  const result = await readDailyMixLibrary(music, account);
  const details = calls.filter(call => call.endpoint === 'playlist_detail');
  assert.equal(details.length, 40);
  assert.equal(new Set(details.map(call => call.args.id)).size, 40);
  assert.deepEqual(calls.filter(call => call.endpoint === 'user_playlist').map(call => call.args.offset),
    [0, 50, 100, 150, 200]);
  assert.equal(result.ids.size, 40);
  assert.match(result.warnings[0], /40 个歌单的 40 个曲目条目/);
});

test('falls back to the verified owned special playlist and keeps every liked ID', async () => {
  let likedTracks = ids(1, 10_500);
  const {music, calls} = musicFixture({
    likeList: () => { throw new Error('unavailable'); },
    playlistPage: () => ({playlist: [
      {id: 11, name: '我喜欢的音乐', userId: 99, specialType: 5, trackCount: 1},
      {id: 12, name: 'renamed', creator: {userId: account}, specialType: '5', trackCount: likedTracks.length},
    ], more: false}),
    detail: id => id === 12
      ? detailWithTracks(id, likedTracks, {userId: account, specialType: 5})
      : detailWithTracks(id, [20_000]),
  });
  const result = await readDailyMixLibrary(music, account);
  assert.equal(result.ids.size, 10_501);
  assert.equal(result.ids.has(10_500), true);
  assert.equal(result.ids.has(20_000), true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(calls.filter(call => call.endpoint === 'playlist_detail').map(call => call.args.id), [12, 11]);

  likedTracks = [40_000];
  const fresh = await readDailyMixLibrary(music, account);
  assert.equal(fresh.ids.has(40_000), true);
  assert.equal(fresh.ids.has(10_500), false);
});

test('unverified likes stop discovery and reject truncated or foreign fallback details', async () => {
  for (const extra of [{trackCount: 5}, {userId: 99}, {specialType: 0}]) {
    const {music, calls} = musicFixture({
      likeList: () => ({ids: [1], more: true}),
      playlistPage: () => ({playlist: [{id: 12, userId: account, specialType: 5, trackCount: 2}], more: false}),
      detail: id => detailWithTracks(id, [1, 2], extra),
    });
    await assert.rejects(selectDailyMix(music, {}, {accountId: account}), /无法完整核实/);
    assert.deepEqual(calls.map(({endpoint}) => endpoint), ['likelist', 'user_playlist', 'playlist_detail']);
  }
});

test('retains verified ordinary track IDs when one detail is incomplete and another is unavailable', async () => {
  const {music} = musicFixture({
    likeList: () => ({ids: ['1']}),
    playlistPage: () => ({playlist: [{id: 11, trackCount: 2}, {id: 12, trackCount: 1}], more: false}),
    detail: id => id === 11 ? detailWithTracks(id, [2], {trackCount: 2}) : {},
  });
  const result = await readDailyMixLibrary(music, account);
  assert.deepEqual([...result.ids], [1, 2]);
  assert.match(result.warnings[0], /1 个歌单的 1 个曲目条目/);
});
