import { useState } from 'react';
import type { FormEvent } from 'react';
import { canonicalParamsSchema } from '@ai-drama-studio/contracts';
import type { CanonicalParams } from '@ai-drama-studio/contracts';

export function CanonicalParamForm({ params, pinned, disabled, onSave }: {
  params: CanonicalParams;
  pinned: boolean;
  disabled: boolean;
  onSave(params: CanonicalParams): Promise<boolean>;
}) {
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const entries = [...form.entries()].flatMap<[string, string | number | string[]]>(([key, value]) => {
      if (typeof value !== 'string' || !value.trim()) return [];
      const raw = value.trim();
      if (key === 'referenceArtifactIds') return [[key, raw.split(',').map((id) => id.trim()).filter(Boolean)]];
      if (['durationSeconds', 'seed', 'frameRate', 'steps'].includes(key)) return [[key, Number(raw)]];
      return [[key, raw]];
    });
    const result = canonicalParamsSchema.safeParse(Object.fromEntries(entries));
    if (!result.success) {
      setStatus(`请检查参数 ${result.error.issues.map((issue) => issue.path.join('.')).join('、')}`);
      return;
    }
    setSaving(true);
    setStatus('保存中…');
    try {
      const ok = await onSave(result.data);
      setStatus(ok ? '参数已保存' : '保存失败，请查看错误提示');
    } catch {
      setStatus('保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={disabled || saving || pinned}>
        <legend>生成参数</legend>
        <label>提示词<textarea name="prompt" rows={3} maxLength={8000} defaultValue={params.prompt} /></label>
        <label>反向提示词<textarea name="negativePrompt" rows={2} maxLength={2000} defaultValue={params.negativePrompt} /></label>
        <div className="form-grid">
          <label>画面比例<select name="aspectRatio" defaultValue={params.aspectRatio ?? ''}>
            <option value="">未设置</option>
            {['16:9', '9:16', '1:1', '4:3', '3:4'].map((ratio) => <option key={ratio}>{ratio}</option>)}
          </select></label>
          <label>分辨率<select name="resolution" defaultValue={params.resolution ?? ''}>
            <option value="">未设置</option>
            {['720p', '1080p', '2160p'].map((resolution) => <option key={resolution}>{resolution}</option>)}
          </select></label>
          <label>时长（秒）<input name="durationSeconds" type="number" min={1} max={120} defaultValue={params.durationSeconds} /></label>
          <label>帧率<select name="frameRate" defaultValue={params.frameRate ?? ''}>
            <option value="">未设置</option>
            {[24, 25, 30, 60].map((rate) => <option key={rate}>{rate}</option>)}
          </select></label>
          <label>随机种子<input name="seed" type="number" min={0} max={4294967295} defaultValue={params.seed} /></label>
          <label>步数<input name="steps" type="number" min={1} max={200} defaultValue={params.steps} /></label>
        </div>
        <label>参考产物标识<input name="referenceArtifactIds" placeholder="用逗号分隔" defaultValue={params.referenceArtifactIds?.join(', ')} /></label>
        <button className="primary" type="submit" disabled={saving || pinned}>{saving ? '保存中…' : '保存参数'}</button>
      </fieldset>
      {pinned && <p className="form-status">节点已锁定：请先取消锁定后再修改参数或重算。</p>}
      <p className="form-status" role="status">{status}</p>
    </form>
  );
}
