#!/usr/bin/env node
// 本次配模领件的并发演练与凭证生成：
//  - 主单：甲、乙两个窗口作为两个独立进程“同时”提交各自配好的领件请求；
//  - 重试：同一请求号重放，验证不重复扣库存；
//  - 争抢：两个窗口同时抢同一件细件，验证一件只归一模；
//  - 复核门：截面改过未复核被拦，复核后放行；
//  - 轮廓冻结：领件后再改主轮廓，凭证内快照保持领走时的原轮廓。
// 运行：node /workspace/tools/run-peimao.mjs
import { spawn } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.join(here, 'pickup-core.mjs');
const TMP = '/tmp/peimao-ledgers';
const VOUCHER = '/workspace/配模领件凭证.json';
const at = () => new Date().toISOString();

function cli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CORE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { /* 保留原文 */ }
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), json });
    });
  });
}

const ledger = (name) => path.join(TMP, `${name}.json`);
const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const record = { startedAt: at(), phases: {}, checks: [] };

async function main() {
  await rm(TMP, { recursive: true, force: true });

  // ---------- 阶段一：正式配模单，两窗口并发领件 ----------
  const mainLedger = ledger('main');
  await cli(['init', '--ledger', mainLedger]);

  const jiaArgs = ['claim', '--ledger', mainLedger,
    '--key', 'PEIMAO-20261206-JIA-WIDE', '--window', '甲模领件窗口（窗口甲）',
    '--piece', 'wide', '--mold', 'jia'];
  const yiArgs = ['claim', '--ledger', mainLedger,
    '--key', 'PEIMAO-20261206-YI-THIN', '--window', '乙模领件窗口（窗口乙）',
    '--piece', 'thin', '--mold', 'yi'];

  const [jiaFirst, yiFirst] = await Promise.all([cli(jiaArgs), cli(yiArgs)]);
  // 模拟响应丢失后的同请求号重试（顺序各重试一次）。
  const jiaRetry = await cli(jiaArgs);
  const yiRetry = await cli(yiArgs);
  const mainSummary = await cli(['summary', '--ledger', mainLedger]);

  record.phases.main = {
    ledger: mainLedger,
    concurrentFirstSubmit: { jia: jiaFirst.json, yi: yiFirst.json },
    sameKeyRetry: { jia: jiaRetry.json, yi: yiRetry.json },
    finalSummary: mainSummary.json,
  };

  check('甲窗口并发领宽件成功（宽件→甲模，可交样但留痕）',
    jiaFirst.json?.ok === true && jiaFirst.json?.piece === 'wide' && jiaFirst.json?.mold === 'jia',
    `claimId=${jiaFirst.json?.claimId}`);
  check('乙窗口并发领细件成功（细件→乙模，两模皆可）',
    yiFirst.json?.ok === true && yiFirst.json?.piece === 'thin' && yiFirst.json?.mold === 'yi',
    `claimId=${yiFirst.json?.claimId}`);
  check('甲重试为幂等重放且返回同一凭证',
    jiaRetry.json?.replay === true && jiaRetry.json?.claimId === jiaFirst.json?.claimId,
    `${jiaRetry.json?.claimId} / replay=${jiaRetry.json?.replay}`);
  check('乙重试为幂等重放且返回同一凭证',
    yiRetry.json?.replay === true && yiRetry.json?.claimId === yiFirst.json?.claimId,
    `${yiRetry.json?.claimId} / replay=${yiRetry.json?.replay}`);
  const mainPieces = Object.fromEntries((mainSummary.json?.pieces ?? []).map((p) => [p.sku, p]));
  check('库存各只扣一次：细件/宽件 available 均为 0',
    mainPieces.thin?.available === 0 && mainPieces.wide?.available === 0 && mainPieces.thin?.qty === 1 && mainPieces.wide?.qty === 1,
    `thin=${mainPieces.thin?.available}/${mainPieces.thin?.qty}, wide=${mainPieces.wide?.available}/${mainPieces.wide?.qty}`);
  check('台账恰好两条成功领件、两个幂等键',
    mainSummary.json?.claims?.length === 2 && mainSummary.json?.idempotentKeys?.length === 2,
    `claims=${mainSummary.json?.claims?.length}`);

  // ---------- 阶段二：两窗口同时抢同一件细件 ----------
  const raceLedger = ledger('race');
  await cli(['init', '--ledger', raceLedger]);
  const raceA = ['claim', '--ledger', raceLedger, '--key', 'RACE-WIN-A-THIN',
    '--window', '争抢窗口A', '--piece', 'thin', '--mold', 'jia'];
  const raceB = ['claim', '--ledger', raceLedger, '--key', 'RACE-WIN-B-THIN',
    '--window', '争抢窗口B', '--piece', 'thin', '--mold', 'yi'];
  const [raceARes, raceBRes] = await Promise.all([cli(raceA), cli(raceB)]);
  const raceWinner = raceARes.json?.ok ? 'A' : raceBRes.json?.ok ? 'B' : null;
  const loserArgs = raceWinner === 'A' ? raceB : raceA;
  const loserRetry = await cli(loserArgs); // 败者重试：仍被唯一占用挡住，不扣库存
  const raceSummary = await cli(['summary', '--ledger', raceLedger]);

  record.phases.raceSamePiece = {
    ledger: raceLedger,
    windowA: raceARes.json,
    windowB: raceBRes.json,
    loserRetry: loserRetry.json,
    finalSummary: raceSummary.json,
  };

  const successCount = [raceARes.json, raceBRes.json].filter((r) => r?.ok === true).length;
  const conflict = [raceARes.json, raceBRes.json].find((r) => r?.code === 'PIECE_ALREADY_CLAIMED');
  check('同一件并发领取仅一个窗口成功（一件只归一模）',
    successCount === 1 && Boolean(conflict),
    `winner=${raceWinner}, conflictCode=${conflict?.code ?? '无'}`);
  check('争抢败者重试仍得到占用冲突且库存未二次扣减',
    loserRetry.json?.code === 'PIECE_ALREADY_CLAIMED' && raceSummary.json?.pieces?.find((p) => p.sku === 'thin')?.available === 0
      && raceSummary.json?.claims?.length === 1,
    `retryCode=${loserRetry.json?.code}, claims=${raceSummary.json?.claims?.length}`);

  // ---------- 阶段三：截面改过 → 复核门 → 领件 → 轮廓快照冻结 ----------
  const gateLedger = ledger('gate');
  await cli(['init', '--ledger', gateLedger]);
  const changed = await cli(['set-profile', '--ledger', gateLedger, '--piece', 'thin',
    '--patch', JSON.stringify({ measured: '细件实测轮廓（演练：18mm 附近截面量点被修改）', revisionNote: '截面改过，待复核' })]);
  const gateKey = 'GATE-THIN-AFTER-REVIEW';
  const gateClaimArgs = ['claim', '--ledger', gateLedger, '--key', gateKey,
    '--window', '乙模领件窗口（截面复核后）', '--piece', 'thin', '--mold', 'yi'];
  const blocked = await cli(gateClaimArgs);
  const blockedRetry = await cli(gateClaimArgs);
  const gateSummaryBlocked = await cli(['summary', '--ledger', gateLedger]);
  const reviewed = await cli(['review', '--ledger', gateLedger, '--piece', 'thin',
    '--by', '复核员（演示身份）', '--note', '按指定方向重新校核改过的六道截面，收回量未超允许偏差，无新增卡口，复核通过准予领件']);
  const passed = await cli(gateClaimArgs);
  // 领件之后主记录再次改轮廓。
  const changedAfterPick = await cli(['set-profile', '--ledger', gateLedger, '--piece', 'thin',
    '--patch', JSON.stringify({ measured: '细件轮廓（演练：领件后主记录再次变更，不应影响已领件）' })]);
  const gateSummary = await cli(['summary', '--ledger', gateLedger]);
  const gateReplay = await cli(gateClaimArgs);

  record.phases.reviewGateAndSnapshot = {
    ledger: gateLedger,
    profileChanged: changed.json,
    claimBlockedBeforeReview: blocked.json,
    blockedRetry: blockedRetry.json,
    summaryWhileBlocked: gateSummaryBlocked.json,
    review: reviewed.json,
    claimPassedAfterReview: passed.json,
    profileChangedAfterPick: changedAfterPick.json,
    replayAfterPick: gateReplay.json,
    finalSummary: gateSummary.json,
  };

  check('截面改过未复核时领件被拦截（SECTION_NEEDS_REVIEW）且不扣库存',
    blocked.json?.code === 'SECTION_NEEDS_REVIEW'
      && gateSummaryBlocked.json?.pieces?.find((p) => p.sku === 'thin')?.available === 1
      && gateSummaryBlocked.json?.claims?.length === 0,
    `code=${blocked.json?.code}, v${blocked.json?.profileVersion}, blocked期available=${gateSummaryBlocked.json?.pieces?.find((p) => p.sku === 'thin')?.available}`);
  check('拦截后重试仍是同一复核门结果（无副作用）',
    blockedRetry.json?.code === 'SECTION_NEEDS_REVIEW',
    `code=${blockedRetry.json?.code}`);
  check('复核签发后同一请求可领件成功并扣减一次',
    reviewed.json?.ok === true && passed.json?.ok === true && passed.json?.claimId
      && gateSummary.json?.pieces?.find((p) => p.sku === 'thin')?.available === 0,
    `claimId=${passed.json?.claimId}, reviewBy=${reviewed.json?.reviewedBy}`);
  check('领件凭证固化原轮廓：快照哈希等于领件时哈希，且不同于后续改后的主轮廓',
    passed.json?.profileSnapshot?.hash === passed.json?.profileHash
      && passed.json?.profileHash !== changedAfterPick.json?.profileHash
      && gateReplay.json?.replay === true && gateReplay.json?.claimId === passed.json?.claimId,
    `issued=${passed.json?.profileHash?.slice(0, 19)}…, current=${changedAfterPick.json?.profileHash?.slice(0, 19)}…`);

  // ---------- 汇总凭证 ----------
  record.finishedAt = at();
  record.checks = checks;
  record.allPassed = checks.every((c) => c.pass);
  record.decision = {
    title: '试抽件配模结论（甲乙两模同班各一件，库存细件/宽件各一，不可拆用、一件只归一模）',
    adopted: {
      rule: '最受限件先配：宽件按实测轮廓仅能过甲模，强制配甲；两模皆可的细件配乙。这是唯一让甲乙同班都试完一件的合法匹配。',
      assignments: [
        { mold: '甲模', piece: '宽件', compatibility: '仅甲模可沿指定方向抽出；能交样', consequence: '会留擦痕——甲模今晚送展，送展前须检查留痕并抛光/处置或由展务书面确认带痕交样', wait: false },
        { mold: '乙模', piece: '细件', compatibility: '细件两模均可沿指定方向抽出', consequence: '不留擦痕，本班正常试完', wait: false },
      ],
      inventoryAfter: { thin: 0, wide: 0 },
      moldsWaiting: [],
      moldsMarked: ['甲模（宽件试抽留痕）'],
    },
    alternativePlanB: {
      trigger: '若甲模送展要求表面零擦痕且来不及处理',
      assignment: { '甲模': '细件（不留擦痕，干净送展）', '乙模': '无合法件——宽件仅能过甲、细件已归甲且不可拆用' },
      result: '乙模要等：等补一件乙模可沿指定方向抽出的件，或截面复核/修模后宽件轮廓满足乙模再试',
      cost: '本班无法两模都试完，须车间知悉并调整排班/展期安排',
    },
    processRules: [
      '截面改过先在拔模校核按指定方向复核并由复核员签发，再领件；本次基线为初始快照未改动，放行。',
      '领件凭证保存轮廓快照，领走的件保留原轮廓，后续截面修改不追溯。',
      '两窗口并发以请求号幂等键 + 台账原子锁/条件扣减保证一件只归一模。',
      '同请求号重试返回首次凭证，不重复扣库存；前置拒绝不扣减。',
    ],
  };
  record.artifacts = {
    decisionNote: '/workspace/配模方案.md',
    voucher: VOUCHER,
    coreTool: '/workspace/tools/pickup-core.mjs',
    runner: '/workspace/tools/run-peimao.mjs',
    runtimeLedgersDir: TMP,
  };

  await writeFile(VOUCHER, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(`\n凭证已写入: ${VOUCHER}`);
  console.log(`全部检查: ${record.allPassed ? 'PASS（%d 项）'.replace('%d', checks.length) : `FAIL ${checks.filter((c) => !c.pass).length}/${checks.length}`}`);
  if (!record.allPassed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('演练脚本异常:', err);
  process.exit(1);
});
