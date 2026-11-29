// Lightweight schema and continuity validator for global director-plan.json.

export const TRANSITION_TYPES = Object.freeze([
  'zoom_in',
  'pull_back',
  'camera_pan',
  'morph',
  'match_cut',
  'intentional_cut',
]);

export const SHOT_SIZES = Object.freeze([
  'wide',
  'medium',
  'close',
  'minimal_pause',
]);

export const MAX_INTENTIONAL_CUT_RATIO = 0.30;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveBeatMatch(beats, ref) {
  if (!nonEmptyString(ref)) return null;
  const trimmed = ref.trim();
  return beats.find(b => b.id === trimmed || b.beatId === trimmed) || null;
}

export function validateDirectorPlan(plan, beats) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('导演总谱必须是 JSON 对象');
  }
  if (!Array.isArray(beats) || beats.length === 0) {
    throw new Error('缺少有效时间轴段落 beats');
  }

  // 1. world
  const validWorld = nonEmptyString(plan.world) || (
    plan.world && typeof plan.world === 'object' && !Array.isArray(plan.world) &&
    Object.values(plan.world).some(nonEmptyString)
  );
  if (!validWorld) {
    throw new Error('director-plan.world 必须提供非空视觉世界观描述与坐标空间规划');
  }

  // 2. paletteSemantics
  const palette = plan.paletteSemantics;
  if (!palette || typeof palette !== 'object' || Array.isArray(palette)) {
    throw new Error('director-plan.paletteSemantics 必须是颜色到概念语义的键值映射对象');
  }
  const paletteEntries = Object.entries(palette).filter(([k, v]) => nonEmptyString(k) && nonEmptyString(v));
  if (paletteEntries.length === 0) {
    throw new Error('director-plan.paletteSemantics 至少需要定义一组颜色语义映射');
  }

  // 3. persistentCast (2-5 core persistent objects)
  if (!Array.isArray(plan.persistentCast) || plan.persistentCast.length < 2 || plan.persistentCast.length > 5) {
    throw new Error('director-plan.persistentCast 必须包含 2 到 5 个全片复用的常驻核心对象');
  }
  const castIds = new Set();
  for (let i = 0; i < plan.persistentCast.length; i++) {
    const item = plan.persistentCast[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`persistentCast[${i}] 必须是对象`);
    }
    if (!nonEmptyString(item.id)) throw new Error(`persistentCast[${i}].id 不能为空`);
    if (castIds.has(item.id.trim())) throw new Error(`persistentCast 中存在重复 id：${item.id}`);
    castIds.add(item.id.trim());
    if (!nonEmptyString(item.name)) throw new Error(`persistentCast[${i}].name 不能为空`);
    if (!nonEmptyString(item.visualForm)) throw new Error(`persistentCast[${i}].visualForm 不能为空`);
    if (!Array.isArray(item.appearsInBeats) || item.appearsInBeats.length === 0) {
      throw new Error(`persistentCast[${i}].appearsInBeats 必须是非空数组`);
    }
    for (const ref of item.appearsInBeats) {
      if (!resolveBeatMatch(beats, ref)) {
        throw new Error(`persistentCast[${i}] 引用了不存在的段落：${ref}`);
      }
    }
  }

  // 4. transitions (length === beats.length - 1)
  const expectedTransitions = Math.max(0, beats.length - 1);
  if (!Array.isArray(plan.transitions) || plan.transitions.length !== expectedTransitions) {
    throw new Error(`director-plan.transitions 长度必须等于 beats.length - 1（期望 ${expectedTransitions}，实际 ${Array.isArray(plan.transitions) ? plan.transitions.length : '非数组'}）`);
  }
  let intentionalCutCount = 0;
  for (let i = 0; i < plan.transitions.length; i++) {
    const tr = plan.transitions[i];
    if (!tr || typeof tr !== 'object') throw new Error(`transitions[${i}] 必须是对象`);
    const expectedFrom = beats[i];
    const expectedTo = beats[i + 1];
    const fromBeat = resolveBeatMatch(beats, tr.from);
    const toBeat = resolveBeatMatch(beats, tr.to);
    if (!fromBeat || fromBeat.id !== expectedFrom.id) {
      throw new Error(`transitions[${i}].from 必须是 ${expectedFrom.beatId || expectedFrom.id}（或 ${expectedFrom.id}）`);
    }
    if (!toBeat || toBeat.id !== expectedTo.id) {
      throw new Error(`transitions[${i}].to 必须是 ${expectedTo.beatId || expectedTo.id}（或 ${expectedTo.id}）`);
    }
    if (!TRANSITION_TYPES.includes(tr.type)) {
      throw new Error(`transitions[${i}].type 无效：${tr.type}（可选：${TRANSITION_TYPES.join(' | ')}）`);
    }
    if (!Array.isArray(tr.carryOverIds)) {
      throw new Error(`transitions[${i}].carryOverIds 必须是数组`);
    }
    for (const cid of tr.carryOverIds) {
      if (!nonEmptyString(cid) || !castIds.has(cid.trim())) {
        throw new Error(`transitions[${i}].carryOverIds 引用了未在 persistentCast 中声明的对象：${cid}`);
      }
    }
    if (['zoom_in', 'pull_back', 'camera_pan', 'morph'].includes(tr.type) && tr.carryOverIds.length === 0) {
      throw new Error(`transitions[${i}]（${tr.type}）必须至少声明 1 个跨越边界保持连续的 carryOverIds`);
    }
    if (!nonEmptyString(tr.description)) {
      throw new Error(`transitions[${i}].description 不能为空，请描述具体镜头或形变桥接动作`);
    }
    if (tr.type === 'intentional_cut') intentionalCutCount++;
  }
  if (expectedTransitions > 0 && intentionalCutCount / expectedTransitions > MAX_INTENTIONAL_CUT_RATIO + 1e-9) {
    throw new Error(`intentional_cut 占比过高（${intentionalCutCount}/${expectedTransitions} > 30%），请改用 zoom_in / pull_back / camera_pan / morph / match_cut 保持画面连续`);
  }

  // 5. beatDirections (one per beat)
  if (!Array.isArray(plan.beatDirections) || plan.beatDirections.length !== beats.length) {
    throw new Error(`director-plan.beatDirections 长度必须等于段落数 ${beats.length}`);
  }
  for (let i = 0; i < plan.beatDirections.length; i++) {
    const dir = plan.beatDirections[i];
    if (!dir || typeof dir !== 'object') throw new Error(`beatDirections[${i}] 必须是对象`);
    const ref = dir.beatId ?? dir.id;
    const matched = resolveBeatMatch(beats, ref);
    if (!matched || matched.id !== beats[i].id) {
      throw new Error(`beatDirections[${i}] 必须对应段落 ${beats[i].beatId || beats[i].id}（或 ${beats[i].id}）`);
    }
    const shotSize = dir.shotSize ?? dir.framing;
    if (!SHOT_SIZES.includes(shotSize)) {
      throw new Error(`beatDirections[${i}].shotSize 无效：${shotSize}（可选：${SHOT_SIZES.join(' | ')}）`);
    }
    const actions = dir.actions ?? dir.verbActions;
    const validActions = nonEmptyString(actions) || (Array.isArray(actions) && actions.length > 0 && actions.every(nonEmptyString));
    if (!validActions) {
      throw new Error(`beatDirections[${i}].actions 必须提供非空核心动词动作链`);
    }
    if (dir.pause !== undefined && typeof dir.pause !== 'boolean') {
      throw new Error(`beatDirections[${i}].pause 必须是布尔值`);
    }
  }

  return {
    valid: true,
    castCount: castIds.size,
    transitionCount: expectedTransitions,
    intentionalCutCount,
    intentionalCutRatio: expectedTransitions > 0 ? Number((intentionalCutCount / expectedTransitions).toFixed(3)) : 0,
  };
}
