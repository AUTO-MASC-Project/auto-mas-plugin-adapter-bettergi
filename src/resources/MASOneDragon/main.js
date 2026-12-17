// MASOneDragon/main.js
// 路径 B「MAS 自编排执行层」：读取 settings.plan.steps，按顺序把战斗 4 项直连
// BetterGI 原生任务（dispatcher.runAutoXxxTask）；日常 4 项不在此处理（由随后启动的
// 一条龙承接，其副本已过滤掉战斗 4 项，避免重复）。每步打印 MAS_STEP_* 标记行，
// 供 MAS 的 one_dragon_report 解析步骤级成败。
//
// ⚠️ 待实机复核（技术路径文档 #4/#5/#7）：
//   - settings 注入方式（全局 `settings` 还是脚本参数）、脚本入口约定；
//   - 秘境 domainRoundNum 轮数 ↔ 树脂次数的换算（已落地，见 dispatchCombat 自动秘境分支）；
//   - 字段名以目标版本 bettergi.d.ts 复核（本文件依据 bettergi-scripts-list 0.64 附近 d.ts）。

const COMBAT_STEPS = ["自动秘境", "自动地脉花", "自动幽境危战", "自动首领讨伐"];
const DAILY_STEPS = ["领取邮件", "合成树脂", "领取每日奖励", "领取尘歌壶奖励"];

// 执行层步骤命名约定：同一战斗类型可配多个独立实例，名字形如 "自动秘境-副本A"
// （基名 + "-" 后缀）。归一到基名以复用分发逻辑。基名本身不含 "-"。
// 步骤设置是扁平的当天值：哪天刷什么由 MAS 的计划表决定，计划按游戏日把当天的执行计划
// 交给本脚本，这里不做任何按星期的判断；启用的步骤每次都执行。
function baseStepName(name) {
  if (COMBAT_STEPS.includes(name) || DAILY_STEPS.includes(name)) return name;
  const idx = name.indexOf("-");
  return idx > 0 ? name.slice(0, idx) : name;
}

// 战斗步骤的必填设置项：缺失时不进 BGI，直接跳过该步并打 MAS_STEP_MISSING_CONFIG。
// 两层目的：
//   1) 不让「配置缺失」被降级成 BGI 内部的静默跳过（原生分支只 LogError 后 return），
//      也避免落到 AutoBossParam 无参构造的 SetDefault 兜底上 —— 那会读 BGI 全局
//      autoBossConfig.bossName，使右栏显示「未选择首领」时静默讨伐一个 BGI 旧配置里的首领；
//   2) 让 MAS 侧能把缺失原因明确报给用户（见 AutoProxy._run_execution_layer）。
// 键为归一化基名（baseStepName），值为 [settings 键, 用户可读缺失原因] 数组。
const REQUIRED_STEP_FIELDS = {
  自动秘境: [["domainName", "未选择秘境"]],
  自动地脉花: [["leyLineOutcropType", "未选择地脉花类型"]],
  自动首领讨伐: [["bossName", "未选择首领"]],
};

// 返回该步骤缺失的必填项（用户可读原因数组；空数组表示齐全或该步无需校验）。
// 先于进 BGI 报出原因，不等 BGI 自己抛内部异常（2026-09-19 实机：地脉花报
// 「地脉花类型未选择」被算成运行失败）。
function missingRequiredFields(step) {
  const base = baseStepName(step.name);
  const s = step.settings || {};
  const missing = [];
  for (const [key, reason] of REQUIRED_STEP_FIELDS[base] || []) {
    if (!s[key]) missing.push(reason);
  }
  return missing;
}

// 日志：优先 BGI 注入的 log（写入 BGI 日志文件，供 MAS 监控解析 MAS_STEP_* 标记），
// console.log 仅作兜底（不进日志文件）。不可命名回 log，避免遮蔽注入对象。
function masLog(line) {
  try {
    if (typeof log !== "undefined" && log && typeof log.info === "function") {
      log.info(line);
      return;
    }
  } catch (e) {
    /* 忽略注入缺失 */
  }
  console.log(line);
}

// 统一守卫：向 BGI Param 对象（.NET 互斥对象）赋值时，若该版本未暴露对应属性，
// 会抛 "no suitable property or field" 异常并中断整个执行层。setProp 静默跳过
// 不支持的属性并打标记，保证后续步骤继续执行。
function setProp(obj, name, value) {
  try {
    obj[name] = value;
  } catch (e) {
    masLog(
      "MAS_PROP_UNSUPPORTED: " + name + " " + ((e && (e.message || e.toString())) || String(e))
    );
  }
}

// 统一封装：每次 new 一个新 Param；必须 await；try/finally 复位主界面；
// 策略用 setCombatStrategyPath 的返回值回填（遵循 AutoPlan 六条纪律）。
// 顶部「通用战斗策略」解析出的绝对路径（仅 .json/.txt 真实文件才非空）：步骤级没配
// 策略时兜底直传。不能只依赖 BGI 全局叶子回退——SetCombatStrategyPath 会把策略名
// 硬拼成 ".txt"，JSON 行为策略在秘境/地脉花/幽境上会因此失效。
let defaultStrategyPath = "";

// settings 经 JSON 注入/回读，布尔可能以字符串形态出现（见下面 specifyResinUse 的教训：
// "false" 会被 !! 转成 true，导致「模式=耗尽 / 参数=指定次数」自相矛盾）。所有模式开关
// 统一经此规范化，避免必填校验与执行分支各判一套。
// 返回 true/false；非布尔形态返回 null（= 未设置，默认值由调用方决定）。
function toBool(value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

// 后端已把 .json 行为策略解析成 AutoFight 下的绝对路径；这类值必须直传 Param 的
// 路径字段，不能再走 setCombatStrategyPath——BGI 内部会无条件再拼一个 ".txt"。
function isAbsoluteStrategyPath(value) {
  const text = String(value || "");
  // 盘符路径与 UNC（\\server\share）。UNC 只可能来自后端解析出的 AutoFight 真实路径；
  // 后端对配置里的 UNC 策略名会直接拒绝，这里识别它只是避免路径被当成名字再拼 ".txt"。
  return /^[A-Za-z]:[\\/]/.test(text) || /^[\\/]{2}/.test(text);
}

// 树脂耗尽是用户开启「树脂耗尽模式」后的预期停止条件：BGI 抛
// System.Exception「树脂耗尽，任务结束」（AutoLeyLineOutcropTask.cs:120），
// 属正常收尾而非失败。识别它以免中断整个执行层、连坐后续步骤。
function isResinExhausted(msg) {
  const s = String(msg || "");
  return s.indexOf("树脂耗尽") >= 0 || s.indexOf("树脂不足") >= 0;
}

// 执行单个战斗步。必填项已由主循环的 missingRequiredFields 前置校验。
async function dispatchCombat(step) {
  const s = step.settings || {};
  switch (baseStepName(step.name)) {
    case "自动秘境": {
      // 队伍配置表「战斗场景」选队结果优先级最高（压过步骤级），见后端 team_resolver.py
      const partyName = s.masTeamOverride || s.partyName;
      const domainName = s.domainName;
      const reward = s.sundaySelectedValue;
      // 战斗策略：步骤级 combatStrategyPath，其次顶部通用策略。
      // 留空则完全不设置，由 BGI 沿用 autoFightConfig 的全局策略。
      const strategyName = s.masStrategyOverride || s.combatStrategyPath || defaultStrategyPath;
      // 轮数换算（原文件头 TODO #7）：前端右栏不暴露 domainRoundNum，直接取默认值 1
      // 会让 BGI 的 AutoDomain 只刷 1 轮就「正常返回」（不抛异常）——表现为第二轮角色
      // 一动不动、攒够超时后反复 ESC 回主界面、最后被 MAS 记成 MAS_STEP_DONE 成功。
      // 这里按「指定树脂刷取次数」求和换算轮数：浓缩/须臾/脆弱/原粹每次各计 1 轮。
      const resinRounds =
        (s.condensedResinUseCount || 0) +
        (s.transientResinUseCount || 0) +
        (s.fragileResinUseCount || 0) +
        (s.originalResinUseCount || 0);
      // settings 经 JSON 注入/回读，布尔可能以字符串形态出现；用统一的 toBool 规范化一次，
      // 结果同时用于「模式判断」与下面的 Param 透传，避免两处得出相反结论（例如字符串
      // "false" 会被 !! 转成 true，BGI 就会收到「模式=树脂耗尽 / 参数=指定次数」的矛盾设置）。
      const specifyResinUse = toBool(s.specifyResinUse) === true;
      let roundNum;
      if (specifyResinUse) {
        // 指定次数模式：轮数 = 各树脂次数之和；次数全为 0 时回退步骤级配置
        roundNum = resinRounds > 0 ? resinRounds : s.domainRoundNum != null ? s.domainRoundNum : 1;
      } else {
        // 耗尽模式：不设轮数上界，由 BGI 在体力耗尽时自行正常结束
        // （实测收尾行「体力耗尽或者设置轮次已达标，结束自动秘境」，不抛异常）。
        // 不回退 s.domainRoundNum：耗尽模式与「限定轮数」互斥，该键前端从不产出，
        // 回退只会让残留它的旧设置被意外截断。
        roundNum = 999;
      }
      // .json 行为策略：setCombatStrategyPath 只拼 ".txt"，必须用双参构造直传路径
      // （BGI 的 AutoDomainParam(int, string) 直接赋给 CombatStrategyPath，绕过拼接）。
      const strategyFilePath = isAbsoluteStrategyPath(strategyName) ? strategyName : null;
      const p = strategyFilePath
        ? new AutoDomainParam(roundNum, strategyFilePath)
        : new AutoDomainParam(roundNum);
      // 队伍无条件赋值：空 = 不切换队伍（BGI AutoDomainTask.SwitchParty 对空串直接 return）。
      // 不能用 `if (partyName)` 守卫跳过赋值——那会留下 Param 构造时 SetDefault() 从全局
      // AutoDomainConfig.PartyName 读来的旧值，表现为「右栏已清空却仍切到旧队伍」。
      p.partyName = partyName || "";
      if (domainName) p.domainName = domainName;
      if (reward != null && reward !== "") p.sundaySelectedValue = String(reward);
      if (s.autoArtifactSalvage != null) p.autoArtifactSalvage = toBool(s.autoArtifactSalvage) === true;
      if (s.maxArtifactStar != null) p.maxArtifactStar = String(s.maxArtifactStar);
      // 用上面规范化后的值，确保与轮数换算取到同一个模式
      if (s.specifyResinUse != null) p.specifyResinUse = specifyResinUse;
      if (s.originalResinUseCount != null) p.originalResinUseCount = s.originalResinUseCount;
      if (s.condensedResinUseCount != null) p.condensedResinUseCount = s.condensedResinUseCount;
      if (s.transientResinUseCount != null) p.transientResinUseCount = s.transientResinUseCount;
      if (s.fragileResinUseCount != null) p.fragileResinUseCount = s.fragileResinUseCount;
      if (strategyName && !strategyFilePath) p.combatStrategyPath = p.setCombatStrategyPath(strategyName);
      if (Array.isArray(s.resinPriorityList)) p.setResinPriorityList(...s.resinPriorityList);
      await genshin.returnMainUi();
      try {
        await dispatcher.runAutoDomainTask(p);
      } finally {
        await genshin.returnMainUi();
      }
      break;
    }
    case "自动地脉花": {
      const leyLineOutcropType = s.leyLineOutcropType;
      const country = s.country;
      // 地脉花的策略只能传「相对 User/AutoFight 的无扩展名名称」：BGI 的
      // AutoLeyLineOutcropTask 会把它交给 AutoFightParam.ResolveStrategyPath 依次追加
      // .json → .txt。绝对路径会被查成 ".../foo.txt.txt" 后报「战斗策略文件不存在」，
      // 故这里不接 defaultStrategyPath（那是给秘境/幽境/首领直传用的真实路径）。
      // 留空 = 不设置，由 BGI 回退全局 autoLeyLineOutcropConfig.fightConfig.strategyName，
      // 该叶子已由 apply_global_battle_strategy 物化成顶部「通用战斗策略」的名称。
      // 队伍配置表「战斗场景」选队结果优先级最高（压过步骤级）
      const team = s.masTeamOverride || s.team;
      // 后端已归一为无扩展名名称，不能再次裁后缀：名称主体可能本来就以 .txt 结尾。
      let strategy = s.masStrategyOverride || s.combatStrategyPath;
      if (isAbsoluteStrategyPath(strategy)) {
        // 只剩手工编辑 Plan 才可能留下路径：按「未填写」处理，交给全局叶子兜底，
        // 而不是让 BGI 把它当名称拼成 AutoFight\C:\... 后报文件不存在。
        masLog("MAS_LEYLINE_STRATEGY_IGNORED_PATH: " + strategy);
        strategy = "";
      }
      const p = new AutoLeyLineOutcropParam(
        s.count != null ? s.count : 3,
        country || "",
        leyLineOutcropType || ""
      );
      if (s.isResinExhaustionMode != null) p.isResinExhaustionMode = toBool(s.isResinExhaustionMode) === true;
      if (s.openModeCountMin != null) p.openModeCountMin = toBool(s.openModeCountMin) === true;
      // 新版 BGI 已移除此参数，存量 Plan 中的残留值不再传入。
      // 「跳过准备流程」(LeyLineOneDragonMode) 因 BGI 未向 JS 暴露注入点，在 MAS 接管路径
      // 下无效，已从右栏移除；此处不再消费该键（如将来 BGI 提供注入点可在此补回）。
      // 地脉花无原生超时，不兜底（前端默认 0=不限制）；仅当显式 >0 时透传。
      if (s.timeout != null && s.timeout > 0) p.timeout = s.timeout;
      if (s.useFragileResin != null) p.useFragileResin = toBool(s.useFragileResin) === true;
      if (s.useTransientResin != null) p.useTransientResin = toBool(s.useTransientResin) === true;
      // 队伍无条件赋值：空 = 不切换队伍（BGI AutoLeyLineOutcropTask 仅在 Team 非空时切队）。
      // 不能用 `if (team)` 守卫跳过——那会留下 Param 构造时 SetDefault() 从全局
      // AutoLeyLineOutcropConfig.Team 读来的旧值。
      // 好感队必须随战斗队伍一起清空：BGI 校验「配置好感队时必须配置战斗队伍」，
      // 且战斗队伍为空时保留好感队会沿用全局 FriendshipTeam（右栏清空却仍切好感队）。
      p.team = team || "";
      p.friendshipTeam = team ? s.friendshipTeam || "" : "";
      // 地脉花策略：留空则完全不设置（BGI 回退全局，等价于「跟随顶部通用战斗策略」，
      // 由 MAS 物化的全局叶子保证确定值，见 apply_global_battle_strategy）。
      // 非空则必须真正落到 Param 上，否则右栏单独给地脉花选的策略不生效。
      if (strategy) {
        // 地脉花的战斗配置取 _taskParam.FightConfig：其 StrategyName 非空时
        // BuildLeyLineAutoFightConfig 就不再回退全局 AutoFightConfig，随后 BGI 按
        // 「相对 User/AutoFight 的无扩展名名称」依次找 .json → .txt（含子目录）。
        // 因此这里只写名称，不能走 setCombatStrategyPath——那会把名字硬拼成 ".txt"，
        // JSON 行为策略与子目录策略都会失效（PR #1566 评审）。
        if (p.fightConfig) {
          setProp(p.fightConfig, "strategyName", strategy);
        } else if (typeof p.setCombatStrategyPath === "function") {
          p.setCombatStrategyPath(strategy);
        } else {
          masLog("MAS_LEYLINE_STRATEGY_UNSUPPORTED: " + strategy);
        }
      }
      await genshin.returnMainUi();
      try {
        await dispatcher.runAutoLeyLineOutcropTask(p);
      } finally {
        await genshin.returnMainUi();
      }
      break;
    }
    case "自动幽境危战": {
      // 无参构造：SetDefault() 先把 BGI 全局幽境配置（含默认策略路径）填进 Param。
      // 不要用 AutoStygianOnslaughtParam("")——带参构造会用空串覆盖 CombatScriptBagPath，
      // 导致未指定策略时丢掉全局默认策略（源码 AutoStygianOnslaughtParam.cs 已核实）。
      const p = new AutoStygianOnslaughtParam();
      // BGI 部分版本未在 Param 类上暴露某些属性（如 AutoStygianOnslaughtParam 无
      // maxArtifactStar），直接赋值会抛 "no suitable property or field" 并中断整个
      // 执行层（实机 0.64.1-alpha.1 已复现）。统一走 setProp 静默跳过并打标记。
      if (s.bossNum != null) setProp(p, "bossNum", s.bossNum);
      if (s.autoArtifactSalvage != null) setProp(p, "autoArtifactSalvage", toBool(s.autoArtifactSalvage) === true);
      if (s.specifyResinUse != null) setProp(p, "specifyResinUse", toBool(s.specifyResinUse) === true);
      if (s.originalResinUseCount != null) setProp(p, "originalResinUseCount", s.originalResinUseCount);
      if (s.condensedResinUseCount != null) setProp(p, "condensedResinUseCount", s.condensedResinUseCount);
      if (s.transientResinUseCount != null) setProp(p, "transientResinUseCount", s.transientResinUseCount);
      if (s.fragileResinUseCount != null) setProp(p, "fragileResinUseCount", s.fragileResinUseCount);
      // 右栏幽境面板的战斗队伍/策略优先（fightTeamName/strategyName 来自 globalStygian）。
      // 策略留空时 Param 不设置，由 BGI 回退全局 config.json 段——「空 = 跟随顶部通用策略」
      // 由 MAS 物化的全局叶子保证（见 one_dragon.apply_global_battle_strategy）。
      // 队伍则无条件赋值：空 = 不切换队伍（BGI AutoStygianOnslaughtTask.SwitchTeam 对空串直接 return）。
      // 跳过赋值会留下 Param 构造时 SetDefault() 从全局 autoStygianOnslaughtConfig.fightTeamName
      // 读来的旧值，表现为「右栏已清空却仍切到旧队伍」。
      setProp(p, "fightTeamName", s.fightTeamName || "");
      const stygianStrategy = s.strategyName || s.combatStrategyPath || defaultStrategyPath;
      // 幽境 Param 无 combatStrategyPath 属性：setCombatStrategyPath(strategyName) 有副作用，
      // 内部把 "User\AutoFight\<策略名>.txt" 写入 CombatScriptBagPath（源码已核实）。
      // 只调用方法本身即可，不要把返回值赋给属性（会抛 no suitable property 异常）。
      // 幽境 Param 的可写路径字段是 CombatScriptBagPath（不是 CombatStrategyPath），
      // 且单参构造也会用它覆盖 SetDefault 推导出的路径。绝对路径直写该字段即可绕过
      // setCombatStrategyPath 的 ".txt" 拼接，JSON 行为策略同样生效。
      if (stygianStrategy) {
        if (isAbsoluteStrategyPath(stygianStrategy)) {
          setProp(p, "combatScriptBagPath", stygianStrategy);
        } else if (typeof p.setCombatStrategyPath === "function") {
          p.setCombatStrategyPath(stygianStrategy);
        } else {
          masLog("MAS_STYGIAN_STRATEGY_UNSUPPORTED: " + stygianStrategy);
        }
      }
      if (Array.isArray(s.resinPriorityList)) p.setResinPriorityList(...s.resinPriorityList);
      await genshin.returnMainUi();
      try {
        await dispatcher.runAutoStygianOnslaughtTask(p);
      } finally {
        await genshin.returnMainUi();
      }
      break;
    }
    case "自动首领讨伐": {
      // ⚠️ 不能用 new SoloTask("AutoBoss", cfg)：官方文档（dev/js/dispatcher.html）
      // 明确 AutoBoss 是「基础任务（无配置参数）」，SoloTask 第二参会被整体忽略——
      // 配置从未进入 AutoBossParam，Validate() 见 BossName 为空恒抛
      // 「请选择需要讨伐的首领」（2026-09-10 实机日志定位，bossName 落盘正常仍报错）。
      // 正确通道：new AutoBossParam()（无参=SetDefault 读本体配置）+ 逐字段覆盖
      // + dispatcher.runAutoBossTask(param)。属性赋值统一走 setProp，兼容未暴露属性。
      const p = new AutoBossParam();
      // bossName 必填：缺失已由 REQUIRED_STEP_FIELDS 前置拦截（MAS_STEP_MISSING_CONFIG），
      // 走不到这里。这里「无条件赋值」是刻意的——不要退回 `if (s.bossName)` 而依赖 Param
      // 无参构造的 SetDefault 兜底：那会读 BGI 全局 autoBossConfig.bossName，使右栏显示
      // 「未选择首领」时静默讨伐一个 BGI 旧配置里的首领。
      setProp(p, "bossName", s.bossName);
      // 队伍配置表「战斗场景」选队结果优先级最高（压过步骤级 teamName）
      const bossTeam = s.masTeamOverride || s.teamName;
      setProp(p, "teamName", bossTeam || "");
      if (s.specifyRunCount != null) setProp(p, "specifyRunCount", toBool(s.specifyRunCount) === true);
      if (s.runCount != null) setProp(p, "runCount", s.runCount);
      if (s.useTransientResin != null) setProp(p, "useTransientResin", toBool(s.useTransientResin) === true);
      if (s.useFragileResin != null) setProp(p, "useFragileResin", toBool(s.useFragileResin) === true);
      // Plan 存量键为 rviveRetryCount（后端 RIGHTBAR_TO_PLAN 历史拼写），新键 reviveRetryCount 兼容
      const reviveRetry = s.rviveRetryCount != null ? s.rviveRetryCount : s.reviveRetryCount;
      if (reviveRetry != null) setProp(p, "reviveRetryCount", reviveRetry);
      if (s.returnToStatueAfterEachRound != null) setProp(p, "returnToStatueAfterEachRound", toBool(s.returnToStatueAfterEachRound) === true);
      if (s.rewardRecognitionEnabled != null) setProp(p, "rewardRecognitionEnabled", toBool(s.rewardRecognitionEnabled) === true);
      if (s.timeout != null) setProp(p, "timeout", s.timeout);
      // 首领讨伐策略存于 s.strategyName（由右栏 AutoBossStrategyName 映射而来）；
      // 其余组策略走 s.combatStrategyPath。两者取其一经 setCombatStrategyPath 按策略名重算路径。
      const bossStrategy =
        s.masStrategyOverride ||
        s.strategyName ||
        s.combatStrategyPath ||
        defaultStrategyPath;
      if (bossStrategy) {
        if (isAbsoluteStrategyPath(bossStrategy)) {
          setProp(p, "combatStrategyPath", bossStrategy);
        } else if (typeof p.setCombatStrategyPath === "function") {
          p.setCombatStrategyPath(bossStrategy);
        }
      }
      await genshin.returnMainUi();
      try {
        await dispatcher.runAutoBossTask(p);
      } finally {
        await genshin.returnMainUi();
      }
      break;
    }
  }
}

function safeParsePlan(raw) {
  if (typeof raw === "string" && raw.trim()) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      return { version: 1, steps: [] };
    }
  }
  return raw;
}

async function main() {
  masLog(
    "MAS_SETTINGS_KEYS " +
      (typeof settings !== "undefined" && settings
        ? Object.keys(settings).join(",")
        : "(no settings)")
  );
  const rawPlan =
    typeof settings !== "undefined" && settings ? settings.plan : undefined;
  const plan = safeParsePlan(rawPlan) || {
    version: 1,
    steps: [],
  };
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  defaultStrategyPath = isAbsoluteStrategyPath(plan.defaultStrategyPath)
    ? String(plan.defaultStrategyPath)
    : "";
  masLog("MAS_PLAN_BEGIN " + steps.length);
  // 单步失败计数：识别类异常（如大地图特征点匹配失败）不应中断整个编排，
  // 记录后跳过该步、继续后续步骤，结束时以 MAS_PLAN_DONE_WITH_FAILURES 汇总
  // （2026-09-09 用户决策）。
  let failed = 0;
  for (const step of steps) {
    if (!step || !step.enabled) {
      masLog("MAS_STEP_SKIP: " + (step ? step.uid : "?"));
      continue;
    }
    if (DAILY_STEPS.includes(baseStepName(step.name))) {
      masLog("MAS_STEP_DAILY: " + step.uid + " " + step.name); // 由随后的一条龙承接
      continue;
    }
    if (!COMBAT_STEPS.includes(baseStepName(step.name))) {
      masLog("MAS_STEP_UNKNOWN: " + step.uid + " " + step.name);
      continue;
    }
    // 必填项缺失：跳过该步并打标记（MAS 侧据此判负并提示用户），不进 BGI。
    const missing = missingRequiredFields(step);
    if (missing.length > 0) {
      masLog(
        "MAS_STEP_MISSING_CONFIG: " +
          step.uid +
          " " +
          step.name +
          " " +
          missing.join("/")
      );
      continue;
    }
    masLog("MAS_STEP_BEGIN: " + step.uid + " " + step.name);
    try {
      await dispatchCombat(step);
      masLog("MAS_STEP_DONE: " + step.uid + " " + step.name);
    } catch (e) {
      const msg = (e && (e.message || e.toString())) || String(e);
      // 树脂耗尽是用户开启「树脂耗尽模式」后的预期停止条件：BGI 抛
      // System.Exception「树脂耗尽，任务结束」（AutoLeyLineOutcropTask.cs:120），
      // 属正常收尾而非失败。按正常结束处理，避免中断整个执行层并把后续步骤连坐。
      if (isResinExhausted(msg)) {
        masLog("MAS_STEP_RESIN_END: " + step.uid + " " + step.name + " " + msg);
        masLog("MAS_PLAN_RESIN_END");
        masLog("MAS_PLAN_DONE");
        return;
      }
      failed++;
      masLog("MAS_STEP_FAIL: " + step.uid + " " + step.name + " " + msg);
      // 不再 throw：单个步骤失败只跳过该步，继续后续步骤
      continue;
    }
  }
  masLog(failed > 0 ? "MAS_PLAN_DONE_WITH_FAILURES " + failed : "MAS_PLAN_DONE");
}

main().catch((e) => {
  const msg = (e && (e.message || e.toString())) || String(e);
  masLog("MAS_PLAN_FAIL " + msg);
  throw e;
});
