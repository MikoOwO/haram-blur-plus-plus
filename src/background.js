// Keeps the offscreen page (which holds the models) alive.
let creating = null;

const ensureOffscreen = async () => {
    if (await chrome.offscreen.hasDocument()) return;
    creating ??= chrome.offscreen
        .createDocument({
            url: "src/offscreen.html",
            reasons: ["BLOBS"],
            justification: "Runs the image detector locally",
        })
        .finally(() => (creating = null));
    await creating;
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.t !== "hb-wake") return false;
    ensureOffscreen().then(
        () => reply(true),
        () => reply(false)
    );
    return true;
});
chrome.runtime.onStartup.addListener(ensureOffscreen);
chrome.runtime.onInstalled.addListener(ensureOffscreen);
ensureOffscreen();
