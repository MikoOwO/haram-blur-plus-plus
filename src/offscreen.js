import * as ort from "../vendor/ort.webgpu.min.mjs";

const url = (p) => chrome.runtime.getURL(p);
const IMAGE_SIZE = 640;
const VIDEO_BUDGET_MS = 45;
const CACHE_MAX = 4000;

ort.env.wasm.wasmPaths = url("vendor/");
ort.env.wasm.numThreads = self.crossOriginIsolated
    ? Math.min(4, navigator.hardwareConcurrency || 1)
    : 1;
ort.env.logLevel = "error";

let session;
let nsfw = null;
const info = { ready: false, backend: "", videoSize: 320, ms: 0, nsfw: false, error: "" };

// ---------- models ----------
const pixelsToTensor = (rgba, w, h, W = w, H = h) => {
    const n = W * H;
    const out = new Float32Array(3 * n).fill(114 / 255);
    for (let y = 0; y < h; y++)
        for (let x = 0, i = y * w * 4, o = y * W; x < w; x++, i += 4, o++) {
            out[o] = rgba[i] / 255;
            out[o + n] = rgba[i + 1] / 255;
            out[o + 2 * n] = rgba[i + 2] / 255;
        }
    return new ort.Tensor("float32", out, [1, 3, H, W]);
};

const people = async (tensor) => {
    const { scores } = await session.run({ images: tensor });
    const [w, m, p] = scores.data;
    return { w, m, p };
};

const loadDetector = async () => {
    const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
    const gpu = adapter && !adapter.info?.isFallbackAdapter;
    for (const ep of gpu ? ["webgpu", "wasm"] : ["wasm"]) {
        try {
            session = await ort.InferenceSession.create(url("models/women.onnx"), {
                executionProviders: [ep],
            });
            info.backend = ep;
            // Largest video size that stays within the time budget on this machine.
            for (const size of [640, 448, 320]) {
                const h = Math.ceil((size * 9) / 16 / 32) * 32;
                const blank = new Uint8ClampedArray(size * h * 4);
                await people(pixelsToTensor(blank, size, h));
                const t = performance.now();
                for (let i = 0; i < 3; i++) await people(pixelsToTensor(blank, size, h));
                info.ms = Math.round((performance.now() - t) / 3);
                info.videoSize = size;
                if (info.ms <= VIDEO_BUDGET_MS) break;
            }
            return;
        } catch (e) {
            info.error = String(e);
            console.error("HB detector failed on", ep, e);
        }
    }
    throw new Error(info.error);
};

const loadNsfw = async () => {
    const off = { enabled: false };
    const human = new Human.Human({
        backend: "humangl",
        face: off, body: off, hand: off, gesture: off, object: off, filter: off,
    });
    await human.init();
    const model = await human.tf.loadGraphModel(url("models/nsfw/model.json"));
    nsfw = async (bitmap) => {
        const c = new OffscreenCanvas(224, 224);
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(bitmap, 0, 0, 224, 224);
        const { tf } = human;
        const out = tf.tidy(() => {
            const px = tf.browser.fromPixels(g.getImageData(0, 0, 224, 224));
            return model.predict(tf.expandDims(tf.div(tf.cast(px, "float32"), 255), 0));
        });
        const [, hentai, neutral, porn, sexy] = await out.data();
        out.dispose();
        // Same rule as HaramBlur at its default strictness (0.5).
        const bad = Math.max(hentai - 0.75, porn - 0.3, sexy - 0.3, 0);
        return bad > Math.max(neutral - 0.75, 0) ? bad : 0;
    };
    info.nsfw = true;
};

const ready = loadDetector().then(async () => {
    await loadNsfw().catch((e) => console.warn("HB nudity model unavailable", e));
    info.ready = true;
});

// ---------- one inference at a time, videos first ----------
const videoJobs = [];
const imageJobs = [];
let busy = false;
const pump = async () => {
    if (busy) return;
    busy = true;
    await ready.catch(() => {});
    for (let job; (job = videoJobs.shift() || imageJobs.shift()); ) {
        try {
            job.done(await job.run());
        } catch (e) {
            job.fail(e);
        }
    }
    busy = false;
};
const enqueue = (list, run) =>
    new Promise((done, fail) => {
        list.push({ run, done, fail });
        pump();
    });

// ---------- images ----------
const cache = new Map();
const canvas = new OffscreenCanvas(IMAGE_SIZE, IMAGE_SIZE);
const ctx = canvas.getContext("2d", { willReadFrequently: true });

const analyseBitmap = async (bmp) => {
    const r = IMAGE_SIZE / Math.max(bmp.width, bmp.height);
    const w = Math.max(1, Math.round(bmp.width * r));
    const h = Math.max(1, Math.round(bmp.height * r));
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "rgb(114,114,114)"; // also flattens transparent images
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    const s = await people(pixelsToTensor(px, w, h, IMAGE_SIZE, IMAGE_SIZE));
    s.x = nsfw ? await nsfw(bmp).catch((e) => (console.warn("HB nudity check failed", e), 0)) : 0;
    return s;
};

const analyseImage = async ({ src, blob }) => {
    if (!blob) {
        const res = await fetch(src, { credentials: "include", cache: "force-cache" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        blob = await res.blob();
    }
    if (/svg/.test(blob.type)) return { w: 0, m: 0, p: 0, x: 0 };
    const bmp = await createImageBitmap(blob);
    try {
        return await enqueue(imageJobs, () => analyseBitmap(bmp));
    } finally {
        bmp.close();
    }
};

const imageScores = (msg) => {
    if (msg.blob) return analyseImage(msg);
    let p = cache.get(msg.src);
    if (!p) {
        p = analyseImage(msg);
        cache.set(msg.src, p);
        p.catch(() => cache.delete(msg.src));
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    }
    return p;
};

// ---------- messages ----------
const handlers = {
    "hb-info": async () => ({ ...info }),
    "hb-image": async (m) => ({ scores: await imageScores(m) }),
    "hb-frame": async ({ px, w, h }) => {
        const pad = (n) => Math.ceil(n / 32) * 32;
        const scores = await enqueue(videoJobs, () =>
            people(pixelsToTensor(px, w, h, pad(w), pad(h)))
        );
        return { scores, size: info.videoSize };
    },
};
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    const fn = handlers[msg?.t];
    if (!fn) return false;
    fn(msg).then(reply, (e) => reply({ error: String(e) }));
    return true;
});
