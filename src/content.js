(() => {
    const root = document.documentElement;
    let settings = { ...HB.DEFAULTS };
    let loaded = false;

    // ---------- settings ----------
    const topHost = () => {
        try {
            const a = location.ancestorOrigins;
            return new URL(a?.length ? a[a.length - 1] : location.href).hostname.replace(/^www\./, "");
        } catch {
            return location.hostname;
        }
    };
    const active = () => settings.on && !settings.offSites.includes(topHost());
    const flag = (name, on) => root.toggleAttribute(name, on);
    const applySettings = (s) => {
        settings = { ...HB.DEFAULTS, ...s };
        loaded = true;
        root.style.setProperty("--hb-blur", settings.blur + "px");
        root.style.setProperty("--hb-gray", settings.gray ? "1" : "0");
        flag("data-hb-off", !active());
        flag("data-hb-noimg", !settings.images);
        flag("data-hb-novid", !settings.videos);
        flag("data-hb-hover", settings.hover);
        for (const ref of known) {
            const el = ref.deref();
            if (!el) known.delete(ref);
            else decide(el);
        }
        if (videosOn()) document.querySelectorAll("video").forEach(watchVideo);
        else for (const e of engines.values()) e.stop();
        engines.forEach((e) => e.setAudioDelay());
        scan(document);
    };
    const imagesOn = () => loaded && active() && settings.images;
    const videosOn = () => loaded && active() && settings.videos;

    // ---------- link to the detector ----------
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const send = async (msg, tries = 40) => {
        for (let i = 0; i < tries; i++) {
            const res = await chrome.runtime.sendMessage(msg).catch(() => undefined);
            if (res !== undefined) return res;
            await chrome.runtime.sendMessage({ t: "hb-wake" }).catch(() => {});
            await pause(Math.min(1000, 100 * (i + 1)));
        }
        return { error: "detector unreachable" };
    };

    // ---------- images, SVG images, inline backgrounds ----------
    const state = new WeakMap(); // element -> { src, found, blob, filter, key }
    const seen = new Map(); // address -> found: an image that comes back is decided at once
    const SEEN_MAX = 2000;
    const dropped = new FinalizationRegistry((filter) => filter.deref()?.remove());
    const known = new Set();
    const MIN_SIDE = 32; // icons and tracking pixels

    const sourceOf = (el) => {
        if (el instanceof HTMLImageElement) return el.currentSrc || el.src;
        if (el instanceof SVGImageElement) return el.href.baseVal && new URL(el.href.baseVal, document.baseURI).href;
        const m = [...(el.style?.backgroundImage || "").matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)];
        return m.map((x) => new URL(x[1], document.baseURI).href).join("\n");
    };
    const mark = (el, value) => {
        if (value !== "part" && el.style?.filter.includes("#hb-")) {
            el.style.removeProperty("filter");
            state.get(el)?.filter?.remove();
            resized.unobserve(el);
        }
        if (el.getAttribute("data-hb") === value) return;
        if (value) el.setAttribute("data-hb", value);
        else el.removeAttribute("data-hb");
    };
    const decide = (el) => {
        const st = state.get(el);
        if (!st?.found) return mark(el, null);
        if (st.peek) return mark(el, "peek");
        const hide = st.found.map((f) => HB.regions(f, settings));
        if (hide.every((r) => !r)) return mark(el, "ok");
        if (hide.length === 1 && Array.isArray(hide[0]) && el instanceof HTMLImageElement)
            return cover(el, st, hide[0]);
        mark(el, "no");
    };
    // Blurs only the given boxes, with an SVG filter: works on any site and needs no copy of the image.
    const SVG = "http://www.w3.org/2000/svg";
    const svg = (name, attrs, ...children) => {
        const n = document.createElementNS(SVG, name);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
        n.append(...children);
        return n;
    };
    const shelves = new WeakMap(); // document or shadow root -> <svg> holding its filters
    const shelfFor = (el) => {
        const tree = el.getRootNode();
        const home = tree === document ? root : tree;
        let shelf = shelves.get(tree);
        if (!shelf) {
            shelf = svg("svg", { width: 0, height: 0, "aria-hidden": "true" });
            shelf.style.cssText = "position:absolute!important;width:0!important;height:0!important";
            shelves.set(tree, shelf);
            // A missing filter would reveal the image: put the shelf back before the next paint.
            new MutationObserver(() => shelf.isConnected || home.append(shelf)).observe(home, { childList: true });
        }
        if (!shelf.isConnected) home.append(shelf);
        return shelf;
    };
    // Where the picture sits inside the element, as fractions of the element's box.
    const pictureBox = (el) => {
        const cs = getComputedStyle(el);
        const px = (k) => parseFloat(cs[k]) || 0;
        const W = el.offsetWidth;
        const H = el.offsetHeight;
        if (!W || !H || !el.naturalWidth) return null;
        const left = px("borderLeftWidth") + px("paddingLeft");
        const top = px("borderTopWidth") + px("paddingTop");
        const cw = W - left - px("borderRightWidth") - px("paddingRight");
        const ch = H - top - px("borderBottomWidth") - px("paddingBottom");
        const [nw, nh] = [el.naturalWidth, el.naturalHeight];
        const contain = Math.min(cw / nw, ch / nh);
        const k = { contain, cover: Math.max(cw / nw, ch / nh), none: 1, "scale-down": Math.min(1, contain) }[cs.objectFit];
        const w = k ? nw * k : cw;
        const h = k ? nh * k : ch;
        const at = (v, room) => (v?.endsWith("%") ? (parseFloat(v) / 100) * room : parseFloat(v) || 0);
        const [ox, oy] = cs.objectPosition.split(" ");
        return { x: (left + at(ox, cw - w)) / W, y: (top + at(oy, ch - h)) / H, w: w / W, h: h / H, W, H };
    };
    let filterId = 0;
    const resized = new ResizeObserver((list) => list.forEach(({ target }) => decide(target)));
    const PAD = 0.1;
    const cover = (el, st, boxes) => {
        const p = el.complete && pictureBox(el);
        resized.observe(el);
        if (!p) return mark(el, "no"); // not laid out yet: comes back through "load" or the resize observer
        const key = JSON.stringify([boxes, p, settings.blur, settings.gray]);
        if (!st.filter) {
            st.filter = svg("filter", { id: `hb-${++filterId}-${Math.random().toString(36).slice(2)}` });
            dropped.register(el, new WeakRef(st.filter));
        }
        if (st.key !== key) {
            st.key = key;
            const px = Math.max(settings.blur, 0.05 * Math.max(p.W, p.H));
            const parts = boxes.map(([x0, y0, x1, y1]) => {
                const mx = (x1 - x0) * PAD;
                const my = (y1 - y0) * PAD;
                const cut = (v) => Math.min(1, Math.max(0, v));
                const x = cut(p.x + (x0 - mx) * p.w);
                const y = cut(p.y + (y0 - my) * p.h);
                return { x, y, width: cut(p.x + (x1 + mx) * p.w) - x, height: cut(p.y + (y1 + my) * p.h) - y };
            });
            const f = st.filter;
            for (const [k, v] of Object.entries({
                x: 0, y: 0, width: 1, height: 1,
                primitiveUnits: "objectBoundingBox",
                "color-interpolation-filters": "sRGB",
            })) f.setAttribute(k, v);
            f.replaceChildren(
                svg("feGaussianBlur", { in: "SourceGraphic", stdDeviation: `${px / p.W} ${px / p.H}`, result: "b" }),
                svg("feColorMatrix", { in: "b", type: "saturate", values: settings.gray ? 0 : 1, result: "s" }),
                // Blurring fades out near the edges; made opaque, or the original would show through.
                svg("feComponentTransfer", { in: "s", result: "g" }, svg("feFuncA", { type: "linear", slope: 0, intercept: 1 })),
                ...parts
                    .filter((r) => r.width > 0 && r.height > 0)
                    .map((r, i) => svg("feOffset", { in: "g", dx: 0, dy: 0, ...r, result: "r" + i })),
                svg("feMerge", {},
                    svg("feMergeNode", { in: "SourceGraphic" }),
                    ...parts.filter((r) => r.width > 0 && r.height > 0).map((_, i) => svg("feMergeNode", { in: "r" + i }))
                )
            );
        }
        const shelf = shelfFor(el);
        if (st.filter.parentNode !== shelf) shelf.append(st.filter);
        if (!el.style.filter.includes(st.filter.id))
            el.style.setProperty("filter", `url("#${st.filter.id}")`, "important");
        mark(el, "part");
    };
    const analyse = async (src, el, st) => {
        if (seen.has(src)) return { found: seen.get(src) };
        if (src.startsWith("blob:")) {
            st.blob = await (await fetch(src)).blob();
            return send({ t: "hb-image", blob: st.blob });
        }
        const res = await send({ t: "hb-image", src });
        if (res.found) {
            seen.set(src, res.found);
            if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
        }
        if (res.found || !(el instanceof HTMLImageElement)) return res;
        // The server refused the detector's own request: read the pixels already on the page.
        await el.decode();
        const c = new OffscreenCanvas(el.naturalWidth, el.naturalHeight);
        c.getContext("2d").drawImage(el, 0, 0);
        st.blob = await c.convertToBlob({ type: "image/webp" });
        return send({ t: "hb-image", blob: st.blob });
    };
    const tiny = (el) =>
        el instanceof HTMLImageElement &&
        el.complete &&
        el.naturalWidth > 0 &&
        Math.min(el.naturalWidth, el.naturalHeight) < MIN_SIDE;

    const checkImage = (el) => {
        if (!imagesOn()) return;
        const src = sourceOf(el);
        let st = state.get(el);
        if (st?.src === src) return decide(el);
        if (!st) known.add(new WeakRef(el));
        st?.filter?.remove();
        st = { src };
        state.set(el, st);
        if (!src || tiny(el)) {
            // Nothing to see yet. An <img> without a source stays covered for when it gets one.
            if (src || !(el instanceof HTMLImageElement)) st.found = [];
            return decide(el);
        }
        const urls = src.split("\n");
        if (urls.every((u) => seen.has(u))) st.found = urls.map((u) => seen.get(u));
        decide(el);
        if (st.found) return;
        Promise.all(urls.map((u) => analyse(u, el, st)))
            .then((all) => {
                if (state.get(el) !== st) return; // the source changed meanwhile
                if (all.every((r) => r.found)) st.found = all.map((r) => r.found);
                decide(el);
            })
            .catch(() => {}); // stays blurred
    };

    // "See an image on hover", for images where only the people are covered.
    let peek;
    document.addEventListener("pointerover", ({ target: el }) => {
        clearTimeout(peek);
        if (!settings.hover || el.getAttribute?.("data-hb") !== "part") return;
        const st = state.get(el);
        peek = setTimeout(() => ((st.peek = true), decide(el)), 800);
        el.addEventListener("pointerleave", () => {
            clearTimeout(peek);
            st.peek = false;
            if (state.get(el) === st) decide(el);
        }, { once: true });
    }, true);

    // ---------- videos ----------
    const engines = (HB.engines = new Map());
    const reloaded = new WeakSet();
    const visible = new IntersectionObserver(
        (entries) => {
            for (const { target: v, isIntersecting } of entries) {
                v.hbVisible = isIntersecting;
                if (isIntersecting) startVideo(v);
                else {
                    engines.get(v)?.stop();
                    engines.delete(v);
                }
            }
        },
        { rootMargin: "200px" }
    );
    const api = {
        settings: () => settings,
        send,
        // Cross-origin pixels: reload once in CORS mode (allowed by media-cors.json).
        unreadable(v) {
            engines.get(v)?.stop();
            engines.delete(v);
            if (reloaded.has(v)) return; // stays blurred
            reloaded.add(v);
            const { currentTime, paused } = v;
            v.crossOrigin = "anonymous";
            v.load();
            v.currentTime = currentTime;
            if (!paused) v.play().catch(() => {});
        },
    };
    const startVideo = (v) => {
        if (!videosOn() || !v.hbVisible || !v.isConnected || v.readyState < 2) return;
        if (engines.get(v)?.alive) return;
        // Keep the (blurred) poster until playback starts.
        if (v.poster && v.paused && v.currentTime === 0) return;
        engines.set(v, new HB.DelayedVideo(v, api));
    };
    const watched = new WeakSet();
    const watchVideo = (v) => {
        if (watched.has(v)) return startVideo(v);
        watched.add(v);
        visible.observe(v);
        for (const ev of ["loadeddata", "playing", "seeked"]) v.addEventListener(ev, () => startVideo(v));
    };

    // ---------- finding media ----------
    const SELECTOR = 'img, svg image, video, [style*="url("]';
    const visit = (el) => {
        if (el instanceof HTMLVideoElement) {
            if (videosOn()) watchVideo(el);
        } else checkImage(el);
    };
    const scan = (node) => {
        if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
        if (node.nodeType === 1) {
            if (node.matches(SELECTOR)) visit(node);
            enterShadow(node);
        }
        node.querySelectorAll(SELECTOR).forEach(visit);
        node.querySelectorAll("*").forEach(enterShadow);
    };
    const WATCH = {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "srcset", "href", "xlink:href", "style", "data-hb"],
    };
    const onMutations = (list) => {
        for (const m of list) {
            if (m.type === "childList") {
                m.addedNodes.forEach(scan);
                continue;
            }
            const el = m.target;
            if (m.attributeName === "data-hb") {
                // The page rewrote our mark (framework re-render): restore it.
                if (state.has(el)) decide(el);
            } else if (el instanceof HTMLVideoElement) {
                if (videosOn()) watchVideo(el);
            } else if (el.matches(SELECTOR) || state.has(el)) {
                if (m.attributeName === "style" && el instanceof HTMLImageElement) {
                    if (el.getAttribute("data-hb") === "part") decide(el); // our filter may have been wiped
                    continue;
                }
                checkImage(el);
            }
        }
    };

    // Page styles do not reach shadow roots, so each one gets its own copy of the sheet.
    const roots = new WeakSet();
    const sheet = fetch(chrome.runtime.getURL("src/blur.css")).then((r) => r.text(), () => "");
    const enterShadow = (host) => {
        if (!host.localName?.includes("-")) return;
        const sr = chrome.dom?.openOrClosedShadowRoot?.(host);
        if (!sr || roots.has(sr)) return;
        roots.add(sr);
        const style = document.createElement("style");
        const inShadow = (css) => css.replace(/html((?::not\(\[[^\]]*\]\)|\[[^\]]*\])+)/g, ":host-context(html$1)");
        sheet.then((css) => (style.textContent = inShadow(css)));
        sr.prepend(style);
        new MutationObserver(onMutations).observe(sr, WATCH);
        sr.addEventListener("load", onLoad, true);
        scan(sr);
    };

    const onLoad = (e) => {
        if (e.target instanceof HTMLImageElement) {
            const st = state.get(e.target);
            if (st && !st.found && tiny(e.target)) state.delete(e.target);
            checkImage(e.target);
        }
    };

    new MutationObserver(onMutations).observe(document, WATCH);
    document.addEventListener("load", onLoad, true);
    chrome.storage.local.get("settings").then(({ settings: s }) => applySettings(s));
    chrome.storage.onChanged.addListener((c) => c.settings && applySettings(c.settings.newValue));
    chrome.runtime.onMessage.addListener((msg, _, reply) => {
        if (msg?.t !== "hb-page" || window !== top) return false;
        const e = [...engines.values()].filter((x) => x.alive);
        reply({ host: topHost(), videos: e.map((x) => ({ ...x.stats, delay: x.delay, sound: !!x.audio })) });
        return false;
    });
})();
