const $ = window.jQuery = require("../jquery-2.2.3.min.js");
const {
    QUEST_STATUSES,
    OBJECTIVE_STATES,
    getQuestStatusMeta,
    getObjectiveStateMeta,
    parseInkDocument,
    serializeInkDocument,
    textToQuest,
    questToText,
    serializeSlugInner,
    serializeQuestInner,
} = require("./hearthInkParser.js");

const {
    escapeHtml,
    markdownToEditorHtml,
    editorElementToMarkdown,
    stripMarkdown,
} = require("./hearthMarkdown.js");

const KNOWN_SPEAKERS = ["HENRY", "ELENA", "SOPHIE", "CLAIRE", "THE_OLD_MAN", "INTERNAL"];

const SPEAKER_COLORS = {
    HENRY: "#9cb0cc",
    ELENA: "#cf6a63",
    SOPHIE: "#d4a85a",
    CLAIRE: "#6fa8c9",
    THE_OLD_MAN: "#b59a78",
    OLD_MAN: "#b59a78",
    INTERNAL: "#9b8bc4",
};

let $root = null;
let $topbar = null;
let $metaPanel = null;
let $includesBar = null;
let $insertBar = null;
let $scroll = null;
let $docEl = null;
let $inspector = null;
let $datalist = null;

let currentInkFile = null;
let currentDoc = null;
let selection = null;
let metaOpen = false;
let compactMode = false;
let userMoreOverride = null;
let isApplyingWriterEdit = false;
let commitTimer = null;

let activePlayingKnot = null;
let activePlayingItem = null;
let dragState = null;
let extraMetaFields = [];

let callbacks = {
    onApplyInkText: (newText) => {},
    onPlayKnot: (knotName) => {},
    onScrubItem: (knotName, item) => {},
    onOpenInclude: (incPath) => {},
};

function getSpeakerColor(raw) {
    const key = (raw || "").trim().toUpperCase().replace(/\s+/g, "_");
    return SPEAKER_COLORS[key] || "#a996cc";
}

function formatSpeakerDisplay(raw) {
    return (raw || "").trim().replace(/_/g, " ");
}

function normalizeSpeakerInput(raw) {
    const cleaned = (raw || "").trim().toUpperCase().replace(/\s+/g, "_").replace(/[^A-Z0-9_]/g, "");
    return cleaned || "HENRY";
}

function sanitizeIdentifier(raw, fallback) {
    const cleaned = (raw || "").trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_]/g, "");
    return cleaned || fallback;
}

function estimateDuration(text) {
    const len = stripMarkdown(text || "").trim().length;
    return Math.max(1.5, Math.round((len / 15) * 10) / 10);
}

function isRichInputEmpty(el) {
    if (!el) return true;
    if (el.querySelector && el.querySelector("ul, ol, li")) {
        const lis = el.querySelectorAll("li");
        if (lis.length > 1) return false;
        const txt = (el.textContent || "").replace(/\u200B/g, "").trim();
        return txt === "" && lis.length === 0;
    }
    return (el.textContent || "").replace(/\u200B/g, "").trim() === "";
}

function placeCaretAtEnd(el) {
    if (!el) return;
    if (typeof el.setSelectionRange === "function") {
        const len = el.value.length;
        el.setSelectionRange(len, len);
        return;
    }
    if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
        }
    }
}

function getActiveRichElement() {
    const active = document.activeElement;
    if (active && active.classList && active.classList.contains("hw-rich-input") && $docEl && $docEl[0].contains(active)) {
        return active;
    }
    if ($docEl && selection && selection.kind === "item") {
        const $row = $docEl.find(`.hw-row[data-kidx="${selection.kIdx}"][data-iidx="${selection.iIdx}"]`);
        const rich = $row.find(".hw-rich-input")[0];
        if (rich) return rich;
    }
    return null;
}

function getCaretListItem(rootEl) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    let node = sel.anchorNode;
    while (node && node !== rootEl) {
        if (node.nodeType === 1 && node.tagName.toUpperCase() === "LI") {
            return node;
        }
        node = node.parentNode;
    }
    return null;
}

function updateFormatToolbarState() {
    if (!$insertBar) return;
    const $fmtBtns = $insertBar.find(".hw-fmt-btn");
    if (!currentDoc) {
        $fmtBtns.prop("disabled", true).removeClass("is-active");
        return;
    }
    const active = document.activeElement;
    const isInRich = Boolean(active && active.classList && active.classList.contains("hw-rich-input") && $docEl && $docEl[0].contains(active));
    const selectedIsRich = Boolean(
        selection && selection.kind === "item" &&
        currentDoc.knots[selection.kIdx] &&
        currentDoc.knots[selection.kIdx].items[selection.iIdx] &&
        (currentDoc.knots[selection.kIdx].items[selection.iIdx].type === "prose" ||
         currentDoc.knots[selection.kIdx].items[selection.iIdx].type === "dialogue")
    );
    $fmtBtns.prop("disabled", !isInRich && !selectedIsRich);
    if (!isInRich) {
        $fmtBtns.removeClass("is-active");
        return;
    }
    const queryMap = {
        bold: "bold",
        italic: "italic",
        underline: "underline",
        strikeThrough: "strikeThrough",
        insertUnorderedList: "insertUnorderedList",
        insertOrderedList: "insertOrderedList",
    };
    $fmtBtns.each(function () {
        const cmd = $(this).attr("data-fmt");
        const q = queryMap[cmd];
        let activeState = false;
        if (q) {
            try {
                activeState = document.queryCommandState(q);
            } catch (_) {}
        }
        $(this).toggleClass("is-active", Boolean(activeState));
    });
}

function ensureTags(obj) {
    if (!obj.tags) {
        obj.tags = { rawTags: [], kv: {}, flags: new Set() };
    } else {
        if (!obj.tags.kv) obj.tags.kv = {};
        if (!obj.tags.flags) obj.tags.flags = new Set();
        if (!obj.tags.rawTags) obj.tags.rawTags = [];
    }
    return obj.tags;
}

function setKv(obj, key, value) {
    const tags = ensureTags(obj);
    const trimmed = value === undefined || value === null ? "" : String(value).trim();
    if (trimmed === "") {
        delete tags.kv[key];
    } else {
        tags.kv[key] = trimmed;
    }
}

function makeUniqueKnotName(baseName, ignoreKnot) {
    const cleanBase = sanitizeIdentifier(baseName, "scene_beat");
    const existing = new Set(
        (currentDoc && currentDoc.knots ? currentDoc.knots : [])
            .filter(k => k !== ignoreKnot)
            .map(k => k.name)
    );
    if (!existing.has(cleanBase)) return cleanBase;
    let n = 2;
    while (existing.has(`${cleanBase}_${n}`)) n++;
    return `${cleanBase}_${n}`;
}

function pickNextSpeaker(knot, beforeIdx) {
    if (!knot || !knot.items) return "HENRY";
    let currentSpk = null;
    for (let i = Math.min(beforeIdx, knot.items.length - 1); i >= 0; i--) {
        const it = knot.items[i];
        if (it.type === "dialogue" && it.speaker) {
            if (!currentSpk) {
                currentSpk = it.speaker;
            } else if (it.speaker !== currentSpk) {
                return it.speaker;
            }
        }
    }
    if (currentSpk === "ELENA") return "HENRY";
    if (currentSpk === "HENRY") return "ELENA";
    if (currentSpk) return currentSpk;
    return "HENRY";
}

function autoSizeTextarea(el) {
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.max(22, el.scrollHeight) + "px";
}

function resizeAllTextareas() {
    if (!$docEl) return;
    $docEl.find("textarea.hw-input").each(function () {
        autoSizeTextarea(this);
    });
}

function cloneDocForSerialization(doc) {
    return {
        meta: Object.assign({}, doc.meta || {}),
        headerComments: Array.isArray(doc.headerComments) ? [...doc.headerComments] : [],
        includes: Array.isArray(doc.includes) ? [...doc.includes] : [],
        entryDivert: doc.entryDivert || null,
        knots: (doc.knots || []).map(k => ({
            name: k.name,
            startLine: k.startLine,
            endLine: k.endLine,
            divert: k.divert,
            items: (k.items || [])
                .filter(it => !(it.type === "prose" && !(it.text || "").trim() && !(it.tags && it.tags.kv && Object.keys(it.tags.kv).length > 0)))
                .map(it => ({
                    type: it.type,
                    questStatus: it.questStatus,
                    speaker: it.speaker,
                    text: it.text || "",
                    tags: it.tags ? {
                        rawTags: [...(it.tags.rawTags || [])],
                        kv: Object.assign({}, it.tags.kv || {}),
                        flags: new Set(it.tags.flags || []),
                    } : undefined,
                    lineNumber: it.lineNumber,
                })),
            choices: (k.choices || []).map(ch => ({
                sticky: ch.sticky,
                text: ch.text || "",
                target: ch.target || "END",
                tags: ch.tags ? {
                    rawTags: [...(ch.tags.rawTags || [])],
                    kv: Object.assign({}, ch.tags.kv || {}),
                    flags: new Set(ch.tags.flags || []),
                } : undefined,
                lineNumber: ch.lineNumber,
            })),
        })),
    };
}

function commitNow() {
    if (commitTimer) {
        clearTimeout(commitTimer);
        commitTimer = null;
    }
    if (!currentDoc) return;
    const cleanDoc = cloneDocForSerialization(currentDoc);
    const serialized = serializeInkDocument(cleanDoc);
    isApplyingWriterEdit = true;
    try {
        callbacks.onApplyInkText(serialized);
    } finally {
        setTimeout(() => { isApplyingWriterEdit = false; }, 0);
    }
}

function scheduleCommit() {
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(() => {
        commitTimer = null;
        commitNow();
    }, 160);
}

function buildItemPillsHtml(item) {
    const kv = (item.tags && item.tags.kv) || {};
    const pills = [];
    if (kv.dur !== undefined && kv.dur !== "") pills.push(`<span class="hw-pill hw-pill-time">${escapeHtml(kv.dur)}s</span>`);
    if (kv.pause !== undefined && kv.pause !== "") pills.push(`<span class="hw-pill hw-pill-time">+${escapeHtml(kv.pause)}s</span>`);
    if (kv.voice_offset !== undefined && kv.voice_offset !== "") pills.push(`<span class="hw-pill hw-pill-time">${escapeHtml(kv.voice_offset)}s</span>`);
    if (kv.cam) pills.push(`<span class="hw-pill hw-pill-cam">${escapeHtml(kv.cam)}</span>`);
    if (kv.somatic) pills.push(`<span class="hw-pill hw-pill-event">${escapeHtml(kv.somatic)}</span>`);
    if (kv.event) pills.push(`<span class="hw-pill hw-pill-event">${escapeHtml(kv.event)}</span>`);
    if (kv.timer !== undefined && kv.timer !== "") pills.push(`<span class="hw-pill hw-pill-time">timer:${escapeHtml(kv.timer)}s</span>`);
    return pills.join("");
}

function buildChoiceBadgesHtml(ch) {
    const kv = (ch.tags && ch.tags.kv) || {};
    const flags = (ch.tags && ch.tags.flags) || new Set();
    const badges = [];
    const isSilence = kv.silence === "true" || flags.has("silence");
    if (isSilence) badges.push(`<span class="hw-pill hw-pill-muted">silence</span>`);
    if (kv.affection !== undefined && kv.affection !== "") {
        const val = Number(kv.affection);
        const prefix = !Number.isNaN(val) && val > 0 ? "+" : "";
        badges.push(`<span class="hw-pill hw-pill-story">${prefix}${escapeHtml(kv.affection)}</span>`);
    }
    if (kv.cond) badges.push(`<span class="hw-pill hw-pill-story">cond</span>`);
    if (kv.item) badges.push(`<span class="hw-pill hw-pill-story">${escapeHtml(kv.item)}</span>`);
    return badges.join("");
}

function updateRowMicroPills(kIdx, iIdx) {
    if (!currentDoc || !$docEl) return;
    const knot = currentDoc.knots[kIdx];
    const item = knot && knot.items[iIdx];
    if (!item) return;
    const $row = $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"]`);
    $row.find(".hw-row-pills").html(buildItemPillsHtml(item));
}

function updateChoiceBadges(kIdx, cIdx) {
    if (!currentDoc || !$docEl) return;
    const knot = currentDoc.knots[kIdx];
    const ch = knot && knot.choices[cIdx];
    if (!ch) return;
    const $row = $docEl.find(`.hw-choice-row[data-kidx="${kIdx}"][data-cidx="${cIdx}"]`);
    $row.find(".hw-choice-badges").html(buildChoiceBadgesHtml(ch));
}

function getAllSpeakersInDoc() {
    const set = new Set(KNOWN_SPEAKERS);
    if (currentDoc && currentDoc.knots) {
        for (const k of currentDoc.knots) {
            for (const it of k.items || []) {
                if (it.type === "dialogue" && it.speaker) {
                    set.add(it.speaker);
                }
            }
        }
    }
    return Array.from(set);
}

function refreshSpeakerDatalist() {
    if (!$datalist) return;
    const speakers = getAllSpeakersInDoc();
    $datalist.html(speakers.map(s => `<option value="${escapeHtml(s)}">`).join(""));
}

function isRowActivePlaying(knot, item) {
    if (!activePlayingItem || !knot || !item) return false;
    if (activePlayingKnot && knot.name !== activePlayingKnot) return false;
    const playId = activePlayingItem.tags && activePlayingItem.tags.kv && activePlayingItem.tags.kv.id;
    const itemId = item.tags && item.tags.kv && item.tags.kv.id;
    if (playId && itemId && playId === itemId) return true;
    const needle = (activePlayingItem.body || activePlayingItem.rawText || "").trim();
    const itemText = (item.text || "").trim();
    if (!needle || !itemText) return false;
    return itemText === needle || itemText.split(/\r?\n/).some(l => l.trim() === needle);
}

function buildTargetSelectHtml(selectedTarget) {
    const knots = (currentDoc && currentDoc.knots) || [];
    const cur = selectedTarget || "END";
    let html = "";
    let found = cur === "END";
    for (const k of knots) {
        const sel = k.name === cur ? " selected" : "";
        if (sel) found = true;
        html += `<option value="${escapeHtml(k.name)}"${sel}>${escapeHtml(k.name)}</option>`;
    }
    if (!found) {
        html += `<option value="${escapeHtml(cur)}" selected>${escapeHtml(cur)}</option>`;
    }
    html += `<option value="END"${cur === "END" ? " selected" : ""}>END</option>`;
    html += `<option value="__NEW_BRANCH__">+ new branch...</option>`;
    return html;
}

function renderTopbarAndMeta() {
    if (!$topbar || !$metaPanel || !$includesBar) return;
    const doc = currentDoc || { meta: {}, includes: [], knots: [] };
    const filename = (currentInkFile && currentInkFile.filename) ? currentInkFile.filename().replace(/\.ink$/i, "") : "untitled";
    const sceneTitle = (doc.meta && doc.meta.id) || filename;
    const sectionCount = (doc.knots || []).length;
    const metaParts = [];
    if (doc.meta && doc.meta.mode) metaParts.push(doc.meta.mode);
    if (doc.meta && doc.meta.ui) metaParts.push(doc.meta.ui);

    $topbar.html(`
        <div class="hw-top-left">
            <span class="hw-scene-title">${escapeHtml(sceneTitle)}</span>
            ${metaParts.length ? `<span class="hw-scene-badge">${escapeHtml(metaParts.join(" · "))}</span>` : ""}
            <button type="button" class="hw-top-btn${metaOpen ? " active" : ""}" data-act="toggle-meta" title="Edit scene UE metadata">meta</button>
        </div>
        <div class="hw-top-right">
            <span class="hw-sec-count">${sectionCount} ${sectionCount === 1 ? "section" : "sections"}</span>
        </div>
    `);

    if ($insertBar) {
        $insertBar.find(".hw-insert-btn").prop("disabled", !currentDoc);
        updateFormatToolbarState();
    }

    if (metaOpen) {
        const m = doc.meta || {};
        $metaPanel.removeClass("hidden").html(`
            <div class="hw-meta-grid">
                <label class="hw-field"><span>id</span><input type="text" data-meta="id" value="${escapeHtml(m.id || "")}" placeholder="${escapeHtml(filename)}"></label>
                <label class="hw-field"><span>mode</span>
                    <select data-meta="mode">
                        <option value=""${!m.mode ? " selected" : ""}>default</option>
                        <option value="Cinematic"${m.mode === "Cinematic" ? " selected" : ""}>Cinematic</option>
                        <option value="Playable"${m.mode === "Playable" ? " selected" : ""}>Playable</option>
                    </select>
                </label>
                <label class="hw-field"><span>ui</span>
                    <select data-meta="ui">
                        <option value=""${!m.ui ? " selected" : ""}>Auto</option>
                        <option value="Auto"${m.ui === "Auto" ? " selected" : ""}>Auto</option>
                        <option value="ScreenSpace2D"${m.ui === "ScreenSpace2D" ? " selected" : ""}>ScreenSpace2D</option>
                        <option value="WorldSpace3D"${m.ui === "WorldSpace3D" ? " selected" : ""}>WorldSpace3D</option>
                    </select>
                </label>
                <label class="hw-field"><span>duck</span>
                    <select data-meta="duck">
                        <option value=""${!m.duck ? " selected" : ""}>default</option>
                        <option value="true"${String(m.duck) === "true" ? " selected" : ""}>true</option>
                        <option value="false"${String(m.duck) === "false" ? " selected" : ""}>false</option>
                    </select>
                </label>
                <label class="hw-field"><span>autosave</span>
                    <select data-meta="autosave">
                        <option value=""${!m.autosave ? " selected" : ""}>default</option>
                        <option value="true"${String(m.autosave) === "true" ? " selected" : ""}>true</option>
                        <option value="false"${String(m.autosave) === "false" ? " selected" : ""}>false</option>
                    </select>
                </label>
                ${extraMetaFields.map(f => `<label class="hw-field${f.wide ? " hw-field-wide" : ""}"><span>${escapeHtml(f.label)}</span><input type="text" data-meta="${escapeHtml(f.key)}" value="${escapeHtml(m[f.key] || "")}" placeholder="${escapeHtml(f.placeholder || "")}"></label>`).join("")}
            </div>
        `);
    } else {
        $metaPanel.addClass("hidden").empty();
    }

    if (doc.includes && doc.includes.length > 0) {
        $includesBar.removeClass("hidden").html(
            `<span class="hw-inc-label">scenes</span>` +
            doc.includes.map(inc => `<button type="button" class="hw-inc-pill" data-inc="${escapeHtml(inc)}">${escapeHtml(inc)}</button>`).join("")
        );
    } else {
        $includesBar.addClass("hidden").empty();
    }
}

function renderDocument() {
    cleanupDragState();
    if (!$docEl) return;
    if (!currentDoc) {
        $docEl.html(`<div class="hw-empty">open a .ink scene file to write</div>`);
        return;
    }

    refreshSpeakerDatalist();

    if (currentDoc.knots.length === 0) {
        $docEl.html(`
            <div class="hw-empty">
                no sections in this file yet
                <button type="button" class="hw-top-btn" data-act="create-first-section">+ add first section</button>
            </div>
        `);
        return;
    }

    const entryName = currentDoc.entryDivert || (currentDoc.knots[0] && currentDoc.knots[0].name);
    let html = "";

    currentDoc.knots.forEach((knot, kIdx) => {
        const isStart = knot.name === entryName;
        const canDeleteKnot = currentDoc.knots.length > 1;
        html += `<section class="hw-section" data-kidx="${kIdx}" data-knot="${escapeHtml(knot.name)}">`;
        html += `
            <div class="hw-sec-head">
                <input type="text" class="hw-sec-name" value="${escapeHtml(knot.name)}" spellcheck="false" title="Section / knot identifier">
                <button type="button" class="hw-sec-start${isStart ? " is-start" : ""}" title="Set as starting section">${isStart ? "start" : "set start"}</button>
                <div class="hw-sec-rule"></div>
                <div class="hw-sec-actions">
                    <button type="button" class="hw-sec-btn" data-act="play-knot" title="Playtest from this section">▶</button>
                    ${canDeleteKnot ? `<button type="button" class="hw-sec-btn hw-sec-del" data-act="delete-knot" title="Delete section">×</button>` : ""}
                </div>
            </div>
        `;

        html += `<div class="hw-items">`;
        (knot.items || []).forEach((item, iIdx) => {
            if (item.type === "comment") return;

            const isSel = selection && selection.kind === "item" && selection.kIdx === kIdx && selection.iIdx === iIdx;
            const isPlay = isRowActivePlaying(knot, item);
            const cls = [
                "hw-row",
                `hw-type-${item.type}`,
                isSel ? "is-selected" : "",
                isPlay ? "is-playing" : "",
            ].filter(Boolean).join(" ");

            html += `<div class="${cls}" data-kidx="${kIdx}" data-iidx="${iIdx}">`;
            html += `<span class="hw-drag-handle" title="Drag to reorder">⋮⋮</span>`;
            html += `<button type="button" class="hw-play-dot" title="Jump playtester here">▸</button>`;

            if (item.type === "slug") {
                html += `<div class="hw-row-main"><textarea class="hw-input hw-slug-input" rows="1" spellcheck="true" placeholder="SCENE HEADING (Shift+Enter for line 2)">${escapeHtml(item.text)}</textarea></div>`;
            } else if (item.type === "quest") {
                const q = textToQuest(item.text, item.questStatus);
                const qMeta = getQuestStatusMeta(q.status);
                const statusOpts = QUEST_STATUSES.map(s => `<option value="${s.key}"${s.key === q.status ? " selected" : ""}>${s.label}</option>`).join("");
                const objsHtml = q.objectives.map((obj, oIdx) => {
                    const stMeta = getObjectiveStateMeta(obj.state);
                    return `
                    <div class="hw-quest-obj-row" data-oidx="${oIdx}" data-ostate="${stMeta.key}">
                        <button type="button" class="hw-quest-bullet" title="Cycle state (• active · + added · ✓ done · ✕ lost)" tabindex="-1">${stMeta.icon}</button>
                        <input type="text" class="hw-quest-obj-input" value="${escapeHtml(obj.text)}" placeholder="Objective..." spellcheck="true">
                        <button type="button" class="hw-quest-obj-del" title="Remove objective" tabindex="-1">×</button>
                    </div>
                `;
                }).join("");
                html += `
                    <div class="hw-row-main">
                        <div class="hw-quest-box" data-tone="${qMeta.tone}">
                            <div class="hw-quest-head">
                                <select class="hw-quest-status-select" title="Quest event type">${statusOpts}</select>
                                <input type="text" class="hw-quest-title" value="${escapeHtml(q.title)}" placeholder="Quest title..." spellcheck="true">
                            </div>
                            <div class="hw-quest-objs">${objsHtml}</div>
                            <button type="button" class="hw-quest-add-obj">+ objective</button>
                        </div>
                    </div>
                `;
            } else if (item.type === "prose") {
                html += `<div class="hw-row-main"><div class="hw-input hw-rich-input hw-prose-input" contenteditable="true" spellcheck="true" data-placeholder="Write action or beat prose...">${markdownToEditorHtml(item.text)}</div></div>`;
            } else {
                const spkColor = getSpeakerColor(item.speaker);
                html += `
                    <div class="hw-speaker-col">
                        <button type="button" class="hw-speaker-btn" style="color:${spkColor}" title="Click to switch speaker">${escapeHtml(formatSpeakerDisplay(item.speaker))}</button>
                    </div>
                    <div class="hw-row-main">
                        <div class="hw-input hw-rich-input hw-dialogue-input" contenteditable="true" spellcheck="true" data-placeholder="Dialogue line...">${markdownToEditorHtml(item.text)}</div>
                    </div>
                `;
            }

            html += `<div class="hw-row-pills">${buildItemPillsHtml(item)}</div>`;
            html += `</div>`;
        });
        html += `</div>`;

        html += `<div class="hw-sec-foot">`;
        if (knot.choices && knot.choices.length > 0) {
            html += `<div class="hw-choices">`;
            knot.choices.forEach((ch, cIdx) => {
                const isSel = selection && selection.kind === "choice" && selection.kIdx === kIdx && selection.cIdx === cIdx;
                html += `
                    <div class="hw-choice-row${isSel ? " is-selected" : ""}" data-kidx="${kIdx}" data-cidx="${cIdx}">
                        <span class="hw-drag-handle hw-choice-drag" title="Drag to reorder choice">⋮⋮</span>
                        <span class="hw-choice-arrow">›</span>
                        <input type="text" class="hw-choice-input" value="${escapeHtml(ch.text)}" placeholder="Choice prompt..." spellcheck="true">
                        <span class="hw-choice-badges">${buildChoiceBadgesHtml(ch)}</span>
                        <span class="hw-flow-to">→</span>
                        <select class="hw-target-select hw-choice-target">${buildTargetSelectHtml(ch.target)}</select>
                    </div>
                `;
            });
            html += `</div>`;
        } else {
            html += `
                <div class="hw-divert-row" data-kidx="${kIdx}">
                    <span class="hw-flow-arrow">→</span>
                    <select class="hw-target-select hw-divert-target">${buildTargetSelectHtml(knot.divert)}</select>
                </div>
            `;
        }

        html += `</div></section>`;
    });

    $docEl.html(html);
    requestAnimationFrame(resizeAllTextareas);
}

function isMoreExpanded() {
    if (userMoreOverride !== null) return userMoreOverride;
    return !compactMode;
}

function renderInspector() {
    if (!$inspector) return;

    if (!currentDoc || !selection) {
        $inspector.html(`<div class="hw-insp-empty">select a line or choice to edit duration, pause, camera &amp; triggers</div>`);
        return;
    }

    const knot = currentDoc.knots[selection.kIdx];
    if (!knot) {
        selection = null;
        $inspector.html(`<div class="hw-insp-empty">select a line or choice to edit duration, pause, camera &amp; triggers</div>`);
        return;
    }

    const moreOpen = isMoreExpanded();

    if (selection.kind === "item") {
        const item = knot.items[selection.iIdx];
        if (!item || item.type === "comment") {
            selection = null;
            $inspector.html(`<div class="hw-insp-empty">select a line or choice to edit duration, pause, camera &amp; triggers</div>`);
            return;
        }
        const kv = (item.tags && item.tags.kv) || {};
        const autoDur = estimateDuration(item.text);

        $inspector.html(`
            <div class="hw-insp-row">
                <label class="hw-insp-field">
                    <span>type</span>
                    <select class="hw-insp-ctrl" data-field="type">
                        <option value="dialogue"${item.type === "dialogue" ? " selected" : ""}>dialogue</option>
                        <option value="prose"${item.type === "prose" ? " selected" : ""}>prose</option>
                        <option value="slug"${item.type === "slug" ? " selected" : ""}>scene</option>
                        <option value="quest"${item.type === "quest" ? " selected" : ""}>quest</option>
                    </select>
                </label>
                ${item.type === "dialogue" ? `
                <label class="hw-insp-field hw-insp-speaker">
                    <span>speaker</span>
                    <input type="text" class="hw-insp-ctrl" list="hw-speakers-datalist" data-field="speaker" value="${escapeHtml(item.speaker || "HENRY")}" spellcheck="false">
                </label>` : ""}
                <label class="hw-insp-field hw-insp-num" title="DurationOverride in seconds (blank = auto ${autoDur}s)">
                    <span>dur</span>
                    <input type="number" step="0.1" min="0" class="hw-insp-ctrl" data-kv="dur" value="${escapeHtml(kv.dur !== undefined ? kv.dur : "")}" placeholder="${autoDur}s">
                </label>
                <label class="hw-insp-field hw-insp-num" title="PostLinePause in seconds (default 0.3s)">
                    <span>pause</span>
                    <input type="number" step="0.1" min="0" class="hw-insp-ctrl" data-kv="pause" value="${escapeHtml(kv.pause !== undefined ? kv.pause : "")}" placeholder="0.3s">
                </label>
                <label class="hw-insp-field hw-insp-num" title="VoiceOffset in seconds (negative cuts previous line early)">
                    <span>offset</span>
                    <input type="number" step="0.1" class="hw-insp-ctrl" data-kv="voice_offset" value="${escapeHtml(kv.voice_offset !== undefined ? kv.voice_offset : "")}" placeholder="0.0s">
                </label>
                <label class="hw-insp-field hw-insp-num" title="Choice TimerSeconds when this line precedes choices">
                    <span>timer</span>
                    <input type="number" step="0.5" min="0" class="hw-insp-ctrl" data-kv="timer" value="${escapeHtml(kv.timer !== undefined ? kv.timer : "")}" placeholder="0s">
                </label>
                <div class="hw-insp-actions">
                    <button type="button" class="hw-insp-btn${moreOpen ? " active" : ""}" data-act="toggle-more" title="Camera, somatic, event & LineID">${moreOpen ? "less" : "cam / id"}</button>
                    <button type="button" class="hw-insp-btn" data-act="move-up" title="Move beat up (Alt+Up)">↑</button>
                    <button type="button" class="hw-insp-btn" data-act="move-down" title="Move beat down (Alt+Down)">↓</button>
                    <button type="button" class="hw-insp-btn hw-insp-del" data-act="delete-item" title="Delete beat">×</button>
                </div>
            </div>
            <div class="hw-insp-row hw-insp-more${moreOpen ? "" : " hidden"}">
                <label class="hw-insp-field hw-insp-text">
                    <span>cam</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="cam" value="${escapeHtml(kv.cam || "")}" placeholder="CameraTag" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-num">
                    <span>blend</span>
                    <input type="number" step="0.1" min="0" class="hw-insp-ctrl" data-kv="blend" value="${escapeHtml(kv.blend !== undefined ? kv.blend : "")}" placeholder="0.0s">
                </label>
                <label class="hw-insp-field hw-insp-text">
                    <span>somatic</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="somatic" value="${escapeHtml(kv.somatic || "")}" placeholder="SomaticTag" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-text">
                    <span>event</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="event" value="${escapeHtml(kv.event || "")}" placeholder="CustomEventTag" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-id">
                    <span>id</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="id" value="${escapeHtml(kv.id || "")}" placeholder="auto" spellcheck="false">
                </label>
            </div>
        `);
        return;
    }

    if (selection.kind === "choice") {
        const ch = knot.choices[selection.cIdx];
        if (!ch) {
            selection = null;
            $inspector.html(`<div class="hw-insp-empty">select a line or choice to edit duration, pause, camera &amp; triggers</div>`);
            return;
        }
        const kv = (ch.tags && ch.tags.kv) || {};
        const flags = (ch.tags && ch.tags.flags) || new Set();
        const isSilence = kv.silence === "true" || flags.has("silence");
        const isOnce = ch.sticky === false;

        $inspector.html(`
            <div class="hw-insp-row">
                <span class="hw-insp-kind">choice</span>
                <label class="hw-insp-field hw-insp-text">
                    <span>target</span>
                    <select class="hw-insp-ctrl" data-cfield="target">${buildTargetSelectHtml(ch.target)}</select>
                </label>
                <label class="hw-insp-field hw-insp-num">
                    <span>affection</span>
                    <input type="number" step="1" class="hw-insp-ctrl" data-kv="affection" value="${escapeHtml(kv.affection !== undefined ? kv.affection : "")}" placeholder="0">
                </label>
                <label class="hw-insp-check">
                    <input type="checkbox" data-cflag="silence"${isSilence ? " checked" : ""}>
                    <span>silence</span>
                </label>
                <label class="hw-insp-check" title="One-time choice (*) instead of sticky (+)">
                    <input type="checkbox" data-cflag="once"${isOnce ? " checked" : ""}>
                    <span>once</span>
                </label>
                <div class="hw-insp-actions">
                    <button type="button" class="hw-insp-btn${moreOpen ? " active" : ""}" data-act="toggle-more">${moreOpen ? "less" : "tags / id"}</button>
                    <button type="button" class="hw-insp-btn hw-insp-del" data-act="delete-choice" title="Delete choice">×</button>
                </div>
            </div>
            <div class="hw-insp-row hw-insp-more${moreOpen ? "" : " hidden"}">
                <label class="hw-insp-field hw-insp-text">
                    <span>tag</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="tag" value="${escapeHtml(kv.tag || "")}" placeholder="ChoiceTag" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-text">
                    <span>cond</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="cond" value="${escapeHtml(kv.cond || "")}" placeholder="ConditionTag" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-text">
                    <span>item</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="item" value="${escapeHtml(kv.item || "")}" placeholder="RequiredItem" spellcheck="false">
                </label>
                <label class="hw-insp-field hw-insp-id">
                    <span>id</span>
                    <input type="text" class="hw-insp-ctrl" data-kv="id" value="${escapeHtml(kv.id || "")}" placeholder="auto" spellcheck="false">
                </label>
            </div>
        `);
    }
}

function renderAll() {
    renderTopbarAndMeta();
    renderDocument();
    renderInspector();
}

function selectItem(kIdx, iIdx, focusTextarea = false, caretAtEnd = false) {
    selection = { kind: "item", kIdx, iIdx };
    if ($docEl) {
        $docEl.find(".hw-row.is-selected, .hw-choice-row.is-selected").removeClass("is-selected");
        const $row = $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"]`);
        $row.addClass("is-selected");
        if (focusTextarea) {
            const ta = $row.find(".hw-input, .hw-quest-title")[0];
            if (ta) {
                ta.scrollIntoView({ block: "nearest" });
                ta.focus();
                if (caretAtEnd) {
                    placeCaretAtEnd(ta);
                }
            }
        }
    }
    renderInspector();
    updateFormatToolbarState();
}

function selectChoice(kIdx, cIdx) {
    selection = { kind: "choice", kIdx, cIdx };
    if ($docEl) {
        $docEl.find(".hw-row.is-selected, .hw-choice-row.is-selected").removeClass("is-selected");
        $docEl.find(`.hw-choice-row[data-kidx="${kIdx}"][data-cidx="${cIdx}"]`).addClass("is-selected");
    }
    renderInspector();
}

function addSection(baseName, focusNewLine = true) {
    if (!currentDoc) return null;
    const name = makeUniqueKnotName(baseName || "scene_beat", null);
    const newKnot = {
        name,
        items: [{ type: "dialogue", speaker: "HENRY", text: "", tags: { rawTags: [], kv: {}, flags: new Set() } }],
        choices: [],
        divert: "END",
    };
    let insertKIdx = currentDoc.knots.length;
    if (selection && typeof selection.kIdx === "number" && selection.kIdx >= 0 && selection.kIdx < currentDoc.knots.length) {
        insertKIdx = selection.kIdx + 1;
    }
    currentDoc.knots.splice(insertKIdx, 0, newKnot);
    if (!currentDoc.entryDivert && currentDoc.knots.length === 1) {
        currentDoc.entryDivert = name;
    }
    const kIdx = insertKIdx;
    selection = { kind: "item", kIdx, iIdx: 0 };
    renderAll();
    commitNow();
    if (focusNewLine && $docEl) {
        const $sec = $docEl.find(`.hw-section[data-kidx="${kIdx}"]`);
        const ta = $sec.find(".hw-input")[0];
        if (ta) {
            ta.scrollIntoView({ behavior: "smooth", block: "center" });
            ta.focus();
        }
    }
    return name;
}

function addBeatToSection(kIdx, type) {
    if (!currentDoc || !currentDoc.knots[kIdx]) return;
    const knot = currentDoc.knots[kIdx];
    if (type === "choice") {
        let insertCIdx = knot.choices.length;
        if (selection && selection.kind === "choice" && selection.kIdx === kIdx && selection.cIdx >= 0 && selection.cIdx < knot.choices.length) {
            insertCIdx = selection.cIdx + 1;
        }
        knot.choices.splice(insertCIdx, 0, {
            sticky: true,
            text: "New choice",
            target: "END",
            tags: { rawTags: [], kv: {}, flags: new Set() },
        });
        selection = { kind: "choice", kIdx, cIdx: insertCIdx };
        renderAll();
        commitNow();
        const $inp = $docEl.find(`.hw-choice-row[data-kidx="${kIdx}"][data-cidx="${insertCIdx}"] .hw-choice-input`);
        if ($inp.length) {
            $inp[0].scrollIntoView({ block: "nearest" });
            $inp.focus();
            $inp[0].select();
        }
        return;
    }

    let insertIdx = knot.items.length;
    if (selection && selection.kind === "item" && selection.kIdx === kIdx && selection.iIdx >= 0 && selection.iIdx < knot.items.length) {
        insertIdx = selection.iIdx + 1;
    }
    const newItem = {
        type,
        questStatus: type === "quest" ? "new" : undefined,
        speaker: type === "dialogue" ? pickNextSpeaker(knot, insertIdx - 1) : undefined,
        text: type === "quest" ? "\n" : "",
        tags: { rawTags: [], kv: {}, flags: new Set() },
    };
    knot.items.splice(insertIdx, 0, newItem);
    selection = { kind: "item", kIdx, iIdx: insertIdx };
    renderAll();
    if (type !== "prose") commitNow();
    selectItem(kIdx, insertIdx, true, false);
}

function handleTargetSelectChange(kIdx, cIdxOrNull, val) {
    if (!currentDoc || !currentDoc.knots[kIdx]) return;
    const knot = currentDoc.knots[kIdx];
    let nextTarget = val;
    if (val === "__NEW_BRANCH__") {
        nextTarget = makeUniqueKnotName(`${knot.name}_branch`, null);
        currentDoc.knots.push({
            name: nextTarget,
            items: [{ type: "dialogue", speaker: "HENRY", text: "", tags: { rawTags: [], kv: {}, flags: new Set() } }],
            choices: [],
            divert: "END",
        });
    }
    if (cIdxOrNull !== null) {
        if (knot.choices[cIdxOrNull]) {
            knot.choices[cIdxOrNull].target = nextTarget;
        }
    } else {
        knot.divert = nextTarget;
    }
    renderAll();
    commitNow();
}

function moveSelectedItem(delta) {
    if (!currentDoc || !selection || selection.kind !== "item") return;
    const knot = currentDoc.knots[selection.kIdx];
    if (!knot) return;
    const from = selection.iIdx;
    let to = from + delta;
    while (to >= 0 && to < knot.items.length && knot.items[to].type === "comment") {
        to += delta;
    }
    if (to < 0 || to >= knot.items.length) return;
    const [moved] = knot.items.splice(from, 1);
    knot.items.splice(to, 0, moved);
    selection = { kind: "item", kIdx: selection.kIdx, iIdx: to };
    renderAll();
    commitNow();
    selectItem(selection.kIdx, to, false);
}

function buildDragGhostLabel(drag) {
    if (!currentDoc) return "";
    const knot = currentDoc.knots[drag.fromKIdx];
    if (!knot) return "";
    if (drag.kind === "choice") {
        const ch = knot.choices[drag.fromCIdx];
        const txt = (ch && ch.text ? ch.text : "Choice").trim();
        return `› ${txt.length > 44 ? txt.slice(0, 44) + "…" : txt}`;
    }
    const item = knot.items[drag.fromIIdx];
    if (!item) return "";
    const raw = stripMarkdown(item.text || "").trim();
    const snippet = raw.length > 44 ? raw.slice(0, 44) + "…" : raw;
    if (item.type === "slug") return `[${serializeSlugInner(item.text) || "SCENE HEADING"}]`;
    if (item.type === "quest") {
        const q = textToQuest(item.text, item.questStatus);
        return `[${getQuestStatusMeta(q.status).label}: ${q.title || "UNTITLED"}]`;
    }
    if (item.type === "dialogue") return `${formatSpeakerDisplay(item.speaker)}: ${snippet || "…"}`;
    return snippet || "Prose beat";
}

function updateItemDropTarget(clientY) {
    if (!dragState || !dragState.active || !$docEl || !currentDoc) return;
    const $sections = $docEl.find(".hw-section");
    if (!$sections.length) return;

    let bestSec = null;
    let bestDist = Infinity;
    $sections.each(function () {
        const rect = this.getBoundingClientRect();
        let dist = 0;
        if (clientY < rect.top) dist = rect.top - clientY;
        else if (clientY > rect.bottom) dist = clientY - rect.bottom;
        if (dist < bestDist) {
            bestDist = dist;
            bestSec = this;
        }
    });
    if (!bestSec) return;

    const targetKIdx = parseInt($(bestSec).attr("data-kidx"), 10);
    const knot = currentDoc.knots[targetKIdx];
    const $itemsEl = $(bestSec).find(".hw-items");
    const $rows = $itemsEl.find(".hw-row");

    if (!$rows.length) {
        $itemsEl.append(dragState.$dropLine);
        dragState.target = { kIdx: targetKIdx, insertItemIdx: knot ? knot.items.length : 0 };
        return;
    }

    let placed = false;
    let insertItemIdx = knot ? knot.items.length : 0;
    let lastVisibleIdx = -1;

    $rows.each(function () {
        const idx = parseInt($(this).attr("data-iidx"), 10);
        lastVisibleIdx = idx;
        if (placed) return;
        const rect = this.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
            dragState.$dropLine.insertBefore(this);
            insertItemIdx = idx;
            placed = true;
        }
    });

    if (!placed) {
        dragState.$dropLine.insertAfter($rows.last());
        insertItemIdx = lastVisibleIdx >= 0 ? lastVisibleIdx + 1 : (knot ? knot.items.length : 0);
    }

    dragState.target = { kIdx: targetKIdx, insertItemIdx };
}

function updateChoiceDropTarget(clientY) {
    if (!dragState || !dragState.active || !$docEl || !currentDoc) return;
    const $sec = $docEl.find(`.hw-section[data-kidx="${dragState.fromKIdx}"]`);
    const $rows = $sec.find(".hw-choices .hw-choice-row");
    if (!$rows.length) return;

    let placed = false;
    let insertCIdx = $rows.length;

    $rows.each(function () {
        if (placed) return;
        const idx = parseInt($(this).attr("data-cidx"), 10);
        const rect = this.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
            dragState.$dropLine.insertBefore(this);
            insertCIdx = idx;
            placed = true;
        }
    });

    if (!placed) {
        dragState.$dropLine.insertAfter($rows.last());
        insertCIdx = $rows.length;
    }

    dragState.target = { kIdx: dragState.fromKIdx, insertCIdx };
}

function stepDragAutoScroll() {
    if (!dragState || !dragState.active || dragState.kind !== "item" || !$scroll || !$scroll.length) return;
    const scrollEl = $scroll[0];
    const rect = scrollEl.getBoundingClientRect();
    const edge = 42;
    let delta = 0;
    if (dragState.lastClientY < rect.top + edge) {
        delta = -Math.ceil(((rect.top + edge - dragState.lastClientY) / edge) * 10);
    } else if (dragState.lastClientY > rect.bottom - edge) {
        delta = Math.ceil(((dragState.lastClientY - (rect.bottom - edge)) / edge) * 10);
    }
    if (delta !== 0) {
        scrollEl.scrollTop += delta;
        updateItemDropTarget(dragState.lastClientY);
    }
    dragState.autoScrollRaf = requestAnimationFrame(stepDragAutoScroll);
}

function cleanupDragState() {
    if (!dragState) return;
    $(document).off(".hwDrag");
    if (dragState.autoScrollRaf) cancelAnimationFrame(dragState.autoScrollRaf);
    if (dragState.$sourceRow) dragState.$sourceRow.removeClass("is-dragging");
    if (dragState.$dropLine) dragState.$dropLine.remove();
    if (dragState.$ghost) dragState.$ghost.remove();
    $("body").removeClass("hw-dragging-active");
    dragState = null;
}

function commitDragReorder(finishedDrag) {
    if (!currentDoc || !finishedDrag || !finishedDrag.active || !finishedDrag.target) return;
    const { kind, fromKIdx, target } = finishedDrag;

    if (kind === "item") {
        const fromKnot = currentDoc.knots[fromKIdx];
        const toKnot = currentDoc.knots[target.kIdx];
        if (!fromKnot || !toKnot) return;
        const fromIdx = finishedDrag.fromIIdx;
        if (fromIdx < 0 || fromIdx >= fromKnot.items.length) return;

        let toIdx = target.insertItemIdx;
        if (fromKIdx === target.kIdx) {
            if (toIdx > fromIdx) toIdx--;
            if (toIdx === fromIdx) return;
        }

        const [moved] = fromKnot.items.splice(fromIdx, 1);
        toIdx = Math.max(0, Math.min(toIdx, toKnot.items.length));
        toKnot.items.splice(toIdx, 0, moved);

        selection = { kind: "item", kIdx: target.kIdx, iIdx: toIdx };
        renderAll();
        commitNow();
        selectItem(target.kIdx, toIdx, false);
        return;
    }

    if (kind === "choice") {
        const knot = currentDoc.knots[fromKIdx];
        if (!knot) return;
        const fromIdx = finishedDrag.fromCIdx;
        if (fromIdx < 0 || fromIdx >= knot.choices.length) return;

        let toIdx = target.insertCIdx;
        if (toIdx > fromIdx) toIdx--;
        if (toIdx === fromIdx) return;

        const [moved] = knot.choices.splice(fromIdx, 1);
        toIdx = Math.max(0, Math.min(toIdx, knot.choices.length));
        knot.choices.splice(toIdx, 0, moved);

        selection = { kind: "choice", kIdx: fromKIdx, cIdx: toIdx };
        renderAll();
        commitNow();
        selectChoice(fromKIdx, toIdx);
    }
}

function mountWriter($parent) {
    if ($root) return;

    $root = $(`
        <div id="hearth-writer-pane" class="hidden">
            <div class="hw-topbar"></div>
            <div class="hw-scene-meta-panel hidden"></div>
            <div class="hw-includes-bar hidden"></div>
            <div class="hw-insert-bar">
                <span class="hw-insert-label">insert</span>
                <button type="button" class="hw-insert-btn" data-add="dialogue" title="Insert dialogue line below active cursor">+ line</button>
                <button type="button" class="hw-insert-btn" data-add="prose" title="Insert prose beat below active cursor">+ prose</button>
                <button type="button" class="hw-insert-btn" data-add="slug" title="Insert scene heading below active cursor">+ scene</button>
                <button type="button" class="hw-insert-btn" data-add="quest" title="Insert quest card below active cursor">+ quest</button>
                <button type="button" class="hw-insert-btn" data-add="choice" title="Insert choice below active cursor">+ choice</button>
                <div class="hw-insert-sep"></div>
                <button type="button" class="hw-insert-btn hw-insert-sec" data-add="section" title="Insert new section below current section">+ section</button>
                <div class="hw-fmt-group">
                    <button type="button" class="hw-fmt-btn" data-fmt="bold" title="Bold (Ctrl+B)"><b>B</b></button>
                    <button type="button" class="hw-fmt-btn" data-fmt="italic" title="Italic (Ctrl+I)"><i>I</i></button>
                    <button type="button" class="hw-fmt-btn" data-fmt="underline" title="Underline (Ctrl+U)"><u>U</u></button>
                    <button type="button" class="hw-fmt-btn" data-fmt="strikeThrough" title="Strikethrough (Ctrl+Shift+X)"><s>S</s></button>
                    <div class="hw-insert-sep"></div>
                    <button type="button" class="hw-fmt-btn" data-fmt="insertUnorderedList" title="Bullet list (Ctrl+Shift+8)">•</button>
                    <button type="button" class="hw-fmt-btn" data-fmt="insertOrderedList" title="Numbered list (Ctrl+Shift+7)">1.</button>
                    <button type="button" class="hw-fmt-btn hw-fmt-clear" data-fmt="removeFormat" title="Clear formatting (Ctrl+\\)">Tx</button>
                </div>
            </div>
            <div class="hw-scroll">
                <div class="hw-doc"></div>
            </div>
            <div class="hw-inspector"></div>
            <datalist id="hw-speakers-datalist"></datalist>
        </div>
    `);
    $parent.prepend($root);

    $topbar = $root.find(".hw-topbar");
    $metaPanel = $root.find(".hw-scene-meta-panel");
    $includesBar = $root.find(".hw-includes-bar");
    $insertBar = $root.find(".hw-insert-bar");
    $scroll = $root.find(".hw-scroll");
    $docEl = $root.find(".hw-doc");
    $inspector = $root.find(".hw-inspector");
    $datalist = $root.find("#hw-speakers-datalist");

    $topbar.on("click", "[data-act='toggle-meta']", () => {
        metaOpen = !metaOpen;
        renderTopbarAndMeta();
    });

    $insertBar.on("mousedown", ".hw-insert-btn, .hw-fmt-btn", function (e) {
        e.preventDefault();
    });
    $insertBar.on("click", ".hw-fmt-btn", function () {
        if (!currentDoc) return;
        const cmd = $(this).attr("data-fmt");
        if (cmd) applyFormatCommand(cmd);
    });
    $insertBar.on("click", ".hw-insert-btn", function () {
        if (!currentDoc) return;
        const addType = $(this).attr("data-add");
        if (addType === "section") {
            addSection("scene_beat", true);
            return;
        }
        if (currentDoc.knots.length === 0) {
            const base = currentInkFile && currentInkFile.filename ? currentInkFile.filename().replace(/\.ink$/i, "").toLowerCase() : "start";
            addSection(base, addType === "dialogue");
            if (addType === "dialogue") return;
            if (addType !== "choice") {
                currentDoc.knots[0].items = [];
                selection = null;
            }
        }
        const kIdx = (selection && typeof selection.kIdx === "number" && currentDoc.knots[selection.kIdx])
            ? selection.kIdx
            : 0;
        addBeatToSection(kIdx, addType);
    });

    $metaPanel.on("input change", "[data-meta]", function () {
        if (!currentDoc) return;
        const key = $(this).attr("data-meta");
        const val = $(this).val().trim();
        if (!currentDoc.meta) currentDoc.meta = {};
        if (val === "") {
            delete currentDoc.meta[key];
        } else {
            currentDoc.meta[key] = val;
        }
        renderTopbarAndMeta();
        scheduleCommit();
    });

    $includesBar.on("click", ".hw-inc-pill", function () {
        const inc = $(this).attr("data-inc");
        if (inc) callbacks.onOpenInclude(inc);
    });

    $docEl.on("click", "[data-act='create-first-section']", () => {
        const base = currentInkFile && currentInkFile.filename ? currentInkFile.filename().replace(/\.ink$/i, "").toLowerCase() : "start";
        addSection(base, true);
    });

    $docEl.on("change", ".hw-sec-name", function () {
        if (!currentDoc) return;
        const kIdx = parseInt($(this).closest(".hw-section").attr("data-kidx"), 10);
        const knot = currentDoc.knots[kIdx];
        if (!knot) return;
        const oldName = knot.name;
        const nextName = makeUniqueKnotName($(this).val(), knot);
        $(this).val(nextName);
        if (nextName === oldName) return;

        knot.name = nextName;
        if (currentDoc.entryDivert === oldName) currentDoc.entryDivert = nextName;
        for (const k of currentDoc.knots) {
            if (k.divert === oldName) k.divert = nextName;
            for (const ch of k.choices || []) {
                if (ch.target === oldName) ch.target = nextName;
            }
        }
        renderAll();
        commitNow();
    });

    $docEl.on("click", ".hw-sec-start", function () {
        if (!currentDoc) return;
        const kIdx = parseInt($(this).closest(".hw-section").attr("data-kidx"), 10);
        const knot = currentDoc.knots[kIdx];
        if (!knot) return;
        currentDoc.entryDivert = knot.name;
        renderAll();
        commitNow();
    });

    $docEl.on("click", "[data-act='play-knot']", function () {
        const knotName = $(this).closest(".hw-section").attr("data-knot");
        if (knotName) callbacks.onPlayKnot(knotName);
    });

    $docEl.on("click", "[data-act='delete-knot']", function () {
        if (!currentDoc || currentDoc.knots.length <= 1) return;
        const kIdx = parseInt($(this).closest(".hw-section").attr("data-kidx"), 10);
        const removed = currentDoc.knots[kIdx];
        if (!removed) return;
        currentDoc.knots.splice(kIdx, 1);
        if (currentDoc.entryDivert === removed.name) {
            currentDoc.entryDivert = currentDoc.knots[0].name;
        }
        for (const k of currentDoc.knots) {
            if (k.divert === removed.name) k.divert = "END";
            for (const ch of k.choices || []) {
                if (ch.target === removed.name) ch.target = "END";
            }
        }
        selection = null;
        renderAll();
        commitNow();
    });

    $docEl.on("mousedown", ".hw-drag-handle", function (e) {
        if (e.button !== 0 || !currentDoc) return;
        e.preventDefault();
        e.stopPropagation();
        cleanupDragState();

        const $handle = $(this);
        const $choiceRow = $handle.closest(".hw-choice-row");
        if ($choiceRow.length) {
            const kIdx = parseInt($choiceRow.attr("data-kidx"), 10);
            const cIdx = parseInt($choiceRow.attr("data-cidx"), 10);
            selectChoice(kIdx, cIdx);
            dragState = {
                kind: "choice",
                fromKIdx: kIdx,
                fromCIdx: cIdx,
                startX: e.clientX,
                startY: e.clientY,
                lastClientY: e.clientY,
                active: false,
                $sourceRow: $choiceRow,
                $ghost: null,
                $dropLine: null,
                target: null,
                autoScrollRaf: null,
            };
        } else {
            const $row = $handle.closest(".hw-row");
            if (!$row.length) return;
            const kIdx = parseInt($row.attr("data-kidx"), 10);
            const iIdx = parseInt($row.attr("data-iidx"), 10);
            selectItem(kIdx, iIdx, false);
            dragState = {
                kind: "item",
                fromKIdx: kIdx,
                fromIIdx: iIdx,
                startX: e.clientX,
                startY: e.clientY,
                lastClientY: e.clientY,
                active: false,
                $sourceRow: $row,
                $ghost: null,
                $dropLine: null,
                target: null,
                autoScrollRaf: null,
            };
        }

        $(document).on("mousemove.hwDrag", function (ev) {
            if (!dragState) return;
            dragState.lastClientY = ev.clientY;
            if (!dragState.active) {
                if (Math.hypot(ev.clientX - dragState.startX, ev.clientY - dragState.startY) < 4) return;
                dragState.active = true;
                $("body").addClass("hw-dragging-active");
                dragState.$sourceRow.addClass("is-dragging");
                dragState.$dropLine = $(`<div class="hw-drop-line"></div>`);
                dragState.$ghost = $(`<div class="hw-drag-ghost"></div>`).text(buildDragGhostLabel(dragState));
                $("body").append(dragState.$ghost);
                if (dragState.kind === "item") {
                    dragState.autoScrollRaf = requestAnimationFrame(stepDragAutoScroll);
                }
            }
            if (dragState.$ghost) {
                dragState.$ghost.css({
                    left: `${ev.clientX + 14}px`,
                    top: `${ev.clientY - 12}px`,
                });
            }
            if (dragState.kind === "item") {
                updateItemDropTarget(ev.clientY);
            } else {
                updateChoiceDropTarget(ev.clientY);
            }
        });

        $(document).on("mouseup.hwDrag", function () {
            const finished = dragState;
            cleanupDragState();
            commitDragReorder(finished);
        });
    });

    $docEl.on("mousedown", ".hw-row", function () {
        const kIdx = parseInt($(this).attr("data-kidx"), 10);
        const iIdx = parseInt($(this).attr("data-iidx"), 10);
        if (!selection || selection.kind !== "item" || selection.kIdx !== kIdx || selection.iIdx !== iIdx) {
            selectItem(kIdx, iIdx, false);
        }
    });

    function syncRichInputElement(el) {
        if (!currentDoc || !el) return;
        const $row = $(el).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!item) return;

        if (isRichInputEmpty(el) && !el.querySelector("ul, ol")) {
            if (el.innerHTML !== "") el.innerHTML = "";
        }

        item.text = editorElementToMarkdown(el);
        const $durInput = $inspector.find("input[data-kv='dur']");
        if ($durInput.length && selection && selection.kind === "item" && selection.kIdx === kIdx && selection.iIdx === iIdx) {
            $durInput.attr("placeholder", `${estimateDuration(item.text)}s`);
        }
        updateFormatToolbarState();
        scheduleCommit();
    }

    function applyFormatCommand(cmd) {
        const el = getActiveRichElement();
        if (!el) return;
        if (document.activeElement !== el) {
            el.focus();
            placeCaretAtEnd(el);
        }

        if (cmd === "removeFormat") {
            try {
                if (document.queryCommandState("insertUnorderedList")) {
                    document.execCommand("insertUnorderedList", false, null);
                }
                if (document.queryCommandState("insertOrderedList")) {
                    document.execCommand("insertOrderedList", false, null);
                }
                document.execCommand("removeFormat", false, null);
                if (document.queryCommandState("strikeThrough")) {
                    document.execCommand("strikeThrough", false, null);
                }
            } catch (_) {}
        } else {
            try {
                document.execCommand(cmd, false, null);
            } catch (_) {}
        }

        syncRichInputElement(el);
    }

    function tryAutoConvertMarkdownList(el) {
        if (!el || getCaretListItem(el)) return false;
        const sel = window.getSelection();
        if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return false;
        const anchor = sel.anchorNode;
        if (!anchor || anchor.nodeType !== 3) return false;
        const offset = sel.anchorOffset;
        const before = (anchor.nodeValue || "").slice(0, offset);
        let listCmd = null;
        let prefixLen = 0;
        if (/^(?:-|\*)\s$/.test(before) && anchor.nodeValue.length === offset) {
            listCmd = "insertUnorderedList";
            prefixLen = 2;
        } else if (/^1\.\s$/.test(before) && anchor.nodeValue.length === offset) {
            listCmd = "insertOrderedList";
            prefixLen = 3;
        }
        if (!listCmd) return false;

        // ensure this text node is at the start of its block
        let prev = anchor.previousSibling;
        while (prev) {
            if ((prev.textContent || "").length > 0) return false;
            prev = prev.previousSibling;
        }

        const r = document.createRange();
        r.setStart(anchor, 0);
        r.setEnd(anchor, prefixLen);
        sel.removeAllRanges();
        sel.addRange(r);
        document.execCommand("delete", false, null);
        document.execCommand(listCmd, false, null);
        return true;
    }

    $(document).on("selectionchange.hwFmt", function () {
        updateFormatToolbarState();
    });

    $docEl.on("focus", ".hw-row .hw-input", function () {
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        if (!selection || selection.kind !== "item" || selection.kIdx !== kIdx || selection.iIdx !== iIdx) {
            selectItem(kIdx, iIdx, false);
        } else {
            updateFormatToolbarState();
        }
    });

    $docEl.on("blur", ".hw-row .hw-rich-input", function () {
        setTimeout(updateFormatToolbarState, 0);
    });

    $docEl.on("paste", ".hw-row .hw-rich-input", function (e) {
        e.preventDefault();
        const cd = (e.originalEvent && e.originalEvent.clipboardData) || window.clipboardData;
        const plain = cd ? cd.getData("text/plain") : "";
        if (plain) {
            document.execCommand("insertText", false, plain);
        }
    });

    $docEl.on("click", ".hw-play-dot", function (e) {
        e.stopPropagation();
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (knot && item) {
            callbacks.onScrubItem(knot.name, item);
        }
    });

    $docEl.on("click", ".hw-speaker-btn", function (e) {
        e.stopPropagation();
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!item) return;
        const pool = getAllSpeakersInDoc();
        const idx = pool.indexOf(item.speaker);
        item.speaker = pool[(idx + 1) % pool.length];
        $(this).text(formatSpeakerDisplay(item.speaker)).css("color", getSpeakerColor(item.speaker));
        selectItem(kIdx, iIdx, false);
        scheduleCommit();
    });

    $docEl.on("input", ".hw-row .hw-input", function () {
        if (!currentDoc) return;
        if (this.isContentEditable) {
            tryAutoConvertMarkdownList(this);
            syncRichInputElement(this);
            return;
        }
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!item) return;

        if (item.type === "slug") {
            const rawLines = $(this).val().replace(/\r\n/g, "\n").split("\n");
            const clamped = rawLines.length > 2 ? [rawLines[0], rawLines.slice(1).join(" ")].join("\n") : rawLines.join("\n");
            if (clamped !== $(this).val()) $(this).val(clamped);
            item.text = clamped;
        } else {
            item.text = $(this).val().replace(/\r?\n/g, " ");
        }
        autoSizeTextarea(this);

        const $durInput = $inspector.find("input[data-kv='dur']");
        if ($durInput.length && selection && selection.kind === "item" && selection.kIdx === kIdx && selection.iIdx === iIdx) {
            $durInput.attr("placeholder", `${estimateDuration(item.text)}s`);
        }
        scheduleCommit();
    });

    function insertNewBeatAfter(knot, kIdx, iIdx, item) {
        const nextType = item.type === "dialogue" ? "dialogue" : "prose";
        const newItem = {
            type: nextType,
            speaker: nextType === "dialogue" ? pickNextSpeaker(knot, iIdx) : undefined,
            text: "",
            tags: { rawTags: [], kv: {}, flags: new Set() },
        };
        knot.items.splice(iIdx + 1, 0, newItem);
        selection = { kind: "item", kIdx, iIdx: iIdx + 1 };
        renderAll();
        if ((item.text || "").trim()) commitNow();
        selectItem(kIdx, iIdx + 1, true, false);
    }

    function syncQuestFromRow($row, item) {
        const status = $row.find(".hw-quest-status-select").val();
        if (status) item.questStatus = status;
        const title = ($row.find(".hw-quest-title").val() || "").replace(/\r?\n/g, " ");
        const objs = $row.find(".hw-quest-obj-row").map(function () {
            const state = $(this).attr("data-ostate") || "active";
            const text = ($(this).find(".hw-quest-obj-input").val() || "").replace(/\r?\n/g, " ");
            return { state, text };
        }).get();
        item.text = questToText(title, objs);
    }

    $docEl.on("keydown", ".hw-row .hw-input", function (e) {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!knot || !item) return;

        const isRich = Boolean(this.isContentEditable);
        const mod = e.ctrlKey || e.metaKey;

        if (isRich && mod && !e.altKey) {
            const keyLower = (e.key || "").toLowerCase();
            if (!e.shiftKey && keyLower === "b") {
                e.preventDefault();
                applyFormatCommand("bold");
                return;
            }
            if (!e.shiftKey && keyLower === "i") {
                e.preventDefault();
                applyFormatCommand("italic");
                return;
            }
            if (!e.shiftKey && keyLower === "u") {
                e.preventDefault();
                applyFormatCommand("underline");
                return;
            }
            if (e.shiftKey && keyLower === "x") {
                e.preventDefault();
                applyFormatCommand("strikeThrough");
                return;
            }
            if (e.shiftKey && (keyLower === "8" || e.code === "Digit8")) {
                e.preventDefault();
                applyFormatCommand("insertUnorderedList");
                return;
            }
            if (e.shiftKey && (keyLower === "7" || e.code === "Digit7")) {
                e.preventDefault();
                applyFormatCommand("insertOrderedList");
                return;
            }
            if (!e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
                e.preventDefault();
                applyFormatCommand("removeFormat");
                return;
            }
        }

        if (e.key === "Enter" && e.shiftKey && item.type === "slug") {
            // cap scene headings to 2 lines
            if (($(this).val().match(/\n/g) || []).length >= 1) {
                e.preventDefault();
            }
            return;
        }

        if (isRich && e.key === "Enter" && !e.shiftKey) {
            const li = getCaretListItem(this);
            if (li) {
                const liEmpty = (li.textContent || "").replace(/\u200B/g, "").trim() === "";
                if (liEmpty) {
                    e.preventDefault();
                    const parentList = li.parentNode;
                    const listCmd = parentList && parentList.tagName.toUpperCase() === "OL"
                        ? "insertOrderedList"
                        : "insertUnorderedList";
                    document.execCommand(listCmd, false, null);
                    syncRichInputElement(this);
                }
                return;
            }
        }

        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            insertNewBeatAfter(knot, kIdx, iIdx, item);
            return;
        }

        const fieldIsEmpty = isRich ? isRichInputEmpty(this) : $(this).val() === "";

        if (isRich && e.key === "Backspace") {
            const li = getCaretListItem(this);
            if (li && (li.textContent || "").replace(/\u200B/g, "").trim() === "" && !li.previousElementSibling) {
                e.preventDefault();
                const parentList = li.parentNode;
                const listCmd = parentList && parentList.tagName.toUpperCase() === "OL"
                    ? "insertOrderedList"
                    : "insertUnorderedList";
                document.execCommand(listCmd, false, null);
                syncRichInputElement(this);
                return;
            }
        }

        if (e.key === "Backspace" && fieldIsEmpty && knot.items.length > 1) {
            e.preventDefault();
            knot.items.splice(iIdx, 1);
            let prevIdx = iIdx - 1;
            while (prevIdx >= 0 && knot.items[prevIdx].type === "comment") prevIdx--;
            if (prevIdx < 0) prevIdx = 0;
            selection = { kind: "item", kIdx, iIdx: prevIdx };
            renderAll();
            commitNow();
            selectItem(kIdx, prevIdx, true, true);
            return;
        }

        if (e.key === "Tab" && !e.shiftKey && fieldIsEmpty && (item.type === "dialogue" || item.type === "prose")) {
            e.preventDefault();
            if (item.type === "dialogue") {
                item.type = "prose";
                delete item.speaker;
            } else {
                item.type = "dialogue";
                item.speaker = pickNextSpeaker(knot, iIdx - 1);
            }
            renderAll();
            selectItem(kIdx, iIdx, true, false);
            return;
        }

        if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            selection = { kind: "item", kIdx, iIdx };
            moveSelectedItem(e.key === "ArrowUp" ? -1 : 1);
        }
    });

    $docEl.on("focus", ".hw-quest-title, .hw-quest-obj-input", function () {
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        if (!selection || selection.kind !== "item" || selection.kIdx !== kIdx || selection.iIdx !== iIdx) {
            selectItem(kIdx, iIdx, false);
        }
    });

    $docEl.on("input", ".hw-quest-title, .hw-quest-obj-input", function () {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const item = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].items[iIdx];
        if (!item) return;
        syncQuestFromRow($row, item);
        scheduleCommit();
    });

    $docEl.on("change", ".hw-quest-status-select", function () {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const item = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].items[iIdx];
        if (!item) return;
        item.questStatus = $(this).val();
        const meta = getQuestStatusMeta(item.questStatus);
        $row.find(".hw-quest-box").attr("data-tone", meta.tone);
        selectItem(kIdx, iIdx, false);
        commitNow();
    });

    $docEl.on("click", ".hw-quest-bullet", function (e) {
        e.stopPropagation();
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const oIdx = parseInt($(this).closest(".hw-quest-obj-row").attr("data-oidx"), 10);
        const item = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].items[iIdx];
        if (!item) return;
        const q = textToQuest(item.text, item.questStatus);
        if (!q.objectives[oIdx]) return;
        const curIdx = OBJECTIVE_STATES.findIndex(s => s.key === q.objectives[oIdx].state);
        const next = OBJECTIVE_STATES[(curIdx + 1) % OBJECTIVE_STATES.length];
        q.objectives[oIdx].state = next.key;
        item.text = questToText(q.title, q.objectives);
        selection = { kind: "item", kIdx, iIdx };
        renderAll();
        commitNow();
    });

    $docEl.on("click", ".hw-quest-add-obj", function () {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const item = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].items[iIdx];
        if (!item) return;
        const q = textToQuest(item.text, item.questStatus);
        q.objectives.push({ state: "active", text: "" });
        item.text = questToText(q.title, q.objectives);
        selection = { kind: "item", kIdx, iIdx };
        renderAll();
        scheduleCommit();
        $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"] .hw-quest-obj-input`).last().focus();
    });

    $docEl.on("click", ".hw-quest-obj-del", function () {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const oIdx = parseInt($(this).closest(".hw-quest-obj-row").attr("data-oidx"), 10);
        const item = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].items[iIdx];
        if (!item) return;
        const q = textToQuest(item.text, item.questStatus);
        q.objectives.splice(oIdx, 1);
        item.text = questToText(q.title, q.objectives);
        selection = { kind: "item", kIdx, iIdx };
        renderAll();
        commitNow();
    });

    $docEl.on("keydown", ".hw-quest-title", function (e) {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!knot || !item) return;

        if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault();
            insertNewBeatAfter(knot, kIdx, iIdx, item);
            return;
        }
        if (e.key === "Enter") {
            e.preventDefault();
            const $firstObj = $row.find(".hw-quest-obj-input").first();
            if ($firstObj.length) {
                $firstObj.focus();
            } else {
                $row.find(".hw-quest-add-obj").trigger("click");
            }
            return;
        }
        if (e.key === "Backspace" && $(this).val() === "" && $row.find(".hw-quest-obj-input").length === 0 && knot.items.length > 1) {
            e.preventDefault();
            knot.items.splice(iIdx, 1);
            const prevIdx = Math.max(0, iIdx - 1);
            selection = { kind: "item", kIdx, iIdx: prevIdx };
            renderAll();
            commitNow();
            selectItem(kIdx, prevIdx, true, true);
        }
    });

    $docEl.on("keydown", ".hw-quest-obj-input", function (e) {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const iIdx = parseInt($row.attr("data-iidx"), 10);
        const oIdx = parseInt($(this).closest(".hw-quest-obj-row").attr("data-oidx"), 10);
        const knot = currentDoc.knots[kIdx];
        const item = knot && knot.items[iIdx];
        if (!knot || !item) return;

        if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault();
            insertNewBeatAfter(knot, kIdx, iIdx, item);
            return;
        }
        if (e.key === "Enter") {
            e.preventDefault();
            const q = textToQuest(item.text, item.questStatus);
            q.objectives.splice(oIdx + 1, 0, { state: "active", text: "" });
            item.text = questToText(q.title, q.objectives);
            selection = { kind: "item", kIdx, iIdx };
            renderAll();
            scheduleCommit();
            $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"] .hw-quest-obj-input`).eq(oIdx + 1).focus();
            return;
        }
        if (e.key === "Backspace" && $(this).val() === "") {
            e.preventDefault();
            const q = textToQuest(item.text, item.questStatus);
            q.objectives.splice(oIdx, 1);
            item.text = questToText(q.title, q.objectives);
            selection = { kind: "item", kIdx, iIdx };
            renderAll();
            commitNow();
            const $newRow = $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"]`);
            if (oIdx > 0) {
                const prevInp = $newRow.find(".hw-quest-obj-input")[oIdx - 1];
                if (prevInp) {
                    prevInp.focus();
                    prevInp.setSelectionRange(prevInp.value.length, prevInp.value.length);
                }
            } else {
                const titleInp = $newRow.find(".hw-quest-title")[0];
                if (titleInp) {
                    titleInp.focus();
                    titleInp.setSelectionRange(titleInp.value.length, titleInp.value.length);
                }
            }
        }
    });

    $docEl.on("mousedown focusin", ".hw-choice-row", function () {
        const kIdx = parseInt($(this).attr("data-kidx"), 10);
        const cIdx = parseInt($(this).attr("data-cidx"), 10);
        if (!selection || selection.kind !== "choice" || selection.kIdx !== kIdx || selection.cIdx !== cIdx) {
            selectChoice(kIdx, cIdx);
        }
    });

    $docEl.on("input", ".hw-choice-input", function () {
        if (!currentDoc) return;
        const $row = $(this).closest(".hw-choice-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const cIdx = parseInt($row.attr("data-cidx"), 10);
        const ch = currentDoc.knots[kIdx] && currentDoc.knots[kIdx].choices[cIdx];
        if (!ch) return;
        ch.text = $(this).val();
        scheduleCommit();
    });

    $docEl.on("change", ".hw-choice-target", function () {
        const $row = $(this).closest(".hw-choice-row");
        const kIdx = parseInt($row.attr("data-kidx"), 10);
        const cIdx = parseInt($row.attr("data-cidx"), 10);
        handleTargetSelectChange(kIdx, cIdx, $(this).val());
    });

    $docEl.on("change", ".hw-divert-target", function () {
        const kIdx = parseInt($(this).closest(".hw-divert-row").attr("data-kidx"), 10);
        handleTargetSelectChange(kIdx, null, $(this).val());
    });

    $inspector.on("input change", "[data-kv]", function () {
        if (!currentDoc || !selection) return;
        const knot = currentDoc.knots[selection.kIdx];
        if (!knot) return;
        const target = selection.kind === "item" ? knot.items[selection.iIdx] : knot.choices[selection.cIdx];
        if (!target) return;

        const key = $(this).attr("data-kv");
        setKv(target, key, $(this).val());

        if (selection.kind === "item") {
            updateRowMicroPills(selection.kIdx, selection.iIdx);
        } else {
            updateChoiceBadges(selection.kIdx, selection.cIdx);
        }
        scheduleCommit();
    });

    $inspector.on("change", "[data-field]", function () {
        if (!currentDoc || !selection || selection.kind !== "item") return;
        const knot = currentDoc.knots[selection.kIdx];
        const item = knot && knot.items[selection.iIdx];
        if (!item) return;
        const field = $(this).attr("data-field");
        if (field === "type") {
            const nextType = $(this).val();
            item.type = nextType;
            if (nextType === "dialogue" || nextType === "prose") {
                item.text = (item.text || "").replace(/\r?\n/g, " ").trim();
            } else if (nextType === "slug") {
                const lines = (item.text || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 2);
                item.text = lines.join("\n");
            } else if (nextType === "quest" && !(item.text || "").includes("\n")) {
                item.text = (item.text || "") + "\n";
            }
            if (nextType === "dialogue" && !item.speaker) {
                item.speaker = pickNextSpeaker(knot, selection.iIdx - 1);
            } else if (nextType !== "dialogue") {
                delete item.speaker;
            }
            renderAll();
            commitNow();
        } else if (field === "speaker") {
            item.speaker = normalizeSpeakerInput($(this).val());
            $(this).val(item.speaker);
            const $row = $docEl.find(`.hw-row[data-kidx="${selection.kIdx}"][data-iidx="${selection.iIdx}"]`);
            $row.find(".hw-speaker-btn").text(formatSpeakerDisplay(item.speaker)).css("color", getSpeakerColor(item.speaker));
            refreshSpeakerDatalist();
            scheduleCommit();
        }
    });

    $inspector.on("change", "[data-cfield='target']", function () {
        if (!currentDoc || !selection || selection.kind !== "choice") return;
        handleTargetSelectChange(selection.kIdx, selection.cIdx, $(this).val());
    });

    $inspector.on("change", "[data-cflag]", function () {
        if (!currentDoc || !selection || selection.kind !== "choice") return;
        const knot = currentDoc.knots[selection.kIdx];
        const ch = knot && knot.choices[selection.cIdx];
        if (!ch) return;
        const flag = $(this).attr("data-cflag");
        const checked = $(this).is(":checked");
        if (flag === "silence") {
            const tags = ensureTags(ch);
            if (checked) {
                tags.kv.silence = "true";
            } else {
                delete tags.kv.silence;
                tags.flags.delete("silence");
            }
            updateChoiceBadges(selection.kIdx, selection.cIdx);
        } else if (flag === "once") {
            ch.sticky = !checked;
        }
        scheduleCommit();
    });

    $inspector.on("click", "[data-act]", function () {
        if (!currentDoc || !selection) return;
        const act = $(this).attr("data-act");
        if (act === "toggle-more") {
            userMoreOverride = !isMoreExpanded();
            renderInspector();
            return;
        }
        if (act === "move-up") {
            moveSelectedItem(-1);
            return;
        }
        if (act === "move-down") {
            moveSelectedItem(1);
            return;
        }
        if (act === "delete-item" && selection.kind === "item") {
            const knot = currentDoc.knots[selection.kIdx];
            if (!knot) return;
            knot.items.splice(selection.iIdx, 1);
            if (knot.items.length === 0) {
                knot.items.push({ type: "prose", text: "", tags: { rawTags: [], kv: {}, flags: new Set() } });
            }
            const nextIdx = Math.max(0, Math.min(selection.iIdx, knot.items.length - 1));
            selection = { kind: "item", kIdx: selection.kIdx, iIdx: nextIdx };
            renderAll();
            commitNow();
            return;
        }
        if (act === "delete-choice" && selection.kind === "choice") {
            const knot = currentDoc.knots[selection.kIdx];
            if (!knot) return;
            knot.choices.splice(selection.cIdx, 1);
            selection = null;
            renderAll();
            commitNow();
        }
    });
}

function loadInkFile(inkFile) {
    const prevKnotName = (currentDoc && selection && currentDoc.knots[selection.kIdx])
        ? currentDoc.knots[selection.kIdx].name
        : null;
    const prevKind = selection ? selection.kind : null;
    const prevIdx = selection ? (selection.kind === "item" ? selection.iIdx : selection.cIdx) : null;

    currentInkFile = inkFile || null;
    if (!inkFile) {
        currentDoc = null;
        selection = null;
        renderAll();
        return;
    }

    currentDoc = parseInkDocument(inkFile.getValue());

    selection = null;
    if (prevKnotName && currentDoc.knots.length > 0) {
        const kIdx = currentDoc.knots.findIndex(k => k.name === prevKnotName);
        if (kIdx !== -1) {
            const k = currentDoc.knots[kIdx];
            if (prevKind === "item" && k.items.length > 0) {
                selection = { kind: "item", kIdx, iIdx: Math.min(prevIdx, k.items.length - 1) };
            } else if (prevKind === "choice" && k.choices.length > 0) {
                selection = { kind: "choice", kIdx, cIdx: Math.min(prevIdx, k.choices.length - 1) };
            }
        }
    }

    renderAll();
}

function setVisible(visible) {
    if (!$root) return;
    $root.toggleClass("hidden", !visible);
    if (visible) {
        requestAnimationFrame(resizeAllTextareas);
    }
}

function setCompactInspector(isCompact) {
    const changed = compactMode !== Boolean(isCompact);
    compactMode = Boolean(isCompact);
    if (changed) {
        renderInspector();
    }
}

function highlightPlayingLine(knotName, item) {
    activePlayingKnot = knotName || null;
    activePlayingItem = item || null;
    if (!$docEl || !currentDoc) return;

    $docEl.find(".hw-row.is-playing").removeClass("is-playing");
    if (!item) return;

    const targetId = item.tags && item.tags.kv && item.tags.kv.id;
    const needle = (item.body || item.rawText || "").trim();

    let matchedEl = null;
    currentDoc.knots.forEach((knot, kIdx) => {
        if (matchedEl) return;
        if (knotName && knot.name !== knotName) return;
        (knot.items || []).forEach((it, iIdx) => {
            if (matchedEl || it.type === "comment") return;
            const itId = it.tags && it.tags.kv && it.tags.kv.id;
            const byId = targetId && itId && targetId === itId;
            const byText = needle && (
                (it.text || "").trim() === needle ||
                (it.text || "").split(/\r?\n/).some(l => l.trim() === needle) ||
                (it.type === "slug" && serializeSlugInner(it.text) === needle) ||
                (it.type === "quest" && serializeQuestInner(it.text, it.questStatus) === needle)
            );
            if (byId || byText) {
                matchedEl = $docEl.find(`.hw-row[data-kidx="${kIdx}"][data-iidx="${iIdx}"]`)[0];
            }
        });
    });

    if (matchedEl) {
        matchedEl.classList.add("is-playing");
        const activeEl = document.activeElement;
        if (!activeEl || !$(activeEl).closest("#hearth-writer-pane").length) {
            matchedEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
    }
}

function jumpToLine(lineNum) {
    if (!currentDoc || !$docEl) return;
    let best = null;
    let bestDist = Infinity;

    currentDoc.knots.forEach((knot, kIdx) => {
        (knot.items || []).forEach((it, iIdx) => {
            if (it.type === "comment" || !it.lineNumber) return;
            const d = Math.abs(it.lineNumber - lineNum);
            if (d < bestDist) {
                bestDist = d;
                best = { kind: "item", kIdx, iIdx };
            }
        });
        (knot.choices || []).forEach((ch, cIdx) => {
            if (!ch.lineNumber) return;
            const d = Math.abs(ch.lineNumber - lineNum);
            if (d < bestDist) {
                bestDist = d;
                best = { kind: "choice", kIdx, cIdx };
            }
        });
    });

    if (!best) return;
    if (best.kind === "item") {
        selectItem(best.kIdx, best.iIdx, false);
        const row = $docEl.find(`.hw-row[data-kidx="${best.kIdx}"][data-iidx="${best.iIdx}"]`)[0];
        if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
        selectChoice(best.kIdx, best.cIdx);
        const row = $docEl.find(`.hw-choice-row[data-kidx="${best.kIdx}"][data-cidx="${best.cIdx}"]`)[0];
        if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
    }
}

module.exports = {
    HearthWriter: {
        mountWriter,
        loadInkFile,
        setVisible,
        setCompactInspector,
        highlightPlayingLine,
        jumpToLine,
        isApplyingEdit: () => isApplyingWriterEdit,
        setExtraMetaFields: (fields) => { extraMetaFields = Array.isArray(fields) ? fields : []; },
        setCallbacks: (cb) => Object.assign(callbacks, cb),
    },
};
