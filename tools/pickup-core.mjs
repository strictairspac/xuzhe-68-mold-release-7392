#!/usr/bin/env node
// 试抽件配模 · 领件台账核心（零依赖，Node 22）
// 规则：
//  1) 配模受实测轮廓相容性约束：宽件仅能过甲模，细件两模皆可；
//  2) 截面改过且未复核 -> 拒绝领件（SECTION_NEEDS_REVIEW）；
//  3) 一件只归一模：对库存件原子扣减，并发请求只有一个成功；
//  4) 同一幂等键（窗口请求号）重试 -> 返回首次凭证，不重复扣库存；
//  5) 领件成功时固化轮廓快照，之后主记录改轮廓不影响已领件（保留原轮廓）。
// 每个 CLI 调用是一个独立进程，跨进程互斥由台账目录锁保证。

import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';

export const MOLD_NAME = { jia: '甲模', yi: '乙模' };
const DIRECTION = '指定方向（工作台选定的拔模方向）';

// 任务书给定的“按实测轮廓”结论；作为配模与复核的基线依据，不臆造量测数值。
export const BASE_CONTOURS = {
  thin: {
    sku: 'thin',
    name: '细件',
    direction: DIRECTION,
    measured: '实测轮廓：沿指定方向各截面逐层顺畅外扩，左右缘无向中心收回的卡口，两模均可抽出',
    fit: { jia: true, yi: true },
    scratch: { jia: 'none', yi: 'none' },
  },
  wide: {
    sku: 'wide',
    name: '宽件',
    direction: DIRECTION,
    measured: '实测轮廓：宽轮廓仅能通过甲模开口沿指定方向抽出；乙模对应段存在单侧卡口，宽件不能过乙',
    fit: { jia: true, yi: false },
    scratch: { jia: 'marks', yi: 'unknown' },
    deliverableWithJia: true,
  },
};

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function contourHash(contour) {
  return `sha256:${crypto.createHash('sha256').update(stableStringify(contour)).digest('hex').slice(0, 24)}`;
}

export function newLedger(now = new Date().toISOString()) {
  const pieces = {};
  for (const [sku, contour0] of Object.entries(BASE_CONTOURS)) {
    const contour = structuredClone(contour0);
    pieces[sku] = {
      sku,
      name: contour.name,
      qty: 1,
      available: 1,
      profile: {
        version: 1,
        hash: contourHash(contour),
        reviewed: true,
        reviewedBy: '实测轮廓基线复核',
        reviewedAt: now,
        reviewNote: '任务书实测轮廓结论有效，作为本次配模依据',
        contour,
      },
    };
  }
  return { version: 1, createdAt: now, pieces, idempotent: {}, claims: [], events: [] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureParentDir(file) {
  await mkdir(path.dirname(file), { recursive: true });
}

async function withLock(ledgerFile, fn) {
  await ensureParentDir(ledgerFile);
  const lockDir = `${ledgerFile}.lock`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() > deadline) throw new Error(`获取台账锁超时: ${lockDir}`);
      await sleep(20);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
}

async function loadLedger(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function saveLedger(file, ledger) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function normalizeMold(value) {
  if (value === 'jia' || value === '甲' || value === '甲模') return 'jia';
  if (value === 'yi' || value === '乙' || value === '乙模') return 'yi';
  return null;
}

function emit(receipt, code = 0) {
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  process.exitCode = code;
}

async function cmdInit(args) {
  const file = args.ledger;
  if (!file) throw new Error('缺少 --ledger');
  await ensureParentDir(file);
  const ledger = newLedger();
  await saveLedger(file, ledger);
  emit({ ok: true, action: 'init', ledger: file, pieces: Object.values(ledger.pieces).map((p) => ({ sku: p.sku, name: p.name, available: p.available })) });
}

async function cmdClaim(args) {
  const file = args.ledger;
  const key = args.key;
  const windowName = args.window || '未命名窗口';
  const pieceSku = args.piece;
  const mold = normalizeMold(args.mold);
  if (!file || !key || !pieceSku || !mold) throw new Error('claim 需要 --ledger --key --window --piece --mold');

  await withLock(file, async () => {
    const ledger = await loadLedger(file);

    // 幂等：同一请求号的成功领件直接返回原凭证，不再次扣库存。
    if (ledger.idempotent[key]) {
      const original = ledger.idempotent[key];
      emit({ ...original, replay: true, replayedAt: new Date().toISOString() });
      return;
    }

    const piece = ledger.pieces[pieceSku];
    if (!piece) {
      emit({ ok: false, code: 'UNKNOWN_PIECE', message: `库存中没有件: ${pieceSku}` }, 2);
      return;
    }
    const profile = piece.profile;

    // 复核门：截面改过（版本前进且未复核）先复核再领件。
    if (!profile.reviewed) {
      ledger.events.push({ at: new Date().toISOString(), type: 'claim_blocked_review', key, window: windowName, piece: pieceSku, mold, profileVersion: profile.version, profileHash: profile.hash });
      await saveLedger(file, ledger);
      emit({
        ok: false,
        code: 'SECTION_NEEDS_REVIEW',
        message: `「${piece.name}」截面已改过（v${profile.version}）尚未复核，须先在拔模校核复核签发后再领件`,
        key, window: windowName, piece: pieceSku, pieceName: piece.name, mold, moldName: MOLD_NAME[mold],
        profileVersion: profile.version, profileHash: profile.hash,
      });
      return;
    }

    // 相容性校验：按实测轮廓，宽件仅能过甲模。
    if (!profile.contour.fit?.[mold]) {
      ledger.events.push({ at: new Date().toISOString(), type: 'claim_rejected_compatibility', key, window: windowName, piece: pieceSku, mold });
      await saveLedger(file, ledger);
      emit({
        ok: false,
        code: 'INCOMPATIBLE_PROFILE',
        message: `按实测轮廓，「${piece.name}」不能沿指定方向通过${MOLD_NAME[mold]}，配模不成立`,
        key, window: windowName, piece: pieceSku, pieceName: piece.name, mold, moldName: MOLD_NAME[mold],
        fit: profile.contour.fit,
      });
      return;
    }

    // 一模一件：该模已有成功领件则不再发放。
    const moldFilled = ledger.claims.find((c) => c.mold === mold);
    if (moldFilled) {
      emit({ ok: false, code: 'MOLD_ALREADY_FILLED', message: `${MOLD_NAME[mold]}本班已领取「${ledger.pieces[moldFilled.piece]?.name ?? moldFilled.piece}」`, holder: moldFilled.claimId });
      return;
    }

    // 一件只归一模：原子条件扣减，库存为 0 即被别的窗口抢走。
    if (piece.available <= 0) {
      const holder = ledger.claims.find((c) => c.piece === pieceSku);
      ledger.events.push({ at: new Date().toISOString(), type: 'claim_conflict', key, window: windowName, piece: pieceSku, mold, holder: holder?.claimId ?? null });
      await saveLedger(file, ledger);
      emit({
        ok: false,
        code: 'PIECE_ALREADY_CLAIMED',
        message: `「${piece.name}」已归${holder ? MOLD_NAME[holder.mold] : '另一窗口'}（凭证 ${holder?.claimId ?? '?'}），一件只归一模`,
        key, window: windowName, piece: pieceSku, pieceName: piece.name, mold, moldName: MOLD_NAME[mold],
        holderClaimId: holder?.claimId ?? null,
      });
      return;
    }

    piece.available -= 1;
    const claimId = `CLM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const at = new Date().toISOString();
    // 领走即保留原轮廓：把当时的轮廓整体快照进凭证。
    const profileSnapshot = structuredClone(profile);
    const receipt = {
      ok: true,
      status: 'claimed',
      claimId,
      key,
      window: windowName,
      piece: pieceSku,
      pieceName: piece.name,
      mold,
      moldName: MOLD_NAME[mold],
      at,
      deducted: 1,
      remaining: piece.available,
      profileVersion: profile.version,
      profileHash: profile.hash,
      profileSnapshot,
      consequence: pieceSku === 'wide' && mold === 'jia'
        ? '甲模用宽件可交样，但会留擦痕；送展前须检查处置'
        : pieceSku === 'thin'
          ? '细件沿指定方向抽出，不留擦痕'
          : null,
      replay: false,
    };
    ledger.claims.push({ claimId, key, window: windowName, piece: pieceSku, mold, at, profileHash: profile.hash, profileVersion: profile.version });
    ledger.idempotent[key] = receipt;
    ledger.events.push({ at, type: 'claim_ok', claimId, key, window: windowName, piece: pieceSku, mold });
    await saveLedger(file, ledger);
    emit(receipt);
  });
}

async function cmdSetProfile(args) {
  const file = args.ledger;
  const pieceSku = args.piece;
  const patch = args.patch ? JSON.parse(args.patch) : {};
  await withLock(file, async () => {
    const ledger = await loadLedger(file);
    const piece = ledger.pieces[pieceSku];
    if (!piece) throw new Error(`未知件: ${pieceSku}`);
    Object.assign(piece.profile.contour, patch);
    piece.profile.version += 1;
    piece.profile.hash = contourHash(piece.profile.contour);
    piece.profile.reviewed = false;
    piece.profile.review = null;
    ledger.events.push({ at: new Date().toISOString(), type: 'profile_changed', piece: pieceSku, version: piece.profile.version, hash: piece.profile.hash });
    await saveLedger(file, ledger);
    emit({ ok: true, action: 'set-profile', piece: pieceSku, name: piece.name, profileVersion: piece.profile.version, profileHash: piece.profile.hash, reviewed: false });
  });
}

async function cmdReview(args) {
  const file = args.ledger;
  const pieceSku = args.piece;
  const by = args.by || '复核员';
  const note = args.note || '';
  await withLock(file, async () => {
    const ledger = await loadLedger(file);
    const piece = ledger.pieces[pieceSku];
    if (!piece) throw new Error(`未知件: ${pieceSku}`);
    piece.profile.reviewed = true;
    piece.profile.review = { by, at: new Date().toISOString(), note, hash: piece.profile.hash, version: piece.profile.version };
    ledger.events.push({ at: piece.profile.review.at, type: 'profile_reviewed', piece: pieceSku, by, note, version: piece.profile.version, hash: piece.profile.hash });
    await saveLedger(file, ledger);
    emit({ ok: true, action: 'review', piece: pieceSku, profileVersion: piece.profile.version, profileHash: piece.profile.hash, reviewedBy: by });
  });
}

async function cmdSummary(args) {
  const ledger = await loadLedger(args.ledger);
  emit({
    ok: true,
    ledger: args.ledger,
    pieces: Object.values(ledger.pieces).map((p) => ({
      sku: p.sku, name: p.name, qty: p.qty, available: p.available,
      profileVersion: p.profile.version, profileHash: p.profile.hash, reviewed: p.profile.reviewed,
    })),
    claims: ledger.claims,
    idempotentKeys: Object.keys(ledger.idempotent),
    events: ledger.events,
  });
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const args = parseArgs(argv);
  try {
    if (command === 'init') await cmdInit(args);
    else if (command === 'claim') await cmdClaim(args);
    else if (command === 'set-profile') await cmdSetProfile(args);
    else if (command === 'review') await cmdReview(args);
    else if (command === 'summary') await cmdSummary(args);
    else throw new Error(`未知子命令: ${command}`);
  } catch (err) {
    emit({ ok: false, code: 'CLI_ERROR', message: String(err?.stack || err) }, 1);
  }
}

main();
