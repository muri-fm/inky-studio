function parseSlugLines(rawInner) {
    return String(rawInner || "")
        .split("::")
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 2);
}

function serializeSlugInner(text) {
    return String(text || "")
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(" :: ");
}

function parseQuestInner(rawInner) {
    const body = String(rawInner || "").replace(/^QUEST\s*:\s*/i, "");
    const splitIdx = body.indexOf("::");
    if (splitIdx === -1) {
        return { title: body.trim(), objectives: [] };
    }
    const title = body.slice(0, splitIdx).trim();
    const objStr = body.slice(splitIdx + 2);
    const objectives = objStr.split("•").map(s => s.trim()).filter(Boolean);
    return { title, objectives };
}

function textToQuest(text) {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
    return {
        title: (lines[0] || "").trim(),
        objectives: lines.slice(1).map(s => s.replace(/^[•\-*]\s*/, "").trim()),
    };
}

function questToText(title, objectives) {
    const objs = Array.isArray(objectives) ? objectives : [];
    return [title || "", ...objs].join("\n");
}

function serializeQuestInner(text) {
    const { title, objectives } = textToQuest(text);
    const cleanObjs = objectives.filter(Boolean);
    return cleanObjs.length > 0
        ? `QUEST: ${title} :: ${cleanObjs.join(" • ")}`
        : `QUEST: ${title}`;
}

function parseTags(tagSegment) {
    const rawTags = [];
    const kv = {};
    const flags = new Set();
    if (!tagSegment) return { rawTags, kv, flags };

    const parts = tagSegment.split("#").map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        rawTags.push(part);
        const colonIdx = part.indexOf(":");
        if (colonIdx !== -1) {
            const key = part.slice(0, colonIdx).trim().toLowerCase();
            const val = part.slice(colonIdx + 1).trim();
            kv[key] = val;
        } else {
            flags.add(part.toLowerCase());
        }
    }
    return { rawTags, kv, flags };
}

function splitContentAndTags(line) {
    let cleanLine = line;
    const commentIdx = cleanLine.indexOf("//");
    let trailingComment = "";
    if (commentIdx !== -1) {
        trailingComment = cleanLine.slice(commentIdx).trim();
        cleanLine = cleanLine.slice(0, commentIdx);
    }
    const hashIdx = cleanLine.indexOf("#");
    if (hashIdx === -1) {
        return { text: cleanLine.trim(), tags: parseTags(""), trailingComment };
    }
    const textPart = cleanLine.slice(0, hashIdx).trim();
    const tagPart = cleanLine.slice(hashIdx);
    return { text: textPart, tags: parseTags(tagPart), trailingComment };
}

function serializeTags(tagsObj) {
    if (!tagsObj) return "";
    const out = [];
    const order = [
        "id", "dur", "pause", "voice_offset", "cam", "blend", "cam_offset",
        "somatic", "event", "timer", "timeout", "immediate", "choice_delay",
        "skip", "tag", "affection", "silence", "cond", "item", "qty", "consume", "task"
    ];
    const seen = new Set();
    const kv = tagsObj.kv || {};
    for (const k of order) {
        if (kv[k] !== undefined && kv[k] !== "" && kv[k] !== null) {
            out.push(`#${k}:${kv[k]}`);
            seen.add(k);
        }
    }
    for (const [k, v] of Object.entries(kv)) {
        if (!seen.has(k) && v !== undefined && v !== "" && v !== null) {
            out.push(`#${k}:${v}`);
        }
    }
    if (tagsObj.flags) {
        for (const fl of tagsObj.flags) {
            out.push(`#${fl}`);
        }
    }
    return out.length ? " " + out.join(" ") : "";
}

function parseInkDocument(sourceText) {
    const lines = (sourceText || "").replace(/\r\n/g, "\n").split("\n");
    const doc = {
        meta: {},
        headerComments: [],
        includes: [],
        entryDivert: null,
        knots: [],
    };

    let currentKnot = null;
    let inHeader = true;

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        const lineNum = i + 1;

        const knotMatch = trimmed.match(/^===\s*([A-Za-z0-9_]+)\s*(?:===)?$/);
        if (knotMatch) {
            inHeader = false;
            if (currentKnot) currentKnot.endLine = lineNum - 1;
            currentKnot = {
                name: knotMatch[1],
                startLine: lineNum,
                endLine: lines.length,
                items: [],
                choices: [],
                divert: null,
            };
            doc.knots.push(currentKnot);
            continue;
        }

        if (inHeader && !currentKnot) {
            const metaMatch = trimmed.match(/^\/\/\s*@([A-Za-z0-9_]+)\s*:\s*(.+)$/);
            if (metaMatch) {
                doc.meta[metaMatch[1].toLowerCase()] = metaMatch[2].trim();
                continue;
            }
            const incMatch = trimmed.match(/^INCLUDE\s+(.+)$/);
            if (incMatch) {
                doc.includes.push(incMatch[1].trim());
                continue;
            }
            const topDivert = trimmed.match(/^->\s*([A-Za-z0-9_]+)$/);
            if (topDivert) {
                doc.entryDivert = topDivert[1];
                continue;
            }
            if (trimmed.startsWith("//")) {
                doc.headerComments.push(raw);
                continue;
            }
            if (trimmed === "") continue;
        }

        if (!currentKnot) continue;
        if (trimmed === "") continue;

        if (trimmed.startsWith("//")) {
            currentKnot.items.push({ type: "comment", text: raw, lineNumber: lineNum });
            continue;
        }

        const choiceMatch = trimmed.match(/^(\+|\*)\s*\[([^\]]*)\](.*)$/);
        if (choiceMatch) {
            const sticky = choiceMatch[1] === "+";
            const choiceText = choiceMatch[2].trim();
            let rest = choiceMatch[3] || "";
            let inlineTarget = null;

            const inlineDivMatch = rest.match(/->\s*([A-Za-z0-9_]+)\s*$/);
            if (inlineDivMatch) {
                inlineTarget = inlineDivMatch[1];
                rest = rest.slice(0, inlineDivMatch.index);
            }

            const { tags } = splitContentAndTags(rest);

            if (!inlineTarget) {
                for (let j = i + 1; j < lines.length; j++) {
                    const nextTrim = lines[j].trim();
                    if (nextTrim === "" || nextTrim.startsWith("//")) continue;
                    const nextDiv = nextTrim.match(/^->\s*([A-Za-z0-9_]+)$/);
                    if (nextDiv) {
                        inlineTarget = nextDiv[1];
                        i = j;
                    }
                    break;
                }
            }

            currentKnot.choices.push({
                sticky,
                text: choiceText,
                target: inlineTarget || "END",
                tags,
                lineNumber: lineNum,
            });
            continue;
        }

        const divMatch = trimmed.match(/^->\s*([A-Za-z0-9_]+)$/);
        if (divMatch) {
            currentKnot.divert = divMatch[1];
            continue;
        }

        const { text, tags } = splitContentAndTags(trimmed);
        const slugMatch = text.match(/^\[([^\]]+)\]$/);
        if (slugMatch) {
            const inner = slugMatch[1].trim();
            if (/^QUEST\s*:/i.test(inner)) {
                const q = parseQuestInner(inner);
                currentKnot.items.push({
                    type: "quest",
                    text: questToText(q.title, q.objectives),
                    tags,
                    lineNumber: lineNum,
                });
            } else {
                currentKnot.items.push({
                    type: "slug",
                    text: parseSlugLines(inner).join("\n"),
                    tags,
                    lineNumber: lineNum,
                });
            }
            continue;
        }

        const spkMatch = text.match(/^([A-Z][A-Z0-9_ ]{0,30}):\s*(.+)$/);
        if (spkMatch) {
            currentKnot.items.push({
                type: "dialogue",
                speaker: spkMatch[1].trim().replace(/\s+/g, "_"),
                text: spkMatch[2].trim(),
                tags,
                lineNumber: lineNum,
            });
            continue;
        }

        currentKnot.items.push({
            type: "prose",
            text,
            tags,
            lineNumber: lineNum,
        });
    }

    if (currentKnot) currentKnot.endLine = lines.length;
    return doc;
}

function serializeInkDocument(doc) {
    const out = [];

    const metaOrder = ["id", "mode", "ui", "duck", "autosave"];
    const writtenMeta = new Set();
    for (const k of metaOrder) {
        if (doc.meta && doc.meta[k] !== undefined && doc.meta[k] !== "") {
            out.push(`// @${k}: ${doc.meta[k]}`);
            writtenMeta.add(k);
        }
    }
    if (doc.meta) {
        for (const [k, v] of Object.entries(doc.meta)) {
            if (!writtenMeta.has(k) && v !== undefined && v !== "") {
                out.push(`// @${k}: ${v}`);
            }
        }
    }

    if (doc.headerComments && doc.headerComments.length) {
        for (const c of doc.headerComments) out.push(c);
    }

    if (out.length) out.push("");

    if (doc.entryDivert) {
        out.push(`-> ${doc.entryDivert}`);
        out.push("");
    } else if (doc.knots.length > 0 && (!doc.includes || doc.includes.length === 0)) {
        out.push(`-> ${doc.knots[0].name}`);
        out.push("");
    }

    if (doc.includes && doc.includes.length) {
        for (const inc of doc.includes) out.push(`INCLUDE ${inc}`);
        out.push("");
    }

    doc.knots.forEach((knot, kIdx) => {
        out.push(`=== ${knot.name} ===`);
        knot.items.forEach((item, idx) => {
            if (item.type === "comment") {
                out.push(item.text);
            } else if (item.type === "slug") {
                out.push(`[${serializeSlugInner(item.text)}]${serializeTags(item.tags)}`);
                out.push("");
            } else if (item.type === "quest") {
                out.push(`[${serializeQuestInner(item.text)}]${serializeTags(item.tags)}`);
                out.push("");
            } else if (item.type === "dialogue") {
                out.push(`${item.speaker}: ${item.text}${serializeTags(item.tags)}`);
                if (idx < knot.items.length - 1 || knot.choices.length === 0) out.push("");
            } else if (item.type === "prose") {
                out.push(`${item.text}${serializeTags(item.tags)}`);
                out.push("");
            }
        });

        while (out.length > 0 && out[out.length - 1] === "" && (knot.choices.length > 0 || knot.divert)) {
            out.pop();
        }

        if (knot.choices && knot.choices.length > 0) {
            for (const ch of knot.choices) {
                const bullet = ch.sticky === false ? "*" : "+";
                out.push(`${bullet} [${ch.text}]${serializeTags(ch.tags)}`);
                out.push(`    -> ${ch.target || "END"}`);
            }
        } else {
            const target = knot.divert || "END";
            out.push(`-> ${target}`);
        }

        if (kIdx < doc.knots.length - 1) out.push("");
    });

    return out.join("\n") + "\n";
}

module.exports = {
    parseTags,
    splitContentAndTags,
    serializeTags,
    parseSlugLines,
    serializeSlugInner,
    parseQuestInner,
    textToQuest,
    questToText,
    serializeQuestInner,
    parseInkDocument,
    serializeInkDocument,
};
