// Preset Update Diff, Token Delta & Prompt Switch Preservation (Chat Completion / OpenAI presets)

import { bindViewportPin, esc, shieldDialogEvents } from './dialog.js';
import { getActivePresetManager, getStContext } from './st-env.js';

const GLOBAL_ORDER_ID = '100001';
const TRACKED_PARAMS = [
    ['temperature', '温度 (Temperature)'],
    ['top_p', 'Top P'],
    ['top_k', 'Top K'],
    ['frequency_penalty', '频率惩罚'],
    ['presence_penalty', '存在惩罚'],
    ['openai_max_context', '最大上下文'],
    ['openai_max_tokens', '最大回复 Token'],
];

const overwriteSnapshots = new Map();

/**
 * Snapshots an existing OpenAI preset BEFORE a same-name import overwrites it.
 */
export function captureOverwriteSnapshot(presetName) {
    const name = String(presetName || '').trim();
    if (!name) return;
    const pm = getActivePresetManager('openai');
    if (!pm || pm.apiId !== 'openai') return;
    const existing = pm.getCompletionPresetByName?.(name);
    if (!existing) return;
    try {
        overwriteSnapshots.set(name, {
            data: structuredClone(existing),
            ts: Date.now(),
        });
    } catch {
        overwriteSnapshots.set(name, {
            data: JSON.parse(JSON.stringify(existing)),
            ts: Date.now(),
        });
    }
}

/**
 * Retrieves and consumes a recent pre-overwrite snapshot (within 15s).
 */
export function consumeOverwriteSnapshot(presetName) {
    const name = String(presetName || '').trim();
    const rec = overwriteSnapshots.get(name);
    if (!rec) return null;
    overwriteSnapshots.delete(name);
    if (Date.now() - rec.ts > 15000) return null;
    return rec.data;
}

function getOrderList(presetObj) {
    if (!Array.isArray(presetObj?.prompt_order)) return [];
    const global = presetObj.prompt_order.find(o => String(o?.character_id) === GLOBAL_ORDER_ID);
    const entry = global || presetObj.prompt_order[0];
    return Array.isArray(entry?.order) ? entry.order : [];
}

function extractEntries(presetObj) {
    const prompts = Array.isArray(presetObj?.prompts) ? presetObj.prompts : [];
    const promptById = new Map(prompts.map(p => [String(p.identifier), p]));
    const orderList = getOrderList(presetObj);
    const seen = new Set();
    const out = [];

    for (const item of orderList) {
        const id = String(item?.identifier ?? '');
        const p = promptById.get(id);
        if (!p || seen.has(id)) continue;
        seen.add(id);
        out.push({
            identifier: id,
            name: String(p.name || id).trim(),
            role: String(p.role || 'system'),
            content: String(p.content || ''),
            marker: Boolean(p.marker),
            injection_position: Number(p.injection_position ?? 0),
            injection_depth: Number(p.injection_depth ?? 4),
            enabled: Boolean(item.enabled),
        });
    }

    for (const p of prompts) {
        const id = String(p?.identifier ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
            identifier: id,
            name: String(p.name || id).trim(),
            role: String(p.role || 'system'),
            content: String(p.content || ''),
            marker: Boolean(p.marker),
            injection_position: Number(p.injection_position ?? 0),
            injection_depth: Number(p.injection_depth ?? 4),
            enabled: Boolean(p.enabled),
        });
    }

    return out;
}

/**
 * Compact line-level diff for readable preview (falls back cleanly for very large entries).
 */
function computeLineDiff(oldText, newText) {
    const a = String(oldText || '').split(/\r?\n/);
    const b = String(newText || '').split(/\r?\n/);

    // Guard against O(N*M) blowup on massive entries
    if (a.length * b.length > 90000) {
        const aSet = new Set(a);
        const bSet = new Set(b);
        return [
            ...a.filter(l => !bSet.has(l)).slice(0, 40).map(text => ({ type: 'del', text })),
            ...b.filter(l => !aSet.has(l)).slice(0, 40).map(text => ({ type: 'add', text })),
        ];
    }

    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }

    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push({ type: 'same', text: a[i] });
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({ type: 'del', text: a[i++] });
        } else {
            ops.push({ type: 'add', text: b[j++] });
        }
    }
    while (i < n) ops.push({ type: 'del', text: a[i++] });
    while (j < m) ops.push({ type: 'add', text: b[j++] });

    // Keep changed lines plus 1 context line around each change
    const keep = new Uint8Array(ops.length);
    for (let k = 0; k < ops.length; k++) {
        if (ops[k].type !== 'same') {
            keep[k] = 1;
            if (k > 0) keep[k - 1] = 1;
            if (k + 1 < ops.length) keep[k + 1] = 1;
        }
    }

    const compact = [];
    let skipped = false;
    for (let k = 0; k < ops.length; k++) {
        if (keep[k]) {
            skipped = false;
            compact.push(ops[k]);
        } else if (!skipped) {
            skipped = true;
            compact.push({ type: 'skip', text: '…' });
        }
    }
    return compact.slice(0, 120);
}

/**
 * Compares two Chat Completion preset objects and produces structured diff + switch inheritance map.
 */
export function diffPresets(oldPresetObj, newPresetObj) {
    const oldEntries = extractEntries(oldPresetObj);
    const newEntries = extractEntries(newPresetObj);

    const oldById = new Map(oldEntries.map(e => [e.identifier, e]));
    const matchedOldIds = new Set();
    const matchedPairs = [];
    const unmatchedNew = [];

    // Pass 1: Match by exact identifier
    for (const ne of newEntries) {
        const oe = oldById.get(ne.identifier);
        if (oe) {
            matchedOldIds.add(oe.identifier);
            matchedPairs.push([oe, ne]);
        } else {
            unmatchedNew.push(ne);
        }
    }

    // Pass 2: Fallback match by exact non-empty name for entries whose identifier changed
    const unmatchedOldByName = new Map();
    for (const oe of oldEntries) {
        if (matchedOldIds.has(oe.identifier) || oe.marker || !oe.name) continue;
        if (!unmatchedOldByName.has(oe.name)) unmatchedOldByName.set(oe.name, oe);
    }

    const added = [];
    for (const ne of unmatchedNew) {
        const oe = !ne.marker && ne.name ? unmatchedOldByName.get(ne.name) : null;
        if (oe && !matchedOldIds.has(oe.identifier)) {
            matchedOldIds.add(oe.identifier);
            matchedPairs.push([oe, ne]);
        } else {
            added.push(ne);
        }
    }

    const removed = oldEntries.filter(oe => !matchedOldIds.has(oe.identifier));

    const modified = [];
    const switchOnly = [];
    const inheritableSwitches = {}; // { [newIdentifier]: oldEnabled }

    for (const [oe, ne] of matchedPairs) {
        if (oe.enabled !== ne.enabled) {
            inheritableSwitches[ne.identifier] = oe.enabled;
        }
        const contentChanged = oe.content !== ne.content;
        const metaChanges = [];
        if (oe.name !== ne.name) metaChanges.push(`名称: ${oe.name} → ${ne.name}`);
        if (oe.role !== ne.role) metaChanges.push(`角色: ${oe.role} → ${ne.role}`);
        if (oe.injection_position !== ne.injection_position || oe.injection_depth !== ne.injection_depth) {
            metaChanges.push(`深度/位置已调整`);
        }

        if (contentChanged || metaChanges.length > 0) {
            modified.push({
                identifier: ne.identifier,
                oldIdentifier: oe.identifier,
                name: ne.name,
                oldName: oe.name,
                oldEnabled: oe.enabled,
                newEnabled: ne.enabled,
                oldContent: oe.content,
                newContent: ne.content,
                contentChanged,
                metaChanges,
                diffLines: contentChanged ? computeLineDiff(oe.content, ne.content) : [],
            });
        } else if (oe.enabled !== ne.enabled) {
            switchOnly.push({
                identifier: ne.identifier,
                name: ne.name,
                oldEnabled: oe.enabled,
                newEnabled: ne.enabled,
            });
        }
    }

    const paramChanges = [];
    for (const [key, label] of TRACKED_PARAMS) {
        const ov = oldPresetObj?.[key];
        const nv = newPresetObj?.[key];
        if (ov !== nv && (ov !== undefined || nv !== undefined)) {
            paramChanges.push({ key, label, oldVal: ov, newVal: nv });
        }
    }

    return {
        added,
        removed,
        modified,
        switchOnly,
        paramChanges,
        inheritableSwitches,
        inheritableCount: Object.keys(inheritableSwitches).length,
        matchedCount: matchedPairs.length,
        oldTotal: oldEntries.length,
        newTotal: newEntries.length,
        hasAnyChange: Boolean(added.length || removed.length || modified.length || switchOnly.length || paramChanges.length),
    };
}

async function countTokensSafe(text) {
    const s = String(text || '');
    if (!s.trim()) return 0;
    const fn = getStContext()?.getTokenCountAsync;
    if (typeof fn === 'function') {
        try {
            const n = await fn(s);
            if (Number.isFinite(n)) return n;
        } catch { /* fallback */ }
    }
    return Math.ceil(s.length / 3);
}

/**
 * Asynchronously populates token counts and net enabled-token delta for a diff object.
 */
async function computeTokenDeltas(diff) {
    const entryDeltas = new Map();
    let enabledDelta = 0;

    for (const item of diff.added) {
        const t = await countTokensSafe(item.content);
        entryDeltas.set(`add:${item.identifier}`, { newTokens: t, delta: t });
        if (item.enabled) enabledDelta += t;
    }
    for (const item of diff.removed) {
        const t = await countTokensSafe(item.content);
        entryDeltas.set(`rem:${item.identifier}`, { oldTokens: t, delta: -t });
        if (item.enabled) enabledDelta -= t;
    }
    for (const item of diff.modified) {
        const ot = await countTokensSafe(item.oldContent);
        const nt = item.contentChanged ? await countTokensSafe(item.newContent) : ot;
        entryDeltas.set(`mod:${item.identifier}`, { oldTokens: ot, newTokens: nt, delta: nt - ot });
        const oldContrib = item.oldEnabled ? ot : 0;
        const newContrib = item.newEnabled ? nt : 0;
        enabledDelta += (newContrib - oldContrib);
    }

    return { entryDeltas, enabledDelta };
}

/**
 * Applies preserved prompt enabled/disabled switches from `oldPresetObj` onto `newPresetName` and saves it.
 */
export async function applyPreservedPromptSwitches(pm, newPresetName, inheritableSwitches) {
    if (!pm || pm.apiId !== 'openai' || !newPresetName) return 0;
    const keys = Object.keys(inheritableSwitches || {});
    if (!keys.length) return 0;

    const targetPreset = pm.getCompletionPresetByName?.(newPresetName);
    if (!targetPreset || !Array.isArray(targetPreset.prompt_order)) return 0;

    const cloned = structuredClone(targetPreset);
    let applied = 0;

    const globalOrder = cloned.prompt_order.find(o => String(o?.character_id) === GLOBAL_ORDER_ID)
        || cloned.prompt_order[0];
    if (Array.isArray(globalOrder?.order)) {
        for (const entry of globalOrder.order) {
            const id = String(entry?.identifier ?? '');
            if (Object.hasOwn(inheritableSwitches, id)) {
                entry.enabled = Boolean(inheritableSwitches[id]);
                applied++;
            }
        }
    }

    if (applied === 0) return 0;

    // Also update live chatCompletionSettings if this preset is currently active
    const ctx = getStContext();
    const isCurrent = pm.getSelectedPresetName?.() === newPresetName;
    if (isCurrent && Array.isArray(ctx?.chatCompletionSettings?.prompt_order)) {
        const liveGlobal = ctx.chatCompletionSettings.prompt_order.find(o => String(o?.character_id) === GLOBAL_ORDER_ID)
            || ctx.chatCompletionSettings.prompt_order[0];
        if (Array.isArray(liveGlobal?.order)) {
            for (const entry of liveGlobal.order) {
                const id = String(entry?.identifier ?? '');
                if (Object.hasOwn(inheritableSwitches, id)) {
                    entry.enabled = Boolean(inheritableSwitches[id]);
                }
            }
        }
    }

    await pm.savePreset(newPresetName, cloned);
    return applied;
}

function formatDeltaBadge(delta) {
    if (!delta) return '<span class="lk-diff-tok is-zero">±0 tok</span>';
    return delta > 0
        ? `<span class="lk-diff-tok is-pos">+${delta} tok</span>`
        : `<span class="lk-diff-tok is-neg">${delta} tok</span>`;
}

/**
 * Opens the unified Preset Update Diff & Inheritance dialog.
 * Works for:
 *  1. Automatic update detection (with optional worldbook bind + keep prompt switches)
 *  2. Same-name overwrite import (with keep prompt switches)
 *  3. Manual comparison of any two presets from the Settings tab
 *
 * @returns {Promise<{ action: 'apply' | 'skip' | 'ignore', bindWorldbooks: boolean, keepSwitches: boolean }>}
 */
export function openPresetDiffDialog({
    oldPresetName,
    newPresetName,
    oldPresetObj,
    newPresetObj,
    matchedGroup = null,
    allowIgnore = false,
    manualMode = false,
}) {
    return new Promise((resolve) => {
        const diff = diffPresets(oldPresetObj, newPresetObj);
        const expandedMods = new Set();
        const expandedFullSections = new Set();
        const SECTION_PREVIEW_LIMIT = 40;

        // Auto-collapse oversized sections (>15 items) so large/remixed diffs stay clean and scannable
        const openSections = new Set();
        if (diff.added.length > 0 && diff.added.length <= 15) openSections.add('added');
        if (diff.modified.length > 0 && diff.modified.length <= 15) openSections.add('modified');
        if (diff.removed.length > 0 && diff.removed.length <= 15) openSections.add('removed');
        if (diff.switchOnly.length > 0 && diff.switchOnly.length <= 15) openSections.add('switchOnly');
        if (diff.paramChanges.length > 0) openSections.add('params');

        const maxTotal = Math.max(diff.oldTotal || 0, diff.newTotal || 0, 1);
        const overlapRatio = (diff.matchedCount || 0) / maxTotal;
        const isLargeDivergence = (diff.added.length + diff.removed.length >= 60) || (maxTotal >= 10 && overlapRatio < 0.25);

        const backdrop = document.createElement('div');
        backdrop.className = 'lk-backdrop lk-backdrop-sub ui-widget';

        const hasWorldbooks = !manualMode && Boolean(matchedGroup?.lorebooks?.length);
        const hasSwitches = !manualMode && diff.inheritableCount > 0;
        const canApplyAnything = hasWorldbooks || hasSwitches;

        const renderSection = (secKey, title, totalCount, renderItemsFn) => {
            if (!totalCount) return '';
            const isOpen = openSections.has(secKey);
            let innerHtml = '';
            if (isOpen) {
                const showAll = expandedFullSections.has(secKey) || totalCount <= SECTION_PREVIEW_LIMIT;
                const limit = showAll ? totalCount : SECTION_PREVIEW_LIMIT;
                const remain = totalCount - limit;
                innerHtml = `
                    <div class="lk-diff-items">
                        ${renderItemsFn(limit)}
                        ${remain > 0 ? `
                            <button type="button" class="lk-diff-show-more" data-action="expand-sec-all" data-sec="${secKey}">
                                展开剩余 ${remain} 条（共 ${totalCount} 条）
                            </button>
                        ` : ''}
                    </div>
                `;
            }
            return `
                <div class="lk-diff-section ${isOpen ? 'is-open' : ''}">
                    <div class="lk-diff-sec-title" data-action="toggle-sec" data-sec="${secKey}" role="button" tabindex="0">
                        <i class="fa-solid ${isOpen ? 'fa-chevron-down' : 'fa-chevron-right'} lk-qb-chevron"></i>
                        <span>${esc(title)} <em>(${totalCount})</em></span>
                    </div>
                    ${innerHtml}
                </div>
            `;
        };

        const renderBody = (tokenData = null) => {
            const deltas = tokenData?.entryDeltas;
            const totalBadge = tokenData
                ? formatDeltaBadge(tokenData.enabledDelta)
                : '<span class="lk-diff-tok is-loading"><i class="fa-solid fa-spinner fa-spin"></i> 计算 Token...</span>';

            const summaryHtml = `
                <div class="lk-diff-summary">
                    <span class="lk-diff-stat is-add">新增 ${diff.added.length}</span>
                    <span class="lk-diff-stat is-mod">改动 ${diff.modified.length}</span>
                    <span class="lk-diff-stat is-del">删除 ${diff.removed.length}</span>
                    ${diff.switchOnly.length ? `<span class="lk-diff-stat">仅开关变化 ${diff.switchOnly.length}</span>` : ''}
                    ${diff.paramChanges.length ? `<span class="lk-diff-stat">参数变化 ${diff.paramChanges.length}</span>` : ''}
                    <span class="lk-diff-stat-tok">启用净变化：${totalBadge}</span>
                </div>
            `;

            const divergenceBanner = isLargeDivergence ? `
                <div class="lk-inline-banner lk-diff-banner">
                    <i class="fa-solid fa-circle-info"></i>
                    <span>两个预设共有条目较少（匹配 ${diff.matchedCount} / ${maxTotal} 条），可能属于不同预设或大幅二改，超长分组已默认折叠${hasSwitches ? '；下方开关同步仅作用于共有条目' : ''}。</span>
                </div>
            ` : '';

            if (!diff.hasAnyChange) {
                return `${summaryHtml}<div class="lk-empty-inline">两个版本的条目内容、开关及核心采样参数完全一致。</div>`;
            }

            const renderAdded = limit => diff.added.slice(0, limit).map((item) => {
                const td = deltas?.get(`add:${item.identifier}`);
                return `
                    <div class="lk-diff-row is-add">
                        <span class="lk-diff-badge is-add">+</span>
                        <span class="lk-diff-name" title="${esc(item.name)}">${esc(item.name)}</span>
                        <span class="lk-diff-meta">${item.enabled ? '默认开' : '默认关'}</span>
                        ${td ? formatDeltaBadge(td.delta) : ''}
                    </div>
                `;
            }).join('');

            const renderRemoved = limit => diff.removed.slice(0, limit).map((item) => {
                const td = deltas?.get(`rem:${item.identifier}`);
                return `
                    <div class="lk-diff-row is-del">
                        <span class="lk-diff-badge is-del">-</span>
                        <span class="lk-diff-name" title="${esc(item.name)}">${esc(item.name)}</span>
                        <span class="lk-diff-meta">${item.enabled ? '原开启' : '原关闭'}</span>
                        ${td ? formatDeltaBadge(td.delta) : ''}
                    </div>
                `;
            }).join('');

            const renderModified = limit => diff.modified.slice(0, limit).map((item) => {
                const td = deltas?.get(`mod:${item.identifier}`);
                const isOpen = expandedMods.has(item.identifier);
                const linesHtml = isOpen && item.diffLines.length ? `
                    <div class="lk-diff-code">
                        ${item.diffLines.map(l => `<div class="lk-diff-line is-${l.type}">${l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  '}${esc(l.text)}</div>`).join('')}
                    </div>
                ` : '';
                const metaNote = item.metaChanges.length ? `<span class="lk-diff-meta">${esc(item.metaChanges.join(' · '))}</span>` : '';
                return `
                    <div class="lk-diff-mod-item ${isOpen ? 'is-open' : ''}">
                        <div class="lk-diff-row is-mod is-clickable" data-action="toggle-mod" data-id="${esc(item.identifier)}">
                            <i class="fa-solid ${isOpen ? 'fa-chevron-down' : 'fa-chevron-right'} lk-qb-chevron"></i>
                            <span class="lk-diff-name" title="${esc(item.name)}">${esc(item.name)}</span>
                            ${metaNote}
                            ${td ? formatDeltaBadge(td.delta) : ''}
                        </div>
                        ${linesHtml}
                    </div>
                `;
            }).join('');

            const renderSwitch = limit => diff.switchOnly.slice(0, limit).map(item => `
                <div class="lk-diff-row">
                    <span class="lk-diff-name">${esc(item.name)}</span>
                    <span class="lk-diff-meta">${item.oldEnabled ? '开' : '关'} → ${item.newEnabled ? '开' : '关'}</span>
                </div>
            `).join('');

            const renderParams = limit => diff.paramChanges.slice(0, limit).map(p => `
                <div class="lk-diff-row">
                    <span class="lk-diff-name">${esc(p.label)}</span>
                    <span class="lk-diff-meta">${esc(String(p.oldVal ?? '无'))} → ${esc(String(p.newVal ?? '无'))}</span>
                </div>
            `).join('');

            return `
                ${summaryHtml}
                ${divergenceBanner}
                <div class="lk-diff-scroll">
                    ${renderSection('modified', '内容或配置改动（点击展开行级对比）', diff.modified.length, renderModified)}
                    ${renderSection('added', '新增条目', diff.added.length, renderAdded)}
                    ${renderSection('removed', '删除条目', diff.removed.length, renderRemoved)}
                    ${renderSection('switchOnly', '仅默认开关变化', diff.switchOnly.length, renderSwitch)}
                    ${renderSection('params', '采样参数变化', diff.paramChanges.length, renderParams)}
                </div>
            `;
        };

        const optionsHtml = canApplyAnything ? `
            <div class="lk-diff-options">
                ${hasWorldbooks ? `
                    <label class="checkbox_label lk-check-row">
                        <input type="checkbox" id="lk-diff-opt-wb" checked />
                        <span>继承「${esc(matchedGroup.name || oldPresetName)}」的 ${matchedGroup.lorebooks.length} 本世界书绑定（${esc(matchedGroup.lorebooks.slice(0, 3).join('、'))}${matchedGroup.lorebooks.length > 3 ? '…' : ''}）</span>
                    </label>
                ` : ''}
                ${hasSwitches ? `
                    <label class="checkbox_label lk-check-row">
                        <input type="checkbox" id="lk-diff-opt-sw" ${manualMode ? '' : 'checked'} />
                        <span>保持旧版条目开关状态（同步 ${diff.inheritableCount} 个差异开关到「${esc(newPresetName)}」，新增条目保留新版默认）</span>
                    </label>
                ` : ''}
            </div>
        ` : '';

        backdrop.innerHTML = `
            <div class="lk-modal lk-diff-modal" role="dialog" aria-modal="true">
                <div class="lk-header">
                    <div class="lk-header-title-wrap">
                        <span class="lk-logo-badge"><i class="fa-solid fa-code-compare"></i></span>
                        <div>
                            <h2 class="lk-title">${manualMode ? '预设版本对比' : '预设更新详情'}</h2>
                            <div class="lk-subtitle">旧版：${esc(oldPresetName)} &nbsp;→&nbsp; 新版：${esc(newPresetName)}</div>
                        </div>
                    </div>
                    <button type="button" class="lk-icon-close" data-choice="skip" title="关闭 (Esc)">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
                <div class="lk-body lk-diff-body" id="lk-diff-body">${renderBody(null)}</div>
                ${optionsHtml}
                <div class="lk-diff-footer">
                    ${allowIgnore ? `<button type="button" class="menu_button lk-btn lk-btn-ghost" data-choice="ignore">不再提醒此预设</button>` : ''}
                    <button type="button" class="menu_button lk-btn lk-btn-secondary" data-choice="skip">${canApplyAnything ? '暂不应用' : '关闭'}</button>
                    ${canApplyAnything ? `<button type="button" class="menu_button lk-btn lk-btn-primary" data-choice="apply"><i class="fa-solid fa-check"></i><span>应用所选</span></button>` : ''}
                </div>
            </div>
        `;

        shieldDialogEvents(backdrop);
        let unbindVp = null;
        let settled = false;
        let cachedTokens = null;

        const finish = (action) => {
            if (settled) return;
            settled = true;
            document.removeEventListener('keydown', onKey, true);
            const bindWorldbooks = Boolean(backdrop.querySelector('#lk-diff-opt-wb')?.checked);
            const keepSwitches = Boolean(backdrop.querySelector('#lk-diff-opt-sw')?.checked);
            unbindVp?.();
            backdrop.classList.add('is-closing');
            setTimeout(() => backdrop.remove(), 120);
            resolve({ action, bindWorldbooks, keepSwitches, diff });
        };

        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                finish('skip');
            }
        };

        const rerenderDiffBody = () => {
            const bodyEl = backdrop.querySelector('#lk-diff-body');
            if (!bodyEl) return;
            const prevScroll = bodyEl.querySelector('.lk-diff-scroll')?.scrollTop || 0;
            bodyEl.innerHTML = renderBody(cachedTokens);
            const nextScroll = bodyEl.querySelector('.lk-diff-scroll');
            if (nextScroll) nextScroll.scrollTop = prevScroll;
        };

        backdrop.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.target === backdrop) {
                finish('skip');
                return;
            }
            const secToggle = e.target.closest('[data-action="toggle-sec"]');
            if (secToggle) {
                const sec = secToggle.dataset.sec;
                if (openSections.has(sec)) openSections.delete(sec);
                else openSections.add(sec);
                rerenderDiffBody();
                return;
            }
            const expandAllBtn = e.target.closest('[data-action="expand-sec-all"]');
            if (expandAllBtn) {
                expandedFullSections.add(expandAllBtn.dataset.sec);
                rerenderDiffBody();
                return;
            }
            const modToggle = e.target.closest('[data-action="toggle-mod"]');
            if (modToggle) {
                const id = modToggle.dataset.id;
                if (expandedMods.has(id)) expandedMods.delete(id);
                else expandedMods.add(id);
                rerenderDiffBody();
                return;
            }
            const choiceBtn = e.target.closest('[data-choice]');
            if (choiceBtn) {
                finish(choiceBtn.dataset.choice);
            }
        });

        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(backdrop);
        unbindVp = bindViewportPin(backdrop);

        // Compute token deltas asynchronously so modal opens instantaneously
        computeTokenDeltas(diff).then((tokenData) => {
            cachedTokens = tokenData;
            if (!settled && backdrop.isConnected) {
                const bodyEl = backdrop.querySelector('#lk-diff-body');
                if (bodyEl) {
                    const prevScroll = bodyEl.querySelector('.lk-diff-scroll')?.scrollTop || 0;
                    bodyEl.innerHTML = renderBody(tokenData);
                    const nextScroll = bodyEl.querySelector('.lk-diff-scroll');
                    if (nextScroll) nextScroll.scrollTop = prevScroll;
                }
            }
        });
    });
}
