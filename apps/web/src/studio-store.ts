import { create } from 'zustand';
import type { Binding, CanonicalParams, Shot, ShotSlotRole } from '@ai-drama-studio/contracts';
import { projectShotToNodes } from '@ai-drama-studio/domain';
import type { CanvasNode } from '@ai-drama-studio/domain';

export const shots: [Shot, ...Shot[]] = [
  {
    id: 'demo-station', episodeId: 'demo', position: 0, title: '雨后的站台',
    script: '夜雨刚停。许意在站台等一班已经停运的末车。',
    storyboard: '空站台，路灯在积水里拉出一条倒影。镜头沿铁轨缓慢推近。',
    dialogue: '广播：本站运营已经结束。',
    shotSize: 'wide', shotAngle: 'eye_level', durationSeconds: 5, status: 'draft', primaryArtifactId: null,
  },
  {
    id: 'demo-envelope', episodeId: 'demo', position: 1, title: '没有署名的信',
    script: '许意看到长椅上搁着一封没有署名的信。',
    storyboard: '俯拍深绿色长椅，牛皮纸信封边缘留着雨滴。',
    dialogue: '许意：这是谁留下的？',
    shotSize: 'close_up', shotAngle: 'overhead', durationSeconds: 4, status: 'draft', primaryArtifactId: null,
  },
  {
    id: 'demo-light', episodeId: 'demo', position: 2, title: '远处的灯',
    script: '隧道尽头亮起一盏灯，许意把信握在手里。',
    storyboard: '远处的光沿铁轨逼近，镜头切到人物侧脸。',
    dialogue: '',
    shotSize: 'medium', shotAngle: 'low_angle', durationSeconds: 6, status: 'draft', primaryArtifactId: null,
  },
];

type StudioState = {
  view: 'story' | 'canvas';
  preview: 'animatic' | 'render';
  shot: Shot;
  nodes: CanvasNode[];
  bindings: readonly Binding[];
  selectedNodeId: string | null;
  setView(view: StudioState['view']): void;
  setPreview(preview: StudioState['preview']): void;
  selectShot(shot: Shot): void;
  openCanvas(shot: Shot): void;
  selectNode(nodeId: string | null): void;
  saveParams(nodeId: string, params: CanonicalParams): void;
};

const demoNodes = shots.flatMap((shot) => projectShotToNodes(shot, []));
const demoBindings = shots.flatMap((shot) => {
  const ids = new Map<ShotSlotRole, string>();
  for (const node of demoNodes) {
    if (node.sourceShotId === shot.id && node.slotRole) ids.set(node.slotRole, node.id);
  }
  const inputs = [['script', 'keyframe', 'story'], ['keyframe', 'motion', 'image'], ['voice', 'motion', 'audio']] as const;
  return inputs.flatMap(([source, target, inputSlot]) => {
    const sourceNodeId = ids.get(source);
    const targetNodeId = ids.get(target);
    return sourceNodeId && targetNodeId ? [{ sourceNodeId, targetNodeId, inputSlot, position: 0 }] : [];
  });
});

export const useStudioStore = create<StudioState>()((set) => ({
  view: 'story',
  preview: 'animatic',
  shot: shots[0],
  nodes: demoNodes,
  bindings: demoBindings,
  selectedNodeId: null,
  setView: (view) => set({ view }),
  setPreview: (preview) => set({ preview }),
  selectShot: (shot) => set({ shot, selectedNodeId: null }),
  openCanvas: (shot) => set(({ nodes }) => ({
    shot,
    view: 'canvas',
    selectedNodeId: nodes.find((node) => node.sourceShotId === shot.id && node.slotRole === 'motion')?.id ?? null,
  })),
  selectNode: (selectedNodeId) => set({ selectedNodeId }),
  saveParams: (nodeId, params) => set(({ nodes }) => ({
    nodes: nodes.map((node) => node.id === nodeId && !node.state.pinned ? {
      ...node, params, state: { ...node.state, rev: node.state.rev + 1, dirty: true, status: 'draft' },
    } : node),
  })),
}));
