// Shows videos through a short delay line: every frame is captured, checked, and only then drawn.
// A frame is shown clear only if the checked samples just before AND just after it are both clean,
// and at least one frame of its own shot has been checked.
(() => {
    const MAX_DELAY = 1500;
    const MAX_INFLIGHT = 2;
    const CUT = 14; // mean change per channel (0-255) that counts as a new shot
    const FULLSCREEN = !!HTMLElement.prototype.showPopover;
    let videoSize = 448;

    class DelayedVideo {
        constructor(video, api) {
            this.v = video;
            this.api = api; // { settings(), send(msg) }
            this.frames = []; // waiting to be shown: { t, bmp, sample }
            this.samples = []; // checked: { t, shot, found }
            this.epoch = 0;
            this.inflight = 0;
            this.extra = 0; // delay added when this machine cannot keep up
            this.late = 0;
            this.alive = true;
            this.stats = { shown: 0, blurred: 0, unknown: 0, dropped: 0, ms: 0 };

            this.fit = getComputedStyle(video).objectFit;
            this.screen = document.createElement("canvas");
            this.screen.className = "hb-screen";
            this.screen.setAttribute("data-hb-dirty", "");
            this.ctx = this.screen.getContext("2d", { alpha: false });

            this.ac = new AbortController();
            const on = (el, ev, fn, o) => el.addEventListener(ev, fn, { signal: this.ac.signal, ...o });
            on(video, "emptied", () => this.flush());
            on(video, "seeking", () => {
                // Back to the start from the very end (loop): the last half second still has to be shown.
                const looped = video.currentTime < 0.5 && this.mediaTime > video.duration - 1;
                if (!looped) this.flush();
            });
            // When paused, no other frame will come: make sure the one now on screen is captured.
            on(video, "seeked", () => this.grab(performance.now()));
            for (const ev of ["volumechange", "playing"]) on(video, ev, () => this.hookAudio());
            for (const ev of ["pointerdown", "keydown"])
                on(window, ev, () => setTimeout(() => this.hookAudio()), { capture: true });
            on(video, "enterpictureinpicture", () => document.exitPictureInPicture().catch(() => {}));
            on(document, "fullscreenchange", () => this.onFullscreen());

            this.capture = this.capture.bind(this);
            this.draw = this.draw.bind(this);
            this.grab(performance.now());
            this.rvfc = video.requestVideoFrameCallback(this.capture);
            this.raf = requestAnimationFrame(this.draw);
        }

        get delay() {
            return Math.min(MAX_DELAY, this.api.settings().delay + this.extra);
        }

        flush() {
            this.epoch++;
            this.frames.forEach((f) => f.bmp.close());
            this.frames = [];
            this.samples = [];
        }

        // ---- capture ----
        capture(now, meta) {
            if (!this.alive) return;
            this.rvfc = this.v.requestVideoFrameCallback(this.capture);
            this.mediaTime = meta.mediaTime;
            this.grab(meta.expectedDisplayTime || now);
        }

        async grab(t) {
            const { videoWidth: vw, videoHeight: vh } = this.v;
            if (!vw || this.v.readyState < 2) return;
            const fps = this.lastT ? 1000 / Math.max(1, t - this.lastT) : 30;
            this.lastT = t;
            this.fps = (this.fps || 30) * 0.9 + Math.min(fps, 120) * 0.1;
            const dpr = devicePixelRatio || 1;
            const shown = Math.max(this.v.clientWidth, 320) * dpr;
            const cap = Math.min(shown, this.fps > 40 ? 1280 : 1920);
            const k = Math.min(1, cap / vw);
            const epoch = this.epoch;
            try {
                const bmp = await createImageBitmap(this.v, {
                    resizeWidth: Math.max(1, Math.round(vw * k)),
                    resizeHeight: Math.max(1, Math.round(vh * k)),
                    resizeQuality: "low",
                });
                if (!this.alive || epoch !== this.epoch) return bmp.close();
                if (!this.readable) {
                    // Throws on cross-origin pixels. New canvas each time: a tainted one stays tainted.
                    const probe = new OffscreenCanvas(2, 2).getContext("2d");
                    probe.drawImage(bmp, 0, 0, 2, 2);
                    probe.getImageData(0, 0, 1, 1);
                    this.readable = true;
                    this.start();
                }
                this.frames.push({ t, bmp, shot: this.shotOf(bmp) });
                this.frames.sort((a, b) => a.t - b.t);
                while (this.frames.length > 2 && this.frames[0].t < performance.now() - MAX_DELAY - 500) {
                    this.frames.shift().bmp.close();
                    this.stats.dropped++;
                }
                this.check();
            } catch (e) {
                if (e.name === "SecurityError") this.api.unreadable(this.v);
            }
        }

        // Numbers the shots, so that one too short to be sampled is noticed and stays blurred.
        shotOf(bmp) {
            this.thumb ??= new OffscreenCanvas(16, 9).getContext("2d", { willReadFrequently: true });
            this.thumb.imageSmoothingQuality = "medium"; // real averages: otherwise any movement looks like a cut
            this.thumb.drawImage(bmp, 0, 0, 16, 9);
            const px = this.thumb.getImageData(0, 0, 16, 9).data;
            let diff = 0;
            if (this.lastThumb) for (let i = 0; i < px.length; i++) diff += Math.abs(px[i] - this.lastThumb[i]);
            this.lastThumb = px;
            if (diff / (px.length * 0.75) > CUT) this.shot = (this.shot || 0) + 1;
            return this.shot || 0;
        }

        // Next frame to check: first any shot nobody has looked at yet, otherwise the newest frame.
        next() {
            const seen = new Set(this.samples.map((x) => x.shot));
            for (const f of this.frames) if (f.sample) seen.add(f.shot);
            const missed = this.frames.find((f) => !f.sample && !seen.has(f.shot));
            if (missed) return missed;
            const newest = this.frames.at(-1);
            return newest?.sample ? null : newest;
        }

        // ---- check ----
        check() {
            while (this.alive && this.inflight < MAX_INFLIGHT) {
                const f = this.next();
                if (!f) return;
                const { width, height } = f.bmp;
                const k = Math.min(1, videoSize / Math.max(width, height));
                const w = Math.max(1, Math.round(width * k));
                const h = Math.max(1, Math.round(height * k));
                this.small ??= new OffscreenCanvas(w, h);
                if (this.small.width !== w || this.small.height !== h)
                    Object.assign(this.small, { width: w, height: h });
                this.smallCtx ??= this.small.getContext("2d", { willReadFrequently: true });
                this.smallCtx.drawImage(f.bmp, 0, 0, w, h);
                const px = this.smallCtx.getImageData(0, 0, w, h).data;
                f.sample = { t: f.t, shot: f.shot };
                const epoch = this.epoch;
                const sent = performance.now();
                this.inflight++;
                this.api
                    .send({ t: "hb-frame", px, w, h })
                    .then((res) => {
                        if (epoch !== this.epoch) return;
                        if (!res?.found) {
                            f.sample = undefined; // not checked: stays blurred, will be retried
                            return new Promise((r) => setTimeout(r, 300));
                        }
                        videoSize = res.size || videoSize;
                        const ms = performance.now() - sent;
                        this.stats.ms = this.stats.ms ? this.stats.ms * 0.9 + ms * 0.1 : ms;
                        f.sample.found = res.found;
                        this.samples.push(f.sample);
                        this.samples.sort((a, b) => a.t - b.t);
                    })
                    .finally(() => {
                        this.inflight--;
                        this.check();
                    });
            }
        }

        // What to hide on a frame: null (nothing), "all", a list of boxes, or "unknown" (not checked yet).
        verdict({ t, shot }) {
            const s = this.api.settings();
            let before, after;
            const near = new Set();
            for (const x of this.samples) {
                if (x.with !== s) Object.assign(x, { with: s, hide: HB.regions(x.found, s) });
                if (x.t <= t && x.shot === shot) {
                    before = x;
                    if (x.t > t - s.hold) near.add(x);
                }
                if (x.t >= t && !after) after = x;
            }
            if (!before || !after) return "unknown";
            // The next checked frame belongs to another shot: this one ends unchecked, so play safe.
            if (after.shot !== shot && after.hide) return "all";
            near.add(before);
            if (after.shot === shot) near.add(after);
            const hits = [...near].filter((x) => x.hide);
            if (!hits.length) return null;
            if (hits.some((x) => x.hide === "all")) return "all";
            // People move between two checks: the wider the gap, the wider the margin.
            this.pad = 0.1 + Math.min(0.3, (after.t - before.t) / 1000);
            return hits.flatMap((x) => x.hide);
        }

        // ---- show ----
        draw() {
            if (!this.alive) return;
            this.raf = requestAnimationFrame(this.draw);
            if (!this.v.isConnected) return this.stop();
            this.place();
            const due = performance.now() - this.delay;
            let f;
            while (this.frames.length && this.frames[0].t <= due) {
                f?.bmp.close();
                f = this.frames.shift();
            }
            if (f) {
                this.last?.bmp.close();
                this.last = f;
            } else if (!this.last) return;
            // Re-evaluated on every tick, so a paused frame clears as soon as it is checked.
            const v = this.verdict(this.last);
            if (f) {
                this.stats.shown++;
                if (v) this.stats.blurred++;
                if (v === "unknown") this.stats.unknown++;
                this.late = this.late * 0.95 + (v === "unknown" ? 0.05 : 0);
                if (this.late > 0.3 && this.delay < MAX_DELAY) {
                    this.extra += 250;
                    this.late = 0;
                    this.setAudioDelay();
                }
            }
            for (const c of [this.screen, this.full]) c?.toggleAttribute("data-hb-dirty", typeof v === "string");
            const boxes = Array.isArray(v) ? v : [];
            const key = boxes.join("|");
            if (f || key !== this.painted) this.paint(this.last, boxes);
            this.painted = key;
            // Keep one sample older than what is on screen, plus the hold window.
            const old = this.last.t - this.api.settings().hold - 200;
            while (this.samples.length > 2 && this.samples[1].t < old) this.samples.shift();
        }

        paint(f, boxes) {
            const c = this.isFull ? this.full : this.screen;
            const g = this.isFull ? this.fullCtx : this.ctx;
            if (c.width !== f.bmp.width || c.height !== f.bmp.height)
                Object.assign(c, { width: f.bmp.width, height: f.bmp.height });
            HB.drawCovered(g, f.bmp, c.width, c.height, boxes, this.api.settings(), this.pad);
        }

        start() {
            const { v, screen } = this;
            const cs = getComputedStyle(v);
            Object.assign(screen.style, {
                position: "absolute",
                objectFit: this.fit,
                borderRadius: cs.borderRadius,
                zIndex: cs.zIndex,
            });
            // Above the canvas, so that native controls stay visible.
            if (cs.position === "static") {
                this.position = [v.style.getPropertyValue("position"), v.style.getPropertyPriority("position")];
                v.style.setProperty("position", "relative", "important");
            }
            v.before(screen);
            this.place();
            v.disablePictureInPicture = true;
            v.setAttribute("data-hb", "live");
            if (FULLSCREEN) this.prepareFullscreen();
            this.hookAudio();
        }

        place() {
            const { v, screen } = this;
            if (this.readable && screen.nextSibling !== v) v.before(screen);
            const box = `${v.offsetLeft}|${v.offsetTop}|${v.offsetWidth}|${v.offsetHeight}|${v.style.transform}`;
            if (box === this.box) return;
            this.box = box;
            const s = screen.style;
            s.setProperty("left", v.offsetLeft + "px", "important");
            s.setProperty("top", v.offsetTop + "px", "important");
            s.setProperty("width", v.offsetWidth + "px", "important");
            s.setProperty("height", v.offsetHeight + "px", "important");
            s.transform = v.style.transform;
            // Some parents (table cells...) are not the canvas's reference: correct what is left.
            const a = v.getBoundingClientRect();
            const b = screen.getBoundingClientRect();
            const zoom = a.width / v.offsetWidth || 1;
            if (Math.abs(a.left - b.left) > 1 || Math.abs(a.top - b.top) > 1) {
                s.setProperty("left", v.offsetLeft + (a.left - b.left) / zoom + "px", "important");
                s.setProperty("top", v.offsetTop + (a.top - b.top) / zoom + "px", "important");
            }
        }

        // Native fullscreen shows only the <video>; a canvas already in the top layer sits right under it.
        prepareFullscreen() {
            if (this.full) return;
            this.full = document.createElement("canvas");
            this.full.className = "hb-screen hb-full";
            this.full.popover = "manual";
            this.full.setAttribute("data-hb-dirty", "");
            this.fullCtx = this.full.getContext("2d", { alpha: false });
            document.documentElement.append(this.full);
            this.full.showPopover();
        }
        onFullscreen() {
            this.isFull = !!this.full && this.v.matches(":fullscreen");
            this.full?.toggleAttribute("data-hb-show", this.isFull);
            this.painted = null; // redraw on the canvas now in use
            this.full?.setAttribute("data-hb-dirty", "");
        }

        // ---- sound: delayed by the same amount ----
        hookAudio() {
            if (this.audio) return void this.audio.ctx.resume();
            const { v } = this;
            if (!this.readable || v.muted || v.paused || !navigator.userActivation?.hasBeenActive) return;
            // An element can be routed only once in its life: reuse the previous route.
            if (v.hbAudio) {
                this.audio = v.hbAudio;
                this.audio.ctx.resume();
                return this.setAudioDelay();
            }
            try {
                const ctx = new AudioContext({ latencyHint: "interactive" });
                const node = ctx.createDelay(MAX_DELAY / 1000 + 0.1);
                ctx.createMediaElementSource(v).connect(node).connect(ctx.destination);
                this.audio = v.hbAudio = { ctx, node };
                this.setAudioDelay(true);
                ctx.resume();
            } catch {
                this.audio = null; // the page already owns the sound: it stays slightly ahead
            }
        }
        setAudioDelay(now) {
            if (!this.audio) return;
            const { ctx, node } = this.audio;
            const d = Math.max(0, this.delay / 1000 - (ctx.outputLatency || ctx.baseLatency || 0));
            if (now) node.delayTime.value = d;
            else node.delayTime.setTargetAtTime(d, ctx.currentTime, 0.05);
        }

        stop() {
            if (!this.alive) return;
            this.alive = false;
            this.ac.abort();
            this.v.cancelVideoFrameCallback(this.rvfc);
            cancelAnimationFrame(this.raf);
            this.flush();
            this.last?.bmp.close();
            this.screen.remove();
            this.full?.remove();
            if (this.audio) this.audio.node.delayTime.value = 0;
            if (this.position) this.v.style.setProperty("position", ...this.position);
            this.v.disablePictureInPicture = false;
            this.v.removeAttribute("data-hb");
        }
    }
    HB.DelayedVideo = DelayedVideo;
})();
