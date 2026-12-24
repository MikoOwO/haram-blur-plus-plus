const $ = (id) => document.getElementById(id);
const pct = (n) => n.toLocaleString("fr-FR", { minimumFractionDigits: 1 }) + " %";
let s, host;

const render = () => {
    for (const k of ["on", "images", "videos", "men", "nsfw", "hover", "gray"]) $(k).checked = s[k];
    $("partial").value = s.partial ? "1" : "";
    for (const k of ["level", "delay", "hold", "blur"]) $(k).value = s[k];
    const l = HB.LEVELS[s.level];
    $("levelName").textContent = l.name;
    $("levelInfo").textContent =
        `Mesuré sur 1 100 photos, sans l'option nudité : ${pct(l.women)} des photos avec une femme floutées, ` +
        `${pct(l.men)} des photos d'hommes et ${pct(l.none)} des photos sans personne floutées à tort.` +
        (s.partial ? ` En mode « personne », toutes les femmes sont bien couvertes sur ${pct(l.covered)} des photos.` : "");
    $("delayText").textContent = (s.delay / 1000).toLocaleString("fr-FR") + " s";
    $("holdText").textContent = (s.hold / 1000).toLocaleString("fr-FR") + " s";
    $("blurText").textContent = s.blur + " px";
    $("main").classList.toggle("off", !s.on);
    $("siteBox").hidden = !host;
    $("host").textContent = host;
    $("site").checked = !s.offSites.includes(host);
};
const save = () => {
    render();
    chrome.storage.local.set({ settings: s });
};

const showStatus = async () => {
    const i = await chrome.runtime.sendMessage({ t: "hb-info" }).catch(() => null);
    if (!i) {
        chrome.runtime.sendMessage({ t: "hb-wake" }).catch(() => {});
        $("status").textContent = "Démarrage du détecteur…";
    } else if (i.error && !i.ready) $("status").textContent = "Erreur du détecteur : " + i.error;
    else if (!i.ready) $("status").textContent = "Chargement du détecteur…";
    else
        return void ($("status").textContent =
            `Détecteur prêt, ${i.backend === "webgpu" ? "carte graphique" : "processeur (plus lent)"}, ${i.ms} ms par image vidéo`);
    setTimeout(showStatus, 700);
};

(async () => {
    s = { ...HB.DEFAULTS, ...(await chrome.storage.local.get("settings")).settings };
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    host = (await chrome.tabs.sendMessage(tab.id, { t: "hb-page" }, { frameId: 0 }).catch(() => null))?.host;
    render();
    for (const k of ["on", "images", "videos", "men", "nsfw", "hover", "gray"])
        $(k).onchange = () => ((s[k] = $(k).checked), save());
    $("partial").onchange = () => ((s.partial = !!$("partial").value), save());
    for (const k of ["level", "delay", "hold", "blur"]) $(k).oninput = () => ((s[k] = +$(k).value), save());
    $("site").onchange = () => {
        s.offSites = s.offSites.filter((h) => h !== host);
        if (!$("site").checked) s.offSites.push(host);
        save();
    };
    showStatus();
})();
