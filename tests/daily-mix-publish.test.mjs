import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {previewDailyMix, publishDailyMix} from '../src/daily-mix.mjs';

const spec = {profile_id: 'personal', date: '2026-07-01', count: 2,
  genres: [{name: 'Jazz', weight: 1, aliases: [], seed_song_ids: []}],
  exploration_count: 0, exclude_recent: true};

async function state(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'netease-daily-mix-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

function mock(account = 10) {
  const calls = [];
  const remote = new Map();
  const client = {
    calls,
    remote,
    sources: [1, 2],
    liked: [],
    pageSize: 50,
    async call(endpoint, args) {
      calls.push([endpoint, args]);
      switch (endpoint) {
        case 'login_status':
          return {data: {profile: {userId: account}}};
        case 'likelist':
          assert.equal(args.uid, account);
          return {ids: client.liked};
        case 'recommend_songs':
          return {data: {dailySongs: []}};
        case 'cloudsearch':
          return {result: {playlists: [{id: 50, name: 'Jazz', creator: {userId: 9}}]}};
        case 'playlist_detail': {
          if (args.id === 50) return {playlist: {id: 50, name: 'Jazz', creator: {userId: 9},
            tracks: client.sources.map(id => ({id, name: `Song ${id}`, ar: [{name: 'A'}]}))}};
          const playlist = remote.get(args.id);
          const detail = playlist && {...playlist, trackCount: playlist.trackIds.length};
          return {playlist: client.detail ? client.detail(detail) : detail};
        }
        case 'playlist_create': {
          const id = 500 + remote.size;
          remote.set(id, {id, name: args.name, privacy: args.privacy, creator: {userId: account}, trackIds: []});
          if (client.afterCreate) await client.afterCreate();
          return client.createReceipt ?? {id};
        }
        case 'playlist_name_update':
          remote.get(args.id).name = args.name;
          return {};
        case 'playlist_tracks': {
          const playlist = remote.get(args.pid);
          const ids = args.tracks.split(',').map(Number);
          assert.equal(args.op, 'add');
          assert.ok(ids.every(id => !playlist.trackIds.some(track => track.id === id)));
          if (client.add) return client.add(playlist, ids);
          playlist.trackIds.push(...ids.map(id => ({id})));
          return {};
        }
        case 'user_playlist': {
          assert.equal(args.uid, account);
          const entries = [...remote.values()];
          const end = args.offset + client.pageSize;
          return {playlist: entries.slice(args.offset, end), more: end < entries.length};
        }
        default:
          throw new Error(`Unexpected endpoint ${endpoint}`);
      }
    },
  };
  return client;
}

const countCalls = (client, name) => client.calls.filter(([endpoint]) => endpoint === name).length;
const ids = result => result.tracks.map(track => track.id).sort();

test('preview is stable in the same account and rejects conflicts and foreign publication', async t => {
  const dir = await state(t);
  const first = mock();
  const second = mock(20);
  const [plan, duplicate] = await Promise.all([previewDailyMix(first, spec, dir), previewDailyMix(first, spec, dir)]);
  assert.match(plan.plan_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(duplicate, plan);
  assert.equal(countCalls(first, 'cloudsearch'), 1);
  assert.equal(countCalls(first, 'playlist_create'), 0);
  assert.deepEqual(await previewDailyMix(first, {...spec, genres: [{weight: 1, name: 'Jazz', aliases: [], seed_song_ids: []}]}, dir), plan);
  await assert.rejects(previewDailyMix(first, {...spec, count: 3}, dir), /不同参数/);
  await assert.rejects(publishDailyMix(second, plan, dir), /找不到/);
  await assert.rejects(publishDailyMix(second, {plan_id: '../session.json'}, dir), /无效/);
  assert.equal(countCalls(second, 'playlist_create'), 0);
  assert.notEqual((await previewDailyMix(second, spec, dir)).plan_id, plan.plan_id);
});

test('incomplete plans can be re-evaluated and only recent successful publications are excluded', async t => {
  const dir = await state(t);
  const client = mock();
  client.sources = [1];
  const incomplete = await previewDailyMix(client, spec, dir);
  assert.equal(incomplete.complete, false);
  await assert.rejects(publishDailyMix(client, incomplete, dir), /曲目不足/);
  assert.equal(countCalls(client, 'playlist_create'), 0);
  const unpublished = await previewDailyMix(client, {...spec, date: '2026-07-02', count: 1}, dir);
  assert.deepEqual(ids(unpublished), [1]);

  client.sources = [1, 2];
  const complete = await previewDailyMix(client, spec, dir);
  assert.notEqual(complete.plan_id, incomplete.plan_id);
  await assert.rejects(publishDailyMix(client, incomplete, dir), /找不到/);
  assert.equal(complete.complete, true);
  const published = await publishDailyMix(client, complete, dir);
  client.remote.get(published.playlist_id).trackIds = [];
  client.sources = [1, 2, 3, 4];
  assert.deepEqual(ids(await previewDailyMix(client, {...spec, date: '2026-07-08'}, dir)), [3, 4]);
  const otherProfile = await previewDailyMix(client, {...spec, date: '2026-07-08', profile_id: 'other', count: 4}, dir);
  assert.deepEqual(ids(otherProfile), [1, 2, 3, 4]);
  const softRecent = await previewDailyMix(client, {...spec, date: '2026-07-06', exclude_recent: false}, dir);
  assert.deepEqual(ids(softRecent), [3, 4]);
  const later = await previewDailyMix(client, {...spec, date: '2026-07-09', count: 4}, dir);
  assert.deepEqual(ids(later), [1, 2, 3, 4]);
});

test('verified add recovers a lost response and completed replay preserves edits', async t => {
  const dir = await state(t);
  const client = mock();
  client.add = (playlist, values) => {
    playlist.trackIds.push(...values.map(id => ({id})));
    throw new Error('response lost');
  };
  const plan = await previewDailyMix(client, spec, dir);
  const [published, repeated] = await Promise.all([publishDailyMix(client, plan, dir), publishDailyMix(client, plan, dir)]);
  assert.deepEqual(repeated, published);
  assert.deepEqual(published, {plan_id: plan.plan_id, playlist_id: 500,
    url: 'https://music.163.com/#/playlist?id=500', track_count: 2});
  const playlist = client.remote.get(500);
  assert.equal(playlist.privacy, 10);
  assert.equal(playlist.name, `Daily Mix ${spec.date}`);
  assert.equal(countCalls(client, 'playlist_name_update'), 1);
  assert.deepEqual(ids({tracks: playlist.trackIds}), [1, 2]);
  playlist.trackIds = [{id: 99}];
  assert.deepEqual(await publishDailyMix(client, plan, dir), published);
  assert.deepEqual(playlist.trackIds, [{id: 99}]);
  assert.equal(countCalls(client, 'playlist_create'), 1);
  assert.equal(countCalls(client, 'playlist_tracks'), 1);
});

test('partial addition retries only missing IDs after verifying the known playlist', async t => {
  const dir = await state(t);
  const client = mock();
  client.add = (playlist, [id]) => {
    playlist.trackIds.push({id}, {id: 99});
    throw new Error('partial add');
  };
  const plan = await previewDailyMix(client, spec, dir);
  await assert.rejects(publishDailyMix(client, plan, dir), /未确认所有曲目/);
  const playlist = client.remote.get(500);
  const originalOwner = playlist.creator.userId;
  const scans = countCalls(client, 'likelist');
  playlist.creator.userId = 8;
  await assert.rejects(publishDailyMix(client, plan, dir), /所有者/);
  assert.equal(countCalls(client, 'playlist_tracks'), 1);
  playlist.creator.userId = originalOwner;
  playlist.name = 'Renamed after the partial write';
  client.liked = plan.tracks.map(track => track.id);
  await assert.rejects(publishDailyMix(client, plan, dir), /已暂停补歌/);
  assert.equal(countCalls(client, 'playlist_tracks'), 1);
  client.liked = [playlist.trackIds[0].id];
  client.add = undefined;
  await publishDailyMix(client, plan, dir);
  assert.deepEqual(ids({tracks: playlist.trackIds}), [1, 2, 99]);
  assert.equal(countCalls(client, 'playlist_create'), 1);
  assert.equal(countCalls(client, 'playlist_tracks'), 2);
  assert.equal(countCalls(client, 'likelist'), scans + 2);
});

test('a fresh library check blocks stale publication and refreshing replaces its plan ID', async t => {
  const dir = await state(t);
  const client = mock();
  client.sources = [1, 2, 3, 4];
  const original = await previewDailyMix(client, spec, dir);
  assert.equal(countCalls(client, 'likelist'), 1);

  const [liked, saved] = ids(original);
  client.liked = [liked];
  client.remote.set(498, {id: 498, name: 'Saved playlist', creator: {userId: 99}, trackIds: [{id: saved}]});
  await assert.rejects(publishDailyMix(client, original, dir), /请重新预览/);
  assert.equal(countCalls(client, 'playlist_create'), 0);

  const refreshed = await previewDailyMix(client, spec, dir);
  assert.equal(countCalls(client, 'likelist'), 3);
  assert.notEqual(refreshed.plan_id, original.plan_id);
  assert.deepEqual(ids(refreshed), client.sources.filter(id => id !== liked && id !== saved));
  await assert.rejects(publishDailyMix(client, original, dir), /找不到/);
  const result = await publishDailyMix(client, refreshed, dir);
  assert.deepEqual(await publishDailyMix(client, refreshed, dir), result);
  assert.equal(countCalls(client, 'likelist'), 4);
});

test('legacy previews are reselected and cached plans require a verified library before use', async t => {
  const dir = await state(t);
  const client = mock();
  const original = await previewDailyMix(client, spec, dir);
  const libraryCache = path.join(dir, 'daily-mix');
  const [file] = await fs.readdir(libraryCache);
  const cache = path.join(libraryCache, file);
  const plans = JSON.parse(await fs.readFile(cache, 'utf8'));
  const [entry] = Object.values(plans);
  delete entry.library_checked;
  delete entry.library_warnings;
  await fs.writeFile(cache, JSON.stringify(plans));

  const refreshed = await previewDailyMix(client, spec, dir);
  assert.equal(refreshed.plan_id, original.plan_id);
  assert.equal(countCalls(client, 'cloudsearch'), 2);
  client.liked = undefined;
  await assert.rejects(previewDailyMix(client, spec, dir), /无法完整核实/);
  await assert.rejects(publishDailyMix(client, refreshed, dir), /无法完整核实/);
  assert.equal(countCalls(client, 'playlist_create'), 0);
});

test('an unexpected create receipt ID or title never binds an unrelated playlist', async t => {
  const cases = [
    {receipt: {id: 499}, message: /无法验证目标歌单的计划标记/},
    {receipt: {id: 501, playlist: {id: 501, name: 'Unexpected title'}}, message: /创建歌单结果待确认/},
  ];
  for (const {receipt, message} of cases) {
    const dir = await state(t);
    const client = mock();
    const unrelated = {id: 499, name: 'Existing private playlist', privacy: 10, creator: {userId: 10}, trackIds: [{id: 99}]};
    client.remote.set(499, unrelated);
    client.createReceipt = receipt;
    const plan = await previewDailyMix(client, spec, dir);
    await assert.rejects(publishDailyMix(client, plan, dir), message);
    assert.equal(countCalls(client, 'playlist_tracks'), 0);
    assert.equal((await publishDailyMix(client, plan, dir)).playlist_id, 501);
    assert.equal(countCalls(client, 'playlist_create'), 1);
    assert.deepEqual(unrelated.trackIds, [{id: 99}]);
  }
});

test('ambiguous creation requires one owned marker match across all pages', async t => {
  const dir = await state(t);
  const client = mock();
  client.pageSize = 1;
  client.afterCreate = () => { throw new Error('response lost'); };
  const plan = await previewDailyMix(client, spec, dir);
  await assert.rejects(publishDailyMix(client, plan, dir), /结果待确认/);
  const priorListCalls = countCalls(client, 'user_playlist');
  const playlist = client.remote.get(500);
  client.remote.clear();
  client.remote.set(700, {...playlist, id: 700, creator: {userId: 9}});
  await assert.rejects(publishDailyMix(client, plan, dir), /找到 0 个/);
  client.remote.set(500, playlist);
  client.remote.set(800, {...playlist, id: 800});
  await assert.rejects(publishDailyMix(client, plan, dir), /找到 2 个/);
  assert.equal(countCalls(client, 'playlist_tracks'), 0);
  client.remote.delete(800);
  delete playlist.privacy;
  await assert.rejects(publishDailyMix(client, plan, dir), /私密状态/);
  assert.equal(countCalls(client, 'playlist_tracks'), 0);
  playlist.privacy = 10;
  client.detail = candidate => ({...candidate, name: undefined});
  await assert.rejects(publishDailyMix(client, plan, dir), /计划标记/);
  assert.equal(countCalls(client, 'playlist_tracks'), 0);
  client.detail = undefined;
  assert.equal((await publishDailyMix(client, plan, dir)).playlist_id, 500);
  assert.equal(countCalls(client, 'playlist_create'), 1);
  assert.equal(countCalls(client, 'user_playlist') - priorListCalls, 12);
});

test('a competing process waits for its live owner then recovers the saved intent after a crash', {timeout: 10000}, async t => {
  const dir = await state(t);
  const client = mock();
  const plan = await previewDailyMix(client, spec, dir);
  const moduleURL = new URL('../src/daily-mix.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import {publishDailyMix} from ${JSON.stringify(moduleURL)};
    const [directory, plan_id] = process.argv.slice(1);
    await publishDailyMix({async call(endpoint, args) {
      if (endpoint === 'login_status') return {data: {profile: {userId: 10}}};
      if (endpoint === 'likelist') return {ids: []};
      if (endpoint === 'user_playlist') return {playlist: [], more: false};
      if (endpoint !== 'playlist_create') throw new Error(endpoint);
      console.log(JSON.stringify(args));
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    }}, {plan_id}, directory);
  `, dir, plan.plan_id], {stdio: ['ignore', 'pipe', 'inherit']});
  t.after(() => child.kill('SIGKILL'));
  const exit = once(child, 'exit');
  const lines = createInterface({input: child.stdout});
  const [line] = await Promise.race([once(lines, 'line'), exit.then(([code]) => {
    throw new Error(`Publication process exited early (${code})`);
  })]);
  const {name, privacy} = JSON.parse(line);
  client.remote.set(501, {id: 501, name, privacy, creator: {userId: 10}, trackIds: []});
  const priorListCalls = countCalls(client, 'user_playlist');
  const competing = publishDailyMix(client, plan, dir);
  await delay(125);
  assert.equal(countCalls(client, 'user_playlist'), priorListCalls);
  assert.equal(countCalls(client, 'playlist_create'), 0);
  child.kill('SIGKILL');
  await exit;
  assert.equal((await competing).playlist_id, 501);
  assert.equal(countCalls(client, 'playlist_create'), 0);
  assert.equal(countCalls(client, 'playlist_tracks'), 1);
});
