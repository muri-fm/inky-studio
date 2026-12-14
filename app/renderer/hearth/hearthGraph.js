const fs = require("fs");
const $ = window.jQuery = require("../jquery-2.2.3.min.js");
const {
    QUEST_STATUSES,
    getQuestStatusMeta,
    getObjectiveStateMeta,
    parseInkDocument,
    serializeInkDocument,
    textToQuest,
    serializeSlugInner,
    serializeQuestInner,
} = require("./hearthInkParser.js");
const {
    inlineMarkdownToHtml,
    markdownLineToPlayerHtml,
} = require("./hearthMarkdown.js");

const SPEAKER_COLORS = {
    HENRY: "#9cb0cc",
    ELENA: "#cf6a63",
    SOPHIE: "#d4a85a",
    CLAIRE: "#6fa8c9",
    THE_OLD_MAN: "#b59a78",
    OLD_MAN: "#b59a78",
};

let $root = null;
let $viewport = null;
let $nodesLayer = null;
let svgEl = null;

let currentInkFile = null;
let currentDoc = null;
let nodePositions = {};
let activePlayingKnot = null;

let panX = 48;
let panY = 48;
let zoom = 0.9;

let isPanning = false;
let panStartMouse = { x: 0, y: 0 };
let panStartOffset = { x: 0, y: 0 };

let draggingNode = null;
let draggingWire = null;

let isApplyingGraphEdit = false;

let callbacks = {
    onApplyInkText: (newText) => {},
    onPlayKnot: (knotName) => {},
    onJumpToLine: (lineNum) => {},
    onScrubLineText: (rawText) => {},
};

function getLayoutPath(inkFile) {
    if (!inkFile || !inkFile.absolutePath || !inkFile.absolutePath()) return null;
    return inkFile.absolutePath() + ".graph.json";
}

function loadSavedPositions(inkFile) {
    const p = getLayoutPath(inkFile);
    if (!p) return {};
    try {
        if (fs.existsSync(p)) {
            return JSON.parse(fs.readFileSync(p, "utf8")) || {};
        }
    } catch (_) {}
    return {};
}

function savePositions() {
    const p = getLayoutPath(currentInkFile);
    if (!p) return;
    try {
        fs.writeFileSync(p, JSON.stringify(nodePositions, null, 2), "utf8");
    } catch (_) {}
}

function computeAutoLayout(doc) {
    const pos = {};
    if (!doc || !doc.knots || doc.knots.length === 0) return pos;

    const knotMap = new Map(doc.knots.map(k => [k.name, k]));
    const layers = new Map();
    const visited = new Set();

    const startName = (doc.entryDivert && knotMap.has(doc.entryDivert))
        ? doc.entryDivert
        : doc.knots[0].name;

    const queue = [{ name: startName, depth: 0 }];
    visited.add(startName);

    while (queue.length > 0) {
        const { name, depth } = queue.shift();
        layers.set(name, depth);
        const k = knotMap.get(name);
        if (!k) continue;

        const targets = [];
        if (k.choices && k.choices.length > 0) {
            for (const ch of k.choices) {
                if (ch.target && knotMap.has(ch.target)) targets.push(ch.target);
            }
        } else if (k.divert && knotMap.has(k.divert)) {
            targets.push(k.divert);
        }

        for (const t of targets) {
            if (!visited.has(t)) {
                visited.add(t);
                queue.push({ name: t, depth: depth + 1 });
            }
        }
    }

    let maxDepth = 0;
    for (const d of layers.values()) if (d > maxDepth) maxDepth = d;
    for (const k of doc.knots) {
        if (!layers.has(k.name)) {
            maxDepth++;
            layers.set(k.name, maxDepth);
        }
    }

    const byCol = new Map();
    for (const k of doc.knots) {
        const col = layers.get(k.name) || 0;
        if (!byCol.has(col)) byCol.set(col, []);
        byCol.get(col).push(k);
    }

    const colWidth = 420;
    for (const [col, knotsInCol] of byCol.entries()) {
        let curY = 50;
        for (const k of knotsInCol) {
            pos[k.name] = { x: 60 + col * colWidth, y: curY };
            const estHeight = 120 + Math.min(k.items.length, 8) * 44 + (k.choices.length || 1) * 34;
            curY += estHeight + 48;
        }
    }
    return pos;
}

function mountGraph($parentContainer) {
    if ($root) return;

    $root = $(`
        <div id="hearth-graph-pane" class="hidden">
            <div class="hg-toolbar">
                <button class="hg-btn hg-add-knot" title="Create a new dialogue knot node">+ node</button>
                <button class="hg-btn hg-autolayout" title="Tidy node layout left-to-right">auto layout</button>
                <button class="hg-btn hg-fit" title="Reset pan & zoom">reset</button>
                <span class="hg-hint">drag canvas to pan · scroll to zoom · drag ● to rewire · click beat to edit</span>
            </div>
            <div class="hg-canvas">
                <div class="hg-viewport">
                    <svg class="hg-wires" width="1" height="1"></svg>
                    <div class="hg-nodes"></div>
                </div>
            </div>
            <div class="hg-modal-backdrop hidden">
                <div class="hg-modal"></div>
            </div>
        </div>
    `);

    $parentContainer.append($root);
    $viewport = $root.find(".hg-viewport");
    $nodesLayer = $root.find(".hg-nodes");
    svgEl = $root.find(".hg-wires")[0];

    bindCanvasInteractions();

    $root.find(".hg-modal-backdrop").on("click", function (e) {
        if (e.target === this) $(this).addClass("hidden");
    });
    $(document).on("keydown.hearthGraphModal", (e) => {
        if (e.key === "Escape" && $root && !$root.find(".hg-modal-backdrop").hasClass("hidden")) {
            $root.find(".hg-modal-backdrop").addClass("hidden");
        }
    });
}

function bindCanvasInteractions() {
    const $canvas = $root.find(".hg-canvas");

    $root.find(".hg-add-knot").on("click", () => {
        if (!currentDoc) return;
        let idx = currentDoc.knots.length + 1;
        let name = `branch_${String(idx).padStart(2, "0")}`;
        const existing = new Set(currentDoc.knots.map(k => k.name));
        while (existing.has(name)) {
            idx++;
            name = `branch_${String(idx).padStart(2, "0")}`;
        }
        currentDoc.knots.push({
            name,
            items: [{ type: "dialogue", speaker: "HENRY", text: "New dialogue line.", tags: { kv: { pause: "0.3" }, flags: new Set(), rawTags: [] } }],
            choices: [],
            divert: "END",
        });
        nodePositions[name] = {
            x: Math.round((-panX + 220) / zoom),
            y: Math.round((-panY + 160) / zoom),
        };
        savePositions();
        commitDocToEditor();
    });

    $root.find(".hg-autolayout").on("click", () => {
        if (!currentDoc) return;
        nodePositions = computeAutoLayout(currentDoc);
        savePositions();
        renderGraph();
    });

    $root.find(".hg-fit").on("click", () => {
        panX = 48;
        panY = 48;
        zoom = 0.88;
        applyTransform();
    });

    $canvas.on("mousedown", function (e) {
        if ($(e.target).closest(".hg-node, .hg-pin-out, .hg-modal").length > 0 && e.button === 0) {
            return;
        }
        isPanning = true;
        panStartMouse = { x: e.clientX, y: e.clientY };
        panStartOffset = { x: panX, y: panY };
        $canvas.addClass("is-panning");
        e.preventDefault();
    });

    $(window).on("mousemove.hearthGraph", function (e) {
        if (isPanning) {
            panX = panStartOffset.x + (e.clientX - panStartMouse.x);
            panY = panStartOffset.y + (e.clientY - panStartMouse.y);
            applyTransform();
            return;
        }

        if (draggingNode) {
            const dx = (e.clientX - draggingNode.startMouseX) / zoom;
            const dy = (e.clientY - draggingNode.startMouseY) / zoom;
            const nx = Math.round(draggingNode.origX + dx);
            const ny = Math.round(draggingNode.origY + dy);
            nodePositions[draggingNode.knotName] = { x: nx, y: ny };
            draggingNode.$el.css({ left: `${nx}px`, top: `${ny}px` });
            drawAllWires();
            return;
        }

        if (draggingWire) {
            const pt = clientToWorld(e.clientX, e.clientY);
            const d = makeBezierPath(draggingWire.startX, draggingWire.startY, pt.x, pt.y);
            draggingWire.tempPathEl.setAttribute("d", d);
        }
    });

    $(window).on("mouseup.hearthGraph", function (e) {
        if (isPanning) {
            isPanning = false;
            $root.find(".hg-canvas").removeClass("is-panning");
        }

        if (draggingNode) {
            draggingNode = null;
            savePositions();
        }

        if (draggingWire) {
            const $dropNode = $(e.target).closest(".hg-node");
            const $dropEnd = $(e.target).closest(".hg-end-pill");
            let newTarget = null;
            if ($dropEnd.length > 0) {
                newTarget = "END";
            } else if ($dropNode.length > 0) {
                newTarget = $dropNode.attr("data-knot");
            }

            if (draggingWire.tempPathEl && draggingWire.tempPathEl.parentNode) {
                draggingWire.tempPathEl.parentNode.removeChild(draggingWire.tempPathEl);
            }

            if (newTarget && currentDoc) {
                const srcKnot = currentDoc.knots.find(k => k.name === draggingWire.fromKnot);
                if (srcKnot) {
                    if (draggingWire.choiceIdx !== null && srcKnot.choices[draggingWire.choiceIdx]) {
                        srcKnot.choices[draggingWire.choiceIdx].target = newTarget;
                    } else {
                        srcKnot.divert = newTarget;
                    }
                    commitDocToEditor();
                }
            }
            draggingWire = null;
        }
    });

    $canvas.on("wheel", function (e) {
        if ($(e.target).closest(".hg-node-items").length > 0) {
            const el = $(e.target).closest(".hg-node-items")[0];
            if (el.scrollHeight > el.clientHeight && !e.ctrlKey) {
                return; // let tall nodes scroll
            }
        }
        e.preventDefault();
        const orig = e.originalEvent;
        const factor = orig.deltaY < 0 ? 1.09 : 0.91;
        const nextZoom = Math.min(1.75, Math.max(0.32, zoom * factor));

        const rect = $canvas[0].getBoundingClientRect();
        const cx = orig.clientX - rect.left;
        const cy = orig.clientY - rect.top;

        panX = cx - ((cx - panX) / zoom) * nextZoom;
        panY = cy - ((cy - panY) / zoom) * nextZoom;
        zoom = nextZoom;
        applyTransform();
    });
}

function clientToWorld(clientX, clientY) {
    const rect = $root.find(".hg-canvas")[0].getBoundingClientRect();
    return {
        x: (clientX - rect.left - panX) / zoom,
        y: (clientY - rect.top - panY) / zoom,
    };
}

function applyTransform() {
    if (!$viewport) return;
    $viewport.css("transform", `translate(${panX}px, ${panY}px) scale(${zoom})`);
}

function loadInkFileIntoGraph(inkFile) {
    if (!inkFile) return;
    const switchedFile = currentInkFile !== inkFile;
    currentInkFile = inkFile;
    currentDoc = parseInkDocument(inkFile.getValue());

    if (switchedFile) {
        const saved = loadSavedPositions(inkFile);
        const auto = computeAutoLayout(currentDoc);
        nodePositions = Object.assign({}, auto, saved);
    } else {
        const auto = computeAutoLayout(currentDoc);
        for (const k of currentDoc.knots) {
            if (!nodePositions[k.name]) nodePositions[k.name] = auto[k.name] || { x: 80, y: 80 };
        }
    }

    if (!$root || $root.hasClass("hidden")) return;
    renderGraph();
}

function renderGraph() {
    if (!$root || !currentDoc) return;
    $nodesLayer.empty();
    while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);

    applyTransform();

    if (currentDoc.includes && currentDoc.includes.length > 0 && currentDoc.knots.length <= 1) {
    }

    let maxX = 400;
    let avgY = 180;
    let ySum = 0;

    currentDoc.knots.forEach((knot) => {
        const pos = nodePositions[knot.name] || { x: 80, y: 80 };
        nodePositions[knot.name] = pos;
        if (pos.x + 420 > maxX) maxX = pos.x + 420;
        ySum += pos.y;

        const isEntry = currentDoc.entryDivert === knot.name || (!currentDoc.entryDivert && currentDoc.knots[0] === knot);
        const isPlaying = activePlayingKnot === knot.name;

        const $node = $(`
            <div class="hg-node ${isEntry ? "is-entry" : ""} ${isPlaying ? "is-playing" : ""}" data-knot="${escapeAttr(knot.name)}" style="left:${pos.x}px; top:${pos.y}px;">
                <div class="hg-pin-in" title="Incoming branch target"></div>
                <div class="hg-node-header">
                    <span class="hg-entry-dot" title="${isEntry ? "Entry Knot" : "Click to set as Entry Knot"}">${isEntry ? "start" : "node"}</span>
                    <span class="hg-knot-title" title="Click to rename knot">${escapeHtml(knot.name)}</span>
                    <div class="hg-node-actions">
                        <button class="hg-icon-btn hg-play-knot" title="Playtest from this knot">▶</button>
                        <button class="hg-icon-btn hg-jump-code" title="Jump to line in text editor">✎</button>
                        <button class="hg-icon-btn hg-del-knot" title="Delete knot">×</button>
                    </div>
                </div>
                <div class="hg-node-items"></div>
                <div class="hg-node-add-bar">
                    <button class="hg-mini-btn hg-add-dialogue">+ line</button>
                    <button class="hg-mini-btn hg-add-prose">+ prose</button>
                    <button class="hg-mini-btn hg-add-choice">+ choice</button>
                </div>
                <div class="hg-node-outputs"></div>
            </div>
        `);

        $node.find(".hg-node-header").on("mousedown", function (e) {
            if ($(e.target).closest("button, .hg-knot-title, .hg-entry-dot").length > 0) return;
            draggingNode = {
                knotName: knot.name,
                startMouseX: e.clientX,
                startMouseY: e.clientY,
                origX: pos.x,
                origY: pos.y,
                $el: $node,
            };
            e.preventDefault();
        });

        $node.find(".hg-entry-dot").on("click", () => {
            currentDoc.entryDivert = knot.name;
            commitDocToEditor();
        });

        $node.find(".hg-knot-title").on("click", () => {
            openKnotRenameModal(knot);
        });

        $node.find(".hg-play-knot").on("click", () => callbacks.onPlayKnot(knot.name));
        $node.find(".hg-jump-code").on("click", () => callbacks.onJumpToLine(knot.startLine || 1));
        $node.find(".hg-del-knot").on("click", () => {
            if (currentDoc.knots.length <= 1) return;
            currentDoc.knots = currentDoc.knots.filter(k => k !== knot);
            if (currentDoc.entryDivert === knot.name) {
                currentDoc.entryDivert = currentDoc.knots[0].name;
            }
            delete nodePositions[knot.name];
            savePositions();
            commitDocToEditor();
        });

        const $items = $node.find(".hg-node-items");
        knot.items.forEach((item, itemIdx) => {
            if (item.type === "comment") return;
            const $row = $(`<div class="hg-item hg-item-${item.type}" title="Click to edit · Alt+Click to play from here"></div>`);
            if (item.type === "slug") {
                const lines = (item.text || "").split(/\r?\n/).filter(Boolean).slice(0, 2);
                $row.append(`<div class="hg-slug">${lines.map(l => `<div>${escapeHtml(l)}</div>`).join("") || "[SCENE]"}</div>`);
            } else if (item.type === "quest") {
                const q = textToQuest(item.text, item.questStatus);
                const qMeta = getQuestStatusMeta(q.status);
                const objs = q.objectives.filter(o => o.text).map(o => {
                    const stMeta = getObjectiveStateMeta(o.state);
                    return `<li class="is-${stMeta.key}"><span class="hg-quest-mark">${stMeta.icon}</span>${escapeHtml(o.text)}</li>`;
                }).join("");
                $row.append(`
                    <div class="hg-quest" data-tone="${qMeta.tone}">
                        <div class="hg-quest-head"><span class="hg-quest-badge">${escapeHtml(qMeta.label)}</span>${escapeHtml(q.title || "Untitled")}</div>
                        ${objs ? `<ul class="hg-quest-list">${objs}</ul>` : ""}
                    </div>
                `);
            } else if (item.type === "dialogue") {
                const spkColor = SPEAKER_COLORS[item.speaker] || "#e2e8f0";
                const kv = (item.tags && item.tags.kv) || {};
                const metaBits = [];
                if (kv.pause !== undefined) metaBits.push(`${kv.pause}s`);
                if (kv.cam) metaBits.push(`cam:${kv.cam}`);
                $row.append(`
                    <div class="hg-item-top">
                        <span class="hg-spk" style="color:${spkColor}">${escapeHtml(item.speaker.replace(/_/g, " "))}</span>
                        <span class="hg-item-tags">${escapeHtml(metaBits.join(" "))}</span>
                    </div>
                    <div class="hg-sub">${(item.text || "").split(/\r?\n/).map(markdownLineToPlayerHtml).join("<br>")}</div>
                `);
            } else {
                $row.append(`<div class="hg-prose">${(item.text || "").split(/\r?\n/).map(markdownLineToPlayerHtml).join("<br>")}</div>`);
            }

            $row.on("click", (e) => {
                if (e.altKey) {
                    let raw = item.text;
                    if (item.type === "dialogue") raw = `${item.speaker}: ${item.text}`;
                    else if (item.type === "slug") raw = `[${serializeSlugInner(item.text)}]`;
                    else if (item.type === "quest") raw = `[${serializeQuestInner(item.text, item.questStatus)}]`;
                    callbacks.onScrubLineText(raw);
                    return;
                }
                openItemEditorModal(knot, itemIdx);
            });
            $items.append($row);
        });

        $node.find(".hg-add-dialogue").on("click", () => {
            knot.items.push({
                type: "dialogue",
                speaker: "HENRY",
                text: "...",
                tags: { kv: { pause: "0.3" }, flags: new Set(), rawTags: [] },
            });
            commitDocToEditor();
            openItemEditorModal(currentDoc.knots.find(k => k.name === knot.name), knot.items.length - 1);
        });

        $node.find(".hg-add-prose").on("click", () => {
            knot.items.push({
                type: "prose",
                text: "A quiet beat.",
                tags: { kv: {}, flags: new Set(), rawTags: [] },
            });
            commitDocToEditor();
            openItemEditorModal(currentDoc.knots.find(k => k.name === knot.name), knot.items.length - 1);
        });

        $node.find(".hg-add-choice").on("click", () => {
            knot.choices.push({
                sticky: true,
                text: "New choice",
                target: "END",
                tags: { kv: {}, flags: new Set(), rawTags: [] },
            });
            commitDocToEditor();
            openChoiceEditorModal(currentDoc.knots.find(k => k.name === knot.name), knot.choices.length - 1);
        });

        const $outs = $node.find(".hg-node-outputs");
        if (knot.choices && knot.choices.length > 0) {
            knot.choices.forEach((ch, cIdx) => {
                const $outRow = $(`
                    <div class="hg-out-row is-choice" data-choice-idx="${cIdx}">
                        <span class="hg-choice-pill" title="Click to edit choice">› ${escapeHtml(ch.text)}</span>
                        <span class="hg-target-label">${escapeHtml(ch.target || "END")}</span>
                        <div class="hg-pin-out" data-knot="${escapeAttr(knot.name)}" data-choice="${cIdx}" title="Drag wire to connect to another knot"></div>
                    </div>
                `);
                $outRow.find(".hg-choice-pill, .hg-target-label").on("click", () => openChoiceEditorModal(knot, cIdx));
                bindWireDragStart($outRow.find(".hg-pin-out"), knot.name, cIdx);
                $outs.append($outRow);
            });
        } else {
            const target = knot.divert || "END";
            const $outRow = $(`
                <div class="hg-out-row is-divert">
                    <span class="hg-divert-label">Next → ${escapeHtml(target)}</span>
                    <div class="hg-pin-out" data-knot="${escapeAttr(knot.name)}" data-choice="" title="Drag wire to connect to another knot or END"></div>
                </div>
            `);
            $outRow.find(".hg-divert-label").on("click", () => openDivertEditorModal(knot));
            bindWireDragStart($outRow.find(".hg-pin-out"), knot.name, null);
            $outs.append($outRow);
        }

        $nodesLayer.append($node);
    });

    // dummy END node on the right so wires can drop on it
    if (currentDoc.knots.length > 0) {
        avgY = Math.round(ySum / currentDoc.knots.length);
        const $endNode = $(`
            <div class="hg-end-pill" style="left:${maxX + 60}px; top:${avgY + 40}px;" title="Drop any wire here to end the conversation (END)">
                <div class="hg-pin-in"></div>
                <span>END</span>
            </div>
        `);
        $nodesLayer.append($endNode);
    }

    // wait a tick so dom heights settle b4 drawing wires
    requestAnimationFrame(drawAllWires);
}

function bindWireDragStart($pin, knotName, choiceIdx) {
    $pin.on("mousedown", function (e) {
        e.preventDefault();
        e.stopPropagation();
        const center = getPinWorldCenter($pin[0]);
        const tempPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        tempPath.setAttribute("class", "hg-wire hg-wire-dragging");
        tempPath.setAttribute("d", makeBezierPath(center.x, center.y, center.x, center.y));
        svgEl.appendChild(tempPath);

        draggingWire = {
            fromKnot: knotName,
            choiceIdx,
            startX: center.x,
            startY: center.y,
            tempPathEl: tempPath,
        };
    });
}

function getPinWorldCenter(domEl) {
    const vpRect = $viewport[0].getBoundingClientRect();
    const r = domEl.getBoundingClientRect();
    return {
        x: (r.left + r.width / 2 - vpRect.left) / zoom,
        y: (r.top + r.height / 2 - vpRect.top) / zoom,
    };
}

function makeBezierPath(x1, y1, x2, y2) {
    const dx = Math.max(60, Math.abs(x2 - x1) * 0.5);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function drawAllWires() {
    if (!svgEl || !currentDoc || !$root || $root.hasClass("hidden")) return;
    const keepEl = draggingWire ? draggingWire.tempPathEl : null;
    Array.from(svgEl.children).forEach(ch => {
        if (ch !== keepEl) svgEl.removeChild(ch);
    });

    const $endPin = $nodesLayer.find(".hg-end-pill .hg-pin-in");

    currentDoc.knots.forEach((knot) => {
        const $srcNode = $nodesLayer.find(`.hg-node[data-knot="${knot.name}"]`);
        if ($srcNode.length === 0) return;

        if (knot.choices && knot.choices.length > 0) {
            knot.choices.forEach((ch, cIdx) => {
                const $outPin = $srcNode.find(`.hg-pin-out[data-choice="${cIdx}"]`);
                if ($outPin.length === 0) return;
                const target = ch.target || "END";
                let $inPin = null;
                let isEnd = false;
                if (target === "END" || target === "DONE") {
                    $inPin = $endPin;
                    isEnd = true;
                } else {
                    $inPin = $nodesLayer.find(`.hg-node[data-knot="${target}"] .hg-pin-in`);
                }
                if ($inPin && $inPin.length > 0) {
                    appendWire($outPin[0], $inPin[0], isEnd ? "end" : "choice");
                }
            });
        } else {
            const $outPin = $srcNode.find(".hg-out-row.is-divert .hg-pin-out");
            const target = knot.divert || "END";
            if ($outPin.length > 0) {
                let $inPin = null;
                let isEnd = false;
                if (target === "END" || target === "DONE") {
                    $inPin = $endPin;
                    isEnd = true;
                } else {
                    $inPin = $nodesLayer.find(`.hg-node[data-knot="${target}"] .hg-pin-in`);
                }
                if ($inPin && $inPin.length > 0) {
                    appendWire($outPin[0], $inPin[0], isEnd ? "end" : "divert");
                }
            }
        }
    });
}

function appendWire(outEl, inEl, kind) {
    const p1 = getPinWorldCenter(outEl);
    const p2 = getPinWorldCenter(inEl);
    const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
    pathEl.setAttribute("class", `hg-wire hg-wire-${kind}`);
    pathEl.setAttribute("d", makeBezierPath(p1.x, p1.y, p2.x, p2.y));
    svgEl.appendChild(pathEl);
}

function openItemEditorModal(knot, itemIdx) {
    if (!knot || !knot.items[itemIdx]) return;
    const item = knot.items[itemIdx];
    const kv = (item.tags && item.tags.kv) || {};

    const $backdrop = $root.find(".hg-modal-backdrop");
    const $modal = $root.find(".hg-modal");

    $modal.html(`
        <div class="hgm-title">Edit Beat in <code>${escapeHtml(knot.name)}</code></div>
        <div class="hgm-row">
            <label>Block Type</label>
            <select id="hgm-type">
                <option value="dialogue" ${item.type === "dialogue" ? "selected" : ""}>Spoken Dialogue (SPEAKER: Subtitle)</option>
                <option value="prose" ${item.type === "prose" ? "selected" : ""}>Narrator / Book Prose (Stage & Reading Only)</option>
                <option value="slug" ${item.type === "slug" ? "selected" : ""}>Scene Heading (1–2 lines)</option>
                <option value="quest" ${item.type === "quest" ? "selected" : ""}>Quest Header (Title + bullets per line)</option>
            </select>
        </div>
        <div class="hgm-row hgm-quest-status-row ${item.type !== "quest" ? "hidden" : ""}">
            <label>Quest Event</label>
            <select id="hgm-quest-status">
                ${QUEST_STATUSES.map(s => `<option value="${s.key}" ${(item.questStatus || "new") === s.key ? "selected" : ""}>${s.label}</option>`).join("")}
            </select>
        </div>
        <div class="hgm-row hgm-speaker-row ${item.type !== "dialogue" ? "hidden" : ""}">
            <label>Speaker</label>
            <div class="hgm-inline">
                <select id="hgm-speaker-preset">
                    <option value="">Custom...</option>
                    ${["HENRY", "ELENA", "CLAIRE", "SOPHIE", "THE_OLD_MAN"].map(s => `<option value="${s}" ${item.speaker === s ? "selected" : ""}>${s}</option>`).join("")}
                </select>
                <input type="text" id="hgm-speaker" value="${escapeAttr(item.speaker || "HENRY")}" placeholder="SPEAKER_NAME"/>
            </div>
        </div>
        <div class="hgm-row">
            <label>Text</label>
            <textarea id="hgm-text" rows="3">${escapeHtml(item.text)}</textarea>
        </div>
        <div class="hgm-grid">
            <div><label>Post Pause (s)</label><input type="text" id="hgm-pause" value="${escapeAttr(kv.pause || "")}" placeholder="0.3"/></div>
            <div><label>Duration Override (s)</label><input type="text" id="hgm-dur" value="${escapeAttr(kv.dur || "")}" placeholder="auto"/></div>
            <div><label>Voice Offset (s)</label><input type="text" id="hgm-vo" value="${escapeAttr(kv.voice_offset || "")}" placeholder="0.0 (- interrupts)"/></div>
            <div><label>Line ID</label><input type="text" id="hgm-id" value="${escapeAttr(kv.id || "")}" placeholder="auto"/></div>
            <div><label>Camera Tag</label><input type="text" id="hgm-cam" value="${escapeAttr(kv.cam || "")}" placeholder="Bench_Master"/></div>
            <div><label>Cam Blend (s)</label><input type="text" id="hgm-blend" value="${escapeAttr(kv.blend || "")}" placeholder="0.0"/></div>
            <div><label>Somatic Tag</label><input type="text" id="hgm-somatic" value="${escapeAttr(kv.somatic || "")}" placeholder="Claire.Shiver"/></div>
            <div><label>Custom Event</label><input type="text" id="hgm-event" value="${escapeAttr(kv.event || "")}" placeholder="StartAlphabetPrompt_A"/></div>
        </div>
        <div class="hgm-footer">
            <div class="hgm-left-btns">
                <button class="hg-btn hgm-up" ${itemIdx === 0 ? "disabled" : ""}>↑ Up</button>
                <button class="hg-btn hgm-down" ${itemIdx >= knot.items.length - 1 ? "disabled" : ""}>↓ Down</button>
                <button class="hg-btn hg-danger hgm-delete">Delete</button>
            </div>
            <div class="hgm-right-btns">
                <button class="hg-btn hgm-cancel">Cancel</button>
                <button class="hg-btn hg-primary hgm-save">Save</button>
            </div>
        </div>
    `);

    $backdrop.removeClass("hidden");
    $modal.find("#hgm-text").focus();

    $modal.find("#hgm-type").on("change", function () {
        $modal.find(".hgm-speaker-row").toggleClass("hidden", $(this).val() !== "dialogue");
        $modal.find(".hgm-quest-status-row").toggleClass("hidden", $(this).val() !== "quest");
    });

    $modal.find("#hgm-speaker-preset").on("change", function () {
        const v = $(this).val();
        if (v) $modal.find("#hgm-speaker").val(v);
    });

    $modal.find(".hgm-cancel").on("click", () => $backdrop.addClass("hidden"));

    $modal.find(".hgm-up").on("click", () => {
        if (itemIdx > 0) {
            const tmp = knot.items[itemIdx - 1];
            knot.items[itemIdx - 1] = knot.items[itemIdx];
            knot.items[itemIdx] = tmp;
            $backdrop.addClass("hidden");
            commitDocToEditor();
        }
    });

    $modal.find(".hgm-down").on("click", () => {
        if (itemIdx < knot.items.length - 1) {
            const tmp = knot.items[itemIdx + 1];
            knot.items[itemIdx + 1] = knot.items[itemIdx];
            knot.items[itemIdx] = tmp;
            $backdrop.addClass("hidden");
            commitDocToEditor();
        }
    });

    $modal.find(".hgm-delete").on("click", () => {
        knot.items.splice(itemIdx, 1);
        $backdrop.addClass("hidden");
        commitDocToEditor();
    });

    $modal.find(".hgm-save").on("click", () => {
        item.type = $modal.find("#hgm-type").val();
        if (item.type === "dialogue") {
            item.speaker = ($modal.find("#hgm-speaker").val() || "HENRY").trim().toUpperCase().replace(/\s+/g, "_");
        } else {
            delete item.speaker;
        }
        const rawText = ($modal.find("#hgm-text").val() || "").replace(/\r\n/g, "\n");
        if (item.type === "slug") {
            const lines = rawText.split("\n").map(s => s.trim()).filter(Boolean).slice(0, 2);
            item.text = lines.join("\n");
        } else if (item.type === "quest") {
            item.questStatus = $modal.find("#hgm-quest-status").val() || "new";
            const lines = rawText.split("\n").map(s => s.trim());
            item.text = lines.join("\n");
        } else {
            item.text = rawText.replace(/\n/g, " ").trim();
        }

        if (!item.tags) item.tags = { kv: {}, flags: new Set(), rawTags: [] };
        const setOrDel = (k, val) => {
            const v = (val || "").trim();
            if (v) item.tags.kv[k] = v;
            else delete item.tags.kv[k];
        };
        setOrDel("pause", $modal.find("#hgm-pause").val());
        setOrDel("dur", $modal.find("#hgm-dur").val());
        setOrDel("voice_offset", $modal.find("#hgm-vo").val());
        setOrDel("id", $modal.find("#hgm-id").val());
        setOrDel("cam", $modal.find("#hgm-cam").val());
        setOrDel("blend", $modal.find("#hgm-blend").val());
        setOrDel("somatic", $modal.find("#hgm-somatic").val());
        setOrDel("event", $modal.find("#hgm-event").val());

        $backdrop.addClass("hidden");
        commitDocToEditor();
    });
}

function openChoiceEditorModal(knot, cIdx) {
    const ch = knot.choices[cIdx];
    if (!ch) return;
    const ckv = (ch.tags && ch.tags.kv) || {};
    const knotOptions = ["END", ...currentDoc.knots.map(k => k.name)];

    const $backdrop = $root.find(".hg-modal-backdrop");
    const $modal = $root.find(".hg-modal");

    $modal.html(`
        <div class="hgm-title">Edit Player Choice in <code>${escapeHtml(knot.name)}</code></div>
        <div class="hgm-row">
            <label>Choice Prompt Text</label>
            <input type="text" id="hgc-text" value="${escapeAttr(ch.text)}"/>
        </div>
        <div class="hgm-row">
            <label>Target Knot (->)</label>
            <select id="hgc-target">
                ${knotOptions.map(k => `<option value="${escapeAttr(k)}" ${ch.target === k ? "selected" : ""}>${escapeHtml(k)}</option>`).join("")}
            </select>
        </div>
        <div class="hgm-grid">
            <div><label>Choice ID</label><input type="text" id="hgc-id" value="${escapeAttr(ckv.id || "")}" placeholder="auto"/></div>
            <div><label>Story Choice Tag</label><input type="text" id="hgc-tag" value="${escapeAttr(ckv.tag || "")}" placeholder="Story.Act1.CaveCamp"/></div>
            <div><label>Claire Affection Δ</label><input type="text" id="hgc-aff" value="${escapeAttr(ckv.affection || "")}" placeholder="0"/></div>
            <div><label>Condition Tag</label><input type="text" id="hgc-cond" value="${escapeAttr(ckv.cond || "")}" placeholder="optional"/></div>
            <div><label>Required Item</label><input type="text" id="hgc-item" value="${escapeAttr(ckv.item || "")}" placeholder="DA_Axe"/></div>
            <div><label>Silence Option?</label>
                <select id="hgc-silence">
                    <option value="" ${!ckv.silence ? "selected" : ""}>No</option>
                    <option value="true" ${ckv.silence === "true" ? "selected" : ""}>Yes (Silence)</option>
                </select>
            </div>
        </div>
        <div class="hgm-footer">
            <div class="hgm-left-btns">
                <button class="hg-btn hg-danger hgc-delete">Delete Choice</button>
            </div>
            <div class="hgm-right-btns">
                <button class="hg-btn hgc-cancel">Cancel</button>
                <button class="hg-btn hg-primary hgc-save">Save</button>
            </div>
        </div>
    `);

    $backdrop.removeClass("hidden");
    $modal.find("#hgc-text").focus();
    $modal.find(".hgc-cancel").on("click", () => $backdrop.addClass("hidden"));

    $modal.find(".hgc-delete").on("click", () => {
        knot.choices.splice(cIdx, 1);
        if (knot.choices.length === 0 && !knot.divert) knot.divert = "END";
        $backdrop.addClass("hidden");
        commitDocToEditor();
    });

    $modal.find(".hgc-save").on("click", () => {
        ch.text = ($modal.find("#hgc-text").val() || "...").trim();
        ch.target = $modal.find("#hgc-target").val() || "END";
        if (!ch.tags) ch.tags = { kv: {}, flags: new Set(), rawTags: [] };
        const setOrDel = (k, val) => {
            const v = (val || "").trim();
            if (v) ch.tags.kv[k] = v;
            else delete ch.tags.kv[k];
        };
        setOrDel("id", $modal.find("#hgc-id").val());
        setOrDel("tag", $modal.find("#hgc-tag").val());
        setOrDel("affection", $modal.find("#hgc-aff").val());
        setOrDel("cond", $modal.find("#hgc-cond").val());
        setOrDel("item", $modal.find("#hgc-item").val());
        setOrDel("silence", $modal.find("#hgc-silence").val());

        $backdrop.addClass("hidden");
        commitDocToEditor();
    });
}

function openDivertEditorModal(knot) {
    const knotOptions = ["END", ...currentDoc.knots.filter(k => k !== knot).map(k => k.name)];
    const $backdrop = $root.find(".hg-modal-backdrop");
    const $modal = $root.find(".hg-modal");

    $modal.html(`
        <div class="hgm-title">Set Next Target for <code>${escapeHtml(knot.name)}</code></div>
        <div class="hgm-row">
            <label>Jump to (->)</label>
            <select id="hgd-target">
                ${knotOptions.map(k => `<option value="${escapeAttr(k)}" ${(knot.divert || "END") === k ? "selected" : ""}>${escapeHtml(k)}</option>`).join("")}
            </select>
        </div>
        <div class="hgm-footer">
            <div></div>
            <div class="hgm-right-btns">
                <button class="hg-btn hgd-cancel">Cancel</button>
                <button class="hg-btn hg-primary hgd-save">Save</button>
            </div>
        </div>
    `);
    $backdrop.removeClass("hidden");
    $modal.find(".hgd-cancel").on("click", () => $backdrop.addClass("hidden"));
    $modal.find(".hgd-save").on("click", () => {
        knot.divert = $modal.find("#hgd-target").val() || "END";
        $backdrop.addClass("hidden");
        commitDocToEditor();
    });
}

function openKnotRenameModal(knot) {
    const $backdrop = $root.find(".hg-modal-backdrop");
    const $modal = $root.find(".hg-modal");
    $modal.html(`
        <div class="hgm-title">Rename Knot</div>
        <div class="hgm-row">
            <label>Knot Identifier (letters, numbers, underscores)</label>
            <input type="text" id="hgk-name" value="${escapeAttr(knot.name)}"/>
        </div>
        <div class="hgm-footer">
            <div></div>
            <div class="hgm-right-btns">
                <button class="hg-btn hgk-cancel">Cancel</button>
                <button class="hg-btn hg-primary hgk-save">Rename</button>
            </div>
        </div>
    `);
    $backdrop.removeClass("hidden");
    $modal.find("#hgk-name").focus();
    $modal.find(".hgk-cancel").on("click", () => $backdrop.addClass("hidden"));
    $modal.find(".hgk-save").on("click", () => {
        const raw = ($modal.find("#hgk-name").val() || "").trim().replace(/[^A-Za-z0-9_]/g, "_");
        if (!raw || raw === knot.name) {
            $backdrop.addClass("hidden");
            return;
        }
        const oldName = knot.name;
        knot.name = raw;
        if (nodePositions[oldName]) {
            nodePositions[raw] = nodePositions[oldName];
            delete nodePositions[oldName];
            savePositions();
        }
        if (currentDoc.entryDivert === oldName) currentDoc.entryDivert = raw;
        for (const k of currentDoc.knots) {
            if (k.divert === oldName) k.divert = raw;
            for (const c of k.choices) {
                if (c.target === oldName) c.target = raw;
            }
        }
        $backdrop.addClass("hidden");
        commitDocToEditor();
    });
}

function commitDocToEditor() {
    if (!currentDoc) return;
    const serialized = serializeInkDocument(currentDoc);
    isApplyingGraphEdit = true;
    callbacks.onApplyInkText(serialized);
    isApplyingGraphEdit = false;
    currentDoc = parseInkDocument(serialized);
    renderGraph();
}

function setVisible(visible) {
    if (!$root) return;
    $root.toggleClass("hidden", !visible);
    if (visible && currentInkFile) {
        currentDoc = parseInkDocument(currentInkFile.getValue());
        renderGraph();
    }
}

function setActivePlayingKnot(knotName) {
    if (activePlayingKnot === knotName) return;
    activePlayingKnot = knotName;
    if (!$root || $root.hasClass("hidden")) return;
    $nodesLayer.find(".hg-node").removeClass("is-playing");
    if (knotName) {
        $nodesLayer.find(`.hg-node[data-knot="${knotName}"]`).addClass("is-playing");
    }
}

function escapeHtml(s) {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, "&#39;");
}

module.exports = {
    HearthGraph: {
        mountGraph,
        setCallbacks: (cb) => { callbacks = Object.assign(callbacks, cb); },
        loadInkFileIntoGraph,
        setVisible,
        setActivePlayingKnot,
        refreshWires: drawAllWires,
        isApplyingEdit: () => isApplyingGraphEdit,
    },
};
