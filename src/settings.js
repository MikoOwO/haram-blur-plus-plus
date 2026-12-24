// Shared by the content scripts and the popup.
var HB = globalThis.HB || {};
globalThis.HB = HB;

HB.DEFAULTS = {
    on: true,
    images: true,
    videos: true,
    level: 3,
    men: false,
    nsfw: true,
    partial: false, // cover only the people instead of the whole picture
    hold: 300, // ms a video stays blurred after the last detection within the same shot
    delay: 500, // ms between a video frame being decoded and being shown
    blur: 24,
    gray: true,
    hover: false,
    offSites: [],
};

// Measured on 1,100 Open Images test photos (500 with a woman, 300 with men only, 300 without people),
// detector alone at 640 px. `covered`: photos where every woman is at least 90% hidden in people-only mode.
HB.LEVELS = [
    { name: "Légère", min: 0.25, women: 72.2, covered: 59.0, men: 4.0, none: 0.0 },
    { name: "Modérée", min: 0.1, women: 88.0, covered: 76.4, men: 9.0, none: 0.0 },
    { name: "Élevée", min: 0.05, women: 93.2, covered: 82.8, men: 16.7, none: 0.3 },
    { name: "Sensible", min: 0.03, women: 96.2, covered: 88.4, men: 23.0, none: 0.7 },
    { name: "Très sensible", min: 0.02, women: 97.8, covered: 90.2, men: 29.0, none: 1.0 },
    { name: "Toute personne", min: 0.05, anyone: 0.15, women: 99.0, covered: 88.0, men: 89.3, none: 1.7 },
];

// found: { boxes: [[x0, y0, x1, y1, woman, man, person]], x: nudity }, coordinates from 0 to 1.
// Returns null (nothing to hide), "all", or the list of boxes to cover.
const PERSON = 0.15;
const CLEARLY_MAN = 0.3;
HB.regions = (found, s) => {
    const l = HB.LEVELS[s.level] || HB.LEVELS[3];
    const wanted = ([, , , , w, m, p]) =>
        w > l.min || (s.men && m > l.min) || (l.anyone !== undefined && p > l.anyone);
    if (s.nsfw && found.x) return "all";
    if (!found.boxes.some(wanted)) return null;
    if (!s.partial) return "all";
    // Next to a woman, anyone not clearly recognised as a man is covered too.
    return found.boxes.filter((b) => wanted(b) || (b[6] > PERSON && b[5] < CLEARLY_MAN));
};

// Draws `src` on `g`, then replaces each box by a few enlarged pixels: the detail is really gone.
HB.drawCovered = (g, src, W, H, boxes, s, pad = 0.1) => {
    g.drawImage(src, 0, 0, W, H);
    const cells = Math.min(24, Math.max(3, Math.round(240 / s.blur)));
    HB.tiny ??= new OffscreenCanvas(24, 24).getContext("2d");
    const t = HB.tiny;
    const kx = src.width / W;
    const ky = src.height / H;
    for (const [x0, y0, x1, y1] of boxes) {
        const px = (x1 - x0) * pad;
        const py = (y1 - y0) * pad;
        const l = Math.max(0, Math.floor((x0 - px) * W));
        const u = Math.max(0, Math.floor((y0 - py) * H));
        const w = Math.min(W, Math.ceil((x1 + px) * W)) - l;
        const h = Math.min(H, Math.ceil((y1 + py) * H)) - u;
        if (w < 1 || h < 1) continue;
        const k = cells / Math.max(w, h);
        const cw = Math.max(1, Math.round(w * k));
        const ch = Math.max(1, Math.round(h * k));
        t.clearRect(0, 0, 24, 24);
        t.imageSmoothingQuality = "high";
        t.filter = s.gray ? "grayscale(1)" : "none";
        t.drawImage(src, l * kx, u * ky, w * kx, h * ky, 0, 0, cw, ch);
        g.drawImage(t.canvas, 0, 0, cw, ch, l, u, w, h);
    }
};

// Same rules as blur.css, for shadow roots. Kept as text so that they apply at once.
HB.SHADOW_CSS = `
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) :is(img, svg image, input[type="image" i], object[data], embed[src]):not([data-hb="ok"], [data-hb="peek"]),
:host-context(html:not([data-hb-off]):not([data-hb-novid])) video:not([data-hb="live"], [data-hb="ok"]),
canvas.hb-screen[data-hb-dirty] {
    filter: blur(var(--hb-blur, 24px)) grayscale(var(--hb-gray, 1)) !important;
    transition: none !important;
}

/* An SVG image shown again through <use>: its copy only knows what it inherits. */
image:not([data-hb="ok"], [data-hb="peek"]) {
    filter: var(--hb-use, blur(24px) grayscale(1)) !important;
}

:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [style*="url("]:not(video, image, input, object, embed, [data-hb="ok"], [data-hb="part"], [data-hb="peek"]) {
    background-image: none !important;
    border-image-source: none !important;
    list-style-image: none !important;
}

/* Pictures set by the site's style sheets, found by content.js. */
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-bg]:not([data-hb-bg="ok"]),
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-bg]:not([data-hb-bg="ok"])::before,
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-bg]:not([data-hb-bg="ok"])::after {
    background-image: none !important;
    border-image-source: none !important;
    list-style-image: none !important;
}
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-content],
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-bg]:not([data-hb-bg="ok"])::before,
:host-context(html:not([data-hb-off]):not([data-hb-noimg])) [data-hb-bg]:not([data-hb-bg="ok"])::after {
    filter: blur(var(--hb-blur, 24px)) grayscale(var(--hb-gray, 1)) !important;
}

:host-context(html[data-hb-hover]:not([data-hb-off]):not([data-hb-noimg])) :is(img, svg image)[data-hb="no"]:hover {
    filter: none !important;
    transition: filter 0.3s ease 0.8s !important;
}

/* The real picture is pushed outside its own box: it is never visible, while native controls and
   clicks keep working. The checked, delayed picture is drawn on canvas.hb-screen underneath. */
:host-context(html:not([data-hb-off]):not([data-hb-novid])) video[data-hb="live"] {
    object-fit: none !important;
    object-position: -100000px 0 !important;
    background: transparent !important;
}
:host-context(html:not([data-hb-off]):not([data-hb-novid])) video[data-hb="live"]::backdrop {
    background: transparent !important;
}
canvas.hb-screen {
    pointer-events: none !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
}
canvas.hb-full {
    position: fixed !important;
    inset: 0 !important;
    width: 100vw !important;
    height: 100vh !important;
    max-width: none !important;
    max-height: none !important;
    background: #000 !important;
    object-fit: contain !important;
}
canvas.hb-full:not([data-hb-show]) {
    visibility: hidden !important;
}
`;
