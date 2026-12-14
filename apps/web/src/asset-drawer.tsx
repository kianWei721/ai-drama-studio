import { useEffect, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import type { DirectorPresetId } from '@ai-drama-studio/contracts';
import { isRunInFlight, isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';

type DrawerTab = 'characters' | 'look_preset';

export function AssetDrawer() {
  const open = useStudioStore((state) => state.assetDrawerOpen);
  const setOpen = useStudioStore((state) => state.setAssetDrawerOpen);
  const productionId = useStudioStore((state) => state.productionId);
  const shots = useStudioStore((state) => state.shots);
  const selectedShotId = useStudioStore((state) => state.selectedShotId);
  const characters = useStudioStore((state) => state.characters);
  const looks = useStudioStore((state) => state.looks);
  const directorPresets = useStudioStore((state) => state.directorPresets);
  const artifactUrls = useStudioStore((state) => state.artifactUrls);
  const busy = useStudioStore((state) => state.busy);
  const activeRun = useStudioStore((state) => state.activeRun);
  const role = useStudioStore((state) => state.role);
  const connection = useStudioStore((state) => state.connection);

  const addCharacter = useStudioStore((state) => state.addCharacter);
  const addCharacterVariant = useStudioStore((state) => state.addCharacterVariant);
  const removeCharacter = useStudioStore((state) => state.removeCharacter);
  const addLook = useStudioStore((state) => state.addLook);
  const uploadReferenceFile = useStudioStore((state) => state.uploadReferenceFile);
  const applyCastToShot = useStudioStore((state) => state.applyCastToShot);

  const [tab, setTab] = useState<DrawerTab>('characters');
  const [selectedVariantIds, setSelectedVariantIds] = useState<string[]>([]);
  const [selectedLookId, setSelectedLookId] = useState<string>('');
  const [selectedPresetId, setSelectedPresetId] = useState<DirectorPresetId | ''>('');

  const [charName, setCharName] = useState('');
  const [charDesc, setCharDesc] = useState('');

  const [activeCharForVariant, setActiveCharForVariant] = useState<string | null>(null);
  const [variantName, setVariantName] = useState('');
  const [variantDesc, setVariantDesc] = useState('');
  const [pendingRefIds, setPendingRefIds] = useState<string[]>([]);

  const [lookName, setLookName] = useState('');
  const [lookPalette, setLookPalette] = useState('');
  const [lookLighting, setLookLighting] = useState('');
  const [lookDesc, setLookDesc] = useState('');

  const binding = useStudioStore(state => selectedShotId ? state.casts[selectedShotId] : undefined);
  const currentShot = shots.find((s) => s.id === selectedShotId);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const canDeleteCharacter = connection === 'demo' || role === 'owner';
  const disabled = busy || isRunInFlight(activeRun) || readOnly;
  const [confirmForceId, setConfirmForceId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  useEffect(() => {
    setSelectedVariantIds(binding?.variantIds ?? []);
    setSelectedLookId(binding?.lookId ?? '');
    setSelectedPresetId(binding?.presetId ?? '');
    setPendingRefIds([]);
    setActiveCharForVariant(null);
    setConfirmForceId(null);
  }, [productionId, selectedShotId, binding, open]);

  useEffect(() => {
    const validIds = new Set(characters.flatMap((c) => c.variants.map((v) => v.id)));
    setSelectedVariantIds((prev) => prev.filter((id) => validIds.has(id)));
  }, [characters]);

  useEffect(() => {
    if (selectedLookId && !looks.some((look) => look.id === selectedLookId)) {
      setSelectedLookId('');
    }
  }, [looks, selectedLookId]);

  if (!open) return null;

  function toggleVariant(variantId: string) {
    setSelectedVariantIds((prev) =>
      prev.includes(variantId) ? prev.filter((id) => id !== variantId) : [...prev, variantId],
    );
  }

  async function handleCreateCharacter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await addCharacter(charName, charDesc);
    if (created) {
      setCharName('');
      setCharDesc('');
      setActiveCharForVariant(created.id);
    }
  }

  async function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const uploaded = await uploadReferenceFile(file);
    if (uploaded) {
      setPendingRefIds((prev) => [...new Set([...prev, uploaded.artifactId])].slice(0, 4));
    }
  }

  async function handleCreateVariant(event: FormEvent<HTMLFormElement>, characterId: string) {
    event.preventDefault();
    const ok = await addCharacterVariant(characterId, variantName, variantDesc, pendingRefIds);
    if (ok) {
      setVariantName('');
      setVariantDesc('');
      setPendingRefIds([]);
      setActiveCharForVariant(null);
    }
  }

  async function handleCreateLook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await addLook(lookName, lookDesc, lookPalette, lookLighting);
    if (created) {
      setLookName('');
      setLookPalette('');
      setLookLighting('');
      setLookDesc('');
      setSelectedLookId(created.id);
    }
  }

  async function handleDeleteCharacter(characterId: string, force = false) {
    const result = await removeCharacter(characterId, force);
    if (result === 'in_use') {
      setConfirmForceId(characterId);
    } else if (result === 'deleted') {
      setConfirmForceId(null);
    }
  }

  async function handleApplyToShot() {
    if (!currentShot) return;
    const ok = await applyCastToShot(currentShot.id, {
      variantIds: selectedVariantIds, placeId: binding?.placeId ?? null, propIds: binding?.propIds ?? [],
      lookId: selectedLookId || null,
      presetId: selectedPresetId || null,
    });
    if (ok) setOpen(false);
  }

  return (
    <div className="asset-drawer-backdrop" onClick={() => setOpen(false)}>
      <aside
        className="asset-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="角色圣经与风格库"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="drawer-header">
          <div>
            <p className="eyebrow">项目资产库 · 角色圣经</p>
            <h2>角色、风格与导演预设</h2>
          </div>
          <button className="ghost" type="button" onClick={() => setOpen(false)}>关闭</button>
        </header>

        <div className="segmented drawer-tabs" role="tablist" aria-label="资产分类">
          <button type="button" role="tab" aria-selected={tab === 'characters'} aria-pressed={tab === 'characters'}
            onClick={() => setTab('characters')}>
            角色圣经（{characters.length}）
          </button>
          <button type="button" role="tab" aria-selected={tab === 'look_preset'} aria-pressed={tab === 'look_preset'}
            onClick={() => setTab('look_preset')}>
            全剧风格与预设（{looks.length}）
          </button>
        </div>

        <div className="drawer-body">
          {!productionId ? (
            <div className="empty-state">
              <strong>请先创建作品并完成拆镜</strong>
              <p>角色与风格资产按作品维度隔离管理，拆镜后即可录入角色定妆照并绑定到任意镜头。</p>
            </div>
          ) : tab === 'characters' ? (
            <>
              <form className="asset-form" onSubmit={(event) => void handleCreateCharacter(event)}>
                <h3>新建角色</h3>
                <div className="form-grid">
                  <label>角色名
                    <input name="charName" value={charName} onChange={(e) => setCharName(e.target.value)}
                      placeholder="例如：阿明" maxLength={60} required />
                  </label>
                  <label>外貌与性格锚点
                    <input name="charDesc" value={charDesc} onChange={(e) => setCharDesc(e.target.value)}
                      placeholder="黑框眼镜、深蓝帆布外套、左眉尾细疤" maxLength={400} />
                  </label>
                </div>
                <button className="primary" type="submit" disabled={disabled || !charName.trim()}>新建角色</button>
              </form>

              {characters.length === 0 ? (
                <p className="form-status">暂无角色。先新建角色，再上传定妆参考图并创建装扮变体。</p>
              ) : (
                <div className="asset-list">
                  {characters.map((character) => (
                    <section key={character.id} className="asset-card">
                      <div className="asset-card-head">
                        <div>
                          <strong>{character.name}</strong>
                          {character.description && <p className="form-status">{character.description}</p>}
                        </div>
                        <div className="asset-card-actions">
                          <button className="ghost" type="button" disabled={disabled}
                            onClick={() => {
                              setActiveCharForVariant(activeCharForVariant === character.id ? null : character.id);
                              setPendingRefIds([]);
                            }}>
                            {activeCharForVariant === character.id ? '收起' : '+ 装扮/参考图'}
                          </button>
                          {confirmForceId === character.id ? (
                            <>
                              <button className="primary" type="button" disabled={disabled || !canDeleteCharacter}
                                onClick={() => void handleDeleteCharacter(character.id, true)}>
                                确认强制解除并删除
                              </button>
                              <button className="ghost" type="button" disabled={busy}
                                onClick={() => setConfirmForceId(null)}>
                                取消
                              </button>
                            </>
                          ) : (
                            <button className="ghost" type="button" disabled={disabled || !canDeleteCharacter}
                              title={canDeleteCharacter ? undefined : '仅工作区所有者可删除角色资产'}
                              onClick={() => void handleDeleteCharacter(character.id, false)}>
                              删除
                            </button>
                          )}
                        </div>
                      </div>

                      {character.variants.length > 0 && (
                        <div className="variant-list">
                          {character.variants.map((variant) => {
                            const checked = selectedVariantIds.includes(variant.id);
                            return (
                              <label key={variant.id} className={`variant-row${checked ? ' variant-selected' : ''}`}>
                                <input type="checkbox" checked={checked} onChange={() => toggleVariant(variant.id)} />
                                <div className="variant-info">
                                  <strong>{variant.name}</strong>
                                  {variant.description && <small>{variant.description}</small>}
                                  <small>参考图 {variant.referenceArtifactIds.length} 张</small>
                                </div>
                                {variant.referenceArtifactIds.length > 0 && (
                                  <div className="ref-thumb-row">
                                    {variant.referenceArtifactIds.map((artId) => {
                                      const src = artifactUrls[artId];
                                      return src ? (
                                        <img key={artId} className="ref-thumb" src={src} alt={`${character.name}-${variant.name}`} />
                                      ) : null;
                                    })}
                                  </div>
                                )}
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {activeCharForVariant === character.id && (
                        <form className="variant-form" onSubmit={(event) => void handleCreateVariant(event, character.id)}>
                          <div className="form-grid">
                            <label>装扮 / 状态名
                              <input name="variantName" value={variantName} onChange={(e) => setVariantName(e.target.value)}
                                placeholder="例如：雨夜常服 / 战损装" maxLength={60} required />
                            </label>
                            <label>服装与状态描述
                              <input name="variantDesc" value={variantDesc} onChange={(e) => setVariantDesc(e.target.value)}
                                placeholder="淋湿的深蓝帆布外套、怀抱牛皮纸信封" maxLength={400} />
                            </label>
                          </div>
                          <label className="upload-field">
                            上传定妆参考图（PNG / JPEG / WebP，≤ 5 MB）
                            <input type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled}
                              onChange={(event) => void handleFileSelect(event)} />
                          </label>
                          {pendingRefIds.length > 0 && (
                            <div className="ref-thumb-row">
                              {pendingRefIds.map((artId) => (
                                <img key={artId} className="ref-thumb" src={artifactUrls[artId]} alt="待绑定参考图" />
                              ))}
                            </div>
                          )}
                          <button className="primary" type="submit" disabled={disabled || !variantName.trim()}>
                            保存装扮变体
                          </button>
                        </form>
                      )}
                    </section>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <form className="asset-form" onSubmit={(event) => void handleCreateLook(event)}>
                <h3>新建全剧风格（Look）</h3>
                <div className="form-grid">
                  <label>风格名称
                    <input name="lookName" value={lookName} onChange={(e) => setLookName(e.target.value)}
                      placeholder="例如：冷蓝雨夜写实" maxLength={60} required />
                  </label>
                  <label>色调 / 调色
                    <input name="lookPalette" value={lookPalette} onChange={(e) => setLookPalette(e.target.value)}
                      placeholder="冷蓝暗部与暖黄街灯对比" maxLength={200} />
                  </label>
                </div>
                <div className="form-grid">
                  <label>光影设定
                    <input name="lookLighting" value={lookLighting} onChange={(e) => setLookLighting(e.target.value)}
                      placeholder="湿润路面反光、柔焦侧逆光" maxLength={200} />
                  </label>
                  <label>画面风格说明
                    <input name="lookDesc" value={lookDesc} onChange={(e) => setLookDesc(e.target.value)}
                      placeholder="35mm 胶片颗粒、实拍电影质感" maxLength={400} />
                  </label>
                </div>
                <button className="primary" type="submit" disabled={disabled || !lookName.trim()}>保存全剧风格</button>
              </form>

              <section className="drawer-section">
                <h3>选择本镜全剧风格</h3>
                <div className="preset-grid">
                  <label className={`preset-card${selectedLookId === '' ? ' preset-selected' : ''}`}>
                    <input type="radio" name="selectedLook" checked={selectedLookId === ''}
                      onChange={() => setSelectedLookId('')} />
                    <div><strong>不附加全剧风格</strong><small>仅使用分镜原文与角色设定</small></div>
                  </label>
                  {looks.map((look) => (
                    <label key={look.id} className={`preset-card${selectedLookId === look.id ? ' preset-selected' : ''}`}>
                      <input type="radio" name="selectedLook" checked={selectedLookId === look.id}
                        onChange={() => setSelectedLookId(look.id)} />
                      <div>
                        <strong>{look.name}</strong>
                        <small>{[look.palette, look.lighting, look.description].filter(Boolean).join(' · ') || '自定义风格'}</small>
                      </div>
                    </label>
                  ))}
                </div>
              </section>

              <section className="drawer-section">
                <h3>导演预设（景深与影调控制）</h3>
                <div className="preset-grid">
                  <label className={`preset-card${selectedPresetId === '' ? ' preset-selected' : ''}`}>
                    <input type="radio" name="directorPreset" checked={selectedPresetId === ''}
                      onChange={() => setSelectedPresetId('')} />
                    <div><strong>无导演预设</strong><small>不额外叠加镜头风格词</small></div>
                  </label>
                  {directorPresets.map((preset) => (
                    <label key={preset.id} className={`preset-card${selectedPresetId === preset.id ? ' preset-selected' : ''}`}>
                      <input type="radio" name="directorPreset" checked={selectedPresetId === preset.id}
                        onChange={() => setSelectedPresetId(preset.id)} />
                      <div>
                        <strong>{preset.label}</strong>
                        <small>{preset.summary}</small>
                      </div>
                    </label>
                  ))}
                </div>
              </section>
            </>
          )}
        </div>

        <footer className="drawer-footer">
          <div className="drawer-summary">
            <strong>{currentShot ? `目标镜头：${currentShot.title}` : '未选中镜头'}</strong>
            <small>
              已选变体 {selectedVariantIds.length} 个
              {selectedLookId ? ` · 风格：${looks.find((l) => l.id === selectedLookId)?.name ?? ''}` : ''}
              {selectedPresetId ? ` · 预设：${directorPresets.find((p) => p.id === selectedPresetId)?.label ?? ''}` : ''}
            </small>
          </div>
          <button
            className="primary"
            type="button"
            disabled={disabled || !currentShot || (!binding && selectedVariantIds.length === 0 && !selectedLookId && !selectedPresetId)}
            onClick={() => void handleApplyToShot()}
          >
            应用到当前镜头
          </button>
        </footer>
      </aside>
    </div>
  );
}
