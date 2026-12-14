function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function escapeLeadingInkSyntax(line) {
    const s = String(line || "");
    const m = s.match(/^(\s*)([*~+-])(.*)$/);
    if (!m) return s;
    return `${m[1]}\\${m[2]}${m[3]}`;
}

function unescapeLeadingInkSyntax(line) {
    const s = String(line || "");
    return s.replace(/^(\s*)\\([*~+-])/, "$1$2");
}

function isListMarkdownLine(line) {
    const t = String(line || "").trim();
    return /^(?:•|\\?-)\s+/.test(t) || /^\d+\.\s+/.test(t);
}

function inlineMarkdownToHtml(text) {
    let html = escapeHtml(text);

    // <u>...</u> stored literally in Ink markdown
    html = html.replace(/&lt;u&gt;([\s\S]+?)&lt;\/u&gt;/g, "<u>$1</u>");

    // ~~strikethrough~~
    html = html.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, "<s>$1</s>");

    // ***bold italic***
    html = html.replace(/\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*/g, "<strong><em>$1</em></strong>");

    // **bold**
    html = html.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, "<strong>$1</strong>");

    // *italic*
    html = html.replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, "<em>$1</em>");

    // _italic_ (only at token boundaries so IDENTIFIER_NAMES stay untouched)
    html = html.replace(/(^|[\s(>])_([^\s_](?:[^_\n]*?[^\s_])?)_(?=[\s.,!?;:)<]|$)/g, "$1<em>$2</em>");

    return html;
}

function parseListLine(line) {
    const t = String(line || "").trim();
    const ulMatch = t.match(/^(?:•|\\?-)\s+(.*)$/);
    if (ulMatch) {
        return { kind: "ul", marker: "•", content: ulMatch[1] };
    }
    const olMatch = t.match(/^(\d+)\.\s+(.*)$/);
    if (olMatch) {
        return { kind: "ol", marker: `${olMatch[1]}.`, content: olMatch[2] };
    }
    return null;
}

function markdownToEditorHtml(markdownText) {
    const normalized = String(markdownText || "").replace(/\r\n/g, "\n");
    if (!normalized) return "";

    const lines = normalized.split("\n");
    const hasList = lines.some(l => parseListLine(l) !== null);
    if (!hasList && lines.length === 1) {
        return inlineMarkdownToHtml(lines[0]);
    }

    const out = [];
    let activeListKind = null;

    const closeList = () => {
        if (activeListKind === "ul") out.push("</ul>");
        else if (activeListKind === "ol") out.push("</ol>");
        activeListKind = null;
    };

    for (const line of lines) {
        const listInfo = parseListLine(line);
        if (listInfo) {
            if (activeListKind !== listInfo.kind) {
                closeList();
                activeListKind = listInfo.kind;
                out.push(activeListKind === "ul" ? "<ul>" : "<ol>");
            }
            const inner = inlineMarkdownToHtml(listInfo.content);
            out.push(`<li>${inner || "<br>"}</li>`);
        } else {
            closeList();
            const inner = inlineMarkdownToHtml(line);
            out.push(`<div>${inner || "<br>"}</div>`);
        }
    }
    closeList();
    return out.join("");
}

function markdownLineToPlayerHtml(lineText) {
    const listInfo = parseListLine(lineText);
    if (listInfo) {
        const cls = listInfo.kind === "ul" ? "hl-ul-mark" : "hl-ol-mark";
        return `<span class="hl-list-row"><span class="hl-list-marker ${cls}">${escapeHtml(listInfo.marker)}</span><span class="hl-list-text">${inlineMarkdownToHtml(listInfo.content)}</span></span>`;
    }
    return inlineMarkdownToHtml(lineText);
}

function wrapInlineMarker(innerText, openMark, closeMark) {
    if (!innerText) return "";
    const trimmed = innerText.trim();
    if (!trimmed) return innerText;
    const leadMatch = innerText.match(/^\s*/);
    const trailMatch = innerText.match(/\s*$/);
    const lead = leadMatch ? leadMatch[0] : "";
    const trail = trailMatch ? trailMatch[0] : "";
    const core = innerText.slice(lead.length, innerText.length - trail.length);
    return `${lead}${openMark}${core}${closeMark}${trail}`;
}

function serializeInlineNodes(node) {
    if (!node) return "";
    if (node.nodeType === 3) {
        return (node.nodeValue || "").replace(/\u00A0/g, " ").replace(/\u200B/g, "");
    }
    if (node.nodeType !== 1) return "";

    const tag = node.tagName.toUpperCase();
    if (tag === "BR") return "";

    let inner = "";
    for (let i = 0; i < node.childNodes.length; i++) {
        inner += serializeInlineNodes(node.childNodes[i]);
    }

    const style = node.style || {};
    const fw = String(style.fontWeight || "").toLowerCase();
    const fs = String(style.fontStyle || "").toLowerCase();
    const td = String(style.textDecorationLine || style.textDecoration || "").toLowerCase();

    const isBold = tag === "B" || tag === "STRONG" || fw === "bold" || fw === "bolder" || (parseInt(fw, 10) >= 600);
    const isItalic = tag === "I" || tag === "EM" || fs === "italic";
    const isUnderline = tag === "U" || td.includes("underline");
    const isStrike = tag === "S" || tag === "STRIKE" || tag === "DEL" || td.includes("line-through");

    if (isBold && isItalic) {
        inner = wrapInlineMarker(inner, "***", "***");
    } else {
        if (isItalic) inner = wrapInlineMarker(inner, "*", "*");
        if (isBold) inner = wrapInlineMarker(inner, "**", "**");
    }
    if (isUnderline) inner = wrapInlineMarker(inner, "<u>", "</u>");
    if (isStrike) inner = wrapInlineMarker(inner, "~~", "~~");

    return inner;
}

function editorElementToMarkdown(rootEl) {
    if (!rootEl) return "";
    const lines = [];
    let inlineBuf = "";

    const flushInlineBuf = () => {
        if (inlineBuf !== "") {
            lines.push(inlineBuf.replace(/[ \t]+$/g, ""));
            inlineBuf = "";
        }
    };

    const walkBlock = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
            inlineBuf += (node.nodeValue || "").replace(/\u00A0/g, " ").replace(/\u200B/g, "");
            return;
        }
        if (node.nodeType !== 1) return;

        const tag = node.tagName.toUpperCase();

        if (tag === "UL" || tag === "OL") {
            flushInlineBuf();
            let olIdx = 1;
            for (let i = 0; i < node.children.length; i++) {
                const child = node.children[i];
                if (child.tagName.toUpperCase() === "LI") {
                    const text = serializeInlineNodes(child).replace(/\r?\n/g, " ").trim();
                    if (tag === "UL") {
                        lines.push(`• ${text}`);
                    } else {
                        lines.push(`${olIdx}. ${text}`);
                        olIdx++;
                    }
                }
            }
            return;
        }

        if (tag === "DIV" || tag === "P") {
            flushInlineBuf();
            const hasNestedBlocks = Array.from(node.childNodes).some(
                ch => ch.nodeType === 1 && /^(DIV|P|UL|OL)$/i.test(ch.tagName)
            );
            if (hasNestedBlocks) {
                for (let i = 0; i < node.childNodes.length; i++) {
                    walkBlock(node.childNodes[i]);
                }
                flushInlineBuf();
            } else {
                const txt = serializeInlineNodes(node).replace(/[ \t]+$/g, "");
                lines.push(txt);
            }
            return;
        }

        if (tag === "BR") {
            return;
        }

        inlineBuf += serializeInlineNodes(node);
    };

    for (let i = 0; i < rootEl.childNodes.length; i++) {
        walkBlock(rootEl.childNodes[i]);
    }
    flushInlineBuf();

    while (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    return lines.join("\n");
}

function stripMarkdown(text) {
    return String(text || "")
        .replace(/<\/?u>/g, "")
        .replace(/~~([^~\n]+)~~/g, "$1")
        .replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/\*([^*\n]+)\*/g, "$1")
        .replace(/^(\s*)(?:•|\\?-|\d+\.)\s+/gm, "$1");
}

module.exports = {
    escapeHtml,
    escapeLeadingInkSyntax,
    unescapeLeadingInkSyntax,
    isListMarkdownLine,
    inlineMarkdownToHtml,
    markdownToEditorHtml,
    markdownLineToPlayerHtml,
    editorElementToMarkdown,
    stripMarkdown,
};
