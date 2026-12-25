"use strict";(()=>{var i=/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i,l=`
#masthead-ad, ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-display-ad-renderer,
ytd-promoted-sparkles-web-renderer, ytd-promoted-video-renderer, ytd-companion-slot-renderer,
ytd-action-companion-ad-renderer, ytd-player-legacy-desktop-watch-ads-renderer, #player-ads,
ytd-banner-promo-renderer, ytd-statement-banner-renderer, ytd-search-pyv-renderer,
ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
ytd-rich-item-renderer:has(ytd-ad-slot-renderer), ytd-rich-section-renderer:has(ytd-statement-banner-renderer),
.ytp-ad-overlay-container, .ytp-ad-image-overlay, ad-slot-renderer, ytm-promoted-sparkles-web-renderer,
ytm-companion-ad-renderer, tp-yt-paper-dialog:has(ytd-enforcement-message-view-model)
{ display: none !important; }
`;function c(){let n=["adPlacements","adSlots","playerAds"],r=(t,o=0)=>{if(!t||typeof t!="object"||o>3)return;if(Array.isArray(t)){for(let d of t)r(d,o+1);return}let s=t;for(let d of n)d in s&&delete s[d];s.playerResponse&&r(s.playerResponse,o+1)},a;try{Object.defineProperty(window,"ytInitialPlayerResponse",{configurable:!0,get:()=>a,set:t=>{r(t),a=t}})}catch{}JSON.parse=new Proxy(JSON.parse,{apply(t,o,s){let d=Reflect.apply(t,o,s);return r(d),d}});let e=Response.prototype;e.json=new Proxy(e.json,{apply(t,o,s){return Reflect.apply(t,o,s).then(d=>(r(d),d))}})}function m(){let n=null,r=".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern";setInterval(()=>{let a=document.getElementById("movie_player"),e=a?.querySelector("video");!!a&&(a.classList.contains("ad-showing")||a.classList.contains("ad-interrupting"))&&e?(n===null&&(n=e.muted),e.muted=!0,Number.isFinite(e.duration)&&e.duration>0&&e.currentTime<e.duration-.3&&(e.currentTime=e.duration-.1),document.querySelector(r)?.click()):n!==null&&(e&&(e.muted=n),n=null);let o=document.querySelector("ytd-enforcement-message-view-model");o&&(o.closest("tp-yt-paper-dialog")?.remove(),document.querySelector("tp-yt-iron-overlay-backdrop")?.remove(),e?.paused&&e.play().catch(()=>{}))},300)}var y=`
ytm-promoted-video-renderer, ytm-promoted-sparkles-text-search-renderer, ytm-statement-banner-renderer,
ytm-rich-item-renderer:has(ad-slot-renderer), ytm-rich-section-renderer:has(ytm-statement-banner-renderer),
ytm-enforcement-message-view-model, ytm-paid-content-overlay-renderer { display: none !important; }
`;if(i.test(location.hostname)){c();let n=()=>{let r=document.createElement("style");r.textContent=l+y,(document.head??document.documentElement).append(r)};document.documentElement?n():new MutationObserver((r,a)=>{document.documentElement&&(a.disconnect(),n())}).observe(document,{childList:!0}),m(),setInterval(()=>{document.querySelector('dialog yt-enforcement-message-view-model a[href^="intent:"]')?.closest("dialog")?.querySelector("button[aria-label], button")?.click()},400)}})();
