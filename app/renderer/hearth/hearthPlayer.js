const $ = window.jQuery = require("../jquery-2.2.3.min.js");
const {
    escapeHtml,
    inlineMarkdownToHtml,
    markdownLineToPlayerHtml,
    stripMarkdown,
} = require("./hearthMarkdown.js");
const {
    parseTags,
    parseSlugLines,
    parseQuestInner,
    isQuestHeaderInner,
    getQuestStatusMeta,
    getObjectiveStateMeta,
} = require("./hearthInkParser.js");

const SPEAKER_COLORS = {
    HENRY: "#9cb0cc",
    ELENA: "#cf6a63",
    SOPHIE: "#d4a85a",
    CLAIRE: "#6fa8c9",
    THE_OLD_MAN: "#b59a78",
    OLD_MAN: "#b59a78",
    INTERNAL: "#9b8bc4",
    MEMORY_VOICE: "#ad92c9",
};

let mode = window.localStorage.getItem("hearth_play_mode") || "timed";
let speedMult = parseFloat(window.localStorage.getItem("hearth_play_speed") || "1.0") || 1.0;
let isPaused = window.localStorage.getItem("hearth_play_paused") === "true";

let segments = [];
let activeSegIdx = 0;
let activeItemIdx = -1;
let clearPriorSegmentsOnNextTurn = false;
let preservedPos = null;

let incomingSessionId = null;
let stagingItems = [];
let stagingChoices = [];
let lastStagingWasEmptyChoiceEcho = false;
let storyEnded = false;

let rafId = null;
let lineTimerStart = 0;
let lineTotalMs = 0;
let pausedElapsedMs = 0;

let choiceTimerRaf = null;
let choiceTimerStart = 0;
let choiceTimerTotalMs = 0;
let choicePausedElapsedMs = 0;
let activeChoiceSegIdx = -1;
let activeChoiceTimeoutId = "";

let callbacks = {
    onLineActive: (item) => {},
    onChoose: (choice) => {},
    onJumpToSource: (item) => {},
};

function formatSpeakerDisplay(raw) {
    return (raw || "").replace(/_/g, " ");
}

function getSpeakerColor(raw) {
    const key = (raw || "").toUpperCase().replace(/\s+/g, "_");
    return SPEAKER_COLORS[key] || "#e2e8f0";
}

function classifyRawLine(rawText) {
    const trimmed = (rawText || "").trim();
    if (!trimmed) return null;

    const slugMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (slugMatch) {
        const inner = slugMatch[1].trim();
        if (isQuestHeaderInner(inner)) {
            return {
                kind: "quest",
                speaker: null,
                body: inner,
                quest: parseQuestInner(inner),
                rawText: trimmed,
                tags: { kv: {}, flags: new Set(), rawTags: [] },
            };
        }
        return {
            kind: "slug",
            speaker: null,
            body: inner,
            slugLines: parseSlugLines(inner),
            rawText: trimmed,
            tags: { kv: {}, flags: new Set(), rawTags: [] },
        };
    }

    const spkMatch = trimmed.match(/^([A-Z][A-Z0-9_ ]{0,30}):\s*(.+)$/);
    if (spkMatch) {
        return {
            kind: "dialogue",
            speaker: spkMatch[1].trim().replace(/\s+/g, "_"),
            body: spkMatch[2].trim(),
            rawText: trimmed,
            tags: { kv: {}, flags: new Set(), rawTags: [] },
        };
    }

    return {
        kind: "prose",
        speaker: null,
        body: trimmed,
        rawText: trimmed,
        tags: { kv: {}, flags: new Set(), rawTags: [] },
    };
}

function computeItemTimingMs(item, nextItem) {
    const kv = (item.tags && item.tags.kv) || {};
    const pauseSec = kv.pause !== undefined ? parseFloat(kv.pause) || 0 : (item.kind === "dialogue" ? 0.3 : 0.25);
    const preSilenceSec = kv.voice_offset !== undefined && parseFloat(kv.voice_offset) > 0
        ? parseFloat(kv.voice_offset)
        : 0;

    let baseSec = 1.5;
    if (kv.dur !== undefined && parseFloat(kv.dur) > 0) {
        baseSec = parseFloat(kv.dur);
    } else if (item.kind === "slug") {
        baseSec = (item.slugLines && item.slugLines.length > 1) ? 1.8 : 1.3;
    } else if (item.kind === "quest") {
        const objCount = item.quest && item.quest.objectives ? item.quest.objectives.length : 0;
        baseSec = 1.6 + objCount * 0.55;
    } else if (item.kind === "prose") {
        baseSec = Math.max(1.6, stripMarkdown(item.body).length / 22.0);
    } else {
        // reading speed fallback (~15 cps, min 1.5s)
        baseSec = Math.max(1.5, stripMarkdown(item.body).length / 15.0);
    }

    // neg voice_offset cuts prev line early, clamp to 0.15s min
    let interruptSec = 0;
    if (nextItem && nextItem.tags && nextItem.tags.kv && nextItem.tags.kv.voice_offset !== undefined) {
        const nextVo = parseFloat(nextItem.tags.kv.voice_offset) || 0;
        if (nextVo < 0) interruptSec = nextVo;
    }

    const totalSec = Math.max(0.25, preSilenceSec + baseSec + pauseSec + interruptSec);
    return (totalSec * 1000.0) / speedMult;
}

const ICON_PAUSE = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><rect x="1.5" y="1" width="2.4" height="8" rx="0.6"/><rect x="6.1" y="1" width="2.4" height="8" rx="0.6"/></svg>`;
const ICON_PLAY = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><polygon points="2,1 9,5 2,9"/></svg>`;

let playerFocusListenersBound = false;

function isRightPaneFocused() {
    const playerEl = document.getElementById("player");
    const active = document.activeElement;
    if (!playerEl || !active) return false;
    if (active !== playerEl && !playerEl.contains(active)) return false;
    if (active.closest && active.closest("input, textarea, select, [contenteditable], .expressionWatch")) {
        return false;
    }
    return true;
}

function syncPlayerFocusHighlight() {
    $("#player").toggleClass("hp-has-focus", isRightPaneFocused());
}

function bindPlayerFocusAndKeys() {
    if (playerFocusListenersBound) return;
    playerFocusListenersBound = true;

    const $player = $("#player");
    $player.attr("tabindex", "-1");

    $player.on("mousedown.hearthPlayerFocus", function (e) {
        if (!$(e.target).closest("input, textarea, select, [contenteditable], .expressionWatch, button, a").length) {
            this.focus({ preventScroll: true });
        }
        requestAnimationFrame(syncPlayerFocusHighlight);
    });

    $player.on("focusin.hearthPlayerFocus focusout.hearthPlayerFocus", function () {
        setTimeout(syncPlayerFocusHighlight, 0);
    });

    document.addEventListener("keydown", function (e) {
        if (e.code !== "Space" && e.key !== " ") return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return;
        if (!isRightPaneFocused() || mode !== "timed") return;
        e.preventDefault();
        e.stopPropagation();
        togglePause();
    }, true);

    document.addEventListener("keyup", function (e) {
        if (e.code !== "Space" && e.key !== " ") return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        if (!isRightPaneFocused() || mode !== "timed") return;
        e.preventDefault();
        e.stopPropagation();
    }, true);
}

function mountPlayerChrome() {
    const $player = $("#player");
    bindPlayerFocusAndKeys();
    if ($player.find(".hearth-player-bar").length > 0) return;

    const $bar = $(`
        <div class="hearth-player-bar">
            <div class="hp-mode-group">
                <button class="hp-btn hp-mode-btn" data-mode="timed" title="Spotify Lyrics Timed Playtest">timed</button>
                <button class="hp-btn hp-mode-btn" data-mode="instant" title="Instant Ink Stream">instant</button>
            </div>
            <span class="hd-inline-meta hidden"></span>
            <div class="hp-transport">
                <button class="hp-icon-btn hp-prev" title="Previous sentence">‹</button>
                <button class="hp-icon-btn hp-playpause" title="Play / Pause">${ICON_PAUSE}</button>
                <button class="hp-icon-btn hp-next" title="Skip to next sentence">›</button>
                <button class="hp-btn hp-speed" title="Playback speed">1x</button>
                <span class="hd-timer-label"></span>
            </div>
        </div>
    `);

    $player.prepend($bar);
    syncChromeState();

    $bar.on("click", ".hp-mode-btn", function () {
        const newMode = $(this).attr("data-mode");
        setMode(newMode);
    });

    $bar.on("click", ".hp-playpause", function () {
        togglePause();
    });

    $bar.on("click", ".hp-prev", function () {
        stepSentence(-1);
    });

    $bar.on("click", ".hp-next", function () {
        stepSentence(1);
    });

    $bar.on("click", ".hp-speed", function () {
        const cycle = [1.0, 1.25, 1.5, 0.8];
        const idx = cycle.indexOf(speedMult);
        speedMult = cycle[(idx + 1) % cycle.length];
        window.localStorage.setItem("hearth_play_speed", String(speedMult));
        syncChromeState();
        if (mode === "timed" && activeItemIdx >= 0) {
            scrubTo(activeSegIdx, activeItemIdx, false);
        }
    });
}

function syncChromeState() {
    const $player = $("#player");
    $player.toggleClass("hearth-timed-mode", mode === "timed");
    $player.find(".hp-mode-btn").removeClass("active");
    $player.find(`.hp-mode-btn[data-mode="${mode}"]`).addClass("active");
    $player.find(".hp-playpause").html(isPaused ? ICON_PLAY : ICON_PAUSE);
    $player.find(".hp-speed").text(`${speedMult}x`);
    $player.find(".hp-transport").toggleClass("hidden", mode !== "timed");
    if (mode !== "timed") {
        $player.find(".hd-inline-meta").addClass("hidden");
    }
}

function setPaused(paused) {
    isPaused = Boolean(paused);
    window.localStorage.setItem("hearth_play_paused", String(isPaused));
    syncChromeState();
}

function setMode(newMode) {
    if (mode === newMode) return;
    mode = newMode;
    window.localStorage.setItem("hearth_play_mode", mode);
    stopTimers();
    syncChromeState();
    renderAllSegments();
    if (mode === "timed" && segments.length > 0) {
        const lastSegIdx = segments.length - 1;
        if (segments[lastSegIdx].items.length > 0) {
            startPlaybackAt(lastSegIdx, 0);
        } else {
            revealChoicesForSegment(lastSegIdx);
        }
    }
}

function stopTimers() {
    if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
    }
    if (choiceTimerRaf) {
        cancelAnimationFrame(choiceTimerRaf);
        choiceTimerRaf = null;
    }
}

function resetSession(sessionId) {
    mountPlayerChrome();
    incomingSessionId = sessionId;
    stagingItems = [];
    stagingChoices = [];
    lastStagingWasEmptyChoiceEcho = false;
    storyEnded = false;
}

function ingestText(rawText) {
    const lines = (rawText || "").split("\n");
    let addedAny = false;
    for (const line of lines) {
        const parsed = classifyRawLine(line);
        if (parsed) {
            stagingItems.push(parsed);
            addedAny = true;
        }
    }
    lastStagingWasEmptyChoiceEcho = !addedAny;
}

function ingestTags(tagsArr) {
    if (!tagsArr || tagsArr.length === 0) return;
    if (lastStagingWasEmptyChoiceEcho) return;
    const joined = "#" + tagsArr.join(" #");
    const parsed = parseTags(joined);
    if (stagingItems.length > 0) {
        stagingItems[stagingItems.length - 1].tags = parsed;
    }
}

function ingestChoice(choiceObj, onChooseCallback) {
    stagingChoices.push({
        choiceObj,
        text: choiceObj.choice.text,
        tags: choiceObj.choice.tags ? parseTags("#" + choiceObj.choice.tags.join(" #")) : { kv: {}, flags: new Set(), rawTags: [] },
        onChooseCallback,
    });
}

function finalizeTurn(isReplaying) {
    if (isReplaying) {
        if (stagingItems.length > 0 || stagingChoices.length > 0) {
            segments.push({
                items: stagingItems.slice(),
                choices: stagingChoices.slice(),
                ended: storyEnded,
            });
        }
        stagingItems = [];
        stagingChoices = [];
        return;
    }

    stopTimers();
    if (clearPriorSegmentsOnNextTurn) {
        segments = [];
        activeSegIdx = 0;
        activeItemIdx = -1;
        preservedPos = null;
        clearPriorSegmentsOnNextTurn = false;
    }
    if (stagingItems.length > 0 || stagingChoices.length > 0 || storyEnded) {
        segments.push({
            items: stagingItems.slice(),
            choices: stagingChoices.slice(),
            ended: storyEnded,
        });
    }
    stagingItems = [];
    stagingChoices = [];

    const restorePos = preservedPos;
    preservedPos = null;

    renderAllSegments();

    const segIdx = segments.length - 1;
    if (segIdx < 0) return;

    if (mode === "timed") {
        syncChromeState();
        if (isPaused && restorePos) {
            const targetSeg = Math.min(restorePos.segIdx, segIdx);
            const seg = segments[targetSeg];
            if (seg && seg.items.length > 0) {
                if (restorePos.itemIdx >= seg.items.length) {
                    activeSegIdx = targetSeg;
                    activeItemIdx = seg.items.length;
                    updateLyricClasses();
                    revealChoicesForSegment(targetSeg, { preserveScroll: true });
                } else {
                    const targetItem = Math.max(0, restorePos.itemIdx);
                    startPlaybackAt(targetSeg, targetItem, { preserveScroll: true });
                }
            } else {
                activeSegIdx = targetSeg;
                activeItemIdx = 0;
                revealChoicesForSegment(targetSeg, { preserveScroll: true });
            }
            const $scroll = $("#player .scrollContainer");
            if ($scroll.length && typeof restorePos.scrollTop === "number") {
                $scroll.stop(true).scrollTop(restorePos.scrollTop);
            }
        } else if (segments[segIdx].items.length > 0) {
            startPlaybackAt(segIdx, 0);
        } else {
            revealChoicesForSegment(segIdx);
        }
    }
}

function clearCommittedSegmentsForFreshCompile() {
    if (segments.length > 0 && !preservedPos) {
        const $scroll = $("#player .scrollContainer");
        preservedPos = {
            segIdx: activeSegIdx,
            itemIdx: activeItemIdx,
            scrollTop: $scroll.length ? $scroll.scrollTop() : 0,
        };
    }
    stopTimers();
    segments = [];
    activeSegIdx = 0;
    activeItemIdx = -1;
}

function clearPreservedPosition() {
    preservedPos = null;
}

function prepareForExplicitPlay() {
    preservedPos = null;
    setPaused(false);
}

function renderAllSegments() {
    const hadRightFocus = isRightPaneFocused();
    mountPlayerChrome();
    const $container = $("#player .innerText.active");
    $container.empty();
    $container.css("height", "auto");

    segments.forEach((seg, sIdx) => {
        const $segEl = $(`<div class="hearth-lyric-segment" data-seg="${sIdx}"></div>`);

        seg.items.forEach((item, iIdx) => {
            const $row = $(`<div class="hl-line hl-${item.kind}" data-seg="${sIdx}" data-idx="${iIdx}"></div>`);

            if (item.kind === "slug") {
                const lines = item.slugLines && item.slugLines.length ? item.slugLines : [item.body];
                const $slug = $(`<div class="hl-slug-text"></div>`);
                $slug.append(`<div class="hl-slug-primary">${escapeHtml(lines[0] || "")}</div>`);
                if (lines[1]) {
                    $slug.append(`<div class="hl-slug-sub">${escapeHtml(lines[1])}</div>`);
                }
                $row.append($slug);
            } else if (item.kind === "quest") {
                const q = item.quest || parseQuestInner(item.body);
                const qMeta = getQuestStatusMeta(q.status);
                const objsHtml = (q.objectives || []).map(o => {
                    const obj = typeof o === "string" ? { state: "active", text: o } : o;
                    const stMeta = getObjectiveStateMeta(obj.state);
                    return `<li class="hl-quest-obj is-${stMeta.key}"><span class="hl-quest-mark">${stMeta.icon}</span><span>${inlineMarkdownToHtml(obj.text)}</span></li>`;
                }).join("");
                $row.append(`
                    <div class="hl-quest-card" data-tone="${qMeta.tone}">
                        <div class="hl-quest-kicker">${escapeHtml(qMeta.label)}</div>
                        <div class="hl-quest-title">${inlineMarkdownToHtml(q.title || "Untitled Quest")}</div>
                        ${objsHtml ? `<ul class="hl-quest-list">${objsHtml}</ul>` : ""}
                    </div>
                `);
            } else if (item.kind === "dialogue") {
                const color = getSpeakerColor(item.speaker);
                $row.append(`
                    <div class="hl-speaker" style="color:${color}">${escapeHtml(formatSpeakerDisplay(item.speaker))}</div>
                    <div class="hl-dialogue-body">${markdownLineToPlayerHtml(item.body)}</div>
                `);
            } else {
                $row.append(`<div class="hl-prose-body">${markdownLineToPlayerHtml(item.body)}</div>`);
            }

            const kv = (item.tags && item.tags.kv) || {};
            const chips = [];
            if (kv.cam) chips.push(`cam ${kv.cam}`);
            if (kv.somatic) chips.push(`somatic ${kv.somatic}`);
            if (kv.event) chips.push(`event ${kv.event}`);
            if (kv.voice_offset && parseFloat(kv.voice_offset) < 0) chips.push(`interrupt ${kv.voice_offset}s`);
            if (chips.length > 0) {
                $row.append(`<div class="hl-chips">${chips.map(escapeHtml).join(" · ")}</div>`);
            }

            $row.append(`<div class="hl-progress"><div class="hl-progress-fill"></div></div>`);

            $row.on("click", function (e) {
                if (e.altKey) {
                    callbacks.onJumpToSource(item);
                    return;
                }
                if (mode === "timed") {
                    scrubTo(sIdx, iIdx, !isPaused);
                } else {
                    callbacks.onJumpToSource(item);
                }
            });

            $segEl.append($row);
        });

        if (sIdx === segments.length - 1 && seg.choices && seg.choices.length > 0) {
            const $choiceWrap = $(`<div class="hl-choices-box ${mode === "timed" ? "hl-choices-hidden" : ""}"></div>`);
            $choiceWrap.append(`<div class="hl-choice-timer hidden"><div class="hl-choice-timer-fill"></div></div>`);
            seg.choices.forEach((ch) => {
                const ckv = (ch.tags && ch.tags.kv) || {};
                const metaBadges = [];
                if (ckv.affection) metaBadges.push(`${parseFloat(ckv.affection) > 0 ? "+" : ""}${ckv.affection} ♥`);
                if (ckv.cond) metaBadges.push(`requires ${ckv.cond}`);
                if (ckv.item) metaBadges.push(`item: ${ckv.item}`);
                const badgeHtml = metaBadges.length ? `<span class="hl-choice-meta">${escapeHtml(metaBadges.join(" · "))}</span>` : "";

                const $btn = $(`<button class="hl-choice-btn"><span class="hl-choice-label">${inlineMarkdownToHtml(ch.text)}</span>${badgeHtml}</button>`);
                $btn.on("click", function (e) {
                    e.preventDefault();
                    stopTimers();
                    const isHubMenu = seg.items.some(it => /select a scene/i.test(it.body || ""));
                    if (isHubMenu) {
                        clearPriorSegmentsOnNextTurn = true;
                    }
                    ch.onChooseCallback();
                });
                $choiceWrap.append($btn);
            });
            $segEl.append($choiceWrap);
        }

        if (sIdx === segments.length - 1 && seg.ended && (!seg.choices || seg.choices.length === 0)) {
            $segEl.append(`<div class="hl-end-marker ${mode === "timed" && seg.items.length > 0 ? "hl-choices-hidden" : ""}">— End of Scene —</div>`);
        }

        if (sIdx < segments.length - 1) {
            $segEl.append(`<hr class="hl-turn-divider"/>`);
        }

        $container.append($segEl);
    });

    updateLyricClasses();
    if (hadRightFocus && !isRightPaneFocused()) {
        const playerEl = document.getElementById("player");
        if (playerEl) playerEl.focus({ preventScroll: true });
    }
    syncPlayerFocusHighlight();
}

function updateLyricClasses() {
    const $container = $("#player .innerText.active");
    $container.find(".hl-line").each(function () {
        const $el = $(this);
        const s = parseInt($el.attr("data-seg"), 10);
        const i = parseInt($el.attr("data-idx"), 10);
        $el.removeClass("is-past is-active is-upcoming");
        $el.find(".hl-progress-fill").css("width", "0%");

        if (mode !== "timed") return;

        if (s < activeSegIdx || (s === activeSegIdx && i < activeItemIdx)) {
            $el.addClass("is-past");
        } else if (s === activeSegIdx && i === activeItemIdx) {
            $el.addClass("is-active");
        } else {
            $el.addClass("is-upcoming");
        }
    });
}

function updateDirectorStrip(item, remainingSec) {
    const $bar = $("#player .hearth-player-bar");
    if (!item) return;
    const kv = (item.tags && item.tags.kv) || {};
    const extras = [];
    if (kv.cam) extras.push(`cam:${kv.cam}${kv.blend ? ` (${kv.blend}s)` : ""}`);
    if (kv.somatic) extras.push(`somatic:${kv.somatic}`);
    if (kv.event) extras.push(`event:${kv.event}`);
    if (kv.id) extras.push(`#${kv.id}`);
    const $meta = $bar.find(".hd-inline-meta");
    if (extras.length > 0) {
        $meta.text(extras.join(" · ")).removeClass("hidden");
    } else {
        $meta.addClass("hidden");
    }
    if (remainingSec !== undefined) {
        $bar.find(".hd-timer-label").text(`${remainingSec.toFixed(1)}s`);
    }
}

function scrollActiveIntoSweetSpot() {
    const $scroll = $("#player .scrollContainer");
    const $active = $("#player .hl-line.is-active");
    if ($active.length === 0 || $scroll.length === 0) return;

    const containerH = $scroll.outerHeight();
    const targetTop = $active.position().top + $scroll.scrollTop() - containerH * 0.34;
    $scroll.stop(true).animate({ scrollTop: Math.max(0, targetTop) }, 260);
}

function startPlaybackAt(segIdx, itemIdx, opts = {}) {
    stopTimers();
    activeSegIdx = segIdx;
    activeItemIdx = itemIdx;

    const seg = segments[segIdx];
    if (!seg || itemIdx >= seg.items.length) {
        revealChoicesForSegment(segIdx, opts);
        return;
    }

    // keep choices hidden til last line plays unless #immediate
    const $lastChoiceBox = $("#player .hl-choices-box, #player .hl-end-marker");
    const item = seg.items[itemIdx];
    const nextItem = seg.items[itemIdx + 1] || null;
    const kv = (item.tags && item.tags.kv) || {};
    const isLastInSeg = itemIdx === seg.items.length - 1;
    const showImm = isLastInSeg && (kv.immediate === "true" || (item.tags && item.tags.flags && item.tags.flags.has("immediate")));

    if (segIdx === segments.length - 1) {
        $lastChoiceBox.toggleClass("hl-choices-hidden", !showImm);
    }

    updateLyricClasses();
    if (!opts.preserveScroll) {
        scrollActiveIntoSweetSpot();
    }

    lineTotalMs = computeItemTimingMs(item, nextItem);
    lineTimerStart = performance.now();
    pausedElapsedMs = 0;

    updateDirectorStrip(item, lineTotalMs / 1000.0);
    callbacks.onLineActive(item);

    if (!isPaused) {
        tickLineProgress();
    }
}

function tickLineProgress() {
    const now = performance.now();
    const elapsed = now - lineTimerStart;
    const pct = Math.min(100, (elapsed / lineTotalMs) * 100);

    const $active = $("#player .hl-line.is-active");
    $active.find(".hl-progress-fill").css("width", `${pct}%`);

    const remSec = Math.max(0, (lineTotalMs - elapsed) / 1000.0);
    $("#player .hearth-player-bar .hd-timer-label").text(`${remSec.toFixed(1)}s`);

    if (elapsed >= lineTotalMs) {
        rafId = null;
        advanceNextSentence();
        return;
    }
    rafId = requestAnimationFrame(tickLineProgress);
}

function advanceNextSentence() {
    const seg = segments[activeSegIdx];
    if (!seg) return;

    if (activeItemIdx + 1 < seg.items.length) {
        startPlaybackAt(activeSegIdx, activeItemIdx + 1);
    } else if (activeSegIdx + 1 < segments.length) {
        // if scrubbed to an older seg, roll into next turn
        startPlaybackAt(activeSegIdx + 1, 0);
    } else {
        activeItemIdx = seg.items.length;
        updateLyricClasses();
        revealChoicesForSegment(activeSegIdx);
    }
}

function startChoiceTimerTick(seg) {
    if (choiceTimerRaf) {
        cancelAnimationFrame(choiceTimerRaf);
        choiceTimerRaf = null;
    }
    const $tFill = $("#player .hl-choice-timer-fill");
    const tickChoice = () => {
        if (isPaused) {
            choiceTimerRaf = null;
            return;
        }
        const elapsed = performance.now() - choiceTimerStart;
        const remPct = Math.max(0, 100 - (elapsed / choiceTimerTotalMs) * 100);
        $tFill.css("width", `${remPct}%`);
        $("#player .hearth-player-bar .hd-timer-label").text(`${Math.max(0, (choiceTimerTotalMs - elapsed) / 1000).toFixed(1)}s`);
        if (elapsed >= choiceTimerTotalMs) {
            choiceTimerRaf = null;
            let pick = seg.choices[seg.choices.length - 1];
            if (activeChoiceTimeoutId) {
                const matched = seg.choices.find(c => c.tags && c.tags.kv && c.tags.kv.id === activeChoiceTimeoutId);
                if (matched) pick = matched;
            } else {
                const silencePick = seg.choices.find(c => c.tags && (c.tags.kv.silence === "true" || (c.tags.flags && c.tags.flags.has("silence"))));
                if (silencePick) pick = silencePick;
            }
            if (pick) pick.onChooseCallback();
            return;
        }
        choiceTimerRaf = requestAnimationFrame(tickChoice);
    };
    choiceTimerRaf = requestAnimationFrame(tickChoice);
}

function revealChoicesForSegment(segIdx, opts = {}) {
    stopTimers();
    choiceTimerTotalMs = 0;
    choicePausedElapsedMs = 0;
    activeChoiceSegIdx = -1;
    activeChoiceTimeoutId = "";

    const seg = segments[segIdx];
    $("#player .hl-choices-box, #player .hl-end-marker").removeClass("hl-choices-hidden");
    $("#player .hearth-player-bar .hd-timer-label").text("ready");

    const $scroll = $("#player .scrollContainer");
    if ($scroll.length && !opts.preserveScroll) {
        $scroll.stop(true).animate({ scrollTop: $scroll[0].scrollHeight }, 260);
    }

    if (!seg || !seg.choices || seg.choices.length === 0) return;
    let timerSec = 0;
    let timeoutId = "";
    for (let i = seg.items.length - 1; i >= 0; i--) {
        const kv = (seg.items[i].tags && seg.items[i].tags.kv) || {};
        if (kv.timer !== undefined && parseFloat(kv.timer) > 0) {
            timerSec = parseFloat(kv.timer);
            timeoutId = kv.timeout || "";
            break;
        }
    }

    if (timerSec > 0 && mode === "timed") {
        const $tBar = $("#player .hl-choice-timer");
        const $tFill = $tBar.find(".hl-choice-timer-fill");
        $tBar.removeClass("hidden");
        $tFill.css("width", "100%");
        choiceTimerTotalMs = (timerSec * 1000.0) / speedMult;
        choiceTimerStart = performance.now();
        choicePausedElapsedMs = 0;
        activeChoiceSegIdx = segIdx;
        activeChoiceTimeoutId = timeoutId;
        $("#player .hearth-player-bar .hd-timer-label").text(`${(choiceTimerTotalMs / 1000).toFixed(1)}s`);

        if (!isPaused) {
            startChoiceTimerTick(seg);
        }
    }
}

function togglePause() {
    if (mode !== "timed") return;
    if (isPaused) {
        setPaused(false);
        const seg = segments[activeSegIdx];
        if (seg && activeItemIdx >= 0 && activeItemIdx < seg.items.length) {
            lineTimerStart = performance.now() - pausedElapsedMs;
            tickLineProgress();
        } else if (seg && activeChoiceSegIdx === activeSegIdx && choiceTimerTotalMs > 0 && seg.choices && seg.choices.length > 0) {
            choiceTimerStart = performance.now() - choicePausedElapsedMs;
            startChoiceTimerTick(seg);
        } else if (seg && seg.items.length > 0 && activeItemIdx >= seg.items.length) {
            startPlaybackAt(activeSegIdx, 0);
        }
    } else {
        pausedElapsedMs = lineTimerStart > 0 ? Math.max(0, performance.now() - lineTimerStart) : 0;
        if (choiceTimerRaf && choiceTimerStart > 0) {
            choicePausedElapsedMs = Math.max(0, performance.now() - choiceTimerStart);
        }
        stopTimers();
        setPaused(true);
    }
}

function scrubTo(segIdx, itemIdx, autoPlay = true) {
    if (!segments[segIdx] || !segments[segIdx].items[itemIdx]) return;
    if (autoPlay) setPaused(false);
    else syncChromeState();
    startPlaybackAt(segIdx, itemIdx);
}

function stepSentence(delta) {
    if (segments.length === 0) return;
    let s = activeSegIdx;
    let i = activeItemIdx + delta;
    if (delta < 0) {
        if (i < 0) {
            if (s > 0) {
                s--;
                i = Math.max(0, segments[s].items.length - 1);
            } else {
                i = 0;
            }
        }
        scrubTo(s, i, !isPaused);
    } else {
        if (segments[s] && i < segments[s].items.length) {
            scrubTo(s, i, !isPaused);
        } else if (s + 1 < segments.length) {
            scrubTo(s + 1, 0, !isPaused);
        } else if (segments[s]) {
            activeItemIdx = segments[s].items.length;
            updateLyricClasses();
            revealChoicesForSegment(s);
        }
    }
}

function scrubByRawLineText(lineText) {
    const clean = (lineText || "").split("#")[0].split("//")[0].trim().replace(/^\[|\]$/g, "");
    if (!clean) return false;
    for (let s = segments.length - 1; s >= 0; s--) {
        for (let i = 0; i < segments[s].items.length; i++) {
            const it = segments[s].items[i];
            if (it.rawText === clean || it.body === clean || clean.includes(it.body)) {
                if (mode !== "timed") setMode("timed");
                scrubTo(s, i, true);
                return true;
            }
        }
    }
    return false;
}

module.exports = {
    HearthPlayer: {
        setCallbacks: (cb) => { callbacks = Object.assign(callbacks, cb); },
        mountPlayerChrome,
        clearCommittedSegmentsForFreshCompile,
        resetSession,
        ingestText,
        ingestTags,
        ingestChoice,
        markStoryEnded: () => { storyEnded = true; },
        finalizeTurn,
        clearPreservedPosition,
        prepareForExplicitPlay,
        scrubByRawLineText,
        togglePause,
        getMode: () => mode,
    },
};
