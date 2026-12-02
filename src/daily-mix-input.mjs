import {z} from 'zod';

export const DAILY_MIX_PLAN_ID_PATTERN = /^[a-f0-9]{64}$/;

const trackId = z.number().int().positive().safe();
const label = z.string().max(80).regex(/^[^\x00-\x1f\x7f-\x9f\u2028\u2029]+$/).trim().min(1);
const genre = z.object({
  name: label.describe('要搜索的子流派或主题名称'),
  aliases: z.array(label).max(3).default([]).describe('已知的别名，可用于搜索同一流派'),
  weight: z.number().positive().max(1000).default(1).describe('该流派的相对配额权重'),
  seed_song_ids: z.array(trackId).max(5).default([]).describe('该流派的已知种子曲目 ID'),
  exclude_song_ids: z.array(trackId).max(100).default([]).describe('仅在该流派下排除的曲目 ID'),
  style_tag_id: trackId.optional().describe('经用户核实且与该流派对应的网易云风格标签 ID'),
}).strict();

export const dailyMixPreviewInput = z.object({
  profile_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).describe('自定义混合配置的本地标识'),
  date: z.string().date().regex(/^(?!0000)/).describe('用户本地日期，格式为 YYYY-MM-DD'),
  genres: z.array(genre).min(1).max(20).describe('名称互不重复的流派或主题'),
  count: z.number().int().min(1).max(100).default(20).describe('目标曲目数，至少等于流派数'),
  exploration_count: z.number().int().min(0).max(100).default(0).describe('探索曲目数，最多为 count'),
  exclude_recent: z.boolean().default(false).describe('是否排除同一混合配置在此前七天已发布的曲目'),
}).strict();

export const dailyMixPublishInput = z.object({
  plan_id: z.string().regex(DAILY_MIX_PLAN_ID_PATTERN).describe('daily_mix_preview 返回的本地计划 ID'),
}).strict();

export function parseDailyMixPreview(args) {
  const spec = dailyMixPreviewInput.parse(args);
  const names = spec.genres.map(({name}) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase());
  if (new Set(names).size !== names.length) throw new Error('genres 中的流派名称必须互不重复。');
  if (names.some(name => ['__proto__', 'prototype', 'constructor'].includes(name))) {
    throw new Error('genres 中存在保留的流派名称。');
  }
  if (spec.count < spec.genres.length) throw new Error('count 不能小于 genres 的数量。');
  if (spec.exploration_count > spec.count) throw new Error('exploration_count 不能大于 count。');
  return spec;
}
