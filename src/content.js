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
    const state = new WeakMap(); // element -> { src, scores }
    const known = new Set();
    const MIN_SIDE = 32; // icons and tracking pixels

    const sourceOf = (el) => {
        if (el instanceof HTMLImageElement) return el.currentSrc || el.src;
        if (el instanceof SVGImageElement) return el.href.baseVal && new URL(el.href.baseVal, document.baseURI).href;
        const m = [...(el.style?.backgroundImage || "").matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)];
        return m.map((x) => new URL(x[1], document.baseURI).href).join("\n");
    };
    const mark = (el, value) => {
        if (el.getAttribute("data-hb") === value) return;
        if (value) el.setAttribute("data-hb", value);
        else el.removeAttribute("data-hb");
    };
    const decide = (el) => {
        const st = state.get(el);
        if (!st?.scores) return mark(el, null);
        mark(el, st.scores.some((s) => HB.mustBlur(s, settings)) ? "no" : "ok");
    };
    const analyse = async (src, el) => {
        if (src.startsWith("blob:")) {
            const blob = await (await fetch(src)).blob();
            return send({ t: "hb-image", blob });
        }
        const res = await send({ t: "hb-image", src });
        if (res.scores || !(el instanceof HTMLImageElement)) return res;
        // The server refused the detector's own request: read the pixels already on the page.
        await el.decode();
        const c = new OffscreenCanvas(el.naturalWidth, el.naturalHeight);
        c.getContext("2d").drawImage(el, 0, 0);
        return send({ t: "hb-image", blob: await c.convertToBlob({ type: "image/webp" }) });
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
        st = { src };
        state.set(el, st);
        if (!src || tiny(el)) {
            // Nothing to see yet. An <img> without a source stays covered for when it gets one.
            if (src || !(el instanceof HTMLImageElement)) st.scores = [];
            return decide(el);
        }
        decide(el);
        Promise.all(src.split("\n").map((u) => analyse(u, el)))
            .then((all) => {
                if (state.get(el) !== st) return; // the source changed meanwhile
                if (all.every((r) => r.scores)) st.scores = all.map((r) => r.scores);
                decide(el);
            })
            .catch(() => {}); // stays blurred
    };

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
                if (m.attributeName === "style" && el instanceof HTMLImageElement) continue;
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
            if (st && !st.scores && tiny(e.target)) state.delete(e.target);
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
