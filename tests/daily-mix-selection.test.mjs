import {test} from 'node:test';
import assert from 'node:assert/strict';
import {selectDailyMix as select} from '../src/daily-mix-selection.mjs';

const accountId = 42;
const selectDailyMix = (music, spec, options) => select(music, spec, {accountId, ...options});

const song = id => ({id, name: `Song ${id}`, ar: [{name: `Artist ${id}`}]});
const genre = (name, options = {}) => ({name, weight: 1, aliases: [], seed_song_ids: [], ...options});
const spec = (genres, options = {}) => ({
  profile_id: 'mix', date: '2026-07-17', count: 1, genres,
  exploration_count: 0, exclude_recent: false, ...options,
});
function fixture({search = {}, playlists = {}, style = {}, similar = {}, daily = [],
  likes = [], library = []} = {}) {
  const calls = [];
  const music = {
    async call(endpoint, args, auth) {
      calls.push({endpoint, args, auth});
      if (endpoint === 'likelist') return {ids: likes};
      if (endpoint === 'user_playlist') return {playlist: library, more: false};
      if (endpoint === 'cloudsearch') {
        const results = search[args.keywords] ?? [];
        if (results instanceof Error) throw results;
        return {result: {playlists: results}};
      }
      if (endpoint === 'playlist_detail') return {playlist: playlists[args.id]};
      if (endpoint === 'song_detail') return {songs: args.ids.split(',').map(id => song(Number(id)))};
      if (endpoint === 'style_song') return style[args.tagId] ?? {data: {songs: []}};
      if (endpoint === 'simi_song') return {songs: (similar[args.id] ?? []).map(song)};
      if (endpoint === 'recommend_songs') return {data: {dailySongs: daily.map(song)}};
      throw new Error(`Unexpected endpoint ${endpoint}`);
    },
  };
  return {music, calls};
}
const playlist = (id, name, userId, tags = []) => ({id, name, creator: {userId}, tags});

test('requires playlist title or tag evidence and rechecks changed playlist metadata', async () => {
  const {music, calls} = fixture({
    search: {
      'Liquid DnB': [
        playlist(11, 'Drum & Bass', 10, ['DnB']),
        playlist(12, 'SuperLiquid DnB', 11),
        {...playlist(13, 'General Dance', 12), description: 'Liquid DnB'},
        playlist(14, 'Liquid DnB radio', 13),
        playlist(17, '精选｜Liquid DnB合集', 16),
      ],
      '液态鼓打贝斯': [
        playlist(15, '液态鼓打贝斯精选', 14),
        playlist(16, 'Dance archive', 15, [{tagName: '液态鼓打贝斯'}]),
      ],
    },
    playlists: {
      14: {id: 14, name: 'Hardstyle', tracks: [song(5)]},
      15: {id: 15, trackIds: [{id: '6'}]},
      16: {id: 16, tracks: [song(7)]},
      17: {id: 17, tracks: [song(9)]},
    },
    daily: [5, 8],
  });
  const result = await selectDailyMix(music, spec([genre('Liquid DnB', {aliases: ['液态鼓打贝斯']})], {count: 3}));
  assert.equal(result.complete, true);
  assert.deepEqual(result.tracks.map(({id}) => id).sort(), [6, 7, 9]);
  assert.deepEqual(result.tracks.find(({id}) => id === 6).evidence,
    [{source: 'playlist', playlist_id: 15, playlist_name: '液态鼓打贝斯精选', curator_id: 14, match: 'title', alias: '液态鼓打贝斯'}]);
  assert.equal(result.tracks.find(({id}) => id === 7).evidence[0].match, 'tag');
  assert.deepEqual(calls.filter(call => call.endpoint === 'playlist_detail').map(call => call.args.id).sort(), [14, 15, 16, 17]);
  assert.equal(calls.find(call => call.endpoint === 'cloudsearch').args.type, 1000);
  assert.equal(calls.find(call => call.endpoint === 'recommend_songs').auth, true);
});

test('rank exact style and independent curators before taste alignment and recent-use signals', async () => {
  const {music, calls} = fixture({
    search: {Ambient: [playlist(11, 'Ambient', 10), playlist(12, 'Ambient', 10), playlist(13, 'Ambient', 20)]},
    playlists: {11: {tracks: [song(1), song(2)]}, 12: {tracks: [song(1)]}, 13: {tracks: [song(2)]}},
    style: {52: {data: {tagId: 52, list: [{song: song(3)}]}}},
    daily: [1, 7],
  });
  const input = spec([genre('Ambient', {style_tag_id: 52})], {count: 2});
  const result = await selectDailyMix(music, input, {seed: 'daily', recentIds: [2, 3]});
  assert.deepEqual(result.tracks.map(({id}) => id), [3, 2]);
  assert.deepEqual(result.tracks[0].evidence, [{source: 'style_tag', tag_id: 52}]);
  assert.deepEqual(result.tracks[1].evidence.map(({curator_id}) => curator_id), [10, 20]);
  assert.equal(calls.find(call => call.endpoint === 'style_song').args.tagId, 52);
  const fresh = await selectDailyMix(music, {...input, exclude_recent: true}, {recentIds: new Set([2, 3])});
  assert.equal(fresh.complete, false);
  assert.deepEqual(fresh.tracks.map(({id}) => id), [1]);
  assert.equal(fresh.tracks[0].evidence.at(-1).source, 'official_daily');
  assert.doesNotMatch(fresh.tracks[0].reason, /不同/);
});

test('fills weighted quotas, reserves small genres, and is deterministic for a seed and date', async () => {
  const {music} = fixture({style: {
    11: {data: {songs: [1, 2, 3, 4, 5, 6].map(song)}},
    12: {data: {songs: [7, 8, 9, 10, 11, 12].map(song)}},
    13: {data: {songs: [13, 14, 15].map(song)}},
  }});
  const input = spec([
    genre('Ambient', {weight: 60, style_tag_id: 11}),
    genre('House', {weight: 39, style_tag_id: 12}),
    genre('Techno', {weight: 1, style_tag_id: 13}),
  ], {count: 6});
  const result = await selectDailyMix(music, input, {seed: 'fixed'});
  assert.equal(result.complete, true);
  assert.deepEqual(result.distribution, {Ambient: 3, House: 2, Techno: 1});
  assert.deepEqual(await selectDailyMix(music, input, {seed: 'fixed'}), result);
});

test('reassigns duplicate tracks to provide viable coverage with or without exploration', async () => {
  const {music} = fixture({
    style: {
      11: {songs: [song(1), song(2)]},
      12: {songs: [song(1)]},
      13: {songs: [song(1)]},
    },
    similar: {20: [20, 2], 30: [1]},
    daily: [1, 20, 30],
  });
  const genres = [genre('Ambient', {style_tag_id: 11}), genre('House', {style_tag_id: 12})];
  const grounded = await selectDailyMix(music, spec(genres, {count: 2}));
  assert.equal(grounded.complete, true);
  assert.deepEqual(grounded.tracks.map(({id, genre}) => [id, genre]), [[2, 'Ambient'], [1, 'House']]);

  const exploratory = [
    genre('Ambient', {style_tag_id: 13, seed_song_ids: [20]}),
    genre('House', {seed_song_ids: [30]}),
  ];
  const disabled = await selectDailyMix(music, spec(exploratory, {count: 2}));
  assert.equal(disabled.complete, false);
  assert.deepEqual(disabled.tracks.map(({id}) => id), [1]);
  const limited = await selectDailyMix(music, spec(exploratory, {count: 2, exploration_count: 1}));
  assert.equal(limited.complete, false);
  assert.deepEqual(limited.distribution, {Ambient: 2, House: 0});
  const enabled = await selectDailyMix(music, spec(exploratory, {count: 2, exploration_count: 2}));
  assert.equal(enabled.complete, true);
  assert.deepEqual(enabled.tracks.map(({id, exploration}) => [id, exploration]), [[2, true], [1, true]]);
  assert.deepEqual(enabled.tracks[0].evidence, [{source: 'similar_song', seed_song_id: 20}]);
});

test('reports failed sources and missing required genres when redistributing to an available genre', async () => {
  const {music} = fixture({
    search: {Ambient: new Error('private upstream details')},
    style: {11: {songs: [song(1), song(2), song(3)]}, 12: {tagId: 1, songs: [song(4)]}},
  });
  const result = await selectDailyMix(music, spec([
    genre('Ambient', {style_tag_id: 11}), genre('Liquid DnB', {style_tag_id: 12}),
  ], {count: 3}));
  assert.equal(result.complete, false);
  assert.deepEqual(result.distribution, {Ambient: 3, 'Liquid DnB': 0});
  assert.equal(new Set(result.tracks.map(track => track.id)).size, 3);
  assert.ok(result.warnings.some(warning => warning.includes('cloudsearch')));
  assert.ok(result.warnings.some(warning => warning.includes('style_song')));
  assert.ok(result.warnings.every(warning => !warning.includes('private upstream')));
});

test('prioritizes official taste on equal evidence and scopes exclusions to the named genre', async () => {
  const {music} = fixture({
    style: {11: {songs: [song(1), song(2)]}, 12: {songs: [song(1)]}},
    similar: {20: [1]},
    daily: [1],
  });
  const preferred = await selectDailyMix(music, spec([genre('Ambient', {style_tag_id: 11})]), {recentIds: [1]});
  assert.equal(preferred.tracks[0].id, 1);
  const filtered = await selectDailyMix(music, spec([
    genre('Ambient', {style_tag_id: 11, seed_song_ids: [20], exclude_song_ids: [1]}),
    genre('House', {style_tag_id: 12}),
  ], {count: 2, exploration_count: 2}));
  assert.equal(filtered.complete, true);
  assert.deepEqual(filtered.tracks.map(({id, genre}) => [id, genre]), [[2, 'Ambient'], [1, 'House']]);
});

test('redistributes weighted quotas to reach the count when a cheaper genre can take a shared track', async () => {
  const {music} = fixture({
    style: {11: {songs: []}, 12: {songs: [song(2), song(5)]}},
    similar: {20: [2, 3, 4], 30: [1]},
  });
  const result = await selectDailyMix(music, spec([
    genre('Ambient', {weight: 5, style_tag_id: 11, seed_song_ids: [20]}),
    genre('House', {style_tag_id: 12, seed_song_ids: [30]}),
  ], {count: 5, exploration_count: 3}));
  assert.equal(result.complete, true);
  assert.deepEqual(result.distribution, {Ambient: 2, House: 3});
  assert.equal(result.tracks.filter(track => track.exploration).length, 3);
});

test('filters owned and saved playlist tracks and likes from every evidence source', async () => {
  const {music, calls} = fixture({
    likes: [1],
    library: [playlist(100, 'Owned', accountId), playlist(200, 'Saved', 99)],
    playlists: {
      100: {id: 100, trackCount: 1, trackIds: [{id: 2}]},
      200: {id: 200, trackCount: 1, trackIds: [{id: '3'}]},
      300: {id: 300, tracks: [song(1), song(2), song(3), song(4)]},
    },
    search: {Ambient: [playlist(300, 'Ambient discoveries', 99)]},
    style: {11: {songs: [song(1), song(2), song(3)]}},
    similar: {20: [1, 2, 3, 5]},
    daily: [1, 2, 3, 5],
  });
  const input = spec([genre('Ambient', {style_tag_id: 11, seed_song_ids: [20]})], {count: 2, exploration_count: 2});
  const result = await selectDailyMix(music, input);
  assert.equal(result.complete, true);
  assert.deepEqual(result.tracks.map(track => track.id), [4, 5]);
  assert.deepEqual(calls.slice(0, 2).map(({endpoint, args}) => [endpoint, args.uid]),
    [['likelist', accountId], ['user_playlist', accountId]]);
});
