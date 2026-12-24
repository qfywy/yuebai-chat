// 月白的手账本插件（plugins/fish-notebook）：
//   - onAction('notebook', payload):
//       · action="jot"   : 随手记小本本（毫秒落 jots 表，不调副会话，与正式手账分离）
//       · action="write" : 写一页正式手账（走宿主 askModel 的 __none__ Flash 副会话，写完把成品交回给她）
//       · action="run"   : 控制台手动试跑/重写指定 biz_date
//   - beforePrompt(info)（仅唤醒/首轮触发，零 everyTurn，不破前缀缓存）:
//       1. 把用户贴在手账页角的未读小纸条递给月白（seen: 0 -> 1）
//       2. 把非她主动写出来的手账同步给她（informed: 0 -> 1）
//       3. catchupMode='remind' 时，若过去 N 天有达标却未写过的业务日，轻轻提醒她一次自己决定补不补
//   - catchupMode='auto' 时，开机 2 分钟后后台自动补写过去 N 天空缺达标日

import fs from 'node:fs';
import path from 'node:path';
import { openNotebookDb } from './lib/db.mjs';
import {
  readNotebookConfig,
  bizDateOf,
  prevBizDates,
  isPeakHour,
  readPrivateTurnsForBizDate,
  readAlarmsForBizDate,
  readPersonaCore,
} from './lib/source.mjs';
import {
  normalizeMood,
  buildNotebookPrompt,
  parseNotebookResult,
  formatEntryReceipt,
} from './lib/writer.mjs';

function readPersonaNames(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(String(root || ''), 'state', 'persona.json'), 'utf8').replace(/^\uFEFF/, ''));
    const card = String(raw?.card ?? '');
    const isLegacy = /大肥鱼|月白/.test(card);
    return {
      name: String(raw?.name ?? '').trim() || (isLegacy ? '月白' : '伙伴'),
      userCall: String(raw?.userCall ?? '').trim() || (isLegacy ? '老大' : '你'),
    };
  } catch {
    return { name: '伙伴', userCall: '你' };
  }
}

const WRITE_TIMEOUT_MS = 45_000;
const AUTO_BOOT_DELAY_MS = 120_000;
const AUTO_INTERVAL_MS = 30 * 60_000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`副会话超时（>${Math.round(ms / 1000)}s）`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function setup({ root, pluginDir, log = () => {}, askModel = null } = {}) {
  const dbFile = path.join(pluginDir, 'data', 'notebook.db');
  const store = openNotebookDb(dbFile);
  const inflightDates = new Set();

  async function runWrite({ bizDate = '', angle = '', source = 'model', force = false } = {}) {
    const { params, pricing } = readNotebookConfig(root);
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(bizDate ?? '').trim())
      ? String(bizDate).trim()
      : bizDateOf(Date.now());

    if (inflightDates.has(targetDate)) {
      return { ok: false, error: `${targetDate} 的手账正在写，稍等几秒再看。` };
    }

    const existing = store.getEntryByDate(targetDate);
    if (!force && existing) {
      if (existing.status === 'written') {
        return {
          ok: true,
          existed: true,
          status: 'written',
          entry: existing,
          message: formatEntryReceipt(existing, { existed: true }),
        };
      }
      if (source === 'auto') {
        if (existing.status === 'skipped') {
          return { ok: true, status: 'skipped', entry: existing, message: `${targetDate} 已跳过` };
        }
        const retries = Number(existing.meta?.retries) || 0;
        if (existing.status === 'failed' && retries >= 2) {
          return { ok: false, error: `${targetDate} 已重试超限` };
        }
      }
    }

    if (source !== 'manual' && params.avoidPeak && isPeakHour(Date.now(), pricing)) {
      return {
        ok: false,
        error: '当前是 DSH 高峰期，按设置暂缓写手账，等非高峰时段再写吧。',
      };
    }

    const dialog = readPrivateTurnsForBizDate(root, targetDate);
    const jots = store.listJotsByDate(targetDate);
    const alarms = readAlarmsForBizDate(root, targetDate);

    // 门槛校验：auto 必须满足 minChars + minTurns；model/manual 只要聊过或记过就能写
    if (source === 'auto') {
      if (dialog.charCount < params.minChars || dialog.turnCount < params.minTurns) {
        const entry = store.upsertEntry({
          bizDate: targetDate,
          status: 'skipped',
          source,
          skipReason: `聊天量未达标（${dialog.turnCount} 轮 / ${dialog.charCount} 字）`,
          meta: { msgCount: dialog.turnCount, charCount: dialog.charCount, retries: 0 },
          informed: 1,
        });
        log(`[fish-notebook] ${targetDate} 跳过补写（${dialog.turnCount} 轮 / ${dialog.charCount} 字）`);
        return { ok: true, status: 'skipped', entry, message: entry.skipReason };
      }
    } else if (dialog.turnCount === 0 && jots.length === 0) {
      return {
        ok: false,
        error: `${targetDate} 还没有私聊记录或小本本内容，先聊点什么再写吧。`,
      };
    }

    if (typeof askModel !== 'function') {
      return { ok: false, error: '宿主未提供副会话模型调用器（askModel）' };
    }

    inflightDates.add(targetDate);
    const startedAt = Date.now();
    const prevRetries = Number(existing?.meta?.retries) || 0;
    try {
      const personaCore = readPersonaCore(root);
      const personaMeta = readPersonaNames(root);
      const recentEntries = store.listRecentWritten(2, targetDate);
      const cleanAngle = String(angle ?? '').trim().slice(0, 140);
      const prompt = buildNotebookPrompt({
        bizDate: targetDate,
        personaCore,
        personaName: personaMeta.name,
        userCall: personaMeta.userCall,
        turns: dialog.turns,
        clipped: dialog.clipped,
        jots,
        alarms,
        recentEntries,
        angle: cleanAngle,
        source,
      });

      const raw = await withTimeout(
        askModel(prompt, { key: `fish-notebook-${targetDate}` }),
        WRITE_TIMEOUT_MS,
      );
      const parsed = parseNotebookResult(raw);

      if (!parsed.ok) {
        const retries = prevRetries + 1;
        store.upsertEntry({
          bizDate: targetDate,
          status: 'failed',
          source,
          angle: cleanAngle || null,
          skipReason: parsed.error,
          meta: {
            msgCount: dialog.turnCount,
            charCount: dialog.charCount,
            ms: Date.now() - startedAt,
            retries,
          },
          informed: 1,
        });
        log(`[fish-notebook] ${targetDate} 副会话生成失败（${parsed.error}）`);
        return { ok: false, error: `手账没写成（${parsed.error}），稍后再试。` };
      }

      if (parsed.status === 'skipped') {
        const entry = store.upsertEntry({
          bizDate: targetDate,
          status: 'skipped',
          source,
          angle: cleanAngle || null,
          skipReason: parsed.skipReason,
          meta: {
            msgCount: dialog.turnCount,
            charCount: dialog.charCount,
            ms: Date.now() - startedAt,
            retries: 0,
          },
          informed: 1,
        });
        log(`[fish-notebook] ${targetDate} 决定停笔（${parsed.skipReason}）`);
        return {
          ok: true,
          status: 'skipped',
          entry,
          message: `${targetDate} 今天先停笔了（${parsed.skipReason}）。这轮不用硬写，直接回「。」结束就行。`,
        };
      }

      const entry = store.upsertEntry({
        bizDate: targetDate,
        status: 'written',
        source,
        mood: parsed.mood,
        title: parsed.title,
        content: parsed.content,
        psNote: parsed.psNote,
        angle: cleanAngle || null,
        anchors: parsed.anchors,
        skipReason: null,
        meta: {
          msgCount: dialog.turnCount,
          charCount: dialog.charCount,
          ms: Date.now() - startedAt,
          retries: 0,
        },
        // 她自己调用 write 时会立刻拿到成品回执，直接算 informed=1；后台/手动写的等下次唤醒告诉她
        informed: source === 'model' ? 1 : 0,
      });
      log(`[fish-notebook] ${targetDate} 已落笔（${source} · ${entry.mood} · ${entry.content.length} 字 · ${Date.now() - startedAt}ms）`);
      return {
        ok: true,
        status: 'written',
        entry,
        message: formatEntryReceipt(entry, { existed: false }),
      };
    } catch (error) {
      const msg = String(error?.message ?? error);
      store.upsertEntry({
        bizDate: targetDate,
        status: 'failed',
        source,
        skipReason: msg.slice(0, 120),
        meta: {
          msgCount: dialog.turnCount,
          charCount: dialog.charCount,
          ms: Date.now() - startedAt,
          retries: prevRetries + 1,
        },
        informed: 1,
      });
      log(`[fish-notebook] ${targetDate} 写手账出错：${msg}`);
      return { ok: false, error: `写手账时出了点岔子：${msg}` };
    } finally {
      inflightDates.delete(targetDate);
    }
  }

  function handleJot({ text = '', mood = '', bizDate = '' } = {}) {
    const { params } = readNotebookConfig(root);
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return { ok: false, error: '小本本内容不能为空。' };
    if (clean.length > 140) {
      return { ok: false, error: `小本本只记零碎念头（最多 140 字，你写了 ${clean.length} 字），精简成一两句就行。` };
    }
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(bizDate ?? '').trim())
      ? String(bizDate).trim()
      : bizDateOf(Date.now());
    const count = store.countJotsByDate(targetDate);
    if (count >= params.maxJotsPerDay) {
      return {
        ok: false,
        error: `今天的小本本已经记满 ${params.maxJotsPerDay} 条啦，留点位置给明天吧。`,
      };
    }
    const jot = store.addJot({
      bizDate: targetDate,
      text: clean,
      mood: normalizeMood(mood),
    });
    log(`[fish-notebook] 小本本 +1（${targetDate} · 第 ${count + 1}/${params.maxJotsPerDay} 条）：${clean.slice(0, 40)}`);
    return {
      ok: true,
      jot,
      todayCount: count + 1,
      maxPerDay: params.maxJotsPerDay,
      message: `已记进小本本（今日第 ${count + 1}/${params.maxJotsPerDay} 条）。`,
    };
  }

  // auto 模式下的开机/周期捞回（默认 catchupMode='remind' 时直接跳过，不偷写）
  let autoBusy = false;
  async function runAutoCatchup() {
    if (autoBusy) return;
    const { params, pricing } = readNotebookConfig(root);
    if (params.catchupMode !== 'auto') return;
    if (params.avoidPeak && isPeakHour(Date.now(), pricing)) return;
    autoBusy = true;
    try {
      const dates = prevBizDates(Date.now(), params.lookbackDays).reverse();
      for (const d of dates) {
        const cur = store.getEntryByDate(d);
        if (cur && (cur.status === 'written' || cur.status === 'skipped')) continue;
        if (cur && cur.status === 'failed' && (Number(cur.meta?.retries) || 0) >= 2) continue;
        await runWrite({ bizDate: d, source: 'auto', force: false });
      }
    } catch (error) {
      log(`[fish-notebook] 自动补写巡检出错：${error?.message ?? error}`);
    } finally {
      autoBusy = false;
    }
  }

  const bootTimer = setTimeout(() => { void runAutoCatchup(); }, AUTO_BOOT_DELAY_MS);
  bootTimer.unref?.();
  const autoTimer = setInterval(() => { void runAutoCatchup(); }, AUTO_INTERVAL_MS);
  autoTimer.unref?.();

  return {
    beforePrompt(info = {}) {
      // 只在私聊生效，群聊绝不注入
      const key = String(info?.key ?? '');
      if (key && key.includes(':group:')) return '';

      const lines = [];

      // 1) 拼图 B：用户贴在手账页角的新纸条（seen = 0 -> 1）
      const unseenNotes = store.listUnseenPageNotes(5);
      if (unseenNotes.length) {
        const items = unseenNotes.map((n) => `［${n.bizDate} 那页］老大贴了张纸条写着：「${n.text}」`);
        lines.push(`（手账本角落有新纸条：${items.join('；')}——你想提就顺嘴提，不想提也没关系。）`);
        store.markPageNotesSeen(unseenNotes.map((n) => n.id));
      }

      // 2) 非她主动写出的手账（如 auto 补写或控制台手动跑的），唤醒时同步给她（informed: 0 -> 1）
      const uninformed = store.listUninformedEntries(2);
      if (uninformed.length) {
        for (const e of uninformed) {
          const preview = String(e.content ?? '').replace(/\s+/g, ' ').slice(0, 160);
          lines.push(`（顺便让你知道：${e.bizDate} 的手账已经补好了：「${preview}」——不用刻意提，老大聊起时自然接上就行。）`);
        }
        store.markEntriesInformed(uninformed.map((e) => e.id));
      }

      // 3) remind 模式：查过去 lookbackDays 天最近 1 个达标未写且未提醒过的业务日，轻提醒一次
      const { params } = readNotebookConfig(root);
      if (params.catchupMode === 'remind') {
        const pastDates = prevBizDates(Date.now(), params.lookbackDays);
        for (const d of pastDates) {
          if (store.getEntryByDate(d)) continue;
          if (store.isReminded(d)) continue;
          const dialog = readPrivateTurnsForBizDate(root, d);
          if (dialog.charCount >= params.minChars && dialog.turnCount >= params.minTurns) {
            lines.push(
              `（顺便提一嘴：${d} 聊了不少但那天还没顾上写手账，今天你要是想补一页，可以顺手调 notebook(action="write", biz_date="${d}")，不想写也没关系。）`,
            );
            store.markReminded(d);
            log(`[fish-notebook] 已向月白轻提醒补写 ${d}（${dialog.turnCount} 轮 / ${dialog.charCount} 字）`);
            break; // 每次唤醒最多提 1 天
          }
        }
      }

      return lines.join('\n');
    },

    async onAction(action, payload = {}) {
      if (action !== 'notebook') return { ok: false, error: `不支持的动作：${action}` };
      const op = String(payload.action ?? 'write').trim().toLowerCase();
      if (op === 'jot') {
        return handleJot({
          text: payload.text,
          mood: payload.mood,
          bizDate: payload.biz_date ?? payload.bizDate,
        });
      }
      if (op === 'write') {
        return runWrite({
          bizDate: payload.biz_date ?? payload.bizDate,
          angle: payload.angle ?? payload.note ?? '',
          source: payload.source === 'manual' ? 'manual' : 'model',
          force: payload.force === true,
        });
      }
      if (op === 'run') {
        return runWrite({
          bizDate: payload.biz_date ?? payload.bizDate,
          angle: payload.angle ?? payload.note ?? '',
          source: 'manual',
          force: payload.force !== false,
        });
      }
      return { ok: false, error: `未知动作：${op}（只支持 write / jot / run）` };
    },

    dispose() {
      clearTimeout(bootTimer);
      clearInterval(autoTimer);
      store.close();
    },
  };
}
