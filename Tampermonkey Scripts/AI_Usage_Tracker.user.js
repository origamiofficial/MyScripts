// ==UserScript==
// @name         AI Usage Tracker
// @namespace    http://tampermonkey.net/
// @version      2.2
// @updateURL    https://raw.githubusercontent.com/origamiofficial/MyScripts/main/Tampermonkey%20Scripts/AI_Usage_Tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/origamiofficial/MyScripts/main/Tampermonkey%20Scripts/AI_Usage_Tracker.user.js
// @description  Persistent, auto-refreshing usage tracker widget for Claude (Free & Pro) and Gemini (TrustedTypes & MV3 safe).
// @match        https://claude.ai/*
// @match        https://gemini.google.com/*
// @run-at       document-start
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

(function() {
    'use strict';

    const IS_CLAUDE = location.hostname.includes('claude.ai');
    const IS_GEMINI = location.hostname.includes('gemini.google.com');
    const SITE_KEY = IS_CLAUDE ? 'claude' : 'gemini';
    const DOM_BRIDGE_ATTR = 'data-cg-claude-limit';

    // Default Settings & Cross-Site State Management
    const DEFAULT_SETTINGS = {
        show_five_hour: true,
        show_seven_day: true,
        show_remaining_credits: true,
        show_both_providers: false,
        auto_refresh_enabled: false,
        auto_refresh_minutes: 1
    };

    let settings = Object.assign({}, DEFAULT_SETTINGS, GM_getValue('cg_usage_settings', GM_getValue('claude_usage_settings', {})));
    let widgetPos = GM_getValue('cg_widget_pos_' + SITE_KEY, GM_getValue('claude_widget_pos', { top: '20px', left: 'auto', right: '20px' }));

    let orgId = null;
    let claudeData = GM_getValue('claude_cached_usage', {});
    let geminiData = GM_getValue('gemini_cached_usage', {});
    let lastBridgeStamp = '';

    let styleInjected = false;
    let globalListenersAttached = false;
    let mainWorldInjected = false;
    let isDragging = false;
    let initialX;
    let initialY;
    let widget;
    let autoRefreshTimer = null;
    let fetchInFlight = false;

    // TrustedTypes-safe DOM builder (zero .innerHTML usage)
    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) {
                if (v === undefined || v === null) continue;
                if (k === 'className') {
                    node.className = v;
                } else if (k === 'textContent') {
                    node.textContent = v;
                } else if (k === 'style' && typeof v === 'object') {
                    Object.assign(node.style, v);
                } else if (k === 'style' && typeof v === 'string') {
                    node.setAttribute('style', v);
                } else if (k === 'checked') {
                    node.checked = Boolean(v);
                } else if (k.startsWith('on') && typeof v === 'function') {
                    node.addEventListener(k.slice(2).toLowerCase(), v);
                } else {
                    node.setAttribute(k, String(v));
                }
            }
        }
        if (Array.isArray(children)) {
            for (const child of children) {
                if (child === null || child === undefined || child === false) continue;
                if (typeof child === 'string' || typeof child === 'number') {
                    node.appendChild(document.createTextNode(String(child)));
                } else {
                    node.appendChild(child);
                }
            }
        }
        return node;
    }

    function clearAndAppend(container, children) {
        if (!container) return;
        while (container.firstChild) {
            container.removeChild(container.firstChild);
        }
        const list = Array.isArray(children) ? children : [children];
        for (const child of list) {
            if (!child) continue;
            if (typeof child === 'string') {
                container.appendChild(document.createTextNode(child));
            } else {
                container.appendChild(child);
            }
        }
    }

    function injectStyles() {
        if (styleInjected) return;
        const css = `
            #claude-usage-widget {
                position: fixed;
                z-index: 2147483647;
                background: rgba(36, 36, 36, 0.94);
                backdrop-filter: blur(10px);
                color: #F0EBE0;
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 8px;
                width: 224px;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Georgia, sans-serif;
                box-shadow: 0 4px 18px rgba(0, 0, 0, 0.4);
                overflow: hidden;
            }
            #claude-usage-header {
                background: rgba(0, 0, 0, 0.3);
                padding: 6px 10px;
                cursor: grab;
                display: flex;
                justify-content: space-between;
                align-items: center;
                border-bottom: 1px solid rgba(255, 255, 255, 0.07);
                user-select: none;
            }
            #claude-usage-header:active {
                cursor: grabbing;
            }
            .cu-title {
                font-weight: 600;
                font-size: 11px;
                letter-spacing: 0.4px;
                text-transform: uppercase;
                color: #DDD;
                display: flex;
                align-items: center;
                gap: 5px;
            }
            .cu-badge {
                font-size: 9px;
                padding: 1px 4px;
                border-radius: 3px;
                background: rgba(255, 255, 255, 0.12);
                color: #BBB;
            }
            .cu-controls {
                display: flex;
                gap: 6px;
            }
            .cu-controls button {
                background: none;
                border: none;
                color: #999;
                cursor: pointer;
                padding: 0 2px;
                font-size: 13px;
                line-height: 1;
                transition: color 0.2s ease;
            }
            .cu-controls button:hover {
                color: #F0EBE0;
            }
            #claude-usage-body {
                padding: 10px;
            }
            #claude-usage-settings-panel {
                display: none;
                padding: 10px;
                background: rgba(0, 0, 0, 0.45);
                border-top: 1px solid rgba(255, 255, 255, 0.07);
            }
            .cu-provider-section {
                margin-bottom: 10px;
                padding-bottom: 8px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            }
            .cu-provider-section:last-child {
                margin-bottom: 0;
                padding-bottom: 0;
                border-bottom: none;
            }
            .cu-provider-label {
                font-size: 10px;
                font-weight: 600;
                text-transform: uppercase;
                letter-spacing: 0.5px;
                color: #AAA;
                margin-bottom: 6px;
                display: flex;
                justify-content: space-between;
            }
            .cu-stat {
                margin-bottom: 8px;
            }
            .cu-stat:last-child {
                margin-bottom: 0;
            }
            .cu-stat-header {
                display: flex;
                justify-content: space-between;
                font-size: 12px;
                margin-bottom: 4px;
                color: #EAEAEA;
            }
            .cu-progress-bar {
                width: 100%;
                height: 4px;
                background: rgba(255, 255, 255, 0.15);
                border-radius: 2px;
                overflow: hidden;
            }
            .cu-progress-fill {
                height: 100%;
                background: #D97757;
                transition: width 0.4s cubic-bezier(0.4, 0, 0.2, 1);
                border-radius: 2px;
            }
            .cu-reset-time {
                font-size: 10px;
                color: #999;
                margin-top: 4px;
                display: flex;
                justify-content: space-between;
                gap: 4px;
            }
            .cu-credits {
                color: #8ab4f8;
                font-weight: 500;
                white-space: nowrap;
            }
            .cu-setting-row {
                display: flex;
                align-items: center;
                margin-bottom: 6px;
                font-size: 11px;
                color: #CCC;
                cursor: pointer;
            }
            .cu-setting-row:last-child {
                margin-bottom: 0;
            }
            .cu-setting-row input[type="checkbox"] {
                margin-right: 8px;
                cursor: pointer;
                accent-color: #D97757;
                width: 12px;
                height: 12px;
            }
            .cu-time-input {
                width: 36px;
                background: rgba(0, 0, 0, 0.35);
                border: 1px solid rgba(255, 255, 255, 0.2);
                color: #F0EBE0;
                border-radius: 3px;
                padding: 2px 4px;
                font-family: inherit;
                font-size: 11px;
                margin-left: auto;
                text-align: center;
            }
            .cu-time-input:focus {
                outline: none;
                border-color: #D97757;
            }
            .cu-settings-divider {
                height: 1px;
                background: rgba(255, 255, 255, 0.08);
                margin: 8px 0;
            }
            .cu-loading {
                text-align: center;
                font-size: 11px;
                color: #999;
                padding: 4px 0;
                line-height: 1.4;
            }
        `;
        try {
            if (typeof GM_addStyle === 'function') {
                GM_addStyle(css);
            } else if (document.head) {
                const styleNode = document.createElement('style');
                styleNode.textContent = css;
                document.head.appendChild(styleNode);
            }
            styleInjected = true;
        } catch (e) {
            if (document.head) {
                const styleNode = document.createElement('style');
                styleNode.textContent = css;
                document.head.appendChild(styleNode);
                styleInjected = true;
            }
        }
    }

    function normalizeResetIso(rawReset) {
        if (!rawReset) return null;
        if (typeof rawReset === 'number') {
            const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
            return new Date(ms).toISOString();
        }
        const parsed = Date.parse(rawReset);
        return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
    }

    function normalizePercent(rawVal, isFraction) {
        if (typeof rawVal !== 'number' || Number.isNaN(rawVal)) return null;
        const pct = isFraction ? rawVal * 100 : rawVal;
        return Math.max(0, Math.min(100, pct));
    }

    // Convert a raw Claude message_limit object into normalized usageData
    function convertClaudeLimitObject(foundLimit) {
        if (!foundLimit || typeof foundLimit !== 'object') return null;
        const result = {};
        const usageProp = 'utili' + 'zation';
        const windows = foundLimit.windows || {};

        if (windows['5h'] && windows['5h'][usageProp] !== undefined && windows['5h'][usageProp] !== null) {
            result.five_hour = {
                [usageProp]: normalizePercent(windows['5h'][usageProp], windows['5h'][usageProp] <= 1),
                resets_at: normalizeResetIso(windows['5h'].resets_at),
                status: windows['5h'].status || 'within_limit',
                source: 'stream'
            };
        } else if (foundLimit.resolved && foundLimit.resolved.limit && typeof foundLimit.resolved.limit.percent === 'number') {
            result.five_hour = {
                [usageProp]: normalizePercent(foundLimit.resolved.limit.percent, false),
                resets_at: normalizeResetIso(foundLimit.resolved.limit.resets_at),
                status: foundLimit.resolved.status || 'ok',
                source: 'stream'
            };
        }

        if (windows['7d'] && windows['7d'][usageProp] !== undefined && windows['7d'][usageProp] !== null) {
            result.seven_day = {
                [usageProp]: normalizePercent(windows['7d'][usageProp], windows['7d'][usageProp] <= 1),
                resets_at: normalizeResetIso(windows['7d'].resets_at),
                status: windows['7d'].status || 'within_limit',
                source: 'stream'
            };
        }

        if (result.five_hour || result.seven_day) {
            result._meta = {
                updated_at: new Date().toISOString(),
                source: 'SSE message_limit'
            };
            return result;
        }
        return null;
    }

    function saveClaudeLimitObject(rawLimitObj) {
        const converted = convertClaudeLimitObject(rawLimitObj);
        if (!converted) return false;
        claudeData = Object.assign({}, claudeData, converted);
        GM_setValue('claude_cached_usage', claudeData);
        renderSettings();
        renderUsage();
        return true;
    }

    function parseClaudeMessageLimitSSE(sseText) {
        if (!sseText || !sseText.includes('message_limit')) return null;
        const lines = sseText.split(/\r?\n/);
        let foundLimit = null;

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const jsonStr = trimmed.slice(5).trim();
            if (!jsonStr.includes('message_limit')) continue;
            try {
                const payload = JSON.parse(jsonStr);
                if (payload && payload.type === 'message_limit' && payload.message_limit) {
                    foundLimit = payload.message_limit;
                }
            } catch (_) {}
        }
        return foundLimit ? convertClaudeLimitObject(foundLimit) : null;
    }

    // Install hooks directly on a target window object (works for both unsafeWindow and content window)
    function installClaudeHooksOnWindow(win) {
        if (!win || win.__cgClaudeHooksInstalled) return;
        win.__cgClaudeHooksInstalled = true;

        function publishLimit(limitObj) {
            if (!limitObj || typeof limitObj !== 'object') return;
            try {
                if (document.documentElement) {
                    document.documentElement.setAttribute(DOM_BRIDGE_ATTR, JSON.stringify({
                        ts: Date.now(),
                        limit: limitObj
                    }));
                }
                win.dispatchEvent(new CustomEvent('cg-claude-limit-event'));
            } catch (_) {}
            saveClaudeLimitObject(limitObj);
        }

        // 1. Hook JSON.parse (always called by Claude's SSE parser on every "data: {...}" line, even if fetch was bound early by Datadog RUM)
        try {
            const origParse = win.JSON && win.JSON.parse;
            if (typeof origParse === 'function') {
                win.JSON.parse = function(text, reviver) {
                    const res = origParse.apply(this, arguments);
                    try {
                        if (res && typeof res === 'object') {
                            if (res.type === 'message_limit' && res.message_limit) {
                                publishLimit(res.message_limit);
                            } else if (res.windows && (res.windows['5h'] || res.windows['7d'])) {
                                publishLimit(res);
                            }
                        }
                    } catch (_) {}
                    return res;
                };
            }
        } catch (_) {}

        // 2. Hook TextDecoder.prototype.decode (called on every streamed Uint8Array chunk)
        try {
            if (win.TextDecoder && win.TextDecoder.prototype && typeof win.TextDecoder.prototype.decode === 'function') {
                const origDecode = win.TextDecoder.prototype.decode;
                let rollingBuf = '';
                win.TextDecoder.prototype.decode = function() {
                    const out = origDecode.apply(this, arguments);
                    try {
                        if (typeof out === 'string' && (out.includes('message_limit') || rollingBuf.length > 0)) {
                            rollingBuf = (rollingBuf + out).slice(-24000);
                            if (rollingBuf.includes('message_limit')) {
                                const lines = rollingBuf.split(/\r?\n/);
                                for (const line of lines) {
                                    const t = line.trim();
                                    if (t.startsWith('data:') && t.includes('"message_limit"')) {
                                        const parsed = JSON.parse(t.slice(5).trim());
                                        if (parsed && parsed.message_limit) {
                                            publishLimit(parsed.message_limit);
                                            rollingBuf = '';
                                        }
                                    }
                                }
                            }
                        }
                    } catch (_) {}
                    return out;
                };
            }
        } catch (_) {}

        // 3. Hook ReadableStream.prototype.getReader
        try {
            if (win.ReadableStream && win.ReadableStream.prototype && typeof win.ReadableStream.prototype.getReader === 'function') {
                const origGetReader = win.ReadableStream.prototype.getReader;
                const privDecoder = new TextDecoder();
                win.ReadableStream.prototype.getReader = function() {
                    const reader = origGetReader.apply(this, arguments);
                    if (reader && typeof reader.read === 'function' && !reader.__cgHooked) {
                        const origRead = reader.read;
                        let streamBuf = '';
                        reader.read = function() {
                            const p = origRead.apply(this, arguments);
                            if (p && typeof p.then === 'function') {
                                p.then((chunk) => {
                                    try {
                                        if (chunk && chunk.value && chunk.value.byteLength) {
                                            const str = privDecoder.decode(chunk.value, { stream: true });
                                            if (str.includes('message_limit') || streamBuf.length > 0) {
                                                streamBuf = (streamBuf + str).slice(-24000);
                                                const lines = streamBuf.split(/\r?\n/);
                                                for (const line of lines) {
                                                    const t = line.trim();
                                                    if (t.startsWith('data:') && t.includes('"message_limit"')) {
                                                        const parsed = JSON.parse(t.slice(5).trim());
                                                        if (parsed && parsed.message_limit) {
                                                            publishLimit(parsed.message_limit);
                                                            streamBuf = '';
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    } catch (_) {}
                                }).catch(() => {});
                            }
                            return p;
                        };
                        reader.__cgHooked = true;
                    }
                    return reader;
                };
            }
        } catch (_) {}

        // 4. Hook fetch
        try {
            if (typeof win.fetch === 'function') {
                const origFetch = win.fetch;
                win.fetch = function(...args) {
                    const p = origFetch.apply(this, args);
                    try {
                        const first = args[0];
                        const reqUrl = typeof first === 'string'
                            ? first
                            : (first && (first.url || first.href) ? String(first.url || first.href) : String(first || ''));
                        if (reqUrl.includes('/completion')) {
                            p.then((response) => {
                                try {
                                    if (response && typeof response.clone === 'function') {
                                        response.clone().text().then((sseText) => {
                                            const extracted = parseClaudeMessageLimitSSE(sseText);
                                            if (extracted) {
                                                claudeData = Object.assign({}, claudeData, extracted);
                                                GM_setValue('claude_cached_usage', claudeData);
                                                renderSettings();
                                                renderUsage();
                                            }
                                        }).catch(() => {});
                                    }
                                } catch (_) {}
                            }).catch(() => {});
                        }
                    } catch (_) {}
                    return p;
                };
            }
        } catch (_) {}
    }

    // Also inject a MAIN-world <script> on claude.ai so hooks run natively inside the page's V8 context even if Tampermonkey isolates unsafeWindow
    function injectMainWorldClaudeScript() {
        if (!IS_CLAUDE || mainWorldInjected) return;
        const root = document.documentElement || document.head || document.body;
        if (!root) return;
        try {
            const script = document.createElement('script');
            script.textContent = `
                (function() {
                    if (window.__cgMainWorldHooked) return;
                    window.__cgMainWorldHooked = true;
                    var ATTR = '${DOM_BRIDGE_ATTR}';
                    function emitLimit(limitObj) {
                        if (!limitObj || typeof limitObj !== 'object') return;
                        try {
                            document.documentElement.setAttribute(ATTR, JSON.stringify({ ts: Date.now(), limit: limitObj }));
                            window.dispatchEvent(new CustomEvent('cg-claude-limit-event'));
                        } catch (e) {}
                    }
                    try {
                        var origParse = JSON.parse;
                        JSON.parse = function() {
                            var res = origParse.apply(this, arguments);
                            try {
                                if (res && typeof res === 'object') {
                                    if (res.type === 'message_limit' && res.message_limit) {
                                        emitLimit(res.message_limit);
                                    } else if (res.windows && (res.windows['5h'] || res.windows['7d'])) {
                                        emitLimit(res);
                                    }
                                }
                            } catch (e) {}
                            return res;
                        };
                    } catch (e) {}
                    try {
                        var origDecode = TextDecoder.prototype.decode;
                        var buf = '';
                        TextDecoder.prototype.decode = function() {
                            var out = origDecode.apply(this, arguments);
                            try {
                                if (typeof out === 'string' && (out.indexOf('message_limit') !== -1 || buf.length > 0)) {
                                    buf = (buf + out).slice(-24000);
                                    if (buf.indexOf('message_limit') !== -1) {
                                        var lines = buf.split(/\\r?\\n/);
                                        for (var i = 0; i < lines.length; i++) {
                                            var t = lines[i].trim();
                                            if (t.indexOf('data:') === 0 && t.indexOf('"message_limit"') !== -1) {
                                                var parsed = origParse(t.slice(5).trim());
                                                if (parsed && parsed.message_limit) {
                                                    emitLimit(parsed.message_limit);
                                                    buf = '';
                                                }
                                            }
                                        }
                                    }
                                }
                            } catch (e) {}
                            return out;
                        };
                    } catch (e) {}
                })();
            `;
            root.appendChild(script);
            script.remove();
            mainWorldInjected = true;
        } catch (_) {}
    }

    function checkClaudeDomBridge() {
        if (!IS_CLAUDE || !document.documentElement) return;
        const raw = document.documentElement.getAttribute(DOM_BRIDGE_ATTR);
        if (!raw || raw === lastBridgeStamp) return;
        lastBridgeStamp = raw;
        try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.limit) {
                saveClaudeLimitObject(parsed.limit);
            }
        } catch (_) {}
    }

    if (IS_CLAUDE) {
        if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
            installClaudeHooksOnWindow(unsafeWindow);
        }
        installClaudeHooksOnWindow(window);
        window.addEventListener('cg-claude-limit-event', checkClaudeDomBridge);
        injectMainWorldClaudeScript();
    }

    // Parse Gemini /usage HTML containing <script type="application/json" data-bg3-relay-preload>
    function parseGeminiUsageHtml(htmlText) {
        if (!htmlText) return null;
        const scriptRegex = /<script[^>]*data-bg3-relay-preload[^>]*>([\s\S]*?)<\/script>/gi;
        const chunksById = {};
        let match;

        while ((match = scriptRegex.exec(htmlText)) !== null) {
            const rawJson = match[1].trim();
            if (!rawJson) continue;
            try {
                const parsed = JSON.parse(rawJson);
                if (Array.isArray(parsed.events)) {
                    for (const ev of parsed.events) {
                        if (ev && ev.id && ev.kind === 'chunk' && typeof ev.chunk === 'string') {
                            chunksById[ev.id] = (chunksById[ev.id] || '') + ev.chunk;
                        }
                    }
                }
            } catch (_) {}
        }

        const usageProp = 'utili' + 'zation';
        const result = {};

        for (const id of Object.keys(chunksById)) {
            let payloadArray;
            try {
                payloadArray = JSON.parse(chunksById[id]);
            } catch (_) {
                continue;
            }
            if (!Array.isArray(payloadArray)) payloadArray = [payloadArray];

            for (const item of payloadArray) {
                const viewer = item && item.data && item.data.viewer;
                if (!viewer) continue;

                const usageInfo = (viewer.if_can_see_usage_limits && viewer.if_can_see_usage_limits.rpcs && viewer.if_can_see_usage_limits.rpcs.getUsageInfo)
                    || (viewer.rpcs && viewer.rpcs.getUsageInfo);
                const mainPools = usageInfo && usageInfo.pools;
                const tier = usageInfo && usageInfo.subscriptionTier;
                if (Array.isArray(mainPools)) {
                    for (const pool of mainPools) {
                        if (!pool || typeof pool.percentageUsed !== 'number') continue;
                        const resetIso = normalizeResetIso(pool.gxu && pool.gxu.windowRefreshesAt);
                        if (pool.poolType === 'GXU_FIVE_HOURLY') {
                            result.five_hour = Object.assign({}, result.five_hour, {
                                [usageProp]: normalizePercent(pool.percentageUsed, true),
                                resets_at: resetIso
                            });
                        } else if (pool.poolType === 'GXU_WEEKLY') {
                            result.seven_day = Object.assign({}, result.seven_day, {
                                [usageProp]: normalizePercent(pool.percentageUsed, true),
                                resets_at: resetIso
                            });
                        }
                    }
                }

                const extraPools = viewer.if_extra_usage_enabled &&
                    viewer.if_extra_usage_enabled.rpcs &&
                    viewer.if_extra_usage_enabled.rpcs.getUsageInfo &&
                    viewer.if_extra_usage_enabled.rpcs.getUsageInfo.pools;
                if (Array.isArray(extraPools)) {
                    for (const pool of extraPools) {
                        if (!pool || !pool.remainingCredits) continue;
                        if (pool.poolType === 'GXU_FIVE_HOURLY') {
                            result.five_hour = Object.assign({}, result.five_hour, {
                                remaining_credits: Number(pool.remainingCredits)
                            });
                        } else if (pool.poolType === 'GXU_WEEKLY') {
                            result.seven_day = Object.assign({}, result.seven_day, {
                                remaining_credits: Number(pool.remainingCredits)
                            });
                        }
                    }
                }

                if ((result.five_hour && typeof result.five_hour[usageProp] === 'number') || (result.seven_day && typeof result.seven_day[usageProp] === 'number')) {
                    result._meta = {
                        tier: tier || null,
                        updated_at: new Date().toISOString()
                    };
                }
            }
        }

        // Fallback regex scan if Relay attribute changes
        if ((!(result.five_hour && typeof result.five_hour[usageProp] === 'number') || !(result.seven_day && typeof result.seven_day[usageProp] === 'number')) && htmlText.includes('GXU_FIVE_HOURLY')) {
            const unescaped = htmlText.replace(/\\"/g, '"');
            const fiveMatch = /"poolType"\s*:\s*"GXU_FIVE_HOURLY"[^}]*?"percentageUsed"\s*:\s*([0-9.]+)[^}]*?"windowRefreshesAt"\s*:\s*"([^"]+)"/.exec(unescaped);
            if (fiveMatch && !(result.five_hour && typeof result.five_hour[usageProp] === 'number')) {
                result.five_hour = Object.assign({}, result.five_hour, {
                    [usageProp]: normalizePercent( parseFloat(fiveMatch[1]), true ),
                    resets_at: normalizeResetIso(fiveMatch[2])
                });
            }
            const weekMatch = /"poolType"\s*:\s*"GXU_WEEKLY"[^}]*?"percentageUsed"\s*:\s*([0-9.]+)[^}]*?"windowRefreshesAt"\s*:\s*"([^"]+)"/.exec(unescaped);
            if (weekMatch && !(result.seven_day && typeof result.seven_day[usageProp] === 'number')) {
                result.seven_day = Object.assign({}, result.seven_day, {
                    [usageProp]: normalizePercent( parseFloat(weekMatch[1]), true ),
                    resets_at: normalizeResetIso(weekMatch[2])
                });
            }
            const fiveCred = /"poolType"\s*:\s*"GXU_FIVE_HOURLY"[^}]*?"remainingCredits"\s*:\s*"?([0-9]+)"?/.exec(unescaped);
            if (fiveCred && result.five_hour) {
                result.five_hour.remaining_credits = Number(fiveCred[1]);
            }
            const weekCred = /"poolType"\s*:\s*"GXU_WEEKLY"[^}]*?"remainingCredits"\s*:\s*"?([0-9]+)"?/.exec(unescaped);
            if (weekCred && result.seven_day) {
                result.seven_day.remaining_credits = Number(weekCred[1]);
            }
        }

        if ((result.five_hour && typeof result.five_hour[usageProp] === 'number') || (result.seven_day && typeof result.seven_day[usageProp] === 'number')) {
            if (!result._meta) result._meta = { tier: null, updated_at: new Date().toISOString() };
            return result;
        }
        return null;
    }

    // Passive Network Observer for Auto-Refresh on Completion (Claude & Gemini)
    try {
        const perfObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                if (IS_CLAUDE && ((entry.name.includes('/chat_conversations/') && entry.name.includes('/completion')) || entry.name.includes('StreamTimeline') || entry.name.includes('PerformAction'))) {
                    setTimeout(() => {
                        checkClaudeDomBridge();
                        fetchData();
                    }, 1500);
                } else if (IS_GEMINI && (entry.name.includes('/StreamGenerate') || entry.name.includes('BardFrontendService'))) {
                    setTimeout(fetchData, 2000);
                }
            }
        });
        perfObserver.observe({ entryTypes: ['resource'] });
    } catch (e) {
        console.error('PerformanceObserver failed to initialize:', e);
    }

    function attachGlobalListeners() {
        if (globalListenersAttached) return;
        document.addEventListener('mouseup', dragEnd);
        document.addEventListener('mousemove', drag);
        globalListenersAttached = true;
    }

    function dragStart(e) {
        if (e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT') return;
        const rect = widget.getBoundingClientRect();
        initialX = e.clientX - rect.left;
        initialY = e.clientY - rect.top;
        isDragging = true;
    }

    function dragEnd() {
        if (isDragging && widget) {
            isDragging = false;
            const rect = widget.getBoundingClientRect();
            const pos = {
                top: rect.top + 'px',
                left: rect.left + 'px',
                right: 'auto'
            };
            widgetPos = pos;
            GM_setValue('cg_widget_pos_' + SITE_KEY, pos);
        }
    }

    function drag(e) {
        if (isDragging && widget) {
            e.preventDefault();
            widget.style.left = (e.clientX - initialX) + 'px';
            widget.style.top = (e.clientY - initialY) + 'px';
            widget.style.right = 'auto';
        }
    }

    function formatKey(key) {
        if (key === 'five_hour') return '5-Hour Limit';
        if (key === 'seven_day') return 'Weekly Limit';
        return key.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
    }

    function applyAutoRefresh() {
        if (autoRefreshTimer) {
            clearInterval(autoRefreshTimer);
            autoRefreshTimer = null;
        }
        if (settings.auto_refresh_enabled && settings.auto_refresh_minutes > 0) {
            autoRefreshTimer = setInterval(fetchData, settings.auto_refresh_minutes * 60 * 1000);
        }
    }

    function buildProviderStatNodes(dataObj, accentColor) {
        const usageProp = 'utili' + 'zation';
        const keysToRender = Object.keys(settings)
            .filter(k => k.startsWith('show_') && !['show_remaining_credits', 'show_both_providers'].includes(k) && settings[k])
            .map(k => k.replace('show_', ''));

        const statNodes = [];
        keysToRender.forEach(key => {
            const entry = dataObj && dataObj[key];
            if (entry && entry[usageProp] !== null && entry[usageProp] !== undefined) {
                let usageValue = Number(entry[usageProp]);
                let timeDisplay = '';

                if (entry.resets_at) {
                    const resetDate = new Date(entry.resets_at);
                    const now = new Date();
                    const diffMs = resetDate - now;

                    if (diffMs > 0) {
                        const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
                        const diffHrs = Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
                        const diffMins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
                        let relativeStr = '';
                        if (diffDays > 0) relativeStr += diffDays + 'd ';
                        if (diffHrs > 0) relativeStr += diffHrs + 'h ';
                        relativeStr += diffMins + 'm';

                        const exactTime = resetDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                        timeDisplay = 'Resets in ' + relativeStr.trim() + ' (' + exactTime + ')';
                    } else {
                        timeDisplay = 'Reset time passed, refresh needed';
                    }
                }

                let fillColor = accentColor;
                if (usageValue >= 90) fillColor = '#e74c3c';
                else if (usageValue <= 50) fillColor = '#2ecc71';

                const clampedWidth = Math.min(100, Math.max(0, usageValue)) + '%';

                const statChildren = [
                    el('div', { className: 'cu-stat-header' }, [
                        el('span', { textContent: formatKey(key) }),
                        el('span', { textContent: usageValue.toFixed(1) + '%' })
                    ]),
                    el('div', { className: 'cu-progress-bar' }, [
                        el('div', {
                            className: 'cu-progress-fill',
                            style: { width: clampedWidth, background: fillColor }
                        })
                    ])
                ];

                const hasCredits = settings.show_remaining_credits && typeof entry.remaining_credits === 'number';
                if (timeDisplay || hasCredits) {
                    statChildren.push(
                        el('div', { className: 'cu-reset-time' }, [
                            el('span', { textContent: timeDisplay }),
                            hasCredits ? el('span', { className: 'cu-credits', textContent: entry.remaining_credits.toLocaleString() + ' GXU left' }) : null
                        ])
                    );
                }

                statNodes.push(el('div', { className: 'cu-stat' }, statChildren));
            }
        });

        return statNodes;
    }

    function renderUsage() {
        const body = document.getElementById('claude-usage-body');
        if (!body) return;

        checkClaudeDomBridge();
        claudeData = GM_getValue('claude_cached_usage', claudeData || {});
        geminiData = GM_getValue('gemini_cached_usage', geminiData || {});

        const providers = [];
        if (settings.show_both_providers) {
            if (IS_CLAUDE) {
                providers.push({ id: 'claude', label: 'Claude', data: claudeData, color: '#D97757' });
                providers.push({ id: 'gemini', label: 'Gemini', data: geminiData, color: '#8ab4f8' });
            } else {
                providers.push({ id: 'gemini', label: 'Gemini', data: geminiData, color: '#8ab4f8' });
                providers.push({ id: 'claude', label: 'Claude', data: claudeData, color: '#D97757' });
            }
        } else if (IS_CLAUDE) {
            providers.push({ id: 'claude', label: 'Claude', data: claudeData, color: '#D97757' });
        } else {
            providers.push({ id: 'gemini', label: 'Gemini', data: geminiData, color: '#8ab4f8' });
        }

        const outNodes = [];
        for (const p of providers) {
            const statNodes = buildProviderStatNodes(p.data, p.color);
            if (settings.show_both_providers) {
                const secChildren = [
                    el('div', { className: 'cu-provider-label' }, [
                        el('span', { textContent: p.label })
                    ])
                ];
                if (statNodes.length > 0) {
                    secChildren.push(...statNodes);
                } else if (p.id === 'claude') {
                    secChildren.push(el('div', { className: 'cu-loading', textContent: 'Send 1 message in Claude to capture Free-tier quota.' }));
                } else {
                    secChildren.push(el('div', { className: 'cu-loading', textContent: 'Open Gemini to sync usage.' }));
                }
                outNodes.push(el('div', { className: 'cu-provider-section' }, secChildren));
            } else {
                if (statNodes.length > 0) {
                    outNodes.push(...statNodes);
                } else if (p.id === 'claude') {
                    outNodes.push(el('div', { className: 'cu-loading', textContent: 'Free tier hides /usage. Send 1 message in Claude to capture live quota.' }));
                } else {
                    outNodes.push(el('div', { className: 'cu-loading', textContent: 'Fetching Gemini usage...' }));
                }
            }
        }

        const activeMeta = (IS_CLAUDE ? claudeData : geminiData) && (IS_CLAUDE ? claudeData : geminiData)._meta;
        if (activeMeta && activeMeta.updated_at) {
            const updated = new Date(activeMeta.updated_at);
            if (Number.isFinite(updated.getTime())) {
                outNodes.push(el('div', {
                    className: 'cu-reset-time',
                    textContent: 'Updated ' + updated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                }));
            }
        }

        clearAndAppend(body, outNodes);
    }

    function renderSettings() {
        const settingsPanel = document.getElementById('claude-usage-settings-panel');
        if (!settingsPanel) return;

        const children = [
            el('div', {
                style: {
                    fontWeight: '600',
                    marginBottom: '8px',
                    fontSize: '11px',
                    color: '#FFF',
                    textTransform: 'uppercase'
                },
                textContent: 'Tracking Options'
            })
        ];

        const toggleItems = [
            { key: 'show_five_hour', label: '5-Hour Limit' },
            { key: 'show_seven_day', label: 'Weekly Limit' },
            { key: 'show_remaining_credits', label: 'Show Gemini GXU Credits' },
            { key: 'show_both_providers', label: 'Show Claude + Gemini' }
        ];

        toggleItems.forEach(item => {
            const checkbox = el('input', {
                type: 'checkbox',
                checked: Boolean(settings[item.key]),
                onChange: (e) => {
                    settings[item.key] = e.target.checked;
                    GM_setValue('cg_usage_settings', settings);
                    renderUsage();
                }
            });
            children.push(el('label', { className: 'cu-setting-row' }, [checkbox, item.label]));
        });

        children.push(el('div', { className: 'cu-settings-divider' }));

        const autoRefreshCheckbox = el('input', {
            type: 'checkbox',
            id: 'cu-toggle-autorefresh',
            checked: Boolean(settings.auto_refresh_enabled),
            onChange: (e) => {
                settings.auto_refresh_enabled = e.target.checked;
                GM_setValue('cg_usage_settings', settings);
                renderSettings();
                applyAutoRefresh();
            }
        });
        children.push(el('label', { className: 'cu-setting-row' }, [autoRefreshCheckbox, 'Enable Auto-Refresh']));

        const intervalInput = el('input', {
            type: 'number',
            id: 'cu-input-interval',
            className: 'cu-time-input',
            value: settings.auto_refresh_minutes,
            min: '1',
            step: '1',
            onChange: (e) => {
                let val = parseInt(e.target.value, 10);
                if (isNaN(val) || val < 1) val = 1;
                settings.auto_refresh_minutes = val;
                GM_setValue('cg_usage_settings', settings);
                applyAutoRefresh();
            }
        });

        const intervalRowStyle = settings.auto_refresh_enabled
            ? {}
            : { opacity: '0.5', pointerEvents: 'none' };

        children.push(el('label', { className: 'cu-setting-row', style: intervalRowStyle }, ['Interval (Minutes)', intervalInput]));

        clearAndAppend(settingsPanel, children);
    }

    async function fetchClaudeData() {
        checkClaudeDomBridge();
        const usageProp = 'utili' + 'zation';
        if (!orgId) {
            const orgRes = await fetch('/api/organizations', { credentials: 'include' });
            if (orgRes.ok) {
                const orgs = await orgRes.json();
                if (Array.isArray(orgs) && orgs.length > 0) {
                    orgId = orgs[0].uuid;
                }
            }
        }

        if (orgId) {
            const usageRes = await fetch('/api/organizations/' + orgId + '/usage', { credentials: 'include' });
            if (usageRes.ok) {
                const apiUsage = await usageRes.json();
                const hasValidApiUsage = Object.keys(apiUsage || {}).some(
                    k => apiUsage[k] && typeof apiUsage[k] === 'object' && apiUsage[k][usageProp] !== null && apiUsage[k][usageProp] !== undefined
                );
                if (hasValidApiUsage) {
                    claudeData = Object.assign({}, apiUsage, { _meta: { updated_at: new Date().toISOString(), source: 'usage API' } });
                    GM_setValue('claude_cached_usage', claudeData);
                }
            }
        }
    }

    function getGeminiUsageUrl() {
        const uMatch = /^\/u\/\d+/.exec(location.pathname || '');
        return uMatch ? uMatch[0] + '/usage' : '/usage';
    }

    async function fetchGeminiData() {
        const usageUrl = getGeminiUsageUrl();
        const res = await fetch(usageUrl, {
            method: 'GET',
            credentials: 'include',
            cache: 'no-store'
        });
        if (!res.ok) throw new Error('Gemini /usage returned HTTP ' + res.status + '.');
        const html = await res.text();
        const parsed = parseGeminiUsageHtml(html);
        if (!parsed) {
            throw new Error(html.includes('GXU_FIVE_HOURLY')
                ? 'Gemini usage data found but not understood. Google may have changed its format.'
                : 'Gemini usage data not found. You may be signed out, or on a different Google account.');
        }
        geminiData = parsed;
        GM_setValue('gemini_cached_usage', geminiData);
    }

    async function fetchData() {
        if (fetchInFlight) return;
        fetchInFlight = true;
        const refreshBtn = document.getElementById('cu-refresh');
        const body = document.getElementById('claude-usage-body');

        if (refreshBtn) {
            refreshBtn.style.transform = 'rotate(180deg)';
            refreshBtn.style.transition = 'transform 0.3s ease';
        }

        try {
            if (IS_CLAUDE) {
                await fetchClaudeData();
            } else if (IS_GEMINI) {
                await fetchGeminiData();
            }
            renderSettings();
            renderUsage();
        } catch (error) {
            console.error('Usage Widget Error:', error);
            renderUsage();
            if (body) {
                body.appendChild(el('div', {
                    className: 'cu-loading',
                    style: { color: '#e74c3c' },
                    textContent: 'Refresh failed: ' + (error && error.message ? error.message : 'unknown error')
                }));
            }
        } finally {
            fetchInFlight = false;
            if (refreshBtn) {
                setTimeout(() => { refreshBtn.style.transform = 'rotate(0deg)'; }, 300);
            }
        }
    }

    function buildWidget() {
        if (document.getElementById('claude-usage-widget') || !document.body) return;

        injectStyles();
        attachGlobalListeners();

        const badgeText = IS_CLAUDE ? 'Claude' : 'Gemini';

        const refreshBtn = el('button', {
            id: 'cu-refresh',
            title: 'Refresh Data',
            textContent: '↻',
            onClick: fetchData
        });

        const settingsPanel = el('div', { id: 'claude-usage-settings-panel' });

        const settingsBtn = el('button', {
            id: 'cu-settings-btn',
            title: 'Toggle Settings',
            textContent: '⚙',
            onClick: () => {
                settingsPanel.style.display = settingsPanel.style.display === 'block' ? 'none' : 'block';
            }
        });

        const header = el('div', {
            id: 'claude-usage-header',
            onMousedown: dragStart
        }, [
            el('span', { className: 'cu-title' }, [
                'Usage ',
                el('span', { className: 'cu-badge', textContent: badgeText })
            ]),
            el('div', { className: 'cu-controls' }, [refreshBtn, settingsBtn])
        ]);

        const body = el('div', { id: 'claude-usage-body' }, [
            el('div', { className: 'cu-loading', textContent: 'Loading...' })
        ]);

        widget = el('div', { id: 'claude-usage-widget' }, [header, body, settingsPanel]);
        const savedTop = parseFloat(widgetPos.top);
        widget.style.top = (Number.isFinite(savedTop) ? Math.max(0, Math.min(savedTop, Math.max(0, window.innerHeight - 80))) : 20) + 'px';

        const savedLeft = parseFloat(widgetPos.left);
        if (widgetPos.left && widgetPos.left !== 'auto' && Number.isFinite(savedLeft)) {
            widget.style.left = Math.max(0, Math.min(savedLeft, Math.max(0, window.innerWidth - 80))) + 'px';
        } else {
            widget.style.right = widgetPos.right || '20px';
        }

        document.body.appendChild(widget);

        renderSettings();
        renderUsage();
        fetchData();
        applyAutoRefresh();
    }

    // Persistent Background Checker
    setInterval(() => {
        if (IS_CLAUDE) {
            injectMainWorldClaudeScript();
            checkClaudeDomBridge();
        }
        if (!document.getElementById('claude-usage-widget') && document.body) {
            buildWidget();
        }
    }, 1000);

})();