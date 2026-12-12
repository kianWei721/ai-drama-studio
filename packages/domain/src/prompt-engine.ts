import type {
  DirectorPresetId, Look, MediaKind, Place, Prop, Shot,
} from '@ai-drama-studio/contracts';

export type DirectorPresetSpec = {
  readonly id: DirectorPresetId;
  readonly label: string;
  readonly summary: string;
  readonly craftPrompt: string;
};

// 仅收录经阶段 0 实测达成的高性价比色调/景别/景深预设，不靠纯文本赌极端机位。
export const DIRECTOR_PRESETS: Readonly<Record<DirectorPresetId, DirectorPresetSpec>> = {
  cinematic_close: {
    id: 'cinematic_close',
    label: '电影特写',
    summary: '85mm 浅景深 · 柔和侧光',
    craftPrompt: '85mm 定焦，f/1.8 大光圈，浅景深背景虚化，中近景平视，柔和侧光勾勒轮廓',
  },
  lonely_wide: {
    id: 'lonely_wide',
    label: '孤独全景',
    summary: '35mm 深景深 · 空间留白',
    craftPrompt: '35mm 镜头，f/8 深景深前后景清晰，大面积环境留白，冷调环境光',
  },
  vintage_soft: {
    id: 'vintage_soft',
    label: '复古柔光',
    summary: '50mm 柔光罩 · 暖米低对比',
    craftPrompt: '50mm 镜头，f/1.4 极浅景深，柔光罩漫射光源，暖米色调，低对比柔和过渡',
  },
  cold_hard: {
    id: 'cold_hard',
    label: '冷峻硬光',
    summary: '50mm 单侧硬光 · 冷蓝高对比',
    craftPrompt: '50mm 镜头，单侧硬质光源形成明暗分割，冷蓝色调，高对比电影布光',
  },
};

export type CastSubject = {
  readonly characterName: string;
  readonly characterDescription: string;
  readonly variantName?: string;
  readonly variantDescription?: string;
};

export type PromptComposeInput = {
  readonly shot: Pick<Shot, 'title' | 'storyboard' | 'shotSize' | 'shotAngle'>;
  readonly cast?: readonly CastSubject[];
  readonly look?: Pick<Look, 'name' | 'description' | 'palette' | 'lighting'> | null;
  readonly place?: Pick<Place, 'name' | 'description'> | null;
  readonly props?: readonly Pick<Prop, 'name' | 'description'>[];
  readonly presetId?: DirectorPresetId | null;
  readonly mediaKind: Extract<MediaKind, 'image' | 'video'>;
  readonly isDraftVideo?: boolean;
};

export function composeShotPrompt(input: PromptComposeInput): string {
  const sections: string[] = [];

  if (input.cast && input.cast.length > 0) {
    const castDesc = input.cast.map((member) => {
      const details = [member.characterDescription.trim(), member.variantDescription?.trim()]
        .filter(Boolean)
        .join('，');
      const roleTag = member.variantName ? `${member.characterName}（${member.variantName}）` : member.characterName;
      return details ? `${roleTag}：${details}` : roleTag;
    }).join('；');
    sections.push(`出场角色：${castDesc}。`);
  }

  if (input.place) {
    const placeDetail = input.place.description.trim();
    sections.push(placeDetail ? `场景：${input.place.name}，${placeDetail}。` : `场景：${input.place.name}。`);
  }

  if (input.props && input.props.length > 0) {
    const propDesc = input.props.map((item) => {
      const detail = item.description.trim();
      return detail ? `${item.name}（${detail}）` : item.name;
    }).join('、');
    sections.push(`关键道具：${propDesc}。`);
  }

  const brief = input.shot.storyboard.trim() || input.shot.title.trim();
  sections.push(`镜头画面：${brief}（景别 ${input.shot.shotSize}，机位 ${input.shot.shotAngle}）。`);

  if (input.presetId) {
    const preset = DIRECTOR_PRESETS[input.presetId];
    if (preset) sections.push(`摄影控制：${preset.craftPrompt}。`);
  }

  if (input.look) {
    const lookParts = [input.look.description.trim(), input.look.palette.trim(), input.look.lighting.trim()]
      .filter(Boolean);
    if (lookParts.length > 0) sections.push(`全剧视觉风格（${input.look.name}）：${lookParts.join('，')}。`);
  }

  if (input.mediaKind === 'video' && input.isDraftVideo) {
    // 源自视频实测边界：草稿/轻量 I2V 避免大幅推镜导致穿模，优先固定机位微动。
    sections.push('动态约束：固定机位，人物轻度自然微动与呼吸，保持面部特征、眼镜与服饰稳定不变形。');
  }

  return sections.join('\n');
}
