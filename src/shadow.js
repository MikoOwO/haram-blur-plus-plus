// Runs in the page itself: tells content.js about each new shadow root before anything is put in it.
(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachShadow(init) {
        const sr = attach.call(this, init);
        // A host outside the page is found when it is inserted.
        if (this.isConnected) this.dispatchEvent(new CustomEvent("hb-shadow", { bubbles: true, composed: true }));
        return sr;
    };
})();
