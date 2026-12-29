/*
 * 礼物互抽 · 核心匹配引擎
 * ------------------------------------------------------------------
 * 硬性保证（任何返回的分配都必须满足，绝不妥协）：
 *   1. 没有人抽到自己            receiver !== giver
 *   2. 情侣之间不互相抽到        若 (a,b) 是情侣，则 a 不抽 b 且 b 不抽 a
 *   3. 一一对应                  每人恰好送出 1 份、恰好收到 1 份（是一个置换）
 *
 * 若在这些约束下根本无解（例如只有 2 人且是情侣，或 3 人里有 1 对情侣），
 * 引擎会明确返回 { ok:false, reason } ，而不是悄悄给出一个违规结果。
 *
 * 无第三方依赖；同一份代码可跑在 Node / 浏览器 / 微信小程序。
 * 用法：
 *   const { drawAssignments } = require('./matching.js');
 *   const res = drawAssignments(people, couples);
 *   // people: [{ id, name }]   couples: [[idA, idB], ...]
 *   // res.ok === true  -> res.pairs = [{ from: giverId, to: receiverId }]
 *   // res.ok === false -> res.reason 说明为什么无解
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GiftMatching = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 可复现的随机源（测试用）。默认用 Math.random。
  function shuffleInPlace(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  // 校验输入，返回 { ids, indexOf, forbidden } 或抛错。
  function buildModel(people, couples) {
    if (!Array.isArray(people) || people.length === 0) {
      throw new Error('至少需要 1 名参与者');
    }
    const ids = [];
    const indexOf = new Map();
    for (const p of people) {
      if (!p || p.id === undefined || p.id === null || p.id === '') {
        throw new Error('每名参与者必须有非空 id');
      }
      if (indexOf.has(p.id)) throw new Error('参与者 id 重复: ' + p.id);
      indexOf.set(p.id, ids.length);
      ids.push(p.id);
    }
    const n = ids.length;

    // coupleOf[i] = 伴侣下标，或 -1
    const coupleOf = new Array(n).fill(-1);
    const seenInCouple = new Set();
    for (const pair of (couples || [])) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new Error('情侣必须是 [idA, idB] 两元组');
      }
      const a = indexOf.get(pair[0]);
      const b = indexOf.get(pair[1]);
      if (a === undefined || b === undefined) {
        throw new Error('情侣引用了不存在的参与者');
      }
      if (a === b) throw new Error('不能和自己结为情侣');
      if (seenInCouple.has(a) || seenInCouple.has(b)) {
        throw new Error('每名参与者最多属于一对情侣');
      }
      seenInCouple.add(a); seenInCouple.add(b);
      coupleOf[a] = b; coupleOf[b] = a;
    }

    // forbidden[i] = Set(不允许抽到的下标)：自己 + 伴侣
    const forbidden = [];
    for (let i = 0; i < n; i++) {
      const s = new Set([i]);
      if (coupleOf[i] !== -1) s.add(coupleOf[i]);
      forbidden.push(s);
    }
    // allowed[i] = 允许抽到的下标列表
    const allowed = [];
    for (let i = 0; i < n; i++) {
      const list = [];
      for (let j = 0; j < n; j++) if (!forbidden[i].has(j)) list.push(j);
      allowed.push(list);
    }
    return { ids, indexOf, coupleOf, forbidden, allowed, n };
  }

  // Kuhn 增广路：判定是否存在完美匹配（多项式时间，给出确定的“有解/无解”）。
  function hasPerfectMatching(model) {
    const { allowed, n } = model;
    const matchR = new Array(n).fill(-1); // 接收者 j -> 送出者 i
    function tryKuhn(i, seen) {
      for (const j of allowed[i]) {
        if (seen[j]) continue;
        seen[j] = true;
        if (matchR[j] === -1 || tryKuhn(matchR[j], seen)) {
          matchR[j] = i;
          return true;
        }
      }
      return false;
    }
    let matched = 0;
    for (let i = 0; i < n; i++) {
      if (tryKuhn(i, new Array(n).fill(false))) matched++;
    }
    return { feasible: matched === n, matchR };
  }

  // 随机回溯 + 前向检查：在“有解”的前提下找一个随机合法分配。
  // 完整（有解必能找到）；随机性来自候选顺序洗牌。带节点预算，极端情况下
  // 退回到确定性匹配，保证“只要有解就一定返回合法结果”。
  function randomAssignment(model, rng, nodeBudget) {
    const { allowed, n } = model;
    const assign = new Array(n).fill(-1);   // giver -> receiver
    const usedR = new Array(n).fill(false); // 接收者是否已被占用
    let nodes = 0;
    let aborted = false;

    // 选剩余候选最少的未分配送出者（MRV），加速剪枝。
    function pickGiver() {
      let best = -1, bestCount = Infinity;
      for (let i = 0; i < n; i++) {
        if (assign[i] !== -1) continue;
        let c = 0;
        for (const j of allowed[i]) if (!usedR[j]) c++;
        if (c === 0) return -2; // 有送出者已无候选 -> 死路
        if (c < bestCount) { bestCount = c; best = i; }
      }
      return best;
    }

    function backtrack() {
      if (++nodes > nodeBudget) { aborted = true; return false; }
      const i = pickGiver();
      if (i === -1) return true;   // 全部已分配
      if (i === -2) return false;  // 死路
      const cands = [];
      for (const j of allowed[i]) if (!usedR[j]) cands.push(j);
      shuffleInPlace(cands, rng);
      for (const j of cands) {
        assign[i] = j; usedR[j] = true;
        if (backtrack()) return true;
        assign[i] = -1; usedR[j] = false;
        if (aborted) return false;
      }
      return false;
    }

    if (backtrack()) return assign.slice();
    return null; // 预算耗尽或（理论上不该发生的）无解
  }

  // 把下标分配转成 { from, to } 对，并做最终硬校验。
  function toPairs(model, assign) {
    const { ids, forbidden, n } = model;
    const seenR = new Set();
    const pairs = [];
    for (let i = 0; i < n; i++) {
      const j = assign[i];
      if (j === undefined || j === null || j < 0 || j >= n) {
        throw new Error('内部错误：分配不完整');
      }
      if (forbidden[i].has(j)) throw new Error('内部错误：违反硬约束');
      if (seenR.has(j)) throw new Error('内部错误：接收者重复');
      seenR.add(j);
      pairs.push({ from: ids[i], to: ids[j] });
    }
    return pairs;
  }

  function explainInfeasible(model) {
    const { n, coupleOf, allowed } = model;
    if (n === 1) return '只有 1 人，无法互抽（不能抽自己）';
    // 找出“无人可抽”的个体
    const stuck = [];
    for (let i = 0; i < n; i++) if (allowed[i].length === 0) stuck.push(i);
    if (stuck.length > 0) {
      return '有人没有可抽的对象（例如只有情侣两人，或某人除自己/伴侣外无其他人）';
    }
    // 常见结构性无解：3 人含 1 对情侣 -> 两人都只能抽第三人，冲突
    const couples = [];
    for (let i = 0; i < n; i++) if (coupleOf[i] > i) couples.push([i, coupleOf[i]]);
    if (n === 3 && couples.length === 1) {
      return '3 人里有 1 对情侣时，情侣两人都只能抽第三人，必然冲突，无解';
    }
    return '在当前人数与情侣组合下，不存在满足“不抽自己、情侣不互抽”的分配';
  }

  /**
   * 主入口。
   * @param {Array<{id:string|number,name?:string}>} people
   * @param {Array<[id,id]>} couples 情侣对（可为空）
   * @param {Function} [rng] 随机源，默认 Math.random（测试可传入可复现源）
   * @returns {{ok:true,pairs:Array<{from,to}>}|{ok:false,reason:string}}
   */
  function drawAssignments(people, couples, rng) {
    rng = rng || Math.random;
    let model;
    try {
      model = buildModel(people, couples);
    } catch (e) {
      return { ok: false, reason: '输入有误：' + e.message };
    }
    const { n } = model;
    if (n === 1) return { ok: false, reason: explainInfeasible(model) };

    const { feasible, matchR } = hasPerfectMatching(model);
    if (!feasible) return { ok: false, reason: explainInfeasible(model) };

    // 有解：优先随机分配；极端情况退回确定性匹配（仍合法）。
    let assign = randomAssignment(model, rng, 200000);
    if (!assign) {
      assign = new Array(n).fill(-1);
      for (let j = 0; j < n; j++) if (matchR[j] !== -1) assign[matchR[j]] = j;
    }
    return { ok: true, pairs: toPairs(model, assign) };
  }

  return { drawAssignments, _internal: { buildModel, hasPerfectMatching } };
});
