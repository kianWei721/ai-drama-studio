import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeShotPrompt, DIRECTOR_PRESETS } from '../src/prompt-engine.ts';

test('四段拼接完整包含角色变体、场景道具、导演预设与全剧风格', () => {
  const prompt = composeShotPrompt({
    shot: { title: '雨夜站台', storyboard: '空站台积水映出冷白路灯', shotSize: 'wide', shotAngle: 'eye_level' },
    cast: [{
      characterName: '林砚',
      characterDescription: '二十八岁男性，银色细框眼镜',
      variantName: '深灰风衣',
      variantDescription: '深灰长款风衣配黑高领',
    }],
    place: { name: '停运站台', description: '积水反光、铁轨空旷' },
    props: [{ name: '无名信封', description: '牛皮纸带雨滴' }],
    look: { name: '冷灰胶片', description: '写实电影摄影', palette: '冷灰配暖橙点缀', lighting: '柔和明暗过渡' },
    presetId: 'cold_hard',
    mediaKind: 'image',
  });

  assert.match(prompt, /出场角色：林砚（深灰风衣）：二十八岁男性，银色细框眼镜，深灰长款风衣配黑高领。/);
  assert.match(prompt, /场景：停运站台，积水反光、铁轨空旷。/);
  assert.match(prompt, /关键道具：无名信封（牛皮纸带雨滴）。/);
  assert.match(prompt, /镜头画面：空站台积水映出冷白路灯（景别 wide，机位 eye_level）。/);
  assert.match(prompt, new RegExp(DIRECTOR_PRESETS.cold_hard.craftPrompt));
  assert.match(prompt, /全剧视觉风格（冷灰胶片）：写实电影摄影，冷灰配暖橙点缀，柔和明暗过渡。/);
  assert.doesNotMatch(prompt, /动态约束/);
});

test('草稿视频自动附加固定机位轻度微动约束，降低穿模风险', () => {
  const prompt = composeShotPrompt({
    shot: { title: '特写', storyboard: '人物抬头看窗外', shotSize: 'close', shotAngle: 'eye_level' },
    mediaKind: 'video',
    isDraftVideo: true,
  });
  assert.match(prompt, /动态约束：固定机位，人物轻度自然微动与呼吸/);
});
