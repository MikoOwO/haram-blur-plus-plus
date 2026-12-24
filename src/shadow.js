// Runs in the page itself: tells content.js what the page does without leaving a trace that it could observe.
(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachShadow(init) {
        const sr = attach.call(this, init);
        // A host outside the page is found when it is inserted.
        if (this.isConnected) this.dispatchEvent(new CustomEvent("hb-shadow", { bubbles: true, composed: true }));
        return sr;
    };
    // Rules written by a script leave no trace in the page either. One notice per script run, before the next paint.
    // Drawn icons and fonts, which style libraries write all the time, can wait for the next regular reading.
    const FONTS = /@font-face\s*\{[^}]*\}/gi;
    const PICTURE = /url\((?!\s*["']?(?:data:image\/svg|#))/i;
    let told = false;
    const tell = () => {
        told = false;
        document.dispatchEvent(new CustomEvent("hb-rule"));
    };
    for (const name of ["insertRule", "replaceSync"]) {
        const write = CSSStyleSheet.prototype[name];
        CSSStyleSheet.prototype[name] = { [name](...args) {
            const out = write.apply(this, args);
            if (!told && PICTURE.test(String(args[0]).replace(FONTS, ""))) {
                told = true;
                queueMicrotask(tell);
            }
            return out;
        } }[name];
    }
})();
