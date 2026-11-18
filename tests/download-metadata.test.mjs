import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Music} from '../src/core.mjs';

// Untagged FLAC STREAMINFO and MPEG-1 Layer III frames.
const flac = Buffer.from('664c614380000022100010000000000000000ac442f000001000' + '00'.repeat(16), 'hex');
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0x64]);
const mp3 = Buffer.concat([frame, frame, frame, frame]);

for (const [format, bytes, fallback] of [['flac', flac, true], ['mp3', mp3, false]]) {
  test(`download writes player-readable metadata to ${format} and removes ID from filename`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'music-tags-'));
    t.after(() => fs.rm(dir, {recursive: true, force: true}));
    t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
    const payload = {id: 42, code: 200, url: 'https://m1.music.126.net/audio', size: bytes.length, time: 180000,
      md5: createHash('md5').update(bytes).digest('hex')};
    const song = {id: 42, name: '潮汐', ar: [{name: '歌手甲'}, {name: 'Sød Ven'}],
      al: {name: '夜航'}, no: 2, dt: 180000};
    const m = new Music({
      song_download_url_v1: async () => ({body: {data: fallback ? null : payload}}),
      downlist_player_url: async () => ({body: {data: [payload]}}),
      song_detail: async () => ({body: {songs: [song]}}),
    }, {cookie: 'test'});
    const result = await m.download({id: 42, output_dir: dir});
    assert.equal(path.basename(result.path), `歌手甲,Sød Ven - 潮汐.${format}`);
    const {File} = await import('node-taglib-sharp');
    const audio = File.createFromPath(result.path);
    try {
      assert.equal(audio.tag.title, song.name);
      assert.deepEqual(audio.tag.performers, song.ar.map(artist => artist.name));
      assert.equal(audio.tag.album, song.al.name);
      assert.equal(audio.tag.track, 2);
    } finally { audio.dispose(); }
    assert.equal(result.bytes, (await fs.stat(result.path)).size);
    const taggedBytes = await fs.readFile(result.path);
    await assert.rejects(m.download({id: 42, output_dir: dir}), {code: 'EEXIST'});
    assert.deepEqual(await fs.readFile(result.path), taggedBytes);
    assert.deepEqual(await fs.readdir(dir), [path.basename(result.path)]);
  });
}
