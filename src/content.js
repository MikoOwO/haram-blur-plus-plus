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
        // Reaches the copies made by <use>, where selectors cannot see the page around them.
        root.style.setProperty("--hb-use", active() && settings.images ? "blur(var(--hb-blur)) grayscale(var(--hb-gray))" : "none");
        flag("data-hb-off", !active());
        flag("data-hb-noimg", !settings.images);
        flag("data-hb-novid", !settings.videos);
        flag("data-hb-hover", settings.hover);
        for (const ref of known) {
            const el = ref.deref();
            if (!el) known.delete(ref);
            else {
                decide(el);
                if (bg.has(el)) decideBg(el);
            }
        }
        if (videosOn()) document.querySelectorAll("video").forEach(watchVideo);
        else for (const e of engines.values()) e.stop();
        engines.forEach((e) => e.setAudioDelay());
        scan(document);
        runBg();
    };
    // Until the settings are read, images are treated as if everything were on, and nothing is revealed.
    const imagesOn = () => active() && settings.images;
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
    // state: element -> { src, found, busy, dims, filter, key }
    //   src: address being judged; found: list of results, one per address; dims: real size of the judged file
    const state = new WeakMap();
    const seen = new Map(); // address -> result: an image that comes back is decided at once
    const SEEN_MAX = 2000;
    const dropped = new FinalizationRegistry((filter) => filter.deref()?.remove());
    const known = new Set();
    const MIN_SIDE = 32; // icons and tracking pixels
    const isImg = (el) => el instanceof HTMLImageElement;
    const absolute = (u) => {
        try {
            return new URL(u, document.baseURI).href;
        } catch {
            return "";
        }
    };
    const urlsIn = (css) =>
        [...(css || "").matchAll(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)"']*))\s*\)/g)]
            .map((m) => (m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, "$1").trim())
            .filter((u) => u && !u.startsWith("#"))
            .map(absolute);

    const hasChoices = (el) => el.hasAttribute("srcset") || el.parentNode instanceof HTMLPictureElement;
    const sourceOf = (el) => {
        // currentSrc keeps the previous address until the new image has loaded: use src when it is the only one.
        if (isImg(el)) return hasChoices(el) ? el.currentSrc : el.src;
        if (el instanceof SVGImageElement) return el.href.baseVal && absolute(el.href.baseVal);
        if (el instanceof HTMLObjectElement) return el.data;
        if (el instanceof HTMLEmbedElement || el instanceof HTMLInputElement) return el.src;
        // Every address in the attribute, custom properties included.
        return [...new Set(urlsIn(el.getAttribute("style")))].join("\n");
    };
    const OWN = "#hb-";
    const mark = (el, value) => {
        const st = state.get(el);
        const inline = el.style?.filter || "";
        if (value !== "part" && inline.includes(OWN)) {
            restoreFilter(el, st);
            st?.filter?.remove();
            resized.unobserve(el);
            parts.delete(el);
        }
        if (el.getAttribute("data-hb") !== value) {
            if (value) el.setAttribute("data-hb", value);
            else el.removeAttribute("data-hb");
        }
        // A site rule stronger than our sheet: put the blur on the element itself.
        const hidden = !value || value === "no";
        if (hidden && st && !st.forced && el.matches?.("img, image, input") && imagesOn()) {
            if (!getComputedStyle(el).filter.includes("blur(")) {
                keepFilter(el, st);
                st.forced = true;
                el.style.setProperty("filter", "blur(var(--hb-blur, 24px)) grayscale(var(--hb-gray, 1))", "important");
                // Still overruled (a component styling what it is given): paint nothing at all.
                if (!getComputedStyle(el).filter.includes("blur(")) {
                    el.style.setProperty("object-position", "-100000px 0", "important");
                    el.style.setProperty("object-fit", "none", "important");
                    st.emptied = true;
                }
            }
        } else if (!hidden && st?.forced) {
            st.forced = false;
            if (st.emptied) {
                el.style.removeProperty("object-position");
                el.style.removeProperty("object-fit");
                st.emptied = false;
            }
            if (value !== "part") restoreFilter(el, st);
        }
        // Its own background was hidden until now, so it could not be read.
        if (isImg(el) && !hidden && imagesOn() && el.getAttribute("style")?.includes("url(")) checkBg(el);
    };
    // Gives the element back as the site made it.
    const release = (el, st) => {
        if (!el.hasAttribute("data-hb") && !st?.forced) return;
        if (st) mark(el, "peek");
        mark(el, null);
    };
    const keepFilter = (el, st) => {
        st.siteFilter ??= [el.style.getPropertyValue("filter"), el.style.getPropertyPriority("filter")];
    };
    const restoreFilter = (el, st) => {
        const [v, p] = st?.siteFilter || ["", ""];
        if (st) st.siteFilter = undefined;
        if (v && !v.includes(OWN)) el.style.setProperty("filter", v, p);
        else el.style.removeProperty("filter");
    };
    const decide = (el) => {
        const st = state.get(el);
        if (!imagesOn()) return release(el, st);
        if (!loaded || !st?.found) return mark(el, null);
        // Never reveal an <img> that is still loading: what will appear may not be what was judged.
        if (isImg(el) && (!el.complete || st.waiting)) return mark(el, null);
        if (st.peek) return mark(el, "peek");
        const hide = st.found.map((f) => HB.regions(f, settings));
        if (hide.every((r) => !r)) return mark(el, "ok");
        if (hide.length === 1 && Array.isArray(hide[0]) && isImg(el))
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
    const parts = new Set(); // images whose people are covered: re-measured when the page changes a class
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
            const areas = boxes.map(([x0, y0, x1, y1]) => {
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
                ...areas
                    .filter((r) => r.width > 0 && r.height > 0)
                    .map((r, i) => svg("feOffset", { in: "g", dx: 0, dy: 0, ...r, result: "r" + i })),
                svg("feMerge", {},
                    svg("feMergeNode", { in: "SourceGraphic" }),
                    ...areas.filter((r) => r.width > 0 && r.height > 0).map((_, i) => svg("feMergeNode", { in: "r" + i }))
                )
            );
        }
        const shelf = shelfFor(el);
        if (st.filter.parentNode !== shelf) shelf.append(st.filter);
        if (!el.style.filter.includes(st.filter.id)) keepFilter(el, st);
        parts.add(el);
        if (!el.style.filter.includes(st.filter.id))
            el.style.setProperty("filter", `url("#${st.filter.id}")`, "important");
        mark(el, "part");
    };
    // ---- getting a verdict ----
    const remember = (src, found) => {
        seen.set(src, found);
        if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
        return found;
    };
    const local = (src) => /^(blob|data):/.test(src) || (location.origin !== "null" && src.startsWith(location.origin + "/"));
    const result = (res) => {
        if (!res?.found) throw new Error(res?.error || "no result");
        return res.found;
    };
    // From the address. Same-site files are read here, from the page's own cache, to avoid a second download.
    const judgeFile = async (src, any) => {
        if (seen.has(src)) return seen.get(src);
        if (local(src)) {
            const blob = await fetch(src, { cache: "force-cache" }).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
            if (blob) return remember(src, result(await send({ t: "hb-image", blob, any })));
        }
        return remember(src, result(await send({ t: "hb-image", src, any })));
    };
    // From the pixels on the page. Throws when the browser does not allow reading them.
    const LOOK = 640;
    const judgePixels = async (el) => {
        const k = Math.min(1, LOOK / Math.max(el.naturalWidth, el.naturalHeight));
        const w = Math.max(1, Math.round(el.naturalWidth * k));
        const h = Math.max(1, Math.round(el.naturalHeight * k));
        const bmp = await createImageBitmap(el, { resizeWidth: w, resizeHeight: h, resizeQuality: "medium" });
        const g = new OffscreenCanvas(w, h).getContext("2d");
        g.fillStyle = "rgb(114,114,114)";
        g.fillRect(0, 0, w, h);
        g.drawImage(bmp, 0, 0);
        bmp.close();
        return result(await send({ t: "hb-pixels", px: g.getImageData(0, 0, w, h).data, w, h }));
    };
    const MOVING = /^data:image\/(gif|webp|apng|png|avif)|\.(gif|webp|apng|avif)(\?|$)/i;
    const merge = (a, b) => ({ boxes: [...a.boxes, ...b.boxes], x: Math.max(a.x || 0, b.x || 0), w: a.w, h: a.h });
    // The server may have sent the detector another picture than the one on the page.
    const sameShape = (el, found) => {
        if (found.fresh) return false; // made anew at each request
        if (!found.w || !el.naturalWidth) return true;
        const a = found.w / found.h;
        const b = el.naturalWidth / el.naturalHeight;
        return Math.abs(a - b) <= 0.03 * Math.max(a, b);
    };
    const tiny = (el) => Math.min(el.naturalWidth, el.naturalHeight) < MIN_SIDE;

    const checkImage = (el) => {
        if (!imagesOn()) return;
        const src = sourceOf(el);
        let st = state.get(el);
        if (!st) known.add(new WeakRef(el));
        if (st?.src !== src) {
            st?.filter?.remove();
            st = { src, forced: st?.forced, siteFilter: st?.siteFilter, emptied: st?.emptied };
            state.set(el, st);
            decide(el); // covered again before the next paint
        }
        if (isImg(el)) return checkImg(el, st);
        if (st.found || st.busy) return decide(el);
        if (!src) {
            // An empty <object> or <image> stays covered; a style without any address has nothing to hide.
            if (el.hasAttribute("style") && !el.matches("image, object, embed, input")) st.found = [];
            return decide(el);
        }
        const inline = !el.matches("image, object, embed, input");
        if (inline && !el.getAttribute("style").includes("--") && isSmall(el)) {
            st.found = [];
            growing.observe(el);
            return decide(el);
        }
        const urls = src.split("\n");
        if (inline) urls.forEach((u) => asked.add(u));
        if (urls.every((u) => seen.has(u))) {
            st.found = urls.map((u) => seen.get(u));
            return decide(el);
        }
        st.busy = true;
        const any = el.matches("object, embed"); // may hold something else than an image
        Promise.all(urls.map((u) => judgeFile(u, any)))
            .then((all) => (st.found = all), () => {}) // on failure: stays hidden
            .then(() => state.get(el) === st && decide(el));
    };

    const checkImg = (el, st) => {
        const { src } = st;
        if (!src) return mark(el, null); // covered, for when it gets a source
        const loaded = el.complete && !st.waiting;
        if (loaded && (!el.naturalWidth || tiny(el))) {
            st.found = []; // broken, or an icon
            return decide(el);
        }
        if (!st.found && seen.has(src)) st.found = [seen.get(src)];
        if (st.found && loaded && st.found[0] && !st.matched) {
            if (sameShape(el, st.found[0])) st.matched = true;
            else st.found = undefined;
            if (!st.found) st.mismatch = true;
        }
        if (st.found) return decide(el);
        decide(el);
        const done = (found) => {
            if (state.get(el) !== st) return; // the source changed meanwhile
            st.found = [found];
            checkImg(el, st);
        };
        const pixels = async () => {
            let found = await judgePixels(el);
            if (MOVING.test(src)) found = merge(found, await judgeFile(src));
            st.matched = true;
            return st.mismatch ? found : remember(src, found);
        };
        if (!st.mismatch && !local(src)) {
            // Another site: ask at once, while the page is still loading its own copy.
            if (!st.busy) {
                st.busy = true;
                judgeFile(src).then(done, () => {
                    st.mismatch = true; // refused: the pixels on the page are the last resort
                    if (state.get(el) === st) checkImg(el, st);
                });
            }
        } else if (loaded && !st.reading) {
            st.reading = true;
            pixels()
                .catch(() => (st.mismatch ? Promise.reject() : judgeFile(src)))
                .then(done, () => {}); // unreadable: stays blurred
        }
    };
    // The page changed what an <img> with several candidates may show: cover it until that is settled.
    const reconsider = (el) => {
        if (!imagesOn()) return;
        const st = state.get(el);
        if (!st || !hasChoices(el)) return checkImage(el);
        st.waiting = true;
        decide(el);
        setTimeout(() => {
            st.waiting = false;
            if (el.complete) checkImage(el); // otherwise the "load" event will do it
        });
    };

    // ---------- backgrounds and pictures set by style sheets ----------
    const bg = new WeakMap(); // element -> { src, found, content }
    const asked = new Set(); // addresses already found by reading styles
    const NO_BOX = new Set("script style link meta head title base br video canvas source track template noscript param".split(" "));
    const decideBg = (el) => {
        const b = bg.get(el);
        const v = !loaded || !b.found ? "wait" : b.found.some((f) => HB.regions(f, settings)) ? "no" : "ok";
        if (el.getAttribute("data-hb-bg") !== v) el.setAttribute("data-hb-bg", v);
        el.toggleAttribute("data-hb-content", b.content && v !== "ok");
    };
    // A box the size of an icon: not worth a check, until it grows.
    const isSmall = (el) => {
        if (el === root || el === document.body) return false; // these paint the whole page
        const { width, height } = el.getBoundingClientRect();
        // Both sides: a long thin box can be one strip of a photo.
        return width > 0 && height > 0 && Math.max(width, height) < MIN_SIDE;
    };
    const growing = new ResizeObserver((list) => {
        for (const { target: el } of list) {
            if (isSmall(el)) continue;
            growing.unobserve(el);
            if (state.has(el) && !isImg(el)) {
                state.get(el).src = undefined;
                checkImage(el);
            }
            bg.delete(el);
            checkBg(el);
        }
    });
    const pictureStyles = (cs) => [cs.backgroundImage, cs.borderImageSource, cs.content].join(" ");
    const checkBg = (el) => {
        if (NO_BOX.has(el.localName) || el instanceof SVGElement) return;
        // Read the site's own value, not ours ("ok" changes nothing).
        if (el.hasAttribute("data-hb-bg") && el.getAttribute("data-hb-bg") !== "ok") el.removeAttribute("data-hb-bg");
        const own = getComputedStyle(el);
        let css = pictureStyles(own);
        let beyond = own.listStyleImage !== "none" && own.display.includes("list-item") ? own.listStyleImage : "";
        let content = own.content.includes("url(");
        let animated = own.animationName !== "none";
        for (const pseudo of ["::before", "::after"]) {
            const cs = getComputedStyle(el, pseudo);
            if (cs.content === "none") continue;
            beyond += pictureStyles(cs);
            animated ||= cs.animationName !== "none";
        }
        // What an animation will show later counts too.
        if (animated)
            for (const { effect } of el.getAnimations({ subtree: true }))
                if (effect?.target === el)
                    for (const k of effect.getKeyframes()) {
                        beyond += pictureStyles(k);
                        content ||= !effect.pseudoElement && !!k.content?.includes("url(");
                    }
        if (!(css + beyond).includes("url(")) {
            el.removeAttribute("data-hb-bg");
            el.removeAttribute("data-hb-content");
            return void bg.delete(el);
        }
        if (!beyond.includes("url(") && !content && isSmall(el)) {
            css = "";
            growing.observe(el);
        }
        const src = [...new Set(urlsIn(css + beyond))].join("\n");
        let b = bg.get(el);
        if (!b) known.add(new WeakRef(el));
        if (b?.src !== src) {
            b = { src, content };
            bg.set(el, b);
            const urls = src.split("\n").filter(Boolean);
            urls.forEach((u) => asked.add(u));
            if (urls.every((u) => seen.has(u))) b.found = urls.map((u) => seen.get(u));
            else
                Promise.all(urls.map((u) => judgeFile(u))).then((all) => {
                    b.found = all;
                    if (bg.get(el) === b) decideBg(el);
                }, () => {});
        }
        decideBg(el);
    };
    // Done before the paint, as long as the page does not add too much at once.
    const BUDGET_MS = 20;
    const MANY = 1500;
    const GRID = 8;
    const bgQueue = new Set();
    let bgLater = false;
    const roots = new WeakMap(); // host -> its shadow root
    const onScreen = (dx = 0.5, dy = 0.5) => {
        const found = new Set();
        for (let i = 0; i < GRID * GRID; i++) {
            const x = (((i % GRID) + dx) / GRID) * innerWidth;
            const y = ((Math.floor(i / GRID) + dy) / GRID) * innerHeight;
            const trees = [document];
            for (const tree of trees)
                for (const el of tree.elementsFromPoint(x, y)) {
                    found.add(el);
                    const sr = roots.get(el);
                    if (sr && !trees.includes(sr)) trees.push(sr);
                }
        }
        return found;
    };
    const PHASES = [[0.5, 0.5], [0, 0], [0, 0.5], [0.5, 0]]; // another set of points each time, so that small boxes are met too
    let phase = 0;
    // Last resort, for changes that leave no trace in the page (:checked, :hover) and pictures already loaded.
    const sweep = () => {
        if (imagesOn() && !document.hidden) for (const el of onScreen(...PHASES[phase++ % 4])) checkBg(el);
    };
    setInterval(sweep, 250);
    let sweeping = 0;
    const soon = () => (sweeping ||= requestAnimationFrame(() => ((sweeping = 0), sweep())));
    for (const ev of ["input", "change", "click", "keyup", "pointerover"]) document.addEventListener(ev, soon, true);
    const runBg = (again) => {
        const end = performance.now() + BUDGET_MS;
        let n = 0;
        // Too many for one go: what is on screen first.
        if (bgQueue.size > MANY && !again)
            for (const el of onScreen()) if (bgQueue.delete(el)) checkBg(el);
        for (const el of bgQueue) {
            bgQueue.delete(el);
            if (el.isConnected) checkBg(el);
            if (++n % 50 === 0 && performance.now() > end) break;
        }
        if (bgQueue.size && !bgLater) {
            bgLater = true;
            setTimeout(() => ((bgLater = false), runBg(true)));
        }
    };
    // The shadow roots below, and the one of "tree" itself, follow the same outside styles.
    const queueBg = (tree) => {
        if (!imagesOn()) return;
        const own = roots.get(tree);
        if (own) queueBg(own);
        for (const el of tree.querySelectorAll("*")) {
            bgQueue.add(el);
            const sr = roots.get(el);
            if (sr) queueBg(sr);
        }
    };
    // What is inside may depend on this element: at once, then at most every INSIDE_MS.
    const FEW = 200; // cheap enough to read every time
    const INSIDE_MS = 100;
    const insideAt = new WeakMap(); // element -> time of the next allowed reading
    const queueInside = (el) => {
        if (!imagesOn() || !(el.firstElementChild || roots.has(el))) return;
        if (el.getElementsByTagName("*").length < FEW) return queueBg(el);
        const now = performance.now();
        const next = insideAt.get(el) || 0;
        if (next > now + INSIDE_MS) return; // one is already planned
        if (next <= now) {
            insideAt.set(el, now + INSIDE_MS);
            return queueBg(el);
        }
        insideAt.set(el, next + INSIDE_MS);
        setTimeout(() => {
            queueBg(el);
            runBg();
        }, next - now);
    };
    const queueAll = () => {
        queueBg(document);
        runBg();
    };
    // Sent by shadow.js when a script writes a style rule that holds an address.
    document.addEventListener("hb-rule", queueAll, true);
    // A style sheet fetched a picture that was never read: read every style again.
    const FONT = /\.(woff2?|ttf|otf|eot)(\?|$)/i;
    new PerformanceObserver((list) => {
        if (list.getEntries().some((e) => e.initiatorType === "css" && !asked.has(e.name) && !FONT.test(e.name))) queueAll();
    }).observe({ type: "resource", buffered: true });
    document.addEventListener("animationstart", ({ target }) => {
        if (!imagesOn() || target.nodeType !== 1) return;
        bgQueue.add(target);
        runBg();
    }, true);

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
            const before = v.getAttribute("crossorigin");
            const restart = () => {
                v.load();
                v.currentTime = currentTime;
                if (!paused) v.play().catch(() => {});
            };
            const undo = () => {
                // The server needs its cookies: play it as the site meant to, but blurred.
                if (before === null) v.removeAttribute("crossorigin");
                else v.setAttribute("crossorigin", before);
                restart();
            };
            v.addEventListener("error", undo, { once: true });
            v.addEventListener("loadeddata", () => v.removeEventListener("error", undo), { once: true });
            v.crossOrigin = "anonymous";
            restart();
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
    const SELECTOR = 'img, svg image, video, input[type="image" i], object, embed, [style*="url("]';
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
            if (imagesOn()) bgQueue.add(node);
        }
        node.querySelectorAll(SELECTOR).forEach(visit);
        node.querySelectorAll("*").forEach((el) => {
            enterShadow(el);
            if (imagesOn()) bgQueue.add(el);
        });
        node.querySelectorAll("svg image").forEach(watchLinks);
    };
    // Attributes that style sheets often react to.
    const MEDIA = new Set(["src", "srcset", "sizes", "media", "type", "href", "data", "style", "class", "data-hb"]);
    const STATES = /^(data-|aria-|id$|open$|hidden$)/;
    const PASSED_DOWN = /--[^:;]*:[^;]*url\(/;
    const WATCH = {
        childList: true,
        subtree: true,
        attributes: true,
    };
    // Namespaced attributes (xlink:href) are invisible to attributeFilter.
    const links = new MutationObserver((list) => list.forEach((m) => m.attributeNamespace && checkImage(m.target)));
    const linked = new WeakSet();
    const watchLinks = (el) => {
        if (linked.has(el)) return;
        linked.add(el);
        links.observe(el, { attributes: true });
    };
    const onMutations = (list) => {
        let restyled = false;
        for (const m of list) {
            const el = m.target;
            if (m.type === "childList") {
                m.addedNodes.forEach((n) => {
                    scan(n);
                    if (n.localName === "style") queueBg(el.getRootNode());
                    if (n.localName === "source" && el instanceof HTMLPictureElement) el.querySelectorAll("img").forEach(reconsider);
                });
                continue;
            }
            const name = m.attributeName;
            if (name.startsWith("data-hb-") || (!MEDIA.has(name) && el instanceof SVGElement)) continue;
            if (name === "class" || name === "style") {
                restyled = true;
                if (imagesOn()) bgQueue.add(el);
                if (name === "class" || PASSED_DOWN.test(el.getAttribute("style"))) queueInside(el);
            }
            if (!MEDIA.has(name)) {
                if (imagesOn()) bgQueue.add(el);
                if (STATES.test(name) || roots.has(el)) queueInside(el);
                continue;
            }
            if (name === "data-hb") {
                // The page rewrote our mark (framework re-render): restore it.
                if (state.has(el)) decide(el);
            } else if (el instanceof HTMLVideoElement) {
                if (videosOn()) watchVideo(el);
            } else if (el instanceof HTMLSourceElement) {
                if (el.parentNode instanceof HTMLPictureElement) el.parentNode.querySelectorAll("img").forEach(reconsider);
            } else if (isImg(el)) {
                if (name === "src" || name === "srcset" || name === "sizes") reconsider(el);
                else if (name === "style" && state.get(el)?.forced && !el.style.filter.includes("blur(")) {
                    state.get(el).forced = false; // the page wiped our filter
                    decide(el);
                }
            } else if (name !== "class" && (el.matches(SELECTOR) || state.has(el))) checkImage(el);
        }
        if (restyled) parts.forEach((el) => (el.isConnected ? decide(el) : parts.delete(el)));
        runBg();
    };

    // Page styles do not reach shadow roots, so each one gets its own copy of the rules.
    const HOSTS = new Set("article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span".split(" "));
    const enterShadow = (host) => {
        if (!host.localName?.includes("-") && !HOSTS.has(host.localName)) return;
        const sr = chrome.dom?.openOrClosedShadowRoot?.(host);
        if (!sr || roots.has(host)) return;
        roots.set(host, sr);
        const style = document.createElement("style");
        style.textContent = HB.SHADOW_CSS;
        const keep = () => style.parentNode === sr || sr.prepend(style);
        keep();
        new MutationObserver((list) => {
            keep(); // the component may have rewritten its whole content
            onMutations(list);
        }).observe(sr, WATCH);
        sr.addEventListener("load", onLoad, true);
        sr.addEventListener("error", onLoad, true);
        sr.addEventListener("hb-shadow", onShadow, true);
        scan(sr);
        runBg();
    };
    // Sent by shadow.js as soon as the page creates a shadow root, before anything is put in it.
    const onShadow = (e) => enterShadow(e.composedPath()[0]);
    document.addEventListener("hb-shadow", onShadow, true);

    const onLoad = ({ target: el }) => {
        if (isImg(el)) {
            const st = state.get(el);
            if (st) st.waiting = false;
            checkImage(el);
        } else if (el.localName === "link") {
            queueBg(el.getRootNode());
            runBg();
        }
    };

    new MutationObserver(onMutations).observe(document, WATCH);
    document.addEventListener("load", onLoad, true);
    document.addEventListener("error", onLoad, true);
    chrome.storage.local.get("settings").then(({ settings: s }) => applySettings(s));
    chrome.storage.onChanged.addListener((c) => c.settings && applySettings(c.settings.newValue));
    chrome.runtime.onMessage.addListener((msg, _, reply) => {
        if (msg?.t !== "hb-page" || window !== top) return false;
        const e = [...engines.values()].filter((x) => x.alive);
        reply({ host: topHost(), videos: e.map((x) => ({ ...x.stats, delay: x.delay, sound: !!x.audio })) });
        return false;
    });
})();
