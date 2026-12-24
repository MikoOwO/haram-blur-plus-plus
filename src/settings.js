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
    delay: 500, // ms between a video frame being decoded and being shown
    blur: 24,
    gray: true,
    hover: false,
    offSites: [],
};

// Measured on 1,100 Open Images test photos (500 with a woman, 300 with men only, 300 without people),
// detector alone at 640 px. See README.
HB.LEVELS = [
    { name: "Légère", min: 0.25, women: 72.2, men: 4.0, none: 0.0 },
    { name: "Modérée", min: 0.1, women: 88.0, men: 9.0, none: 0.0 },
    { name: "Élevée", min: 0.05, women: 93.2, men: 16.7, none: 0.3 },
    { name: "Sensible", min: 0.03, women: 96.2, men: 23.0, none: 0.7 },
    { name: "Très sensible", min: 0.02, women: 97.8, men: 29.0, none: 1.0 },
    { name: "Toute personne", min: 0.05, anyone: 0.15, women: 99.0, men: 89.3, none: 1.7 },
];

// scores: { w: woman, m: man, p: any person or body part, x: nudity }
HB.mustBlur = (scores, s) => {
    const l = HB.LEVELS[s.level] || HB.LEVELS[3];
    return (
        scores.w > l.min ||
        (s.men && scores.m > l.min) ||
        (l.anyone !== undefined && scores.p > l.anyone) ||
        (s.nsfw && !!scores.x)
    );
};
