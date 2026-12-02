import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('real SDK handshake discovers 13 tools, validates inputs and requires a session', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const state = await fs.mkdtemp(path.join(os.tmpdir(), 'netease-mcp-'));
  const client = new Client({name: 'verification', version: '1.0.0'});
  const transport = new StdioClientTransport({command: process.execPath,
    args: [path.join(root, 'src', 'server.mjs')], env: {...process.env, NETEASE_STATE_DIR: state}});
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    assert.equal(tools.length, 13);
    assert.ok(tools.some(tool => tool.name === 'login_browser'));
    assert.equal(tools.find(tool => tool.name === 'download').inputSchema.properties.playback_fallback.default, true);
    const result = await client.callTool({name: 'status', arguments: {}});
    assert.equal(JSON.parse(result.content[0].text).logged_in, false);
    const daily = await client.callTool({name: 'daily', arguments: {}});
    assert.equal(daily.isError, true);
    assert.match(daily.content[0].text, /登录/);
    const bad = await client.callTool({name: 'download', arguments: {id: -1, output_dir: 'x'}});
    assert.equal(bad.isError, true);

    const preview = tools.find(tool => tool.name === 'daily_mix_preview');
    const publish = tools.find(tool => tool.name === 'daily_mix_publish');
    assert.deepEqual(preview.inputSchema.required, ['profile_id', 'date', 'genres']);
    assert.equal(preview.inputSchema.properties.count.default, 20);
    assert.equal(preview.inputSchema.properties.exploration_count.default, 0);
    assert.deepEqual(preview.inputSchema.properties.genres.items.properties.exclude_song_ids.default, []);
    assert.deepEqual(publish.inputSchema.required, ['plan_id']);
    assert.equal(publish.annotations.readOnlyHint, false);
    assert.equal(publish.annotations.destructiveHint, false);
    assert.equal(publish.annotations.idempotentHint, true);

    const spec = {profile_id: 'evenings', date: '2026-12-02', genres: [{name: 'Dream Pop'}]};
    for (const [changes, message] of [
      [{date: '2026-02-29'}, /date/],
      [{genres: []}, /genres/],
      [{genres: [{name: 'Dream Pop'}, {name: 'Ｄｒｅａｍ  Pop'}]}, /genres/],
      [{genres: [{name: '__proto__'}]}, /genres/],
      [{genres: [{name: 'Dream Pop', exclude_song_ids: [-1]}]}, /exclude_song_ids/],
      [{genres: [{name: 'Dream Pop', exclude_song_ids: Array.from({length: 101}, (_, i) => i + 1)}]}, /exclude_song_ids/],
      [{genres: [{name: 'Dream Pop'}, {name: 'Shoegaze'}], count: 1}, /count/],
      [{count: 2, exploration_count: 3}, /exploration_count/],
    ]) {
      const invalid = await client.callTool({name: preview.name, arguments: {...spec, ...changes}});
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, message);
    }
    const badPlan = await client.callTool({name: publish.name, arguments: {plan_id: '../session.json'}});
    assert.equal(badPlan.isError, true);
    assert.match(badPlan.content[0].text, /plan_id/);
    for (const request of [
      {name: preview.name, arguments: spec},
      {name: publish.name, arguments: {plan_id: 'a'.repeat(64)}},
    ]) {
      const unauthenticated = await client.callTool(request);
      assert.equal(unauthenticated.isError, true);
      assert.match(unauthenticated.content[0].text, /登录/);
    }
    assert.deepEqual(await fs.readdir(state), []);
  } finally { await client.close(); await fs.rm(state, {recursive: true, force: true}); }
});
