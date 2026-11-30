const $ = window.jQuery = require("../jquery-2.2.3.min.js");
const { HearthPlayer } = require("./hearthPlayer.js");
const { HearthGraph } = require("./hearthGraph.js");
const { HearthWriter } = require("./hearthWriter.js");
const { parseInkDocument, serializeSlugInner, serializeQuestInner } = require("./hearthInkParser.js");

let localExtension = null;
try {
    localExtension = require("./localExtension.local.js");
} catch (_) {}

function initHearthStudio({ InkProject, EditorView, LiveCompiler, NavView }) {
    let savedView = window.localStorage.getItem("hearth_view_mode");
    if (!savedView || savedView === "text") savedView = "main";
    if (!["main", "raw", "graph", "split"].includes(savedView)) savedView = "main";
    let viewMode = savedView;
    let graphDebounceTimer = null;
    let writerDebounceTimer = null;
    let toastTimer = null;

    $(document).ready(() => {
        const $leftButtons = $("#toolbar .buttons.left");
        const $viewControls = $(`
            <div class="ht-divider"></div>
            <div class="ht-seg-group" id="hearth-view-controls">
                <button class="ht-seg-btn" data-view="main" title="Clean Writing Studio">main</button>
                <button class="ht-seg-btn" data-view="raw" title="Raw Ink Script Text">raw</button>
                <button class="ht-seg-btn" data-view="graph" title="Visual Branching Graph">graph</button>
                <button class="ht-seg-btn" data-view="split" title="Main Writer + Visual Graph Split">split</button>
            </div>
        `);
        $leftButtons.append($viewControls);

        const $rightButtons = $("#toolbar .buttons.right");
        if (localExtension && Array.isArray(localExtension.extraMetaFields)) {
            HearthWriter.setExtraMetaFields(localExtension.extraMetaFields);
        }

        $("body").append(`<div id="hearth-toast" class="hidden"></div>`);

        const $twopane = $(".twopane");
        HearthWriter.mountWriter($twopane);
        HearthGraph.mountGraph($twopane);
        HearthPlayer.mountPlayerChrome();

        // keep css var synced w/ split pane drag
        const splitDom = document.querySelector(".twopane > .split");
        let lastLeftWidth = null;
        let isDraggingSplit = false;
        const syncLeftPaneWidthVar = () => {
            const pct = (splitDom && splitDom.style.left) ? splitDom.style.left : "50%";
            if (pct !== lastLeftWidth) {
                lastLeftWidth = pct;
                $twopane[0].style.setProperty("--hearth-left-width", pct);
            }
        };
        if (splitDom) {
            $(splitDom).on("mousedown", () => { isDraggingSplit = true; });
        }
        $(document).on("mousemove", () => {
            if (isDraggingSplit) {
                syncLeftPaneWidthVar();
                HearthGraph.refreshWires();
            }
        });
        $(document).on("mouseup", () => {
            if (isDraggingSplit) {
                isDraggingSplit = false;
                requestAnimationFrame(() => { syncLeftPaneWidthVar(); HearthGraph.refreshWires(); });
            }
        });
        $(window).on("resize", () => requestAnimationFrame(() => { syncLeftPaneWidthVar(); HearthGraph.refreshWires(); }));

        function applyViewMode(newView) {
            if (!["main", "raw", "graph", "split"].includes(newView)) newView = "main";
            viewMode = newView;
            window.localStorage.setItem("hearth_view_mode", viewMode);
            $("#hearth-view-controls .ht-seg-btn").removeClass("active");
            $(`#hearth-view-controls .ht-seg-btn[data-view="${viewMode}"]`).addClass("active");

            $twopane.removeClass("hearth-view-text hearth-view-main hearth-view-raw hearth-view-graph hearth-view-split");
            $twopane.addClass(`hearth-view-${viewMode}`);

            syncLeftPaneWidthVar();
            const showWriter = viewMode === "main" || viewMode === "split";
            const showGraph = viewMode === "graph" || viewMode === "split";
            HearthWriter.setCompactInspector(viewMode === "split");
            HearthWriter.setVisible(showWriter);
            HearthGraph.setVisible(showGraph);

            const activeFile = InkProject.currentProject && InkProject.currentProject.activeInkFile;
            if (showWriter && activeFile) {
                HearthWriter.loadInkFile(activeFile);
            }
            if (showGraph && activeFile) {
                HearthGraph.loadInkFileIntoGraph(activeFile);
            }
            if (viewMode === "raw") {
                const aceEd = EditorView.getAceEditor && EditorView.getAceEditor();
                if (aceEd) setTimeout(() => aceEd.resize(), 50);
            }
            if (showGraph) {
                requestAnimationFrame(() => HearthGraph.refreshWires());
            }
        }

        $("#hearth-view-controls").on("click", ".ht-seg-btn", function () {
            applyViewMode($(this).attr("data-view"));
        });

        if (localExtension && typeof localExtension.mount === "function") {
            localExtension.mount({ $, InkProject, showToast, $rightButtons });
        }

        setTimeout(() => applyViewMode(viewMode), 150);
    });

    function showToast(msg, isError = false) {
        const $t = $("#hearth-toast");
        $t.text(msg).toggleClass("is-error", Boolean(isError)).removeClass("hidden");
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => $t.addClass("hidden"), isError ? 6500 : 4200);
    }

    function locateItemInProject(item) {
        const proj = InkProject.currentProject;
        if (!proj || !item) return null;

        const targetId = item.tags && item.tags.kv && item.tags.kv.id;
        const rawNeedle = (item.rawText || item.body || "").trim();

        const searchOrder = [proj.activeInkFile, ...proj.files.filter(f => f !== proj.activeInkFile)].filter(Boolean);

        for (const file of searchOrder) {
            const lines = file.getValue().replace(/\r\n/g, "\n").split("\n");
            let currentKnot = null;
            for (let idx = 0; idx < lines.length; idx++) {
                const trim = lines[idx].trim();
                const km = trim.match(/^===\s*([A-Za-z0-9_]+)\s*(?:===)?$/);
                if (km) {
                    currentKnot = km[1];
                    continue;
                }
                if (!trim || trim.startsWith("//")) continue;
                if (targetId && trim.includes(`#id:${targetId}`)) {
                    return { file, rowZero: idx, knotName: currentKnot };
                }
                const cleanLine = trim.split("#")[0].trim().replace(/^\[|\]$/g, "");
                if (rawNeedle && (cleanLine === rawNeedle || cleanLine === item.body)) {
                    return { file, rowZero: idx, knotName: currentKnot };
                }
            }
        }
        return null;
    }

    HearthPlayer.setCallbacks({
        onLineActive: (item) => {
            const loc = locateItemInProject(item);
            if (!loc) return;
            const proj = InkProject.currentProject;
            if (proj && loc.file === proj.activeInkFile) {
                EditorView.highlightPlayingLine(loc.rowZero);
            } else if (proj && proj.activeInkFile && proj.activeInkFile.includes && proj.activeInkFile.includes.length > 0) {
                // auto switch editor tab if we jumped out of a hub file
                proj.showInkFile(loc.file);
                setImmediate(() => EditorView.highlightPlayingLine(loc.rowZero));
            }
            HearthWriter.highlightPlayingLine(loc.knotName, item);
            HearthGraph.setActivePlayingKnot(loc.knotName);
        },
        onJumpToSource: (item) => {
            const loc = locateItemInProject(item);
            if (loc && InkProject.currentProject) {
                InkProject.currentProject.showInkFile(loc.file);
                if (viewMode === "main" || viewMode === "split") {
                    setTimeout(() => HearthWriter.jumpToLine(loc.rowZero + 1), 30);
                } else {
                    EditorView.gotoLine(loc.rowZero + 1, 0);
                }
            }
        },
    });

    HearthWriter.setCallbacks({
        onApplyInkText: (newText) => {
            const proj = InkProject.currentProject;
            if (!proj || !proj.activeInkFile) return;
            const aceSession = proj.activeInkFile.getAceSession();
            const cursor = EditorView.getCurrentCursorPos();
            aceSession.getDocument().setValue(newText);
            if (cursor) {
                const lineCount = aceSession.getLength();
                const safeRow = Math.min(cursor.row + 1, Math.max(1, lineCount));
                EditorView.gotoLine(safeRow, cursor.column);
            }
        },
        onPlayKnot: (knotName) => {
            playSpecificKnot(knotName);
        },
        onScrubItem: (knotName, item) => {
            if (!item) return;
            let rawLine = item.text || "";
            if (item.type === "dialogue") rawLine = `${item.speaker}: ${item.text}`;
            else if (item.type === "slug") rawLine = `[${serializeSlugInner(item.text)}]`;
            else if (item.type === "quest") rawLine = `[${serializeQuestInner(item.text, item.questStatus)}]`;
            if (HearthPlayer.scrubByRawLineText(rawLine)) {
                HearthWriter.highlightPlayingLine(knotName, item);
                HearthGraph.setActivePlayingKnot(knotName);
                return;
            }
            playSpecificKnot(knotName);
        },
        onOpenInclude: (incPath) => {
            const proj = InkProject.currentProject;
            if (!proj || !incPath) return;
            const norm = incPath.replace(/\\/g, "/");
            const base = norm.split("/").pop();
            const match = proj.files.find(f => {
                const rel = (f.relativePath ? f.relativePath() : "").replace(/\\/g, "/");
                const fname = f.filename ? f.filename() : "";
                return rel === norm || rel.endsWith("/" + norm) || fname === base;
            });
            if (match) {
                proj.showInkFile(match);
            }
        },
    });

    HearthGraph.setCallbacks({
        onApplyInkText: (newText) => {
            const proj = InkProject.currentProject;
            if (!proj || !proj.activeInkFile) return;
            const aceSession = proj.activeInkFile.getAceSession();
            const cursor = EditorView.getCurrentCursorPos();
            aceSession.getDocument().setValue(newText);
            if (cursor) EditorView.gotoLine(cursor.row + 1, cursor.column);
        },
        onPlayKnot: (knotName) => {
            playSpecificKnot(knotName);
        },
        onJumpToLine: (lineNum) => {
            if (viewMode === "graph") {
                $(".ht-seg-btn[data-view='split']").trigger("click");
                setTimeout(() => HearthWriter.jumpToLine(lineNum), 40);
            } else if (viewMode === "raw") {
                setTimeout(() => EditorView.gotoLine(lineNum, 0), 40);
            } else {
                HearthWriter.jumpToLine(lineNum);
            }
        },
        onScrubLineText: (rawText) => {
            HearthPlayer.scrubByRawLineText(rawText);
        },
    });

    function playSpecificKnot(knotName) {
        const proj = InkProject.currentProject;
        if (!proj || !knotName) return;
        HearthPlayer.prepareForExplicitPlay();
        // promote spare file to main first or inklecate wont compile it
        if (proj.activeInkFile && proj.activeInkFile.isSpare) {
            const abs = proj.activeInkFile.absolutePath();
            if (abs) {
                InkProject.loadProject(abs);
                setTimeout(() => LiveCompiler.playFromKnot(knotName), 250);
                return;
            }
        }
        LiveCompiler.playFromKnot(knotName);
    }

    function setFileAsMainById(fileId) {
        const proj = InkProject.currentProject;
        if (!proj) return;
        const targetFile = proj.inkFileWithId(fileId);
        if (!targetFile) return;
        const abs = targetFile.absolutePath();
        if (!abs) {
            showToast("Save the project first before switching Main file.", true);
            return;
        }
        if (proj.hasUnsavedChanges) {
            proj.save();
        }
        setTimeout(() => {
            InkProject.loadProject(abs);
            showToast(`Main Ink file set to ${targetFile.filename()}`, false);
        }, 120);
    }

    function handleEditorLineScrub(rowZero, lineText) {
        if (HearthPlayer.scrubByRawLineText(lineText)) {
            EditorView.highlightPlayingLine(rowZero);
            return;
        }
        const proj = InkProject.currentProject;
        if (!proj || !proj.activeInkFile) return;
        const doc = parseInkDocument(proj.activeInkFile.getValue());
        const lineNum = rowZero + 1;
        const knot = doc.knots.find(k => lineNum >= k.startLine && lineNum <= k.endLine);
        if (knot) {
            playSpecificKnot(knot.name);
        }
    }

    function notifyActiveFileChanged(inkFile) {
        EditorView.highlightPlayingLine(null);
        if (viewMode === "main" || viewMode === "split") {
            HearthWriter.loadInkFile(inkFile);
        }
        if (viewMode === "graph" || viewMode === "split") {
            HearthGraph.loadInkFileIntoGraph(inkFile);
        }
    }

    function notifyEditorTextChanged() {
        const fromWriter = HearthWriter.isApplyingEdit();
        const fromGraph = HearthGraph.isApplyingEdit();

        if (!fromGraph && (viewMode === "graph" || viewMode === "split")) {
            if (graphDebounceTimer) clearTimeout(graphDebounceTimer);
            graphDebounceTimer = setTimeout(() => {
                const proj = InkProject.currentProject;
                if (proj && proj.activeInkFile) {
                    HearthGraph.loadInkFileIntoGraph(proj.activeInkFile);
                }
            }, 200);
        }

        if (!fromWriter && (viewMode === "main" || viewMode === "split")) {
            if (writerDebounceTimer) clearTimeout(writerDebounceTimer);
            writerDebounceTimer = setTimeout(() => {
                const proj = InkProject.currentProject;
                if (proj && proj.activeInkFile) {
                    HearthWriter.loadInkFile(proj.activeInkFile);
                }
            }, 200);
        }
    }

    return {
        playSpecificKnot,
        setFileAsMainById,
        handleEditorLineScrub,
        notifyActiveFileChanged,
        notifyEditorTextChanged,
    };
}

module.exports = { initHearthStudio };
